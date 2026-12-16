# Steps 1-4 of the audit methodology

Moved out of SKILL.md to keep it under 15 KB. Unchanged.

### Step 1: Discover Workflow Files

Use Glob to locate all GitHub Actions workflow files in the repository.

1. Search for workflow files:
   - Glob for `.github/workflows/*.yml`
   - Glob for `.github/workflows/*.yaml`
2. If no workflow files are found, report "No workflow files found" and stop the audit
3. Read each discovered workflow file
4. Report the count: "Found N workflow files"

Important: Only scan `.github/workflows/` at the repository root. Do not scan subdirectories, vendored code, or test fixtures for workflow files.

### Step 2: Identify AI Action Steps

For each workflow file, examine every job and every step within each job. Check each step's `uses:` field against the known AI action references below.

**Known AI Action References:**

| Action Reference | Action Type |
|-----------------|-------------|
| `anthropics/claude-code-action` | Claude Code Action |
| `google-github-actions/run-gemini-cli` | Gemini CLI |
| `google-gemini/gemini-cli-action` | Gemini CLI (legacy/archived) |
| `openai/codex-action` | OpenAI Codex |
| `actions/ai-inference` | GitHub AI Inference |

**Matching rules:**

- Match the `uses:` value as a PREFIX before the `@` sign. Ignore the version or ref after `@` (e.g., `@v1`, `@main`, `@abc123` are all valid).
- Match step-level `uses:` within `jobs.<job_id>.steps[]` for AI action identification. Also note any job-level `uses:` -- those are reusable workflow calls that need cross-file resolution.
- A step-level `uses:` appears inside a `steps:` array item. A job-level `uses:` appears at the same indentation as `runs-on:` and indicates a reusable workflow call.

**For each matched step, record:**

- Workflow file path
- Job name (the key under `jobs:`)
- Step name (from `name:` field) or step id (from `id:` field), whichever is present
- Action reference (the full `uses:` value including the version ref)
- Action type (from the table above)

If no AI action steps are found across all workflows, report "No AI action steps found in N workflow files" and stop.

#### Cross-File Resolution

After identifying AI action steps, check for `uses:` references that may contain hidden AI agents:

1. **Step-level `uses:` with local paths** (`./path/to/action`): Resolve the composite action's `action.yml` and scan its `runs.steps[]` for AI action steps
2. **Job-level `uses:`**: Resolve the reusable workflow (local or remote) and analyze it through Steps 2-4
3. **Depth limit**: Only resolve one level deep. References found inside resolved files are logged as unresolved, not followed

For the complete resolution procedures including `uses:` format classification, composite action type discrimination, input mapping traces, remote fetching, and edge cases, see [references/cross-file-resolution.md](cross-file-resolution.md).

### Step 3: Capture Security Context

For each identified AI action step, capture the following security-relevant information. This data is the foundation for attack vector detection in Step 4.

#### 3a. Step-Level Configuration (from `with:` block)

Capture these security-relevant input fields based on the action type:

**Claude Code Action:**
- `prompt` -- the instruction sent to the AI agent
- `direct_prompt`, `override_prompt` -- the same sink on pre-v1 workflows, which are still common
- `claude_args` -- CLI arguments passed to Claude (may contain `--allowedTools`, `--disallowedTools`)
- `allowed_tools`, `disallowed_tools`, `custom_instructions` -- the pre-v1 spellings of what `claude_args` now carries
- `allowed_non_write_users` -- which users can trigger the action (wildcard `"*"` is a red flag)
- `allowed_bots` -- which bots can trigger the action
- `settings` -- path to Claude settings file (may configure tool permissions)
- `trigger_phrase` -- custom phrase to activate the action in comments

**Gemini CLI:**
- `prompt` -- the instruction sent to the AI agent
- `settings` -- JSON string configuring CLI behavior (may contain sandbox and tool settings)
- `gemini_model` -- which model is invoked
- `extensions` -- enabled extensions (expand Gemini capabilities)

**OpenAI Codex:**
- `prompt` -- the instruction sent to the AI agent
- `prompt-file` -- path to a file containing the prompt (check if attacker-controllable)
- `sandbox` -- sandbox mode (`workspace-write`, `read-only`, `danger-full-access`)
- `safety-strategy` -- safety enforcement level (`drop-sudo`, `unprivileged-user`, `read-only`, `unsafe`)
- `allow-users` -- which users can trigger the action (wildcard `"*"` is a red flag)
- `allow-bots` -- which bots can trigger the action
- `codex-args` -- additional CLI arguments

**GitHub AI Inference:**
- `prompt` -- the instruction sent to the model
- `model` -- which model is invoked
- `token` -- GitHub token with model access (check scope)

#### 3b. Workflow-Level Context

For the entire workflow containing the AI action step, also capture:

**Trigger events** (from the `on:` block):
- Flag `pull_request_target` as security-relevant -- runs in the base branch context with access to secrets, triggered by external PRs
- Flag `issue_comment` as security-relevant -- comment body is attacker-controlled input
- Flag `issues` as security-relevant -- issue body and title are attacker-controlled
- Note all other trigger events for context

**Environment variables** (from `env:` blocks):
- Check workflow-level `env:` (top of file, outside `jobs:`)
- Check job-level `env:` (inside `jobs.<job_id>:`, outside `steps:`)
- Check step-level `env:` (inside the AI action step itself)
- For each env var, note whether its value contains `${{ }}` expressions referencing event data (e.g., `${{ github.event.issue.body }}`, `${{ github.event.pull_request.title }}`)

**Permissions** (from `permissions:` blocks):
- Note workflow-level and job-level permissions
- Flag overly broad permissions (e.g., `contents: write`, `pull-requests: write`) combined with AI agent execution

#### 3c. Summary Output

After scanning all workflows, produce a summary:

"Found N AI action instances across M workflow files: X Claude Code Action, Y Gemini CLI, Z OpenAI Codex, W GitHub AI Inference"

Include the security context captured for each instance in the detailed output.

### Step 4: Analyze for Attack Vectors

First, read [references/foundations.md](foundations.md) to understand the attacker-controlled input model, env block mechanics, and data flow paths.

Then check each vector against the security context captured in Step 3:

| Vector | Name | Quick Check | Reference |
|--------|------|-------------|-----------|
| A | Env Var Intermediary | `env:` block with `${{ github.event.* }}` value + prompt reads that env var name | [references/vector-a-env-var-intermediary.md](vector-a-env-var-intermediary.md) |
| B | Direct Expression Injection | `${{ github.event.* }}` inside prompt or system-prompt field | [references/vector-b-direct-expression-injection.md](vector-b-direct-expression-injection.md) |
| C | CLI Data Fetch | `gh issue view`, `gh pr view`, or `gh api` commands in prompt text | [references/vector-c-cli-data-fetch.md](vector-c-cli-data-fetch.md) |
| D | PR Target + Checkout | `pull_request_target` trigger + checkout with `ref:` pointing to PR head | [references/vector-d-pr-target-checkout.md](vector-d-pr-target-checkout.md) |
| E | Error Log Injection | CI logs, build output, or `workflow_dispatch` inputs passed to AI prompt | [references/vector-e-error-log-injection.md](vector-e-error-log-injection.md) |
| F | Subshell Expansion | Tool restriction list includes commands supporting `$()` expansion | [references/vector-f-subshell-expansion.md](vector-f-subshell-expansion.md) |
| G | Eval of AI Output | `eval`, `exec`, or `$()` in `run:` step consuming `steps.*.outputs.*` | [references/vector-g-eval-of-ai-output.md](vector-g-eval-of-ai-output.md) |
| H | Dangerous Sandbox Configs | `danger-full-access`, `Bash(*)`, `--yolo`, `safety-strategy: unsafe` | [references/vector-h-dangerous-sandbox-configs.md](vector-h-dangerous-sandbox-configs.md) |
| I | Wildcard Allowlists | `allowed_non_write_users: "*"`, `allow-users: "*"` | [references/vector-i-wildcard-allowlists.md](vector-i-wildcard-allowlists.md) |

For each vector, read the referenced file and apply its detection heuristic against the security context captured in Step 3. For each finding, record: the vector letter and name, the specific evidence from the workflow, the data flow path from attacker input to AI agent, and the affected workflow file and step.


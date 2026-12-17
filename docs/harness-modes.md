# Using the harness: router, modes, presets, panel

The default model is **`subq-router/auto`**. For every user turn it asks SubQ
Snap how likely each allowed model is to succeed, ranks them by expected cash
cost per success (catalog prices, with price overrides), routes to the head,
stays on that model for follow-up requests (prompt cache), and fails over down
the ranking on rate limits, overloads, 5xx and network errors.

## Harness modes: which models may be used

| Command | Effect |
|---|---|
| `/harness-mode` (or `/mode`) | Picker (TUI and desktop shells); in print/JSON mode, prints the status |
| `/harness-mode auto` | Every configured model, cost-aware failover; also clears presets |
| `/harness-mode subq-only` | SubQ only (Savant for chat; Snap is skipped when only one model fits) |
| `/harness-mode providers subq,deepinfra` | Allow-list of providers |
| `/harness-mode pin anthropic/claude-opus-5-5` | Exactly one model, no failover |

Options:
- `--until YYYY-MM-DD` keeps a restricted mode through the end of that local day, then it lapses to the saved default, or `auto`.
- `--save` makes the mode your default in `settings.json`; without it, the change lasts for this session only.
- For headless runs, use the flag `--harness-mode subq-only`, `--harness-mode providers:a,b`, `--harness-mode pin:provider/model`, or a preset name.

A restricted mode is enforced everywhere spend can happen: routing (including
subagents and compaction), `Agent` calls whose model is pinned outside the
allow-list, and the advisor when its model is outside the allow-list.

Current setting on this machine: the roster lists SubQ at $0 input (introductory pricing - `src/router/roster.ts` is the current figure)
(`subqHarness.priceOverrides`), so SubQ models rank as free until then. No mode
is saved, so the mode is `auto` (check the live value with `/harness-mode status`).

## Presets: how the main conversation is routed

| Preset | Effect |
|---|---|
| `fast_direct` | Cheapest capable model first |
| `savant_anchor` | Keep the main thread on Savant (4M context) |
| `frontier_lead` | Frontier models lead; `/tier3` picks which goes first |
| `pure_subq_audit` | SubQ only plus the orchestrator lock (read-only) |
| `browser_qa` | Image-capable models only |
| `plan_readonly` | Orchestrator lock on: writes only to `_workspace/` |

Use `/harness-mode <preset> [--save]`. Subagents keep their own agent hints
(for example, `reviewer` asks for the frontier tier). A mode always wins over a
preset or a hint.

`/tier3 [kimi | glm | opus55 | fable52 | auto] [--save]` sets the frontier
escalation target. Amazon Ergo needs Bedrock credentials and is not configured.

## Other commands

- `/harness-status`: spend by source (root, subagents and advisor, Snap), cap, turns, mode.
- `/budget [<usd> | off] [--save]`: the session spend cap (the shipped config sets $50; without one the code default is $5).
- `/router [status | stats | fail [note] | floor <0-1>]`: the last ranking, cooldowns, the decision-log summary, a manual capability-failure signal, and the success floor.
- `/router-ui [start | stop | status]`: a local panel at `http://127.0.0.1:<port>/?token=…`. It shows the mode and preset switches, live routing decisions, spend, cooldowns, guard blocks and worktrees. It stops on `/router-ui stop` or when the session ends.
- `/orchestrator [on | off]`: the write-lock for the main session (a bare `/orchestrator` toggles it). Subagents are not locked by this, but an agent whose definition declares `permissions: read-only` (the shipped `reviewer`) is write-locked by the harness itself: every write is refused - its write/edit tools whatever the path, and any bash command the guard sees writing (only `/dev/null` is exempt).
- `/plan [on | off]`: turns on the `plan_readonly` preset (plan, no edits: orchestrator lock on, writes only to `_workspace/`) or returns to `auto` with `/plan off`.
- `/init [dir] [--force]`: drafts an `AGENTS.md` for a directory from what is actually there (top-level dirs with file counts, detected gate commands from `package.json` scripts and `.pi/settings.json`, existing docs). It never overwrites unless `--force`.
- `/context`: how much of the answering model's context window the last routed request used (percentage, tokens left, and any observed overflow limit), with a warning from 80% so you know when to compact. It shows the provider's billed prompt size once a response has been billed, and the router's estimate before that (they can differ on the first turn).

The HUD widget (`subq-hud`) shows mode, model, context (with its percentage of
the window once a model has answered), routing source,
cooldowns, failures and spend in three plain-text lines. It updates only when
something changes. Turn it off with `"subqHarness": { "hud": false }`.

## Workflows: autonomous-feature

The package ships one SubagentWorkflow script, `autonomous-feature`
(`workflows/autonomous-feature.js`). It scouts, plans, implements and reviews a
feature with the routed roster:

| Phase | Agent | What it does |
|---|---|---|
| Scout | `savant-scout` | maps the impacted files, types and tests |
| Plan | `savant-architect` | writes non-overlapping task specs into `_workspace/tasks/` |
| Implement | `coder`, or `coder-escalate` for high complexity | runs each spec, gated by the verify command, escalating on failure |
| Verify | `reviewer` | reviews each completed task's diff |

Run it through the `SubagentWorkflow` tool by **path**: the script ships with
the package instead of living in `.pi/workflows/`, so it is not found by name.

```json
{ "scriptPath": "<harness package>/workflows/autonomous-feature.js",
  "args": { "task": "Add a --json flag to the report command", "verifyCommand": "npm test", "maxAttempts": 2 } }
```

- `task` (required): the feature request.
- `verifyCommand` (optional): a shell command run after every worker; a non-zero
  exit retries the task as `coder-escalate` with the failure output.
- `maxAttempts` (optional, 1-3, default 2): tries per subtask.

Workers run sequentially on purpose (parallel coders would edit the same tree).
The script returns `{ scoutSummary, completedTasks, failedTasks, results, reviews }`.

## Flags, environment and settings

One precedence everywhere: **CLI flag > environment > trusted project
`.pi/settings.json` > global `settings.json` > default**.

| What | CLI flag | Environment | Settings (`subqHarness`) | Default |
|---|---|---|---|---|
| Spend cap (USD) | `--budget-usd <n\|off>` | `PI_BUDGET_USD` | `budgetUsd` | $5 (shipped config: $50) |
| Turn limit | `--max-session-turns <n>` | `PI_MAX_TURNS` | `maxSessionTurns` | unlimited |
| Orchestrator write-lock | `--orchestrator-lock` | `PI_ORCHESTRATOR_LOCK` | `orchestratorLock` | off |
| Harness mode | `--harness-mode <spec>` | - | `mode` (via `/harness-mode --save`) | auto |
| Risk-confirm timeout | - | `SUBQ_CONFIRM_TIMEOUT_MS` | `confirmTimeoutMs` | 10 min |
| Context mask (which old tool results are cleared) | - | `PI_SUBQ_CONTEXT_MASK` | `contextMask` | `legacy` |
| Stall watchdog: cut a SubQ stream with no data for this long (global settings only; `stallHosts` adds hosts; see troubleshooting) | - | `PI_SUBQ_STALL_TIMEOUT` | `stallTimeoutSec` | 90 s |
| Tool diet (tools left out of every request) | - | `PI_SUBQ_TOOL_DIET` | `toolDiet` | off |

`0` (or `off`) means uncapped/unlimited. A flag that was not passed reads as
unset, so an explicit value equal to an old default still wins. The confirm
timeout is the exception: it must be a positive number of milliseconds, because
`0` would mean "wait forever" and in RPC mode an unanswered risk confirmation
always fails closed (declined) instead of hanging the agent. The dialog shows a
countdown and closes itself at the timeout; the risky command is then declined
(verified live: a 5 s timeout declined a recursive delete and the directory
survived).

Other keys in the same `subqHarness` block: `hud` (`false` hides the HUD),
`warm` (`false` disables Savant cache warming), `pruneToolResults` (`false`
disables context editing, whatever `contextMask` says), `contextMask` (which
old tool results context editing clears, and when; see below),
`sandbox` (`"bwrap"` runs bash tool calls under
bubblewrap when it is installed: the working directory and /tmp writable,
everything else read-only, network kept unless `sandboxNetwork` is `"off"` (then
`--unshare-net`: verified live - a fetch fails with ENOTFOUND while the working
tree stays writable); `"on"`/`"auto"` (or any other
non-empty value) enables whatever is available, which is bubblewrap today -
`srt`, if it is installed, is reported as not supported yet; default off,
`SUBQ_SANDBOX` overrides) and `sandboxWritable` (extra writable paths; `SUBQ_SANDBOX_WRITABLE`
is a comma-separated override), `preset`, `tier3`,
`priceOverrides` (`[{provider, model?, until?, factor}]`), `verify`
(commands the `verify` tool runs; read only from a trusted project), `verifyParallel`
(how many of those run at once; default 1, max 16), and
`hooks` (`{ "preToolUse": ["cmd"], "postToolUse": ["cmd"], "preCompact": ["cmd"], "postCompact": ["cmd"] }`: shell commands run
around every tool call. Each gets the event as JSON on stdin plus
`PI_HOOK_EVENT`/`PI_HOOK_TOOL`, runs for at most 10 s in the working directory,
and a pre hook that exits 2 blocks the call (its stderr is the reason), any
other non-zero exit is reported without blocking, and a timeout blocks. The
compaction hooks run before and after Pi compacts the session (side effects
only - failures are reported, never blocking); a post hook can only report. Subagent activations load the same hooks, so a blocking pre hook applies to their
tool calls too (verified live: a delegated scout's bash call was refused).
Project hooks load only from a
trusted project; they run with your own privileges, so treat them like any other
setting you would put in a shell profile).

Context editing (on by default) runs before every model call and, with the
default `legacy` context mask (below), replaces OLD tool results with a one-line
stub once more than ten results are in the
transcript, a result is over ~4,000 characters, and the total saving is at
least ~20,000 characters (editing an old message invalidates the prompt cache
after it, so a small prune costs more than it saves). The ten most recent tool
results, error results and every user/assistant message are never touched; a
cleared result says which tool it came from, so the agent can re-run it. A
single result over 200,000 characters (~50K tokens) is also cut to its first
60,000 and last 60,000 characters with an explicit marker saying how much was
elided, so one huge command output cannot fill the window. The full text is kept
in `~/.pi/agent/state/tool-results/` (the newest 200 files) and the marker names
the file, so the agent can read or grep the rest instead of re-running a command
that may not be safe to repeat. There is one file per result
(`<time>-<tool>-<call id>-<hash of the text>.log`), reused on every later call:
the hook re-edits the unedited transcript before each call, and writing a new
file each time changed the marker - so the provider's cached prompt missed from
that message on, on every call - while duplicates piled up.

Which old results are cleared, and when, is the context mask:
`subqHarness.contextMask`, overridden by `PI_SUBQ_CONTEXT_MASK` (an empty value
counts as unset), which is what an A/B run varies. The default stays `legacy`
until an A/B approves a change.

| Value | Never cleared: newest | Cleared: results over | Only once the saving is | Frontier step |
|---|---|---|---|---|
| `"legacy"` (default) | 10 results | 4,000 chars | 20,000 chars | 1 |
| `"v2"` | 10 results | 600 chars | any (0) | 20 |
| `"off"` (also `0`, `false`, `"none"`) | context editing off, exactly like `pruneToolResults: false` (the 200,000-char cap included) | | | |

A custom policy is an object, `{ "keepRecent": 10, "minChars": 600,
"minTotalChars": 0, "step": 20 }`, or in the environment
`keep=10,min=600,total=0,step=20` (any subset; `;` separates too). A missing or
invalid field keeps its legacy value, and integers are clamped to keep 0-1000,
min 0-1,000,000, total 0-10,000,000 and step 1-1000. A value the harness does
not understand runs legacy and says so in a warning at session start.
`pruneToolResults: false` turns everything off whatever the mask says.

The step is hysteresis for the prompt cache. With R tool results in the
transcript, only the first `floor((R - keep) / step) * step` of them may be
cleared, so the cleared set - and with it the prefix the provider cached -
changes once every `step` new results instead of on every one. Step 1 is the
legacy behaviour exactly. Errors and already-cleared results are never cleared,
and neither is a result its stub would not shrink.

Why `v2`: a read-only trace analysis of 11 fleet boxes (24 h, 20,076 model calls
in fresh sessions) found that results under 4,000 characters are never cleared
yet are ~50% of all tool-result text. A typical session had 385 results: 218
under 500 chars (36K chars in total), 80 of 1-4K chars (170K) and 29 of 4-16K
chars (204K). Replayed against those calls, "keep 10, clear results over 600
chars, in batches of 20 results" cut the average context per call by 18%
(an estimated 305K to 250K tokens), cache-miss tokens by 14% and list-price
cost by 18%, while clearing on every new result instead (no batching) raised
cache misses by 66%: the batching is what makes it pay. The research agrees:
JetBrains' "The Complexity Trap" (arXiv 2508.21433) kept the last 10
observations and replaced older ones with placeholders, at about half the cost
with a solve rate within a few points, and Anthropic's `clear_tool_uses` context
edit has a `clear_at_least` floor because every edit invalidates the prompt
cache from that point. These are simulated numbers, so `v2` needs an A/B first:

```bash
node bin/pi-eval.mjs run <suite> --env PI_SUBQ_CONTEXT_MASK=v2 ...    # one arm per run
node bin/pi-eval.mjs run <suite> --variant v2=PI_SUBQ_CONTEXT_MASK=v2 ...   # both arms in one run
node bin/pi-eval.mjs compare <runDir> --a <model> --b <model>+v2
```

A `--variant` splits its value on commas, so a custom policy there uses `;`
(quoted for the shell): `--variant 's10=PI_SUBQ_CONTEXT_MASK=step=10;min=600'`.

With `PI_SUBQ_NOTES=1` the notes in `.pi/notes/{todo,decisions,findings}.md`
(capped, 2K per file and 6K in total) are re-injected into the next request
after a compaction, because the summary may have dropped them.

`compaction` (opt-in, default `"pi"`): `"recall"` has the harness write the
compaction summary instead of Pi; `PI_SUBQ_COMPACTION=recall` (or `=pi`)
overrides the setting, which is how an A/B varies it. Why: Pi's summarizer sees
every tool result cut to its first 2,000 characters, so a fact deeper in a file
read never reaches the summary. The `compact` eval family (read a corpus,
compaction forced, then answer the LATEST rotation code of a vault whose older
codes are also in the corpus) passes 7/20 on Savant, the one family the
long-context suite does not saturate (`docs/research/2026-12-15/round3.md`).
The recall summarizer gets user messages verbatim (up to 8,000 characters
each), assistant text (4,000), tool calls with their arguments (1,000), no
thinking, and every tool result up to 32,000 characters (head and tail, with a
marker for the elided middle). When the span does not fit min(1.2M tokens, 40%
of the summarizer's window) at 3.5 characters a token, the per-result cap
shrinks until it does, never below Pi's 2,000; `PI_SUBQ_COMPACTION_RESULT_CHARS`
changes the 32,000 for an A/B (a `read` result can be 50 KB and a `read_many`
one ~100,000 characters, so 32,000 still elides the middle of those). It asks
for Pi's sections plus a Facts register: every concrete value later work may
need, one line per key, keeping only the LATEST value (an explicit correction,
else the newest date or version in the record, else the last one seen) with its
date and source. A previous summary is updated with the new span rather than
summarized again, and the summary ends, with no model involved, with the user's
own requests (the last 8 that have left the context, 2,000 characters each) and
Pi's read/modified file lists. The session's model summarizes; on the virtual
router model it is `subq/subq-savant-1.4`, if the harness mode allows it (in a
mode without SubQ, Pi's routed summary runs). The usage is in Pi's session totals
and in the harness ledger (nested spend, price overrides applied). No model
with credentials, an error, an abort, a summary cut at the output limit or an
empty one falls back to Pi's own compaction, with a guard event and a warning
in the root session (an RPC receipt records it, so an A/B can count fallbacks).
The design follows the compaction research: a structured summary with a
verbatim recent tail beats full rewrites (+6.7-8.7 points); requirements
stated only in early user messages survive compaction 22-32% of the time,
against 82-87% without it; merging the evicted span into the sectioned summary
beats regenerating it (3.70 vs 3.44 on Factory's probe eval). It is not
measured yet; the A/B is

```bash
node bin/pi-eval.mjs run evals/suites/longctx-r2.json --filter compact --trials 10 --run-id compact-pi
node bin/pi-eval.mjs run evals/suites/longctx-r2.json --filter compact --trials 10 --env PI_SUBQ_COMPACTION=recall --run-id compact-recall
node scripts/ab-discordance.mjs evals/runs/compact-pi evals/runs/compact-recall
```

`efficiencyPrompt` (opt-in) adds an OUTPUT EFFICIENCY section telling the model
to batch independent calls, read whole modules, never re-read context and end
turns with code and tests; it is restated at the tail after a compaction. Two
A/Bs disagree (one showed -32% cost with equal success, a later 44-trial arm
showed 40/44 vs 43/44 and +26% cost), so it is NOT on by default.

Router environment knobs: `SUBQ_ROUTER_FLOOR` (success floor, default 0.6),
`SUBQ_ROUTER_OVERHEAD_TOKENS` (fixed prompt overhead, default 16000),
`SUBQ_ROUTER_LOG` (decision log path) and `SUBQ_ROUTER_SNAP_ENDPOINT`
(override the Snap endpoint).

### Tools that are on by default

- `read_many`: one call reads several files, directories or globs, returns
  numbered contents under a token cap, and lists what it skipped and why. On by
  default after a 3-trial A/B on longctx-r2 (same or better success, -32%
  cost); `PI_SUBQ_READ_MANY=0` disables it.

### Opt-in tools

- `PI_SUBQ_DELEGATE=1` with `PI_SUBQ_DELEGATE_WORKER=<path to bin/pi-rpc-worker.mjs>`
  registers `delegate`: a strict brief (goal, context, acceptance commands,
  timeout) goes to a fresh short-context worker in its own worktree. Its diff is
  applied in your tree and every acceptance command is run before you see the
  result; anything that does not apply or pass is reverted.
- `PI_SUBQ_RECALL=1` registers `recall`: bounded literal or regex search over the
  spilled full text of old tool results that context editing cleared.
- `PI_SUBQ_TEST_IMPACT=1` (with `subqHarness.testCommand`) runs only the tests
  that import a file after you edit it, and appends their tail to the result.
- `PI_SUBQ_PLAN_MONITOR=1` watches `.pi/notes/todo.md` and, when it has not
  changed for several turns, appends a one-line reminder at the tail of the next
  request (it never blocks).
- `PI_SUBQ_LEDGER=1` keeps an execution ledger (files read/changed with hashes,
  failed commands) and re-injects it after a compaction;
  `PI_SUBQ_SUPERSEDE=1` additionally stubs read results that a later edit made
  stale.

### Syntax check on edit (opt-in)

`subqHarness.syntaxCheck`, or `PI_SUBQ_SYNTAX_CHECK` (the env wins, so an A/B
can vary it): `"off"` (default), `"warn"` or `"reject"`. After every successful
`write` or `edit` the file is parsed by a fast per-file checker - no project
build. TypeScript (`.ts`, `.mts`, `.cts`) goes through Node's own parser
(`stripTypeScriptTypes`, in a worker thread), CommonJS (`.cjs`, and `.js` that
is not a module) through V8, ES modules (`.mjs`, `.js` with `import`/`export`)
through the TypeScript parser, `.json` through `JSON.parse`, `.py` through
`python3 -I -S` (else `python`; `ast.parse`, 5 s) and `.sh`/`.bash` through
`bash -O extglob -n` (5 s). Skipped: JSX (`.jsx`, `.tsx`, and a failing `.js`
that has tags), Flow files, JSON that takes comments by convention (`tsconfig`,
`jsconfig`, `.vscode/`), files over 2 MB, a missing interpreter, other languages.

- `warn` appends `SYNTAX CHECK: <path>:<line>:<col> <message>` and the lines
  around it to the tool result; the edit stays.
- `reject` also UNDOES an edit that broke a file which parsed before: the exact
  old bytes go back (line endings and BOM included) and the result becomes an
  error, `EDIT REVERTED (syntax check): ...` with the numbered lines and "Fix the
  edit and retry". Only an error the edit introduced is rejected: a new file, a
  file that already failed the check, or a file that another write/edit in the
  same batch was changing gets the note instead. A reverted edit never reaches
  the execution ledger, the import check or test impact.
- In both modes a `write` that shrinks an existing file below 70% and leaves a
  placeholder (`// ... existing code ...`, `# rest of the file unchanged`) gets a
  `LAZY WRITE?` warning; it never rejects.

Why: in SWE-agent's ACI ablation (arXiv 2405.15793) an edit tool whose lint
gate rejected syntax-breaking edits solved 18.0% vs 15.0% without it, and once
an edit failed, later edits succeeded far less often. It stays opt-in until an
A/B here says otherwise - the usual two arms and a compare:

```bash
node bin/pi-eval.mjs run <suite> --models subq/subq-savant-1.4 --trials 4 --env PI_SUBQ_SYNTAX_CHECK=off --run-id ab-syntax-off --max-cost-usd 10
node bin/pi-eval.mjs run <suite> --models subq/subq-savant-1.4 --trials 4 --env PI_SUBQ_SYNTAX_CHECK=reject --run-id ab-syntax-reject --max-cost-usd 10
node bin/pi-eval.mjs compare evals/runs/ab-syntax-off evals/runs/ab-syntax-reject
```

### Tool diet (opt-in)

Every request declares every active tool, schema and all. On one fleet box the
system message was 200,118 chars (about 57K tokens) before any work, and
161,884 of them were 99 tool declarations: computer-use/browser MCP tools
102,606 (`mcp_computer_click` alone 4,903, `mcp_computer_page` 4,318),
`SubagentWorkflow` 25,065, `Agent` 10,397, `ask_user_question` 4,809, the
harness's own tools 4,650 and Pi's built-ins 2,964. A 24 h profile of 11 boxes
(20,446 model calls) saw the computer-use tools called on only one or two boxes
and `SubagentWorkflow` essentially never, yet every call on every box carried
their schemas: with fresh sessions at ~150K tokens of context per call, ~40K
tokens of unused schemas are about a quarter of each call. Tool-schema
filtering was the one unambiguously positive lever in a 2026 gateway study
(21-57K tokens saved per turn, arXiv 2609.22114).

`subqHarness.toolDiet`, or `PI_SUBQ_TOOL_DIET` (the env wins, so an A/B can
vary it; an empty value counts as unset), takes the matching tools out of the
declared set:

| Value | Effect |
|---|---|
| absent, `"off"` (also `0`, `false`, `"none"`) | no diet (the default) |
| `{ "drop": [...], "keep": [...] }` | drop the active tools a `drop` pattern matches, unless a `keep` pattern matches too |
| `"mcp_computer_*;SubagentWorkflow"` (the env form) | a drop list separated by `;` or `,`; `!name` keeps |

A pattern is a tool name in which `*` matches any run of characters, the rule
of Pi's own `--tools` (case-sensitive; nothing else is special). Pi's core
tools (`read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`) and the
harness's own tools are never dropped, whatever the patterns say. A value the
harness does not understand is named in a warning at session start. For a
coding box, in the global settings or a trusted project's:

```json
{ "subqHarness": { "toolDiet": { "drop": ["mcp_computer_*", "SubagentWorkflow"], "keep": ["mcp_computer_page"] } } }
```

`keep` lists what the box still uses from a dropped family (leave it out when
nothing).

The diet runs at session start, once every extension has registered its
tools, and again before every prompt for tools registered since (an MCP server
that connected late). It only ever deactivates tools that are active - a
deferred or lazy tool is left as it is - keeps Pi's order, and calls nothing
when nothing new matches, so every request of a session declares the same set
and the cached prompt prefix holds. A tool that registers in the middle of a
run is declared for the rest of that run and dropped at the next prompt.

Once the diet has dropped something the harness registers `enable_tools`,
whose description names the dropped tools compactly
(`mcp_computer_{click,page,...}`). The model calls it with names or patterns
(`["mcp_computer_*"]`): the matching dropped tools come back for the rest of
the session, a resume included (the patterns are kept in the session), and
the result lists the active tools. Each call that activates something changes
the declared set once, which is a one-time prompt-cache miss - small next to
carrying the schemas on every call, and the reason the description asks for
everything a task needs in one call.

The HUD and the panel get a guard line for the main session at session start
and on every change, such as `tool diet: 41 of 99 tools inactive (~120K
chars)`, and with a UI the same line comes once as a notification (in RPC mode
it lands in the receipt). Subagents get the same diet without the line, which
would crowd the guard list. Turning the diet off takes effect in new sessions:
a resumed session keeps any tool its transcript recorded as removed.

It stays opt-in until an A/B says otherwise. Both arms in one run, with `;`
because a `--variant` value splits on commas:

```bash
node bin/pi-eval.mjs run <suite> --variants-only --variant "base=-ne,-e,<checkout>/packages/subq-harness" --variant "diet=-ne,-e,<checkout>/packages/subq-harness,PI_SUBQ_TOOL_DIET=mcp_computer_*;SubagentWorkflow"
node bin/pi-eval.mjs compare <runDir> --a <model>+base --b <model>+diet
```

`-ne` drops every other extension, so the tools the diet drops must be loaded
in both arms or the arms are identical: add the extensions that register them
to each `--variant` (for example `-e,npm:@tintinweb/pi-subagents@0.26.3` for
`SubagentWorkflow` and `Agent`), or leave `-ne` out so both arms run the box's
own packages. Compare cost and pass rate, and count the `enable_tools` calls in
the diet arm: each is a task that needed a dropped tool.

## Tuning

- Roster, descriptions and priors: `~/.pi/agent/subq-harness/roster.json`
  (array of `{key, provider, modelId, description, prior, tier}`); defaults are
  in `src/router/roster.ts`.
- Decision log: `~/.pi/agent/state/subq-router.jsonl`. It rotates at 10 MB and keeps one backup (`subq-router.jsonl.1`), so it cannot grow without bound.
- Success floor: `SUBQ_ROUTER_FLOOR` or `/router floor`.

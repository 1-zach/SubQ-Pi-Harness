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
disables context editing), `sandbox` (`"bwrap"` runs bash tool calls under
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

Context editing (on by default) runs before every model call and replaces OLD
tool results with a one-line stub once more than ten results are in the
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
that may not be safe to repeat.

With `PI_SUBQ_NOTES=1` the notes in `.pi/notes/{todo,decisions,findings}.md`
(capped, 2K per file and 6K in total) are re-injected into the next request
after a compaction, because the summary may have dropped them.

`efficiencyPrompt` is on by default: an OUTPUT EFFICIENCY section tells the model
to batch independent calls, read whole modules, never re-read context and end
turns with code and tests (set it to `false`, `"0"` or `"off"`, or
`PI_SUBQ_EFFICIENCY_PROMPT=0`, to turn it off; a string replaces the rules). It
is restated at the tail after a compaction. Measured on longctx-r2: -32% cost
per task with the same success; neutral on the edit smoke suite.

Router environment knobs: `SUBQ_ROUTER_FLOOR` (success floor, default 0.6),
`SUBQ_ROUTER_OVERHEAD_TOKENS` (fixed prompt overhead, default 16000),
`SUBQ_ROUTER_LOG` (decision log path) and `SUBQ_ROUTER_SNAP_ENDPOINT`
(override the Snap endpoint).

### Opt-in tools

- `PI_SUBQ_DELEGATE=1` with `PI_SUBQ_DELEGATE_WORKER=<path to bin/pi-rpc-worker.mjs>`
  registers `delegate`: a strict brief (goal, context, acceptance commands,
  timeout) goes to a fresh short-context worker in its own worktree. Its diff is
  applied in your tree and every acceptance command is run before you see the
  result; anything that does not apply or pass is reverted.
- `PI_SUBQ_RECALL=1` registers `recall`: bounded literal or regex search over the
  spilled full text of old tool results that context editing cleared.
- `PI_SUBQ_LEDGER=1` keeps an execution ledger (files read/changed with hashes,
  failed commands) and re-injects it after a compaction;
  `PI_SUBQ_SUPERSEDE=1` additionally stubs read results that a later edit made
  stale.

## Tuning

- Roster, descriptions and priors: `~/.pi/agent/subq-harness/roster.json`
  (array of `{key, provider, modelId, description, prior, tier}`); defaults are
  in `src/router/roster.ts`.
- Decision log: `~/.pi/agent/state/subq-router.jsonl`. It rotates at 10 MB and keeps one backup (`subq-router.jsonl.1`), so it cannot grow without bound.
- Success floor: `SUBQ_ROUTER_FLOOR` or `/router floor`.

---
name: pi-subq-reference
description: Compact reference for the SubQ harness itself (router, modes, presets, agents, budget, guards, evals, fleet loop). Use when working on or inside pi-subq-harness, or when asked how routing, modes or evals behave.
---

# SubQ harness reference

A distilled map of this repository's own docs, so you do not have to re-read
them. It is a summary: when a detail matters (a default, a flag, a file path),
confirm it in the source named in each section before relying on it.

Sources: `README.md`, `docs/harness-modes.md`, `evals/README.md`,
`packages/subq-harness/src/router/*.ts`, `packages/subq-harness/agents/*.md`,
`bin/fleet-loop.mjs`.

## Layout

| Path | What |
|---|---|
| `packages/subq-harness/src/index.ts` | composition root: process roles, ledger, guards, hooks |
| `packages/subq-harness/src/router/` | virtual model, Snap scoring, cost ranking, failover, modes, presets, hints, price overrides |
| `packages/subq-harness/src/tools/` | `snap_route_task`, `snap_curate_files`, `snap_verify_gate`, `verify`, `delegate_distilled_brief` |
| `packages/subq-harness/agents/`, `workflows/` | routed agent roster; `autonomous-feature` workflow |
| `packages/subq-harness/skills/` | skills this package ships (see `VENDORED.md`) |
| `config/` | templates the installer merges into `~/.pi/agent` (AGENTS.md, settings, mcp.json) |
| `install/` | `setup.mjs` (guided: asks for keys and settings, saves keys in `auth.json`), `install.ps1`, `install.sh`, `merge-config.mjs` (never touches `auth.json`) |
| `bin/` | `pi-rpc-worker.mjs` (headless, worktree-isolated), `fleet-loop.mjs`, `pi-eval.mjs` |
| `evals/` | eval library, suites, fixtures, baselines |

## Router (`subq-router/auto`, the default model)

- Per user turn, SubQ Snap scores every roster model's success probability
  (`src/router/roster.ts`; order is fixed because Snap scores are slightly
  order-sensitive; `prior` is used when Snap is down).
- `rank.ts` drops models that are not in the catalog, lack credentials, cannot
  fit the context (needs `1.1 x context + min(maxTokens, 32K)`), lack image
  input when needed, are cooling down, or cost more than the remaining budget.
- Chain order: models at or above the success floor (default 0.6,
  `SUBQ_ROUTER_FLOOR`, `/router floor`) by cheapest `attemptUsd / p`; then the
  rest by highest `p`. The model that answered last is priced warm (cache read),
  so the router tends to stay put for follow-ups.
- `failover.ts`: rate limit / overload / network fail over down the chain with
  cooldowns (30-60 s, doubling, max 2 h; network cools the whole provider).
  Quota, auth and bad-request end the turn and get long cooldowns. Cooldowns
  are shared by every Pi process on the machine
  (`~/.pi/agent/state/router-health.json`) and survive a restart; if every
  model is cooling down the soonest one is tried anyway. An overflow teaches
  the router that model's real context limit for the rest of the session.
- Agent hints: an agent body may carry
  `<subq-route tier="frontier" floor="0.85" prefer="opus55" minContext="2000000" maxUsdPerAttempt="0.5"/>`.
  Only the system prompt is parsed, so user text cannot inject a hint. Hints
  narrow choices inside the mode; a mode always wins.
- Roster keys: `savant` (SubQ Savant 1.4, 4M context), `haiku55`, `sonnet55`,
  `opus55`, `fable52`, `dsflash`, `dsflash-direct`, `kimi`, `glm`, `mimo`.
  Override with `~/.pi/agent/subq-harness/roster.json`.

## Modes, presets, commands

| Command | Effect |
|---|---|
| `/harness-mode auto` | every configured model, cost-aware failover |
| `/harness-mode subq-only` | SubQ only |
| `/harness-mode providers a,b` | provider allow-list |
| `/harness-mode pin provider/model` | one model, no failover |
| `--until YYYY-MM-DD`, `--save` | expire / persist the mode |

A restricted mode applies everywhere spend can happen: routing, subagents,
compaction, pinned `Agent` calls and the advisor. Headless:
`--harness-mode subq-only | providers:a,b | pin:p/m | <preset>`.

Presets: `fast_direct`, `savant_anchor` (main thread on Savant),
`frontier_lead` (`/tier3` picks the lead), `pure_subq_audit` (SubQ + read-only
lock), `browser_qa` (image models), `plan_readonly` (writes only to `_workspace/`).

Other: `/harness-status` (spend by source), `/budget <usd>|off`,
`/router status|fail|floor`, `/router-ui` (local panel), `/context` (window
usage of the last request: billed size, percent, warning from 80%),
`/orchestrator on|off` (write-lock on the main session; a subagent that declares
`permissions: read-only` is locked too - it refuses every write, `workspace-only` keeps writes inside `_workspace/`, and an `ask:` list sends the named tools through the confirmation).

Precedence everywhere: CLI flag > environment > trusted project
`.pi/settings.json` > global `settings.json` > default. Budget default $5
(shipped config $50, `PI_BUDGET_USD`, `--budget-usd`); `0`/`off` means uncapped.

## Agents and subagents

Spawn with the `Agent` tool (`@tintinweb/pi-subagents`); multi-step flows with
`SubagentWorkflow`.

| Agent | Use |
|---|---|
| `savant-scout` | read-only deep-context scouting and log forensics (prefers Savant) |
| `savant-architect` | whole-repo plan into non-overlapping specs in `_workspace/tasks/` |
| `coder` | implements a well-specified change (cheapest capable model) |
| `coder-escalate` | subtle, concurrency, security or previously failed tasks (frontier) |
| `reviewer` | independent read-only diff review (frontier, floor 0.85) |
| `test-runner` | runs verification commands, reports pass/fail evidence |

`autonomous-feature` workflow: scout -> plan -> implement (sequential, retried
as `coder-escalate` on `verifyCommand` failure, `maxAttempts` 1-3) -> review.

## Guards

The risk gate asks for confirmation on risky commands (headless runs block).
Operators may relax single rules via global `subqHarness.riskAllow` or
`SUBQ_RISK_ALLOW` (labels in `src/risk.ts`); `force push` can never be allowed
and catastrophic commands are always blocked. Never try to route around a gate.
The wait is bounded by `subqHarness.confirmTimeoutMs` (or
`SUBQ_CONFIRM_TIMEOUT_MS`; default 10 min) and fails closed.

Context editing (on by default; `subqHarness.pruneToolResults: false` disables
it) runs before each model call: old tool results are cleared once the total
saving is worth the prompt-cache miss, and one oversized result is cut to its
head and tail with the full text spilled to `<agent dir>/state/tool-results/`.
MCP servers cost prompt tokens on every request; `"exposure": "deferred"` in
`mcp.json` keeps their tools reachable through `tool_search` without declaring
them.

## Evals (`bin/pi-eval.mjs`, `evals/README.md`)

- `models`, `selftest <suite>` (oracle passes, no-op fails), `run <suite>
  --trials 3 [--gate] [--fail-fast] [--two-try] [--seed n] [--env K=V]`,
  `baseline <run-dir>`, `--filter tag:ctx-1M`, `sql "<query>"` (needs the
  DuckDB CLI). `--two-try` retries a failed trial once with the failure as
  feedback; `--env` toggles a harness setting for one run; a case may set
  `minPasses` (a flaky must-pass threshold) and `reduce` (collapse its trials).
- Graders: `exact`, `contains`, `regex`, `numeric`, `set` (recall/extra/F1),
  `similarity`, `json`, `jsonschema`, `command`, `files` (changed paths,
  existence, content), `trajectory`, `judge`, `all`/`any`. A case can cap cost
  or duration (`maxCostUsd`, `maxDurationMs`).
- Long-context families: `needle`, `multihop`, `latest`, `count`, `set`,
  `abstain`, `ordinal`, `graph`, `which`, `state`; delivery `inline`, `repo` or
  `command`. `--seed` reruns the same matrix on a holdout seed.
- Every coding case needs a `solution` so selftest proves the grader.
- `error` (429, outage, crash) is retried and never counts against a model;
  `skipped` means no credentials.
- The gate fails on a regressed must-pass case, a significant pass-rate drop
  (paired sign test p < 0.05), or a shorter effective context length (largest
  size where every bucket up to it scores >= 80%).
- SubQ pacing default: one trial in flight, 60 s between starts, 2.5M tokens
  per minute; the fleet shares this quota.

## Fleet loop (`bin/fleet-loop.mjs`)

One `.txt` per task in the queue. A task completes only with a receipt
`<receipts>/<task-key>.md` containing `STATUS: DONE` or `STATUS: BLOCKED`. DONE
needs evidence lines (`EXIT:`, `TESTS:`, `ARTIFACT:`, `SHA256:`) and the loop
checks them. No valid receipt: requeued once, then moved to `failed/`.
`99-continue-*` tasks are continuation turns and need no receipt. The default
agent command is `pi -p` (it reads the task from stdin); a wedged agent is
killed by the idle watchdog and escalated after `--max-restarts`.

## Tests

```bash
cd packages/subq-harness && node --test test/*.test.ts
node --test install/test/*.test.mjs bin/test/*.test.mjs pots/test/*.test.mjs scripts/test/*.test.mjs evals/test/*.test.mjs
node bin/pi-eval.mjs selftest evals/suites/smoke.json
node scripts/scan-secrets.mjs --history
```

## Sandbox (two layers, both opt-in)
- Per command, this harness: `subqHarness.sandbox: "bwrap"` wraps bash, the
  file tools and verify in bubblewrap - `/` read-only, the workspace and the
  temp dir writable, network optional. `SUBQ_SANDBOX=bwrap` overrides the
  setting; `sandboxWritable` adds writable paths.
- Whole process, the fleet worker: `pi-rpc-worker --sandbox srt` runs pi
  itself under Anthropic's sandbox-runtime with a generated settings file
  (network allowlist, worktree-only writes, `~/.ssh`/`~/.aws`/`~/.gnupg`
  unreadable). `srt` must be installed; a missing binary is a usage error.

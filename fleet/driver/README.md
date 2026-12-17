# Persistent-session fleet driver (loop.sh)

`bin/fleet-loop.mjs` starts a fresh `pi -p` per task. Long-running boxes instead keep one
`pi --mode rpc --continue` session and feed it turns; this driver supervises that setup.

Layout on a box (`~/.agent/`): `queue/*.txt` tasks (sorted; `99-continue-N` is generated from
`continue.template` when the queue is empty), `receipts/`, `done/`, `failed/`, `in.jsonl` (prompts,
written by `send.mjs`), `out.jsonl` (the agent's RPC events), `agent.sh` (starts pi in tmux `agent`),
`pace` (seconds between turns), `STOP` (stops the loop), `fresh-ctx-k` and `adaptive-pace` (switches, below).

What it does per turn: waits for the agent to go quiet, sends the task, waits for `agent_settled`,
summarises the turn with `turn-stats.mjs` (ok/err calls, tools, compaction, degenerate text-calls,
`ctxk` = context of the last call), then retires, re-queues once, or fails the task by its receipt.
A wedged turn (no output for 15 min after 60 min) restarts the agent. Rate-limit-only turns back off.

## Context rotation (2026-12-16)
If `~/.agent/fresh-ctx-k` holds N, a normal turn whose last call read >= N K tokens ends the
session: pi restarts without `--continue` and a reorient task (`reorient.template`) is queued.
At most once per `LOOP_FRESH_GAP` seconds (3600). No file = off. Measured effect and the reasoning
are in `docs/research/2026-12-16/context-rotation.md`; the fleet runs N=250.

## Adaptive pace (2026-12-16, opt-in)
On when the driver runs with `LOOP_ADAPTIVE_PACE=1` or `~/.agent/adaptive-pace` exists. The file is read every
turn, like `fresh-ctx-k`, so `touch` / `rm` switches a running driver from its next turn. Off (the default) is the
fixed pace above, unchanged. When on:
- a normal turn with no errors and at least 2 tool calls naps `LOOP_MIN_PACE` s (10; never more than `pace`);
- a turn with errors, an idle turn (fewer than 2 tool calls: an idle box answering continuation prompts), an
  abnormal turn (wedged, compaction-cut, degenerate), or any turn while one of the last 3 turns (this one and the two
  before it) had errors naps the `pace` file value. Errors-only turns keep the exponential backoff (60 s .. 15 min);
- turn completion is polled every `LOOP_POLL_ADAPTIVE` s (5, instead of `LOOP_POLL` 15) and the quiet wait before a
  prompt is `LOOP_QUIET_ADAPTIVE` s (10, instead of `LOOP_QUIET` 45): the previous turn has settled, so the wait only
  guards trailing output. The first turn after a driver start still waits `LOOP_QUIET` (a turn may be in flight);
- every choice is logged, e.g. `pace adaptive 10s (worked: tools=7 err=0)` or `pace full 120s (errors in last 3
  turns)`, and appended to `loop-state.jsonl` as event `pace`. The line comes before the turn's `done` line, so
  `done loop-...` is still the last line during the nap: the turn-boundary watchers (`install-v2c.sh`,
  `reload-at-boundary.sh`) keep working, but they now have about `LOOP_MIN_PACE` s to see it.

Keep `pace` at the safe value (120): it is what errors and idle turns fall back to.

Why: a read-only 24 h profile of the fleet's `out.jsonl` (message timestamps and `durationMs`, 2026-12-16) found
that the idle time between turns had become the largest time sink. one box ran 443 turns a day with 10.3 h idle
between turns (median gap 124 s) against 7.6 h of model time; another had 5.8 h idle against 7.6 h. 429s are down to
about 0-1 an hour (context rotation keeps prompts small), so the fixed 120 s pace mostly bought idle time.

Tests (need tmux; they run under a throwaway HOME in `${TMPDIR:-/tmp}` and a separate tmux server, and unset `TMUX`
so a run from inside a tmux pane cannot reach the box's real server):
`bash test-loop.sh fleet/driver`, `bash test-rotate.sh fleet/driver` and `bash test-pace.sh fleet/driver` (about 80 s).

## Spin detection (2026-12-17, v2e)
A turn past LOOP_TURN_TIMEOUT counts as wedged also when no model call has finished for LOOP_SPIN_QUIET s (2700,
above the 30 min bash timeout), even if out.jsonl keeps growing. Seen live: pi wrote the same tool_execution_update
12 times a second for 2 h after a finished cat, which the mtime-based wedge check never caught. Test: bash test-spin.sh fleet/driver.

## Mail batching (2026-12-17, v2f)
When the next task is a mail task (50-mail-*), every other queued mail task is appended to it and moved to done/ as
<name>-merged-<ts>, so N queued messages cost one turn. Mail was 15-28% of turns on the busiest boxes. Test: bash test-mail.sh fleet/driver.

# Context rotation: keep persistent sessions small (2026-12-16)

## Question
How much context does a long-running agent read per output token, and what keeps that low
without losing work?

## Findings
1. **Long sessions imitate themselves.** In 1-2M-token sessions, 0 of 4,203 calls batched
   tool calls; SubQ and Pi both support several calls per message (probe: 3 in one message), and
   a fresh session batches. The history of one-call turns is what the model copies.
2. **The ratio creeps back.** Fresh sessions plus efficiency rules took context per output token
   from 2,600-4,200 to 220-500. Thirteen hours later, with the same rules, it was back to
   1,789-4,017 (average context 495-1,832K per call).
3. **Rotation fixes it, and the threshold matters.** The driver now starts a fresh session when a
   turn's last call reads >= N K tokens. Per-call profile on 10 coding boxes (Savant 1.4):

| Setting | Avg context per call | Context per output token | Multi-call responses per box/h |
|---|---|---|---|
| no rotation, 13 h old sessions | 495-1,832K | 1,789-4,017 | 0-48 (most near 0) |
| rotate at 400K, first 45 min | 109-334K | 136-676 | 11-28 |
| rotate at 400K, sessions at 270-330K | 270-330K | 465-832 | 1-7 on 8 of 10 |
| rotate at 250K | 84-206K | 140-552 (median ~250) | 5-43 |

   The one-call habit returns well before 400K, so 250K is the fleet setting. A rotation costs one
   reorient turn (~1M context tokens) against ~12M saved per hour at ~100 calls/h.
4. **Side effect: fewer rate-limit errors.** Turns with errors (mostly 429) went from 10-74 per box
   per hour to 0-1 once contexts stayed small.

## What is not settled
- Output quality per task is not measured by this profile; landed commits and eval pass rates are
  the check (eval suites: `evals/suites/longctx-r2.json`).
- The efficiency prompt's own effect is mixed (one A/B -32% cost, a 44-trial A/B 40/44 vs 43/44
  and +26% cost); it is opt-in in the harness. Rotation's gain is measured with it on.

## Method
Per-call stats from Pi RPC `message_end` events (input + cacheRead over output, tool calls per
assistant message), per box, for fixed time windows before and after each change.
Driver: `fleet/driver/loop.sh` (`fresh-ctx-k`), tests `fleet/driver/test-rotate.sh`.

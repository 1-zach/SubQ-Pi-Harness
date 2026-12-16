---
name: eval-driven-development
description: Change the harness, a prompt, an agent definition, a router setting or a model choice by first writing an eval that measures it, then gating the change on that eval with bin/pi-eval.mjs. Use whenever a change claims to make agents better, cheaper or better at long context, when picking a model for a task class, or when asked to benchmark SubQ Savant's 4M context.
---

# Eval-driven development with pi-eval

A change to an agent is only better if an eval says so. The harness ships the
tooling: `bin/pi-eval.mjs` (in the pi-subq-harness clone, usually
`~/pi-subq-harness`), suites in `evals/suites/`, committed baselines in
`evals/baselines/`.

## The loop

1. **Write the eval first.** Add cases to a suite (or a new `evals/suites/<name>.json`)
   that fail today for the reason you want to fix. Prefer deterministic graders:
   `command` (tests pass), `exact`/`numeric`/`set`, `files`. Use `judge` only when
   nothing deterministic can decide, and give it a strict rubric.
2. **Prove the eval is honest.** Every coding case gets a reference `solution`.
   `node bin/pi-eval.mjs selftest evals/suites/<name>.json` must report no
   SELFTEST lines: the oracle passes every case and a do-nothing agent fails every
   case. A grader that a no-op passes measures nothing.
3. **Baseline on main.** `node bin/pi-eval.mjs run evals/suites/<name>.json --trials 3`
   then `node bin/pi-eval.mjs baseline evals/runs/<run-id>` and commit the
   baseline JSON (never commit `evals/runs/`).
4. **Make the change**, then run the same suite on your branch with `--gate`.
   Exit 1 means it got worse: a must-pass case regressed, the pass rate dropped
   significantly (paired sign test), or the effective context length shrank.
5. **Report numbers, not adjectives**: pass rate with its 95% interval, pass^3
   (reliability), cost per pass, and the context curve. Paste `report.md`.

## Long context (SubQ Savant 1.4, 4M tokens)

- `evals/suites/longctx-sweep.json` puts the corpus in the prompt at 64K, 256K, 1M,
  2M and 3.5M tokens. It has seven task families: needle, multi-hop variable
  tracking, latest-wins, exact counting, set recall, abstention (answer UNKNOWN)
  and ordinal (the Nth of many near-identical records).
- `evals/suites/longctx-repo.json` delivers the same families as files the agent
  must search with tools. Compare the two suites before deciding to load a whole
  corpus into context instead of grepping.
- The headline number is the **effective context length**: the largest size at
  which every size up to it scores at least 80%. Quote it, not the spec sheet.
- Cases are generated from a seed, so a new seed gives a fresh, uncontaminated
  test set. `node bin/pi-eval.mjs gen --family multihop --tokens 2000000 --out /tmp/x`
  writes one case to disk for manual inspection.

## Sharing quota with the fleet

SubQ rate limits are shared with every box. The default pacing is one SubQ trial
in flight, 60 s between starts and 2.5M tokens/minute. Do not raise it while the
fleet is running; use `--filter tag:ctx-64K` for quick checks and leave the full
sweep for a quiet window. Infra errors (429s, outages) are retried with backoff
and never scored as model failures. Models without credentials (DeepInfra until
its key is installed) are reported as skipped, not failed. `node bin/pi-eval.mjs
models` shows which models can run here.

## Don'ts

- Don't edit a baseline by hand, or regenerate it on a branch to make a gate pass.
- Don't delete a failing case to go green: fix the agent, or mark the case and say why.
- Don't compare runs that used different suites, seeds or trial counts.

# Long-context findings (SubQ Savant 1.4)

Measured 2026-12-11/12 with `pi-eval` on `subq/subq-savant-1.4` (4M declared
window). Everything below is from committed suites and baselines in `evals/`;
costs were $0 (SubQ free period). Single trial per case unless a size says
"3 trials". The fleet shares SubQ quota, so runs used the default pacing.

## Headline

**How the material arrives matters more than how long it is.** Loaded into the
prompt, the model collapses near the top of its window; handed to the agent as
files it can search with tools, it works at 3.5M tokens.

## Inline delivery (the corpus in the prompt)

Full nine-family sweep, 65 trials (run `longctx-full-2026-12-12`, baseline
`evals/baselines/longctx-sweep.json`):

| Size | Pass rate |
|---|---|
| 65.5K | 100.0% (13/13) |
| 262.1K | 76.9% (10/13) |
| 1.05M | 84.6% (11/13) |
| 2.1M | 76.9% (10/13) |
| 4.19M (3.5M nominal) | 0.0% (0/13) |

Overall 67.7% (95% CI 55.6-77.8). Effective context length under the 80% rule:
**65.5K**. At 3.5M every case returns an EMPTY answer (about 3.93M input tokens,
1 output token, no error), so the practical inline ceiling is ~2M.

## Tool delivery (files the agent searches)

Repo delivery, shipped `longctx-repo` suite, 18 trials (run
`longctx-repo-2026-12-12`, baseline `evals/baselines/longctx-repo.json`):

| Size | Pass rate |
|---|---|
| 262.1K | 100.0% (6/6) |
| 1.05M | 100.0% (6/6) |
| 4.19M (3.5M nominal) | 100.0% (6/6) |

Command delivery (material only as `tools/logs.mjs` output): 100% at 64K
(14/14) and 256K (14/14), and at 1M count 3/3 and set 3/3 (inline is 0/3 for count there); the full shipped fidelity suite is baselined at
29/29 (100%) across 16K-256K in both dump and free modes
(`evals/baselines/longctx-fidelity.json`).

A repeat at 3.5M with repo delivery for the two hardest families (3 trials
each) scored count 3/3 and which 3/3, so the far end of the curve is not a
single lucky trial.

Note: in the repo suite `contextTokens` is the size of the corpus on disk, not
the prompt the model receives - the agent reads only what it needs. The claim
is that it can WORK ACROSS a 3.5M-token corpus, not that it holds all of it in
one prompt.

## The count family (exact aggregation), 3 trials per cell

| Size | Inline | Repo |
|---|---|---|
| 64K | 0/3 | 3/3 |
| 256K | 0/3 | 3/3 |
| 1M | 0/3 | 3/3 |
| 2M | 0/3 | 3/3 |

Exact counting is where inline delivery fails first; with tools it never did.

## New families (1 trial unless noted)

- `graph` (GraphWalks-style BFS, set answer): 100% at 64K-1M (3 trials at 64K
  and 1M: 3/3 both), and 2/3 at 2M (pass@3 100%, pass^3 0%) - the earlier
  single-trial 0 was noise.
- `which` (MRCR-style Nth near-identical note, exact reproduction): 3/3 at 64K;
  at 1M 1/3 inline but 3/3 when the agent can search the files.
- `state` (latent-list operation tracking): 3/3 at 64K, 0/3 at 1M in BOTH
  deliveries and 0/3 at 2M inline - a real capability limit, not a delivery
  artifact.

## Eval honesty

The expected answers of count, set, ordinal, graph, which and state were
recomputed independently from the generated corpora and match, so the failures
above are model limits, not eval bugs. `scripts`/`evals` tests keep that true.

## Practical guidance

- For a large corpus, deliver files (or a command the agent runs) instead of
  pasting it inline; keep inline delivery for testing raw context use.
- Do not rely on exact counting, set recall or Nth-item reproduction from a
  single inline read at 256K+; ask for it with tools, or chunk the work.
- Near the top of the window, inline requests can come back EMPTY rather than
  erroring: treat an empty answer as a context failure, not a model refusal.
- `/context` shows the window usage of the last request; in RPC mode set
  `subqHarness.confirmTimeoutMs` (or `SUBQ_CONFIRM_TIMEOUT_MS`) so an
  unanswered risk confirmation fails closed quickly.

Holdout seed (99) at the far end of the same suite, to check the dev-seed curve is
not overfit:

| Model | 1.05M | 2.1M |
|---|---|---|
| subq/subq-savant-1.4 | 84.6% (11/13) | 84.6% (11/13) |

State at 1M fails by ORDER loss, not refusal: command delivery at the
highest thinking level the router declares (xhigh; "max" is not in its
list) returned the tracked values sorted ("23,33,41,63,77" for
"54, 41, 23, 77, 33"), one of them wrong - the model keeps the multiset
but loses the list order the task is about, and more thinking does not
fix it.
Part of the failures were grading, not tracking: a correct list without the space after commas was rejected until 1d3965d.

Fidelity gate re-run on 2026-12-13 at the then-current head: 100% -> 100%
against the committed baseline (0 worse, 0 better, sign test p=1.000, one
trial per case), so the ten-family 256K line is reproducible and the gate
machinery passes end to end.

Fidelity at 256K with the holdout seed (99): 29/29 (100%), the same as the
dev seed (29/29), with command delivery 7/7 at 16K and 11/11 at 64K and 256K.
The fidelity suite is not overfit to its dev seed.

Repo delivery at 1M with the holdout seed (99): 10/10 families, 100% each - including state, which fails at 1M inline and command. Repo delivery is not overfit either, and delivering material as files keeps the hardest family working.

Fidelity at 2M with the holdout seed (99): 9/10, only state failing - the same result as the dev seed at 2M. Every other family is 100%, so the 2M line is reproducible and not overfit.

Repo delivery at 3.5M with the holdout seed (99): 10/10 (100%), state included - the 100% repo result is reproducible and not overfit to the dev seed.

After the comma normalisation (1d3965d), state at 2M with repo delivery passes (1/1). Its earlier 0/1 was the missing space after commas, not a tracking failure - so the 2M repo line is 10/10 once graded correctly.

Repo delivery at 2M (holdout seed): 8/10 - which and state failed, every other family 100%. Three trials each settle it: state is 0/3 (a real failure at 2M repo, though it passes at 1M and 3.5M) and which is 2/3. So the family curve is NOT monotone at single-trial resolution - read it only with 3+ trials.

State with repo delivery by size (holdout seed, one trial each): 1M pass, 1.5M pass, 2M fail (0/4 across all trials). File delivery keeps state tracking working to 1.5M; it breaks at 2M. The single 3.5M pass seen earlier was luck, not a monotone curve.

## Prompt cache on a second turn (2026-12-15)

In a live Pi TUI session (Savant, two short turns) the second turn's HUD read
`↑52k ↓6 R51k CH99.8%`: 51K of the 52K input tokens were provider-cache reads,
a 99.8% hit, for $0.006 total. This is the behaviour the prefix-stability lint
(`packages/subq-harness/test/context-edit-prefix.test.ts`) protects - context
editing must stay tail-only, or that cached prefix is thrown away and paid for
again.

## Provider cache in an agentic eval (2026-12-15)

The `smoke` case `fix-off-by-one` on Savant, two trials, reported a **76.8%
cache hit** with $0.0128 total spend (`R` = cache reads over input + cache read +
cache write, now a column in every eval report). A single agentic coding case
already reuses three quarters of its prompt, so a prompt-prefix change that
breaks caching is visible as a hit-rate drop in the same report as the cost.

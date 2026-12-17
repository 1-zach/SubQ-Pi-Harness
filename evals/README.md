# Evals

Eval-driven development for the harness: measure a change before shipping it.
The workflow and rules agents follow are in
[`packages/subq-harness/skills/eval-driven-development/SKILL.md`](../packages/subq-harness/skills/eval-driven-development/SKILL.md).

```bash
node bin/pi-eval.mjs models                                   # which models can run here
node bin/pi-eval.mjs selftest evals/suites/smoke.json         # graders: oracle passes, no-op fails
node bin/pi-eval.mjs run evals/suites/smoke.json --trials 3   # real run through pi-rpc-worker
node bin/pi-eval.mjs baseline evals/runs/<run-id>            # refuses to overwrite; --force replaces             # commit evals/baselines/<suite>.json
node bin/pi-eval.mjs run evals/suites/smoke.json --trials 3 --gate   # exit 1 on regression
node bin/pi-eval.mjs run evals/suites/longctx-sweep.json --fail-fast
node bin/pi-eval.mjs gen --family needle --tokens 8000 --out _workspace/marked --canary <GUID>  # one case, stamped as evaluation data  # stop after a must-pass failure
node bin/pi-eval.mjs run evals/suites/smoke.json --max-cost-usd 5   # stop starting trials at a spend cap
node bin/pi-eval.mjs run evals/suites/longctx-sweep.json --filter tag:ctx-1M
node bin/pi-eval.mjs run evals/suites/smoke.json --env SUBQ_SANDBOX=bwrap   # A/B a harness setting
node bin/pi-eval.mjs sql "select model, outcome, count(*) from results group by all"   # needs the DuckDB CLI
```

Every command also takes these:

```text
--help                       usage, per command
--json                       machine-readable output where a command offers it
--filter <expr>              narrow the cases (tag:<t>, id:<id>, or a substring)
--trials <n>                 trials per case (default: the suite's)
--parallel <n>               cases run at once (default 4)
--executor oracle|noop|worker   who answers a case (default worker)
--harness-mode <mode>        the harness mode a worker runs in (auto, subq-only, ...)
--budget-usd <usd>           spend cap for a worker run
--judge-model <provider/model>   model for judge graders
--sandbox <kind>             OS sandbox for a worker (bwrap when installed)
--env KEY=VALUE              set one environment variable for a worker (repeatable) - A/B a setting
--variants-only              run only the --variant arms (e.g. two arms that both load one checkout with -ne,-e,<path>)
--two-try                    retry a failed worker case once
--fail-fast                  stop after a must-pass failure
--gate                       exit 1 on a regression against the baseline
--force                      (baseline) overwrite an existing baseline
--length <n>                 (gen) generated document length
--tokens <n>                 (gen) prompt size to generate
--family <name>              (gen) generator family
--tolerance <f>              (compare) allowed pass-rate drop (default 0.05)
--alpha <f>                  (compare) significance level of the sign test
--baseline <file>            (compare) the baseline to compare against
--resume                     continue an existing run directory
--seed <n>                   seed for --shuffle (and for gen)
--shuffle                    run the selected cases in a seeded order (exposes order dependence)
--keep                       keep a worker's sandbox/work files
--to <ref>                   (diff) end of the range
--depth <d>                  (gen) nesting depth of the generated data
--rep <n>                    (gen) repetitions
--delivery <mode>            (gen) inline, repo or command delivery
```

## Layout

```text
lib/stats.mjs      pass@k, pass^k, Wilson intervals, sign test, context curves
lib/graders.mjs    exact, contains, regex, numeric, set, similarity, json, jsonschema, command, tests, files, trajectory, judge, all/any
lib/longctx.mjs    seeded long-context generator: needle, multihop, latest, count, set,
                   abstain, ordinal, graph, which, state; inline (in the prompt), repo (files to
                   search) or command (only as the output of tools/logs.mjs, which the
                   agent must run)
lib/longctx-r2.mjs  round-2 families: compact (survives Pi compaction), edits, xfile,
                   xartifact, memory, contradiction, injection, retention, provenance,
                   horizon, structured
lib/datasets.mjs   imported datasets (JSONL fixtures under fixtures/datasets with attribution)
lib/suite.mjs      suite JSON loading, validation, generator expansion, filters
lib/models.mjs     credential-based availability; roster read from src/router/roster.ts
lib/executors.mjs  worker (headless Pi via bin/pi-rpc-worker.mjs), oracle, noop
lib/runner.mjs     cases x models x trials, provider pacing, infra retries, resumable JSONL
lib/report.mjs     summaries, baselines, the regression gate, A/B variant comparisons, markdown
lib/sql.mjs        pi-eval sql: DuckDB views over results.jsonl and meta.json
suites/            smoke, longctx-sweep (64K..3.5M in context), longctx-repo (agentic search),
                   longctx-fidelity (facts in tool output: tests compression and memory layers),
                   longctx-r2 (round-2 families), longctx-r2-depth (the same cases at depth 10/50/90%)
fixtures/          small repos for coding cases
baselines/         committed baselines (one per suite)
runs/              run outputs (git-ignored)
```

## Round-2 long-context families

`lib/longctx-r2.mjs` is the second generation, aimed at what a long context is
*for*: `compact` (forced compaction, category recall, abstention), `edits` and
`edits-rev` (precise edits, stale copies), `xfile` and `rename` (cross-file
joins, every call site), `horizon` and `horizon10` (dependent chains),
`xartifact` (issue + patch + log + schema), `memory` (admission rules),
`contradiction`, `injection` (canaries in six channels), `retention`,
`provenance`, `structured`, `vartrack` (RULER tracing) and `skills` (diagnose
+ TDD + review in one task).

- Suite: `suites/longctx-r2.json`, oracle baseline `baselines/longctx-r2.json`.
- `compact` takes `params.compactAt` (+ `contextWindow`, default 4M) to name the
  compaction threshold, and `params.probe` = `categories` or `abstain`.
- `structured` takes `params.rows` (default 60, max 5,000) for a longer generation;
  its verifier recomputes from the generated CSV.
- Generators accept `label`, appended to case ids so two A/B variants can share
  one seed.
- Opt-in harness knobs (A/B with `--env`): `PI_SUBQ_TAIL_ANCHOR=1`,
  `PI_SUBQ_RECITE=1`, `PI_SUBQ_STUCK_GUARD=1`, `PI_SUBQ_CONTEXT_MASK=v2`
  (batched clearing of old tool results), `PI_SUBQ_COMPACTION=recall` (read it on
  the `compact` family), `PI_SUBQ_TOOL_DIET=mcp_computer_*;SubagentWorkflow`
  (unused tools left out of every request; both arms must load those tools);
  see `docs/harness-modes.md`.

## Writing a case

```json
{ "id": "fix-off-by-one", "tags": ["coding"], "mustPass": true,
  "prompt": "The tests fail. Fix sum.js, not the test.",
  "fixture": { "dir": "../fixtures/off-by-one" },
  "solution": { "files": { "sum.js": "..." } },
  "grader": { "type": "all", "of": [
    { "type": "command", "run": "node --test" },
    { "type": "command", "run": "git diff --quiet HEAD -- sum.test.js" } ] } }
```

Every coding case needs a `solution`, so `selftest` can prove the grader accepts
the right fix and rejects an agent that did nothing. CI runs `selftest` on every suite.

A case may also cap what counts as a pass: `"maxCostUsd": 0.05` and
`"maxDurationMs": 120000` turn a passing trial into a fail when the run cost or
took more than that (the detail says which). A must-pass case can tolerate a
flaky trial with `"minPasses": 2` (the gate fails only below it), and
`"reduce": "any" | "all" | "majority" | "mean"` collapses a case's trials into
one reported value (`reducedPassRate`).

## How results are scored

- `pass` and `fail` are scored. `error` means an infra error: a 429, an outage, or a crash
  before the model ran. These are retried with backoff and never count against a model.
  `skipped` means the model has no credentials on this machine.
- The gate fails on any of:
  - a must-pass case that regressed;
  - a pass-rate drop greater than the tolerance, where the paired sign test gives p < 0.05;
  - a shorter effective context length.
- The sign test is exact and two-sided, so a small suite cannot reach significance: with five
  discordant cases the smallest possible p is 0.0625. A drop in a suite that small is reported
  as a warning, not a gate failure - use more cases or trials when the gate must decide.
- Each comparison also prints a paired bootstrap over cases: the mean per-case pass-rate
  difference with a percentile 95% interval and a two-sided bootstrap p-value (2000 resamples,
  seeded so a result is replayable, `+1` correction so p is never 0). It keeps the size of each
  case's change, which the sign test discards, and puts an interval on the delta. It is there
  for reading, not for gating: the exact sign test stays the conservative gate.
- Smaller drops only produce warnings. So do cost-per-pass increases.
- **Judge-graded suites** (`"judgeOnly": true`, e.g. `evals/suites/judge-smoke.json`) are
  reported apart from the deterministic ones: their scores come from a model grader
  (`--judge-model`), so CI and the main score never read them and they cannot gate or have a
  baseline. A suite test fails if a non-judge suite ever contains a judge grader.

- **Effective context length** is the largest context size at which every bucket up to and
  including it scores at least 80%.
- **SubQ pacing:** by default, one trial in flight, 60 seconds between starts, and 2.5M
  tokens per minute. The fleet uses the same quota. Override this with
  `--pace subq=<ms>:<concurrency>:<tpm>`.

## A/B variants: trial an extension or package on the same cases

`--variant <name>=<pi-arg|ENV=value>[,...]` (repeatable) runs every model a second time as
`<model>+<name>`. A `--pi-arg`-shaped entry is passed through `pi-rpc-worker --pi-arg`; an
`ENV=value` entry (upper-case name) is set in that variant's worker environment only - that is
how the env-gated features (tail anchor, recite, stuck guard) are A/B'd in one run. The control
(`<model>`) always runs too, so one run holds both sides of the A/B on the same cases, and
`report.md` gains an "A/B variants vs control" table.

Pi 1.8.0 loads an extra extension or package for one run with `-e` / `--extension <source>`
(repeatable; `npm:pkg@x.y.z`, `git:github.com/o/r@tag`, or a local path; see
`docs/cli.md` "Resources" and `docs/packages.md` in the Pi install). It is cached under
`~/.pi/agent/tmp/extensions/` and is not added to settings. Related flags: `--skill <path>`,
`--no-skills`, `--no-mcp`, `--no-extensions` (drops every extension, the harness included, so
it is not a fair control). Trial context-mode on the fidelity suite:

```bash
node bin/pi-eval.mjs run evals/suites/longctx-fidelity.json --models subq/subq-savant-1.4 \
  --variant context-mode=-e,npm:context-mode@2.2.14 --trials 3 --run-id ctxmode-ab
node bin/pi-eval.mjs compare evals/runs/ctxmode-ab --a subq/subq-savant-1.4 --b subq/subq-savant-1.4+context-mode
```

`compare --a <model> --b <model>` gates B against A with the usual rules (must-pass flips, a
significant pass-rate drop, a shorter effective context) and prints both pass rates and cost per
pass; give a second run dir to take B from another run. Other layers follow the same pattern:
`--variant ponytail=-e,git:github.com/DietrichGebert/ponytail@<tag>`, or a local extension
`--variant mem=-e,/path/to/memory-ext.ts`. Run the A/B before a layer goes into
`settings.fragment.json`: once it is installed, the control loads it too.

## Long-context fidelity (compression and memory layers)

`suites/longctx-fidelity.json` uses the longctx generator's `command` delivery: the corpus is
stored only as `logs/service.log.gz` and reaches the model only as the output of
`node tools/logs.mjs`, which the agent must run itself. That is the path output-compression
layers (context-mode, headroom) rewrite, so a layer that drops facts fails needle, count, set and
ordinal cases here. `dump` cases require one unfiltered print of the whole log; `free` cases let
the agent grep or page. Compare a layer against the plain harness as an A/B variant (above).

### Delivery mode matters (measured 2026-12-12)

On subq-savant-1.4, letting the agent fetch the material with tools beat putting it in the
prompt at the same size: at 64K, inline scored 9/11 while repo delivery scored 12/12 and
command delivery 14/14; at 256K, inline 9/11 vs repo 12/12. The `count` family is the clearest
case: inline 0/3 vs repo 3/3 in a three-trial repeat. Prefer `repo` or `command` delivery for
large corpora, and use `inline` when you specifically want to test raw context use. Single
trial per case except the count repeat.

## Routing quality (does the router pick well?)

The router is itself a model key, so it can be evaluated like one (verified: subq-router/auto passed explain-exit-code):

```bash
node bin/pi-eval.mjs run evals/suites/smoke.json --models subq-router/auto,subq/subq-savant-1.4 --trials 3 --out evals/runs/rq
node bin/pi-eval.mjs compare evals/baselines/smoke.json evals/runs/rq/<run> --a subq/subq-savant-1.4 --b subq-router/auto
```

Read the pass rate next to cost per pass: a router that matches the best model's
pass rate for less is the point. With one configured provider it has one choice,
so the comparison becomes informative as providers are added.

## SQL over results (DuckDB, optional)

`pi-eval sql "<query>" [runDir...]` loads the runs (default: every dir in `evals/runs/`) into
DuckDB views and runs the query through the DuckDB CLI (tested with v2.0.1 from
https://github.com/duckdb/duckdb/releases/tag/v2.0.1; set `PI_EVAL_DUCKDB` for a binary off PATH).
Views: `results` (every results.jsonl row plus `run`, `base_model`, `variant`), `meta`, and `cases` (per run x model x case: `n`, `passed`, `pass_rate`, `tags`) - so a multi-run question is one query.
`--format box|csv|json|jsonlines|markdown|line`. Without DuckDB it prints how to get it and exits
3; nothing installs it and nothing else needs it. Copy runs from the 21 boxes into one directory
to query them together.

```bash
node bin/pi-eval.mjs sql "select run, model, avg((outcome='pass')::int) pass_rate, sum(usage.costUsd) usd from results where outcome in ('pass','fail') group by all order by all"
```

## Goose recipe fields

Cases (and suites, for `parameters`) accept goose recipe fields, so a suite doubles as a set of
recipes (`pi-eval recipe <suite> <caseId>` prints one as goose recipe JSON):

- `parameters`: `[{ "key", "input_type", "requirement", "default", "description", "options" }]`;
  `{{ key }}` in the prompt, instructions, grader and solution is filled from `--param key=value`
  or the default. A required parameter with neither is an error.
- `instructions`: prepended to the prompt (a case needs a prompt, instructions or both).
- `response.json_schema`: the answer must be JSON valid against the schema, checked by the
  `jsonschema` grader (a dependency-free subset: type, required, properties, items, enum). With a
  `grader` too, both must pass. Give such a case `solution.answer` so `selftest` has a valid answer.

`--seed <n>` re-generates the long-context cases with a different seed (a private holdout,
so a public dev seed can be checked for overfitting). A generator may set `canary: <GUID>` to
stamp every question as evaluation data a training-corpus filter can drop (off by default: it
changes the prompts, so it needs fresh baselines). A long-context generator may set
`filler: "mixed"` to fill the haystack with mixed material (logs, source, JSON, SQL, markdown,
diffs, mail, shell) instead of logs, config lines and notes only: with the narrow default a
model can spot a fact by its style alone, without reading the haystack. Off by default for
the same reason as the canary - it changes the material - and the mode is part of the case
id (`...-mixed`), so a baseline recorded on one corpus never silently scores the other.

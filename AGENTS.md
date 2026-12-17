# AGENTS.md - pi-subq-harness

Repo-specific notes for any agent working here. Fleet-wide rules live in the
agent directory's AGENTS.md; this file is only what is true of THIS repo.

## What this is

A Pi extension package plus tools: `packages/subq-harness/` is the extension
(the router, guards, commands, HUD, panel, workers' eval layer), `bin/` has the
rpc worker, the fleet-loop supervisor and `pi-eval`, `install/` merges the
config templates, `pots/` is the Pots kit, `evals/` is the eval harness, `docs/`
is the documentation. Nothing is built: Pi loads `src/index.ts` through jiti.

## Setup and the gate

There is no root package.json. To run the harness tests and typecheck you need
the host packages at the repo root:

    npm install --no-save --no-package-lock typescript@5 @types/node@24 @earendil-works/pi-coding-agent@1.10.0

The full gate (what CI runs) is:

    node --test --experimental-test-coverage --test-coverage-lines=97 --test-coverage-branches=87 --test-reporter=spec --test-reporter-destination=stdout --test-reporter=lcov --test-reporter-destination=coverage-harness.lcov packages/subq-harness/test/*.test.ts && node scripts/coverage-ratchet.mjs coverage-harness.lcov
    node --test install/test/*.test.mjs
    node --test bin/test/*.test.mjs
    node --test pots/test/*.test.mjs
    node --test scripts/test/*.test.mjs
    node --test evals/test/*.test.mjs
    npx tsc -p packages/subq-harness/tsconfig.json
    npx tsc -p tsconfig.extensions.json
    npx --yes oxlint@1.97.0 --max-warnings 0 packages bin evals scripts pots install
    node scripts/scan-secrets.mjs --history

The exact list the agent's `verify` tool runs is `.pi/settings.json`
(`subqHarness.verify`), and a test fails if a glob or path there matches
nothing. Run that same list locally with `node scripts/gate.mjs` (`--list`,
`--only <text>`, `--keep-going`); a drift test fails when a test glob in the
verify list is missing from `.github/workflows/ci.yml`, so CI and local runs
cannot silently diverge. A Windows leg runs in CI; tests that need PowerShell or Windows file
semantics skip on Linux.

Strictness is deliberate: both tsconfigs have `strict`,
`noUncheckedIndexedAccess`, `noUnusedLocals`, `noImplicitReturns`,
`allowUnreachableCode: false` and `allowUnusedLabels: false`; oxlint runs with
no rule switched off and `--max-warnings 0`. Fix the code, not the config.

## Landing

- Work on a branch (e.g. `<box>/<topic>`). A box may push verified work to
  main itself once the FULL gate is green (never force-push), but a branch plus
  a LAND request to the fleet's landing box is the review path.
- Push the branch, then ask the landing box to land it:
  `~/.agent/mail.sh send <landing-box> "LAND ~/pi-subq-harness <branch>"`.
- Stage explicit paths, never `git add -A`: this checkout can contain
  unrelated files.
- Do not regenerate `evals/baselines/*.json` to make a gate pass; a new
  baseline needs a complete run, and it is committed with a report in the
  message.

## Where to look

- `docs/harness-modes.md` - modes, presets, commands, settings.
- `docs/troubleshooting.md` - rate limits, the window edge, risk gate, sandbox,
  MCP overhead, workers.
- `docs/long-context-findings.md` - every measured long-context number.
- `docs/presets.md` - generated from `src/router/presets.ts` by
  `scripts/gen-presets-doc.mjs` (do not edit by hand).
- `docs/PERMISSIONS.md` - what agents may do and which layer enforces it.
- `docs/roster.md` - generated from `src/router/roster.ts` by
  `scripts/gen-roster-doc.mjs` (do not edit by hand).
- `evals/README.md` - the eval CLI, suite format, graders, long-context suites.
- `scripts/flake-hunt.mjs` - `--runs N <test files>`: repeats a test file and
  classifies failures as ALWAYS or FLAKY, the class a single green run hides.
- `packages/subq-harness/skills/VENDORED.md` - the provenance of every vendored
  skill.
- Per-box state (survey, RSI log, notes, mail) lives in `~/.agent/`, not here.

## Things that bite

- The risk gate scans the WHOLE command text, including quoted arguments: a
  commit message that quotes a risky command can itself be declined. Put such
  text in a file and pass the file.
- Cooldowns are shared across Pi processes on the machine; with only one
  provider configured a 429 cooldown makes the router try the soonest model.
- With the opt-in sandbox on, writes are limited to the working tree, the temp
  dir and `sandboxWritable` - package managers that cache in `$HOME` need those
  paths added.

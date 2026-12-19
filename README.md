# SubQ harness for Pi

A Pi package and machine setup that makes **`subq-router/auto`** the default
model: every request is routed to the cheapest model likely to succeed (SubQ
Snap 1.3 scores each allowed model; the harness does the cost math from catalog
prices), fails over down the ranking on provider errors, and counts every
dollar in one budget ledger. Safety guards, a headless worker and a Pots kit
round it out. One repo configures every machine.

Visual overview: [`docs/harness-overview.html`](docs/harness-overview.html).
Day-to-day use: [`docs/harness-modes.md`](docs/harness-modes.md).
What to integrate next: [`docs/HARNESS-INTEGRATION-RESEARCH.md`](docs/HARNESS-INTEGRATION-RESEARCH.md).
Eval-driven development: [`evals/README.md`](evals/README.md).
Long-context measurements and guidance: [`docs/long-context-findings.md`](docs/long-context-findings.md).
When something misbehaves: [`docs/troubleshooting.md`](docs/troubleshooting.md).
What agents may do and who enforces it: [`docs/PERMISSIONS.md`](docs/PERMISSIONS.md).
The routed agent roster (generated from `roster.ts`): [`docs/roster.md`](docs/roster.md).
The presets and frontier targets (generated from `presets.ts`): [`docs/presets.md`](docs/presets.md).
The shipped skills (generated from the skills tree): [`docs/skills.md`](docs/skills.md).
The shipped agents (generated from `agents/*.md`): [`docs/agents.md`](docs/agents.md).

## Layout

```text
packages/subq-harness/     the Pi package (loaded from this clone)
  src/index.ts             composition root: process roles, ledger, guards, hooks
  src/router/              virtual model, Snap scoring, cost ranking, failover,
                           modes, presets, hints, price overrides
  src/runtime/             per-process state, subagent RPC, agent lookup, usage
  src/tools/               snap_* tools, verify, delegate_distilled_brief
  src/savant/              cross-process token lease, bounded cache warmer
  src/ui/                  HUD telemetry, /router-ui local panel
  agents/, workflows/      routed agent roster and autonomous-feature workflow
  skills/                  the shipped skills, ours and vendored (docs/skills.md)
config/                    templates merged into ~/.pi/agent by the installer
install/                   setup.mjs (guided) / install.ps1 / install.sh / merge-config.mjs
bin/                       pi-rpc-worker.mjs (headless, worktree-isolated runs),
                           fleet-loop.mjs (receipt-checked, supervised task loop),
                           pi-eval.mjs (eval suites, baselines, regression gate)
evals/                     eval library, suites (smoke, 4M long-context sweeps), fixtures, baselines
pots/                      Pots kit (installed only on Pots machines)
scripts/scan-secrets.mjs   secret scan (pre-commit hook and CI)
docs/                      overview, modes guide, desktop setup, Pots runbook
```

## Getting started

Needs git and Node 22.19+ (Pots machines: 24+); `node --version` shows what you
have. Get Node from [nodejs.org](https://nodejs.org) or a version manager such
as nvm or fnm. Setup checks the version first and tells you if it is too old (a
very old Node, such as 12, cannot read the setup script at all and stops with a
`SyntaxError`). [Pi](https://pi.dev) is the coding agent this repo configures.
Setup installs it if it is missing: with Pi's official installer (curl on Linux
and macOS, PowerShell on Windows; it needs to reach pi.dev) or, when there is no
curl, with npm (it needs the npm registry).

```bash
git clone https://github.com/1-zach/SubQ-Pi-Harness.git
cd SubQ-Pi-Harness
node install/setup.mjs
```

The guided setup (same command on Windows, macOS and Linux) asks for:

| What | Needed? | Default |
|---|---|---|
| Install Pi now, if it is missing (Pi's official installer from https://pi.dev; npm when there is no curl) | yes | yes |
| Pots on or off: on makes this a dedicated Pots machine and installs the Pots kit (not asked on the root account) | yes | off |
| Whether you change the harness code itself (the `dev` role; turns on the git hooks; not asked when Pots is on) | yes | no |
| Optional package groups (see [`docs/box-bootstrap.md`](docs/box-bootstrap.md)) | no | none |
| Spend cap in US dollars (`subqHarness.budgetUsd`; 0 = no cap) | yes | 50 |
| SubQ API key: SubQ Snap ranks every request and Savant is the 4M-token model | **required** | - |
| Anthropic: sign in with your Claude account (`pi login anthropic`) or paste an API key | no | sign in |
| DeepInfra API key: DeepSeek, MiMo, Kimi and GLM | no | skip |
| DeepSeek API key: DeepSeek V4.1 Flash direct | no | skip |

Keys are typed without echo (in a real terminal: on Windows use PowerShell or
Windows Terminal, as Git Bash shows them and setup says so), checked against the
provider's own API (skip with `--no-verify`), and saved only in Pi's credential file `~/.pi/agent/auth.json`
(mode 0600, outside the clone; setup refuses an agent directory inside the
repository). A key already in your environment (`SUBQ_API_KEY`,
`ANTHROPIC_API_KEY`, `DEEPINFRA_API_KEY`, `DEEPSEEK_API_KEY`) is used as is and
not copied. Setup then shows what it will change, asks once, and runs the same
config merge as the installers below. Installing Pi, installing Pots and the
Claude sign-in run last, after the config and keys are saved. Re-run it any time: saved keys and
earlier answers are the defaults, and with the same answers nothing changes.
`node install/setup.mjs --help` lists the flags; `--dry-run` previews, and
`--non-interactive` takes flags and defaults, saves no keys, installs Pi only
with `--install-pi`, and fails if no SubQ key is available.

If something it was asked to do does not finish (Pi's download blocked by a
proxy or firewall, npm without permission to write its global folder, the Pots
installer stopping, the Claude sign-in left unfinished, git refusing to turn on
the hooks), setup still keeps your configuration, says what to check, lists the
step under "Still to do" and exits with status 1 (`--dry-run` reports the steps
that could not finish in the same way). Fix the cause and run it again with the
command it prints, which names the setup script by its full path, so it works
from any folder.

When setup is done, open a terminal in your own project folder and run `pi` (a
new terminal if setup says it just installed Pi; if it says `pi` is not on your
PATH yet, add the line it prints to your shell profile first). Starting it inside this clone works too, but the clone has its own
`.pi/` settings, so Pi asks "Trust project folder?"; choose Trust only if you
mean to work on the harness itself.

Keep this clone where it is. Setup registers the harness with Pi by the clone's
absolute path, so if you move or delete the folder Pi stops loading the harness
without an error and `subq-router/auto` quietly disappears from the model list.
If you move it, run setup again from the new location, then delete the old path
from `packages` in `~/.pi/agent/settings.json`.

The first time Pi starts it downloads the packages the harness lists (about ten,
from npm and GitHub, so it needs git and access to both). Setup starts Pi once
to do that and ignores a failure, so a blocked network shows up when you run
`pi`, not as a setup error.

Pots gets full control of the computer with no approval step, so turn it on
only for a dedicated machine and a standard (non-admin) account. Turning it on
sets the machine role to `pots` and runs `pots/install-pots.sh` (or
`install-pots.ps1` on Windows), which installs the pinned `pi-durable-bot` and
prints the steps that are yours (`pots login`, `pots init`, the Slack sign-in).
Setup refuses Pots on a machine marked `dev`. On the root account the Pots
installer refuses to run, so setup does not ask the question there, `--pots` is
refused before anything is written, and a Pots answer saved earlier is kept (if
Pots is not already installed, setup says it cannot install it and exits with
status 1). Pots needs Node 24+: on an older Node setup saves the Pots
configuration, says so before you confirm, leaves the install for a re-run on a
newer Node and exits with status 1. If npm reports EACCES, its
global folder is not writable by your account: use a Node installed in your home
folder (nvm, fnm), or run `npm config set prefix ~/.npm-global` and add
`~/.npm-global/bin` to your PATH. Turning Pots off doesn't remove it; setup
prints how. `--pots` and `--no-pots` answer the question from a script.

### Scripted installs and updates

To set a machine up from a script, run setup without questions. It needs a SubQ
key (in the environment, or already saved) and installs Pi only when you pass
`--install-pi`:

```bash
SUBQ_API_KEY=<key> node install/setup.mjs --non-interactive --install-pi
```

(In PowerShell, run `$env:SUBQ_API_KEY = "<key>"` first.) This route does not
save the key, so keep `SUBQ_API_KEY` set in the shell where you start Pi, or run
the guided setup once to save it. Pi's installer does not edit your shell
profile when no terminal is attached; setup then prints the `export PATH=...`
line to add, so that `pi` works in a new terminal.

The installers below ask nothing either; use them after `git pull` or on a
machine that already has Pi. They need Pi to be installed and stop with a
message if it is not, even with `--dry-run`. On Linux or macOS:

```bash
install/install.sh --profile cli --role cli
```

On Windows, run this in PowerShell or cmd from the repo root (not Git Bash,
which eats the backslashes):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File install\install.ps1 -Profile cli -Role cli
```

Use `--role dev` / `-Role dev` on a machine where you change the harness code:
it also turns on this clone's git hooks, and a machine marked `dev` refuses Pots.
Add `--dry-run` / `-DryRun` to preview. The installer merges config while
keeping your own entries, except for what the harness owns and sets again on
every run: the default provider, model and thinking level; cache warming; the
retry, notices and compaction settings it names; the version pins and filters of
the packages it ships (retired ones are removed); the providers and models it
ships, prices included; and the `enabled` and `exposure` values it sets on its
MCP servers (ten optional servers ship switched off, so a `github` server you
switched on is switched off again by the next run). It also pins `@latest` MCP
arguments to the template's version. It writes `settings.json`, `models.json`,
`mcp.json` and `AGENTS.md` under `~/.pi/agent` (or `$PI_CODING_AGENT_DIR`),
copies the files in `extensions/` only when they are not there yet, and writes
`state/machine-role.json` when you pass a role. It backs up every file it
changes to `~/.pi/agent/backups/`, never touches `auth.json` (only `node
install/setup.mjs` writes it), and refuses templates containing secrets.
Re-run it after `git pull`; a second run reports no changes. Keys stay local:
`SUBQ_API_KEY`, `pi login anthropic`, optional `DEEPINFRA_API_KEY`,
`DEEPSEEK_API_KEY` and `GITHUB_MCP_TOKEN`. An environment variable only reaches
Pi if it is set in the shell where you start Pi. `node install/setup.mjs` saves
the SubQ, Anthropic, DeepInfra and DeepSeek keys for you; `GITHUB_MCP_TOKEN`
stays an environment variable.

Pots machines: see [`docs/pots-runbook.md`](docs/pots-runbook.md). The Pots
installer refuses to run on a machine marked `dev`.

## What runs where

| Piece | Where |
|---|---|
| Router, ledger, guards, modes, tools | Every Pi session (main session and subagents) |
| Risk gate confirmations | Your UI, for up to `confirmTimeoutMs` (default 10 min); then declined. Headless runs block instead |
| `pi-rpc-worker.mjs` | Headless coding (Pots, `bin/pi-hermes-dispatch.sh`) in `<repo>/.pi/worktrees/` |
| Pots bot | Separate machines only; Savant model; Slack and terminal |

### Relaxing risk-gate rules (operator setting)

An operator can switch off individual risky-command rules in the **global**
`~/.pi/agent/settings.json` (a project's `.pi/settings.json` cannot) or with the
`SUBQ_RISK_ALLOW` environment variable (comma-separated, wins over the file):

```json
{ "subqHarness": { "riskAllow": ["push to main/master", "merges a pull request"] } }
```

Labels are the rule names in `packages/subq-harness/src/risk.ts` (`RISK_LABELS`).
A command is still gated if any *other* rule flags it, `force push` can never be
allowed, and catastrophic commands are always blocked. Remove the entry to
restore the gate; the installer never adds or removes it.

## Tests

Run these on Node 24, as CI does (on Node 22 most of
`bin/test/fleet-loop.test.mjs` is cancelled), and install the host packages
first: without them six harness tests fail with `Cannot find package 'typebox'`
and `tsc` reports TS2688. CI pins Pi 1.10.0.

```bash
npm install --no-save --no-package-lock typescript@5 @types/node@24 @earendil-works/pi-coding-agent@1.10.0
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
node bin/pi-eval.mjs selftest evals/suites/smoke.json
```

The exact list the agent's `verify` tool runs is in `.pi/settings.json`, and a test
fails if a glob or path there matches nothing. `node scripts/gate.mjs` runs that
list (`--list` shows it).

Supported host: Pi `>=1.8 <2` (CI typechecks and tests against the latest pinned release; boxes running 1.8 are supported, and 1.10.0 has been run for real - canary 2026-12-14).

The composition-root test (`test/index.test.ts`) skips unless the host packages are installed.

CI's `test` job runs these on a self-hosted Linux runner and a self-hosted Windows PC (coverage floors and ratchet on Linux only). Linux also runs oxlint (blocking) and, advisory only, a flake canary, a mutation check on pull requests, a typecheck against the latest Pi, a skills scan and a docs lint.

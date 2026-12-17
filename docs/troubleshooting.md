# Troubleshooting and operations

What to do when the harness misbehaves. Everything here was observed while
running the harness in a live fleet box; the code references are in
`packages/subq-harness/src/`.

## Rate limits (429 / 529)

- The router cools a model down on a rate-limit failure and doubles the
  cooldown per strike (capped at 2h); it never shortens an active longer block.
  Cooldowns are shared by every Pi process on the machine through
  `~/.pi/agent/state/router-health.json`, so a restart does not re-hit a model
  that is still limited.
- A `Retry-After` from the provider becomes an exact cooldown for that model.
- `/router` shows the active cooldowns; `/router fail <note>` marks a model as
  a capability failure if it keeps failing.
- Evals pace SubQ by default (one trial in flight, 60 s between starts, 2.5M
  tokens/minute) because the quota is shared by the whole fleet. Do not raise
  it while other boxes are working.
- Infra errors are never scored against a model in evals: they are retried and
  then recorded as `error`, not `fail`.

## A model call that hangs for minutes (stall watchdog)

Symptom: the agent sits on one model call for minutes and then often answers
with a handful of tokens. Fleet, 48 h, 11 boxes, 34,340 calls: 31 took over 3
minutes and 6 over 10 (max 1,225 s), e.g. 1,120 s for 114 output tokens.
Replayed against `api.subq.ai/v1/chat/completions` with a captured payload,
such a call gets HTTP 200 (`text/event-stream`) after ~15 s and then only SSE
comments (`: keepalive`) every 15 s, never a `data:` event. Pi's HTTP idle
timeout (300 s) never fires because each keepalive resets it, and the SDK
timeout only covers getting the response. A healthy stream sends its first
`data:` event within a second and never goes 2 s without one. The stall is tied
to the exact message prefix: the same messages stall again (even with another
`user`, `seed` or `max_tokens`, or one more message appended), while a
zero-width space added to the last message's text answers in about a second.

What the harness does (`src/runtime/stall-watchdog.ts`, on by default):

- It watches streaming chat requests (POST `.../chat/completions` with
  `"stream": true`) to the SubQ host (`providers.subq.baseUrl` in
  `~/.pi/agent/models.json`, else `api.subq.ai`). Everything else passes
  through untouched, and the stream's bytes pass through unchanged.
- No `data:` line within the limit after the request started (keepalives do not
  count; the limit grows with the prompt, x(1 + tokens/1M), so a 4M-token
  prefill gets 5x), or none for the limit once data flowed: the request is
  aborted and fails with `Stream stalled on <host>: no data in 90 s (keepalives
  only), timed out by the harness stall watchdog`, which Pi retries like any
  timeout.
- The router retries the same model once, with no cooldown; a second stall of
  that model within 10 minutes cools it down (60 s, doubling) and fails over.
- The stalled message prefix is remembered (per host, in memory, the last 50).
  Every later request that starts with it gets one zero-width space appended to
  the last text of that prefix, the same bytes on every call, so the
  conversation never re-enters the stuck prefix and the prompt cache keeps
  working. A rewrite that stalls too gets one more, up to 3; after that the
  request goes out unchanged. A request whose prefix never stalled is never
  rewritten.

Settings: `subqHarness.stallTimeoutSec` in the global `~/.pi/agent/settings.json`
(seconds, default 90, also the limit for a gap once data flowed; `0` or `"off"`
disables), `PI_SUBQ_STALL_TIMEOUT` wins (an empty value counts as unset), and
`subqHarness.stallHosts` adds hosts (`["gw.example.org"]`). Stay well above 15 s:
SubQ itself takes that long to send the headers. A change applies at the next Pi
start or `/reload`.

Each stall and each escape (the first rewrite around a stuck prefix) is one JSON
line in `~/.pi/agent/state/stalls.jsonl` (`ts`, `host`, `phase` = `first`, `gap`
or `escape`, `waitedMs`, `limitMs`, `promptChars`, `model`, `n` and `prefix` =
the message count and hash of the prefix, `escapes` or `level`, `pid`), a guard
event in the panel and `stalls N` on the HUD. To count:

```bash
wc -l ~/.pi/agent/state/stalls.jsonl                       # stalls and escapes
grep -vc '"phase":"escape"' ~/.pi/agent/state/stalls.jsonl # stalls
grep -c '"phase":"escape"' ~/.pi/agent/state/stalls.jsonl  # escapes
```

A stall line followed by an escape line with the same `prefix`, and no further
stall for it, means the escape worked.

## Empty answers near the top of the window

At ~3.9M input tokens an inline request can come back EMPTY (no error, one
output token). Treat that as a context failure, not a refusal:

- `/context` shows the window usage (billed size once a response exists).
- Deliver large material as files or through a command the agent runs, instead
  of pasting it into the prompt: the same families score 0% inline at 3.5M but
  100% with repo delivery. See `long-context-findings.md`.
- The router keeps 10% + up to 32K output in reserve when it checks whether a
  model fits, and it remembers an observed overflow limit per model.

## Risk gate

- A risky command asks for confirmation in the UI. In a headless/RPC run the
  confirmation is answered automatically as declined, so the command is
  blocked (that is intended).
- `subqHarness.confirmTimeoutMs` (or `SUBQ_CONFIRM_TIMEOUT_MS`) bounds the wait
  (default 10 min). Set it low on headless boxes.
- `subqHarness.riskAllow` / `SUBQ_RISK_ALLOW` relax individual rules (global
  settings or env only). Force pushes and catastrophic commands can never be
  allowed. An empty `SUBQ_RISK_ALLOW` clears the file's list.
- The gate scans the WHOLE command text, including quoted strings: a commit
  message or heredoc that quotes a risky command can itself be declined. Put
  such text in a file and pass the file, or reword it.
- Catastrophic commands are blocked outright, with no confirmation; that is
  what `SAFETY BLOCK:` means.
- A risky rule does not force a prompt by itself: Snap scores the command and a
  low score lets it run. So the gate is probabilistic for risky commands (the
  catastrophic block is not). A rule only guarantees that the command is
  assessed with that fact in mind.

## Loop and churn breakers

Two guards stop a model that goes round in circles. Each blocked call also
tells the router that the model could not do the task (a capability signal
that lowers its score at the next ranking). Both count per activation (the
main session and each subagent), and both start over when a new prompt starts
(`before_agent_start` with a user prompt, once per prompt; `agent_start` also
fires for retries). A run started by an extension's custom message, such as a
subagent's result, continues the task and keeps the counts.

- `LOOP BREAKER:` the same bash command (spacing ignored) already failed three
  times in a row within the task; a success before the third failure clears
  its count. A blocked command never runs, so it cannot clear itself: only a
  new prompt unblocks it.
- `CHURN BREAKER:` one file was edited 12 times within one task. Besides a new
  prompt, the count starts over when the work converged: a bash test command
  (`npm test`, `node --test`, `pytest` and the other runners
  `looksLikeTestCommand` knows) exits 0, or `verify` passes. The reset clears
  every file, not just one, because a test run does not say which files it
  vouches for.
- Pure additions do not count. An `edit` whose every replacement keeps its
  non-empty `oldText` whole at the start or the end of `newText` (text inserted
  around an anchor), and a `write` whose content starts with the file's current
  content (an append; files up to 4 MB are read to check), are not churn.
  Creating a file counts, and so does a write whose file the harness cannot
  read. Once the breaker has tripped it blocks every write and edit of that
  file, additive or not, until a reset.
- Why they reset: both counts used to live as long as the extension (the whole
  process), so a `pi --mode rpc --continue` box running for hours hit the churn
  limit on ordinary work, and a command the loop breaker blocked stayed blocked
  in every later task of the session. A 24 h read-only profile of 11 boxes
  found 22 edits blocked on `/home/user/.agent/research.md`, a notes file the
  agent appends to every task - the largest single cause of failed edit calls
  fleet-wide.

## Sandbox

- It is opt-in: `subqHarness.sandbox` / `SUBQ_SANDBOX` (`"bwrap"` uses
  bubblewrap when installed). `/harness-status` says whether it is on.
- Inside, the filesystem is read-only except the working directory, a private
  `/tmp` and any `subqHarness.sandboxWritable` path (comma-separated
  `SUBQ_SANDBOX_WRITABLE`). The network is kept.
- A command that fails with `Read-only file system` is the sandbox, not a
  permissions bug: write inside the working tree, or add the path to the
  writable set.
- The file tools (write/edit) are held to the same writable set, because they
  run in the harness process rather than under bwrap. The verify tool is wrapped
  too.
- Package managers cache in the home directory: an `npm install` in the sandbox
  logs `EROFS` for `~/.npm/_cacache` (it may still install into the working
  tree). Add the cache directory to the writable set for a clean run:
  `"sandboxWritable": ["/home/<user>/.npm", "/home/<user>/.cache"]`.

## Syntax check on edit

- `EDIT REVERTED (syntax check): <path>:<line>:<col> ...` means
  `subqHarness.syntaxCheck` / `PI_SUBQ_SYNTAX_CHECK` is `reject` and the edit
  broke a file that parsed before. The file already has its old bytes back and
  the result is an error: fix the edit and retry; there is nothing to clean up.
- `SYNTAX CHECK: ... (the edit was kept)` is the same finding without the undo:
  warn mode, a new file, a file that failed the check before the edit, or two
  edits of one file in the same batch.
- A false reject means the checker reads the language differently from the
  project's toolchain. JavaScript is parsed by the running Node's V8, so syntax
  only a build understands (decorators, other proposals) fails; Python by the
  `python3` on PATH, so syntax newer than that interpreter fails (the message
  names its version); JSON strictly, except tsconfig/jsconfig/`.vscode` style
  files. The rule only rejects the edit that introduces the first such line, but
  the fix is to set the project's `.pi/settings.json` to `"warn"` or `"off"`.
- No note at all: the knob is off, the file type has no checker (JSX, Flow,
  other languages), the file is over 2 MB, or the interpreter is missing.

## Context overhead and MCP servers

Tool declarations are paid on every request. On a box with several MCP
servers, measure with a trivial request:

```bash
pi -p --mode json 'Say OK' | grep -o '"totalTokens":[0-9]*' | sort -t: -k2 -n | tail -1
```

`totalTokens` is the whole request (input + cache read/write + output), and the
largest value is the real one - intermediate records report 0. On a warm
conversation most of it is `cacheRead` and only the new tokens are `input`, so
grepping `cacheRead` alone reads 0 on a cold run and understates the prompt on a
warm one.

Setting `"exposure": "deferred"` on a server in `mcp.json` keeps its tools
available through `tool_search` while removing them from the prompt (measured
49K -> 23K prompt tokens on one box with three servers deferred). Prefer
`deferred` for servers a session rarely needs. The fleet template already
defers `playwright` and `chrome-devtools` (a box-local `computer` server can be
deferred the same way); a box that wants them declared directly can set
`"exposure": "direct"` in its own `mcp.json`.

An MCP server whose JSON schema uses a format the validator does not know
prints a line like `unknown format "uint64" ignored in schema at path
"#/anyOf/0/properties/sessions/items/properties/expires_in_seconds"` at startup
(some remote MCP schemas do). It is a validation warning, not an error: the
tool still loads and runs. Ignore it, or fix the server's schema.

## A gate that fails only in a fresh worktree

If `node --test ...` or `npx tsc -p packages/subq-harness/tsconfig.json` fails
in a new git worktree but passes in your checkout, the worktree is missing the
host dependencies: run
`npm install --no-save --no-package-lock typescript@5 @types/node@24 @earendil-works/pi-coding-agent@1.10.0`
at its root (or symlink your checkout's `node_modules`). The prose lint needs
its own binary - see below.

## Docs lint (`harper-cli`)

`node scripts/ci/docs-lint.mjs` exits 1 with `cannot run harper-cli` when the
pinned prose linter is not on PATH. Install it the way CI does -
`node scripts/ci/fetch-tool.mjs harper-cli` - and put the printed directory on
PATH. With harper available the lint is report-only and exits 0 (it prints its
lints).

## Git and mail authentication

- The `GITHUB_TOKEN` exported in the environment can be stale; run git and
  mail as `env -u GITHUB_TOKEN -u GH_TOKEN git ...`. `gh auth status` says
  whether the stored login is valid.
- A token failure can be transient: retry once before assuming a re-login.

## Workers and worktrees

- `pi-rpc-worker.mjs` runs each task in `<repo>/.pi/worktrees/<slug>` on
  `auto/<slug>`; the primary checkout is never touched. A worktree is reused
  when the branch already exists there, and a non-empty directory that is not
  a registered worktree is refused rather than overwritten.
- The receipt on stdout (JSON) has the status, the changed files, the commits,
  the tool names and the blocked approvals. `--event-log` keeps the raw RPC
  stream.
- `fleet-loop.mjs` runs a command per queued task; its default agent command is
  `pi -p` (reads the task from stdin). A task with no receipt is requeued once
  as `00-redo-*`, then moved to `failed/`; a wedged agent is killed by the idle
  watchdog and escalated after `--max-restarts`.

## Sessions, ledger and spending

- `/harness-status` shows the ledger by source (root, subagents + advisor,
  Snap), the cap and the turn count. The ledger is appended to the session and
  restored when you resume (`pi -c`), so a resumed session keeps its spend and
  turn count.
- `/budget <usd>` sets the cap for the session, `--save` persists it. When the
  cap is reached every tool call is blocked with `CIRCUIT BREAKER`.

## Control panel

- `/router-ui start` prints `http://127.0.0.1:<port>/?token=...`; every request
  needs that token and a loopback Host header (so a tunnel to it is refused by
  design). `/router-ui stop` closes the port; it also stops at session end.
- On the box desktop, clicks into Chromium need foreground delivery
  (`delivery_mode: "foreground"`); background X events do not reach it.


## Skills scan (skillevaluator / skillspector)

The CI skills-scan job runs two pinned Python tools over
`packages/subq-harness/skills`. When a skill fails, reproduce it locally
first:

    skillevaluator validate packages/subq-harness/skills/<skill> --tiers 1 \
      --skip secrets -r cli -o /tmp/skills-out

- Always pass `-o /tmp/...`. Without it the tool writes `reports/` into the
  repo, and the secret scan then flags its generated output (the directory
  is git-ignored, but the scan still reads it).
- The three common causes, in order: a relative link to a file the skill does
  not ship (the resolver reads every backticked path as a reference); a
  SKILL.md over the ~15 KB read cap (move detail into `references/`); and a
  big file exhausting SkillSpector's bounded static parser.
- That parser failure is cumulative, not one construct. Bisect by putting a
  trivial line at the reported position: if it still fails, split the file
  rather than hunting for a "bad" line.
- `Tier 1 ... 9/9 checks passed` with one "incomplete" is still a failure for
  the script (it exits 1 on a partial scan).

## An opt-in secret scan of a whole history

`subqHarness.verify` is a per-project list, so a project that wants a history-wide secret scan can add one. This
example works in THIS repo, which ships the pinned tool table; another repo needs its own pinned download of the
binary first (the table is `scripts/ci/tools.json`, and `fetch-tool.mjs` is what checks the sha256):

    "verify": ["node scripts/ci/fetch-tool.mjs gitleaks .tools && .tools/*/gitleaks git . --redact --no-banner"]

`gitleaks` is pinned in `scripts/ci/tools.json` like `trivy` and `oxlint`, so `fetch-tool.mjs` installs it with its
sha256 checked. Measured on this repo: 2,449 commits and 4.5 MB of history in 415 ms, one finding - a redacted
`generic-api-key` in `scripts/test/scan-secrets.test.mjs`, which is the scanner's own fixture, not a secret. Keep
`--redact`: without it the tool prints what it found.

## Landing in this repo when CI is unavailable

The self-hosted runner can be offline for hours, and the queue then shows every run as queued.
The owner's push rule allows a push to main on a green FULL local gate, so:

    # the exact list: .pi/settings.json -> subqHarness.verify
    # harness with coverage, then each suite, both typechecks, oxlint, the secret scan

Run all of it (a few minutes), keep the numbers from the coverage line, and only then:

    env -u GITHUB_TOKEN -u GH_TOKEN git push origin HEAD:main

Chain the two with `&&`, never `;` - one flaky suite once pushed a red tree.
If the runner is offline, say so in the commit message (it explains why there is no CI link).

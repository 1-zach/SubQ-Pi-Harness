# Driving the TUI and the panel by hand

How to exercise the harness like a user from an agent sandbox, with the
recipes that actually work on this fleet's boxes. Each recipe runs inside
ONE shell command: sandboxes may give every command its own `/tmp` and kill
background processes when the command ends, so a tmux server started in one
tool call is gone in the next. Chain start, input and capture in a single
call, and keep sockets and logs in a persistent directory (`~/.agent/tmp`
on the fleet boxes, or any path the sandbox allows to persist).

## The TUI in tmux

```bash
S=~/.agent/tmp/tmux/qa.sock; rm -f $S
tmux -S $S new-session -d -s p -x 120 -y 36
tmux -S $S send-keys -t p "cd /path/to/repo && pi --approve" Enter; sleep 12
tmux -S $S send-keys -t p -l "/harness-status"; tmux -S $S send-keys -t p Enter; sleep 3
tmux -S $S capture-pane -p -t p
tmux -S $S send-keys -t p C-d
```

- `-l` sends the text literally (so `/mode` is not read as key names);
  send `Enter` as its own command.
- `Escape` closes a picker, `C-c` interrupts, `C-d` quits.
- `pi -ne -e packages/subq-harness/src/index.ts --approve` loads only this
  checkout's harness (no subagents, no MCP); plain `pi --approve` loads the
  installed setup and is what you want for subagent or MCP flows.
- A full-screen TUI writes to the alternate screen; `capture-pane -p` reads
  it, but keep `--tui-mode regular` if you want the scrollback preserved.

## The web panel

`node ~/.agent/tmp/panel-demo.mjs [--empty]` (a scratch script that starts
the real panel with a fixture snapshot) prints a `http://127.0.0.1:<port>/?token=...`
URL. While it runs in the same call:

```bash
curl -s -o /dev/null -w "%{http_code}\n" "$URL"                      # 200
curl -s -o /dev/null -w "%{http_code}\n" "$BASE/api/state?token=$TOKEN"
curl -s -X POST "$BASE/api/mode?token=$TOKEN" -H 'content-type: application/json' -d '{"args":"subq-only"}'
```

Screenshot it with headless Chrome (these flags are the ones that do not
hang in the sandbox):

```bash
timeout 40 google-chrome --headless --no-sandbox --disable-gpu \
  --disable-dev-shm-usage --no-zygote --hide-scrollbars \
  --window-size=390,844 --screenshot=/tmp/panel.png "$URL"
```

Then read the PNG (an agent with image input can open it directly; a
text-only one should check the DOM instead: `--dump-dom`).

## A real model turn

A one-line prompt costs about $0.001 and exercises the whole primary path
(streaming, HUD, ledger). A subagent run costs about $0.008 and is the only
way to see the child session, the usage bus and the subagent attribution:

    Use the Agent tool with subagent_type Explore to find where X is defined.

Afterwards `/harness-status` should show Root LLM + Subagents + advisor =
Total, and the HUD's spend should round the same number.

## Resume

    pi --session-dir ~/.agent/tmp/sessions        # first run
    pi -c --session-dir ~/.agent/tmp/sessions      # continue: same ledger and HUD

## What to write down

Every flow you drive goes into `~/.agent/qa-report.md` with the turn number,
the repro (the exact command), what you saw and what you expected. A
screenshot or a captured pane is the evidence; a suspicion is not.

## Traps (learned the hard way)

- One sandbox call, one experiment. A tmux server, a web panel or a headless
  Chrome started in a bash call is killed when the call ends, so start, drive,
  capture and quit inside a single call (semicolon-separated, sleeps between
  keystrokes).
- A bare `/word` typed with `tmux send-keys -l` is swallowed by the command
  autocomplete: Enter submits the highlighted completion, not your text. Send a
  trailing space (`"/nope "`) to submit the literal text.
- `git stash pop` conflicts are common when a branch moved under you; resolve
  the markers by hand (keep both sides), then stage the file.
- The risk gate reads the whole command text, quoted arguments and heredocs
  included: a command that discards work (a force push, dropping a stash) is
  declined in a headless session even when it is only being *documented*.
  Split it out, write that text with a file tool, and leave the risky step to
  the landing path.

## Recipes added in the 2026-12-17 rotation

    # empty state: a fresh config dir, no provider
    PI_CODING_AGENT_DIR=~/.agent/tmp/fresh-config pi -ne -e <harness>/src/index.ts --approve

    # plan mode and the write lock
    /plan on   # mode line: AUTO +plan_readonly · LOCKED; a root write is refused
    /plan off

    # the workflow surface
    Use the SubagentWorkflow tool with a one-step script that sets a value and returns it.

    # /compact before the threshold is an error path, not a crash
    /compact   # "Nothing to compact (session too small)" at ~19K context

    # the project's own checks, streamed as a table
    /verify    # one row per step with PASS/FAIL and a closing summary; note it
               # ends with a model-written summary, so it costs a small turn

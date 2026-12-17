#!/bin/bash
# Sandbox test for loop.sh adaptive pace (v2d). Every case runs under a throwaway HOME in ${TMPDIR:-/tmp} and a
# SEPARATE tmux server (TMUX_TMPDIR), so it never touches the box's real agent or driver. Takes about 80 s.
# Usage: bash test-pace.sh <dir holding loop.sh and turn-stats.mjs>
# Pace file 5 s, LOOP_MIN_PACE 1 s: a min-pace gap (turn settled -> next prompt) is < 5 s, a full-pace gap >= 5 s.
#   off   no switch: a worked turn naps the full pace and no pace event is written; STOP is honoured in the nap.
#   env   LOOP_ADAPTIVE_PACE=1 with LOOP_POLL/LOOP_QUIET at 8 s and 1.2 s turns: a worked turn's gap stays < 5 s
#         (min pace, adaptive poll and quiet wait); an idle turn (1 tool call) naps the full pace; STOP in that nap.
#   file  ~/.agent/adaptive-pace: worked -> min; idle -> full; errors-only -> backoff, then the next two turns -> full
#         (errors in the last 3 turns), then min again; a continuation with no tool calls -> full; removing the file
#         puts the running driver back on the fixed pace; STOP.
set -u
unset TMUX   # tmux prefers $TMUX's socket to TMUX_TMPDIR: run from a tmux pane, the sandbox would reach the real server
for v in $(compgen -e | grep '^LOOP_'); do unset "$v"; done   # only the settings below apply
[ -f "${1:-}/loop.sh" ] && [ -f "$1/turn-stats.mjs" ] || { echo "usage: bash test-pace.sh <dir with loop.sh and turn-stats.mjs>"; exit 2; }
SRC=$(cd "$1" && pwd); PACE=5; MIN=1; pass=1; cfail=0; CASE=""; T=""; A=""; LPID=""; STOPMS=-1
COMMON="LOOP_NAP_STEP=1 LOOP_BACKOFF_BASE=2 LOOP_MIN_PACE=$MIN LOOP_POLL_ADAPTIVE=1 LOOP_QUIET_ADAPTIVE=1 LOOP_MAX_SECONDS=300"
fail() { echo "FAIL [$CASE] $*"; pass=0; cfail=1; }
waitfor() { local end=$(( $(date +%s) + $1 )); shift; until "$@" 2>/dev/null; do [ "$(date +%s)" -ge "$end" ] && return 1; sleep 0.2; done; }
mine() { [ -n "$LPID" ] && cat "/proc/$LPID/cmdline" 2>/dev/null | tr '\0' ' ' | grep -q "$A/loop.sh"; }   # still our loop?
cleanup() { mine && kill "$LPID"; if [ -n "$T" ] && [ -d "$T" ]; then tmux kill-server 2>/dev/null; rm -rf "$T"; fi; }
trap cleanup EXIT

setup() { # $1 = case name, $2 = ms the mock agent works on each prompt
  CASE=$1; cfail=0; T=$(mktemp -d "${TMPDIR:-/tmp}/pacetest.XXXX") && [ -d "$T" ] || { echo "mktemp failed"; exit 2; }
  export HOME=$T TMUX_TMPDIR=$T/tmux; mkdir -p "$TMUX_TMPDIR"
  A=$T/.agent; mkdir -p "$A/queue" "$A/receipts"; cp "$SRC/loop.sh" "$SRC/turn-stats.mjs" "$A/"
  echo 'Continuation turn {{N}}.' > "$A/continue.template"; echo $PACE > "$A/pace"; echo "$2" > "$A/work-ms"
  : > "$A/out.jsonl"; : > "$A/in.jsonl"
  cat > "$A/send.mjs" <<'EOF'
import {readFileSync, appendFileSync} from 'node:fs';
const [,, file, id] = process.argv;
appendFileSync(process.env.HOME + '/.agent/in.jsonl', JSON.stringify({id, type: 'prompt', message: readFileSync(file, 'utf8')}) + '\n');
EOF
  # Mock agent: answers each prompt by its SCENARIO keyword and logs "<id> <received ms> <settled ms>" to timing.log.
  cat > "$A/mock-agent.mjs" <<'EOF'
import fs from 'node:fs';
const H = process.env.HOME + '/.agent'; const WORK = Number(fs.readFileSync(H + '/work-ms', 'utf8')) || 0;
const count = {}; let seen = 0;
const out = (o) => fs.appendFileSync(H + '/out.jsonl', JSON.stringify(o) + '\n');
const reply = (stopReason, content, extra = {}) => out({type: 'message_end', message: {role: 'assistant', stopReason, content, ...extra}});
const calls = (n) => Array.from({length: n}, () => ({type: 'toolCall'}));
setTimeout(() => process.exit(0), 300000);   // never outlive the test
setInterval(() => {
  const lines = fs.readFileSync(H + '/in.jsonl', 'utf8').split('\n').filter(Boolean);
  for (; seen < lines.length; seen++) {
    const p = JSON.parse(lines[seen]); const recv = Date.now(); const n = count[p.id] = (count[p.id] || 0) + 1;
    setTimeout(() => {
      if (/SCENARIO:error-once/.test(p.message) && n === 1) reply('error', [], {errorMessage: '429: Tokens per minute limit exceeded'});
      else if (/SCENARIO:(worked|error-once)/.test(p.message)) reply('toolUse', [...calls(3), {type: 'text', text: 'ok'}]);
      else if (/SCENARIO:idle/.test(p.message)) reply('toolUse', [...calls(1), {type: 'text', text: 'ok'}]);
      else reply('stop', [{type: 'text', text: 'nothing to do'}]);
      out({type: 'agent_settled'});
      fs.appendFileSync(H + '/timing.log', `${p.id} ${recv} ${Date.now()}\n`);
    }, WORK);
  }
}, 100);
EOF
  echo "tmux new-session -d -s agent 'node $A/mock-agent.mjs'" > "$A/agent.sh"; bash "$A/agent.sh"
}
task() { printf 'SCENARIO:%s\n' "$2" > "$A/queue/$1.txt"; }
start_loop() { ( env "$@" bash "$A/loop.sh" > "$A/loop.log" 2>&1 & echo $! > "$T/pid" ); LPID=$(cat "$T/pid"); }
stop_loop() { # STOP during a nap: the loop must exit within 4 s and send nothing more
  local sent t0; sent=$(wc -l < "$A/in.jsonl"); t0=$(date +%s%N); touch "$A/STOP"
  if waitfor 8 grep -q ' exit$' "$A/loop.log"; then STOPMS=$(( ($(date +%s%N) - t0) / 1000000 )); else STOPMS=-1; fi
  { [ "$STOPMS" -ge 0 ] && [ "$STOPMS" -lt 4000 ]; } || fail "the loop did not exit within 4 s of STOP (${STOPMS} ms)"
  grep -q 'STOP:' "$A/loop.log" || fail "no STOP line in loop.log"
  sleep 1; [ "$(wc -l < "$A/in.jsonl")" -eq "$sent" ] || fail "a prompt was sent after STOP"
  mine && fail "the loop process is still running after STOP"
}
gaps() { awk 'NR > 1 {print id, $2 - s} {id = $1; s = $3}' "$A/timing.log" 2>/dev/null; }   # "<id> <ms>" per turn
gap() { gaps | sed -n "${1}p" | awk -v id="$2" '$1 == id {print $2; f = 1} END {if (!f) print -1}'; }
expect_gap() { # $1 = turn number, $2 = prompt id, $3 = lt|ge, $4 = ms, $5 = why
  local g; g=$(gap "$1" "$2")
  if [ "$g" -lt 0 ]; then fail "no gap after turn $1 ($2); gaps: $(gaps | tr '\n' '|')"
  elif ! [ "$g" -"$3" "$4" ]; then fail "gap after turn $1 ($2) = ${g} ms, want -$3 $4 ($5)"; fi
}
paces() { grep -oE '"event":"pace","task":"[^"]*","detail":"[^"]*"' "$A/loop-state.jsonl" 2>/dev/null \
  | sed -E 's/"event":"pace","task":"([^"]*)","detail":"([^"]*)"/\1: \2/; s/99-continue-[0-9]+/99-continue-N/'; }
teardown() {
  echo "case $CASE: stop ${STOPMS} ms; gaps ms (settled -> next prompt): $(gaps | tr '\n' ' ')"
  paces | sed 's/^/  pace event /'
  [ $cfail = 0 ] || { echo "--- [$CASE] loop.log"; sed -E 's/^\[loop\] [^ ]+ /  /' "$A/loop.log"; }
  cleanup; T=""; LPID=""; STOPMS=-1
}

# off: the default. A worked turn still naps the full pace, and nothing about pace is logged.
setup off 0; task 10-a-worked worked; task 10-b-worked worked
start_loop $COMMON LOOP_POLL=1 LOOP_QUIET=1
waitfor 40 grep -q 'done loop-10-b-worked' "$A/loop.log" || fail "turn b never finished"
stop_loop
[ -z "$(paces)" ] || fail "pace events with the switch off"
grep -q '^\[loop\] [^ ]* pace ' "$A/loop.log" && fail "pace lines in loop.log with the switch off"
expect_gap 1 loop-10-a-worked ge 5000 "switch off: full pace after a worked turn"
teardown

# env: LOOP_ADAPTIVE_PACE=1. LOOP_POLL and LOOP_QUIET are 8 s, so a gap under 5 s after the worked turn also shows
# that the adaptive poll (1 s) and quiet wait (1 s) were used. Turns take 1.2 s, so the poll interval matters.
setup env 1200; task 10-a-worked worked; task 10-b-idle idle
start_loop $COMMON LOOP_ADAPTIVE_PACE=1 LOOP_POLL=8 LOOP_QUIET=8
waitfor 40 grep -q '"event":"pace","task":"10-b-idle"' "$A/loop-state.jsonl" || fail "no pace event for the idle turn"
stop_loop
want="10-a-worked: adaptive 1s (worked: tools=3 err=0)
10-b-idle: full 5s (idle turn: tools=1)"
[ "$(paces)" = "$want" ] || fail "pace events: got [$(paces | tr '\n' '|')]"
expect_gap 1 loop-10-a-worked lt 5000 "min pace, adaptive poll and quiet wait"
teardown

# file: ~/.agent/adaptive-pace, switched off again while the driver runs.
setup file 0; touch "$A/adaptive-pace"
task 10-a-worked worked; task 10-b-idle idle; task 10-c-error error-once; task 10-d-worked worked; task 10-e-worked worked
start_loop $COMMON LOOP_POLL=1 LOOP_QUIET=1
waitfor 70 grep -q '"event":"pace","task":"99-continue-' "$A/loop-state.jsonl" || fail "no pace event for a continuation turn"
rm -f "$A/adaptive-pace"   # the driver is in the 5 s nap; its next turn must run on the fixed pace
waitfor 20 eval '[ "$(grep -c "done loop-99-continue" "$A/loop.log")" -ge 2 ]' || fail "no continuation turn after the switch was removed"
stop_loop
want="10-a-worked: adaptive 1s (worked: tools=3 err=0)
10-b-idle: full 5s (idle turn: tools=1)
10-c-error: full 5s (errors in last 3 turns)
10-d-worked: full 5s (errors in last 3 turns)
10-e-worked: adaptive 1s (worked: tools=3 err=0)
99-continue-N: full 5s (idle turn: tools=0)"
[ "$(paces)" = "$want" ] || fail "pace events: got [$(paces | tr '\n' '|')]"
grep -q 'errors-only turn #1: backing off 4s' "$A/loop.log" || fail "no backoff after the errors-only turn"
grep -q '"event":"retry-later","task":"10-c-error"' "$A/loop-state.jsonl" || fail "the errors-only turn did not keep its task"
expect_gap 1 loop-10-a-worked lt 5000 "worked turn: min pace"
expect_gap 2 loop-10-b-idle ge 5000 "idle turn: full pace"
expect_gap 3 loop-10-c-error ge 4000 "errors-only turn: backoff 4 s"
expect_gap 4 loop-10-c-error ge 5000 "worked, but errors in the last 3 turns: full pace"
expect_gap 5 loop-10-d-worked ge 5000 "worked, but errors in the last 3 turns: full pace"
expect_gap 6 loop-10-e-worked lt 5000 "worked, the error is 3 turns back: min pace"
teardown

[ $pass = 1 ] && echo "PACE TEST: ALL PASS" || echo "PACE TEST: FAIL"

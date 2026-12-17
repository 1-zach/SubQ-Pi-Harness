#!/bin/bash
# Sandbox test for loop.sh v2e spin detection. Throwaway HOME + separate tmux server; unset TMUX so tmux never
# reaches the caller's server.
set -u; unset TMUX; SRC=$1; pass=1
run_case() { # $1 name, $2 mock mode: spin | normal
  T=$(mktemp -d "${TMPDIR:-/tmp}/spintest.XXXX"); export HOME=$T; export TMUX_TMPDIR=$T/tmux; mkdir -p "$TMUX_TMPDIR"
  A=$T/.agent; mkdir -p $A/queue $A/receipts; cp "$SRC/loop.sh" "$SRC/turn-stats.mjs" $A/
  echo 'Continuation turn {{N}}.' > $A/continue.template; echo 1 > $A/pace; : > $A/out.jsonl; : > $A/in.jsonl
  cat > $A/send.mjs <<'E2'
import {readFileSync, appendFileSync} from 'node:fs';
const [,, file, id] = process.argv;
appendFileSync(process.env.HOME + '/.agent/in.jsonl', JSON.stringify({id, type: 'prompt', message: readFileSync(file, 'utf8')}) + '\n');
E2
  cat > $A/mock-agent.mjs <<E2
import fs from 'node:fs';
const H = process.env.HOME + '/.agent'; let seen = fs.readFileSync(H + '/in.jsonl', 'utf8').split('\n').filter(Boolean).length;
fs.appendFileSync(H + '/starts.log', 'start\n');
const o = (x) => fs.appendFileSync(H + '/out.jsonl', JSON.stringify(x) + '\n');
setInterval(() => {
  const lines = fs.readFileSync(H + '/in.jsonl', 'utf8').split('\n').filter(Boolean);
  for (; seen < lines.length; seen++) {
    o({type:'message_end',message:{role:'assistant',stopReason:'toolUse',usage:{input:1000,cacheRead:1000,output:50},content:[{type:'toolCall'}]}});
    if ('$2' === 'normal') o({type:'agent_settled'});
  }
  if ('$2' === 'spin' && seen > 0) o({type:'tool_execution_update',toolCallId:'c1',partialResult:'same text'});
}, 200);
E2
  echo "tmux kill-session -t agent 2>/dev/null; tmux new-session -d -s agent 'node $A/mock-agent.mjs'" > $A/agent.sh
  bash $A/agent.sh; sleep 1
  ( LOOP_QUIET=1 LOOP_POLL=1 LOOP_NAP_STEP=1 LOOP_TURN_TIMEOUT=4 LOOP_SPIN_QUIET=6 LOOP_WEDGE_QUIET=9999 bash $A/loop.sh > $A/loop.log 2>&1 & )
  sleep 25; touch $A/STOP; sleep 4; tmux kill-server 2>/dev/null
  grep -E "spinning|wedged|send|done" $A/loop.log | head -4 >&2; RES="spin=$(grep -c spinning $A/loop.log) wedged=$(grep -c 'wedged' $A/loop-state.jsonl) starts=$(wc -l < $A/starts.log) done=$(grep -c ' done loop-' $A/loop.log)"
  echo "case $1: $RES"; rm -rf "$T"
}
run_case spin spin;     case "$RES" in "spin=0"*) echo "FAIL spin: not detected"; pass=0 ;; esac; case "$RES" in *"starts=1 "*) echo "FAIL spin: agent not restarted"; pass=0 ;; esac
run_case normal normal; case "$RES" in "spin=0 wedged=0 starts=1 "*) ;; *) echo "FAIL normal: $RES"; pass=0 ;; esac
[ $pass = 1 ] && echo "SPIN TEST: ALL PASS" || echo "SPIN TEST: FAIL"

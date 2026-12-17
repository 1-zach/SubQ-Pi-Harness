#!/bin/bash
# Sandbox test for loop.sh v2c context rotation. Throwaway HOME + separate tmux server: never touches the real agent.
# Temp files go under ${TMPDIR:-/tmp}.
# Usage: bash test-rotate.sh <dir holding loop.sh and turn-stats.mjs>
set -u
unset TMUX   # tmux prefers $TMUX's socket to TMUX_TMPDIR: run from a tmux pane, kill-server below would hit the real server
SRC=$1; pass=1
run_case() { # $1 = name, $2 = fresh-ctx-k contents ("" = no file), $3 = ctx tokens per call
  T=$(mktemp -d "${TMPDIR:-/tmp}/rottest.XXXX"); export HOME=$T; export TMUX_TMPDIR=$T/tmux; mkdir -p "$TMUX_TMPDIR"
  A=$T/.agent; mkdir -p $A/queue $A/receipts; cp "$SRC/loop.sh" "$SRC/turn-stats.mjs" $A/
  echo 'Continuation turn {{N}}.' > $A/continue.template; echo 1 > $A/pace; : > $A/out.jsonl; : > $A/in.jsonl
  echo 'REORIENT-BODY' > $A/reorient.template; [ -n "$2" ] && echo "$2" > $A/fresh-ctx-k
  cat > $A/send.mjs <<'E2'
import {readFileSync, appendFileSync} from 'node:fs';
const [,, file, id] = process.argv;
appendFileSync(process.env.HOME + '/.agent/in.jsonl', JSON.stringify({id, type: 'prompt', message: readFileSync(file, 'utf8')}) + '\n');
E2
  cat > $A/mock-agent.mjs <<E2
import fs from 'node:fs';
const H = process.env.HOME + '/.agent'; let seen = fs.readFileSync(H + '/in.jsonl', 'utf8').split('\n').filter(Boolean).length;
fs.appendFileSync(H + '/starts.log', process.argv.slice(2).join(' ') + '\n');
setInterval(() => {
  const lines = fs.readFileSync(H + '/in.jsonl', 'utf8').split('\n').filter(Boolean);
  for (; seen < lines.length; seen++) {
    fs.appendFileSync(H + '/out.jsonl', JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'toolUse',usage:{input:1000,cacheRead:$3,output:500},content:[{type:'toolCall'}]}})+'\n');
    fs.appendFileSync(H + '/out.jsonl', JSON.stringify({type:'agent_settled'})+'\n');
  }
}, 300);
E2
  echo "tmux kill-session -t agent 2>/dev/null; tmux new-session -d -s agent 'node $A/mock-agent.mjs --continue'" > $A/agent.sh
  bash $A/agent.sh; sleep 1
  ( LOOP_QUIET=1 LOOP_POLL=1 LOOP_NAP_STEP=1 bash $A/loop.sh > $A/loop.log 2>&1 & )
  sleep 40; touch $A/STOP; sleep 4; tmux kill-server 2>/dev/null
  rot=$(grep -c fresh-rotate $A/loop-state.jsonl); starts=$(cat $A/starts.log | tr '\n' '|'); reo=$(ls $A/done $A/queue | grep -c reorient)
  echo "case $1: rotations=$rot starts=[$starts] reorient_tasks=$reo ctxlog=$(grep -o 'ctx=[0-9]*K' $A/loop.log | head -2 | tr '\n' ' ')"
  RES="$rot $reo $starts"; rm -rf "$T"
}
run_case big 400 600000
case "$RES" in "1 1 --continue||"*) ;; *) echo "FAIL big: want 1 rotation, 1 reorient, second start without --continue; got: $RES"; pass=0 ;; esac
run_case small 400 100000; case "$RES" in "0 0 --continue|") ;; *) echo "FAIL small: got $RES"; pass=0 ;; esac
run_case off "" 900000;    case "$RES" in "0 0 --continue|") ;; *) echo "FAIL off: got $RES"; pass=0 ;; esac
[ $pass = 1 ] && echo "ROTATE TEST: ALL PASS" || echo "ROTATE TEST: FAIL"

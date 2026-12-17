#!/bin/bash
# Sandbox test for loop.sh v2f mail batching. Throwaway HOME + separate tmux server; unset TMUX.
set -u; unset TMUX; SRC=$1; pass=1
T=$(mktemp -d "${TMPDIR:-/tmp}/mailtest.XXXX"); export HOME=$T; export TMUX_TMPDIR=$T/tmux; mkdir -p "$TMUX_TMPDIR"
A=$T/.agent; mkdir -p $A/queue $A/receipts; cp "$SRC/loop.sh" "$SRC/turn-stats.mjs" $A/
echo 'Continuation turn {{N}}.' > $A/continue.template; echo 1 > $A/pace; : > $A/out.jsonl; : > $A/in.jsonl
cat > $A/send.mjs <<'E2'
import {readFileSync, appendFileSync} from 'node:fs';
const [,, file, id] = process.argv;
appendFileSync(process.env.HOME + '/.agent/in.jsonl', JSON.stringify({id, type: 'prompt', message: readFileSync(file, 'utf8')}) + '\n');
E2
cat > $A/mock-agent.mjs <<'E2'
import fs from 'node:fs';
const H = process.env.HOME + '/.agent'; let seen = 0;
setInterval(() => { const lines = fs.readFileSync(H + '/in.jsonl', 'utf8').split('\n').filter(Boolean);
  for (; seen < lines.length; seen++) { fs.appendFileSync(H + '/out.jsonl', JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'toolUse',usage:{input:10,output:5},content:[{type:'toolCall'}]}})+'\n' + JSON.stringify({type:'agent_settled'})+'\n'); } }, 200);
E2
echo "tmux new-session -d -s agent 'node $A/mock-agent.mjs'" > $A/agent.sh; bash $A/agent.sh; sleep 1
printf 'Task A (not mail)\n' > $A/queue/10-a.txt
for i in 1 2 3; do printf 'MAIL BODY %s\n' $i > $A/queue/50-mail-100$i.txt; done
( LOOP_QUIET=1 LOOP_POLL=1 LOOP_NAP_STEP=1 bash $A/loop.sh > $A/loop.log 2>&1 & )
sleep 15; touch $A/STOP; sleep 3; tmux kill-server 2>/dev/null
sends=$(node -e 'const fs=require("fs");const L=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").map(JSON.parse);console.log(L.map(x=>x.id).join(" "));const m=L.find(x=>x.id.includes("50-mail"));console.log("MAILMSG:"+(m?m.message.replace(/\n/g,"|"):""))' $A/in.jsonl)
echo "$sends"; grep -E "merged" $A/loop.log
echo "$sends" | head -1 | grep -q "loop-10-a loop-50-mail-1001 loop-99-continue" || { echo "FAIL order/one mail turn"; pass=0; }
echo "$sends" | grep -c "loop-50-mail" | grep -qx 1 || { echo "FAIL more than one mail turn"; pass=0; }
for i in 1 2 3; do echo "$sends" | grep -q "MAIL BODY $i" || { echo "FAIL body $i missing"; pass=0; }; done
[ "$(ls $A/done | grep -c merged)" = 2 ] || { echo "FAIL want 2 merged files in done/"; pass=0; }
[ $pass = 1 ] && echo "MAIL TEST: ALL PASS" || echo "MAIL TEST: FAIL"; rm -rf "$T"

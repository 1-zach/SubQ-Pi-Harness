#!/bin/bash
# Sandbox test for loop.sh v2. It runs under a throwaway HOME and a SEPARATE tmux server (TMUX_TMPDIR),
# so it never touches the box's real agent or driver. Temp files go under ${TMPDIR:-/tmp}.
# Usage: bash test-loop.sh <dir holding loop.sh and turn-stats.mjs>
set -u
unset TMUX   # tmux prefers $TMUX's socket to TMUX_TMPDIR: run from a tmux pane, kill-server below would hit the real server
SRC=$1; T=$(mktemp -d "${TMPDIR:-/tmp}/looptest.XXXX"); export HOME=$T; export TMUX_TMPDIR=$T/tmux; mkdir -p "$TMUX_TMPDIR"
A=$T/.agent; mkdir -p $A/queue $A/receipts
cp "$SRC/loop.sh" "$SRC/turn-stats.mjs" $A/
echo 'Continuation turn {{N}}.' > $A/continue.template; echo 5 > $A/pace; : > $A/out.jsonl; : > $A/in.jsonl
cat > $A/send.mjs <<'EOF'
import {readFileSync, appendFileSync} from 'node:fs';
const [,, file, id] = process.argv;
appendFileSync(process.env.HOME + '/.agent/in.jsonl', JSON.stringify({id, type: 'prompt', message: readFileSync(file, 'utf8')}) + '\n');
console.log('sent', id);
EOF
# Mock agent: answers each new prompt according to a SCENARIO keyword in the message.
cat > $A/mock-agent.mjs <<'EOF'
import fs from 'node:fs';
const H = process.env.HOME + '/.agent'; let seen = 0;
const out = (o) => fs.appendFileSync(H + '/out.jsonl', JSON.stringify(o) + '\n');
setInterval(() => {
  const lines = fs.readFileSync(H + '/in.jsonl', 'utf8').split('\n').filter(Boolean);
  for (; seen < lines.length; seen++) {
    const p = JSON.parse(lines[seen]); const msg = p.message;
    globalThis.cnt = globalThis.cnt || {}; const key = msg.slice(0, 40); cnt[key] = (cnt[key] || 0) + 1;
    if (/SCENARIO:error-once/.test(msg) && cnt[key] > 1) { const r = (msg.match(/receipts\/([A-Za-z0-9._-]+\.md)/) || [])[1]; if (r) fs.writeFileSync(H + "/receipts/" + r, "STATUS: DONE\n"); out({type: "message_end", message: {role: "assistant", stopReason: "toolUse", content: [{type: "toolCall"}]}}); }
    else if (/SCENARIO:error/.test(msg)) {
      out({type: 'message_end', message: {role: 'assistant', stopReason: 'error', errorMessage: '429: Tokens per minute limit exceeded'}});
    } else if (/SCENARIO:degenerate/.test(msg)) {
      out({type: 'message_end', message: {role: 'assistant', stopReason: 'stop', content: [{type: 'text', text: '<invoke name="bash"><parameter name="command">ls'}]}});
    } else {
      const r = (msg.match(/receipts\/([A-Za-z0-9._-]+\.md)/) || [])[1];
      if (/SCENARIO:receipt/.test(msg) && r) fs.writeFileSync(H + '/receipts/' + r, 'STATUS: DONE\n');
      out({type: 'message_end', message: {role: 'assistant', stopReason: 'toolUse', content: [{type: 'toolCall'}, {type: 'text', text: 'ok'}]}});
    }
    out({type: 'agent_settled'});
  }
}, 500);
EOF
echo "tmux new-session -d -s agent 'node $A/mock-agent.mjs'" > $A/agent.sh
bash $A/agent.sh
printf 'SCENARIO:receipt\nReceipt: ~/.agent/receipts/t1-receipt.md\n' > $A/queue/10-a-good.txt
printf 'SCENARIO:error-once\nReceipt: ~/.agent/receipts/t2.md\n' > $A/queue/10-b-error.txt
printf 'SCENARIO:degenerate\n' > $A/queue/10-c-degen.txt
printf 'no scenario: a normal multi-turn task\n' > $A/queue/10-d-normal.txt
export LOOP_QUIET=1 LOOP_POLL=1 LOOP_NAP_STEP=1 LOOP_BACKOFF_BASE=2
( bash $A/loop.sh > $A/loop.log 2>&1 & echo $! > $T/pid )
# Expected order: a (receipt), b (errors -> redo), the redo of b (errors -> failed), c (degenerate -> redo),
# the redo of c (-> failed), d (normal, no receipt -> done), then continuation turns.
for i in $(seq 1 90); do sleep 1; ls $A/failed 2>/dev/null | grep -q 10-c-degen && ls $A/done | grep -q 10-d-normal && break; done
touch $A/STOP; sleep 4
echo "--- loop.log"; cat $A/loop.log
echo "--- done/";   ls $A/done | sed 's/-[0-9]*$//' | sort
echo "--- failed/"; ls $A/failed | sed 's/-[0-9]*$//'
echo "--- queue/";  ls $A/queue
echo "--- states";  grep -oE '"event":"[a-z-]+","task":"[^"]*","detail":"[^"]*"' $A/loop-state.jsonl
pass=1
ls $A/done | grep -q '^10-a-good' || { echo "FAIL a not done"; pass=0; }
ls $A/done | grep -q '^10-b-error' || { echo "FAIL b (rate-limited once) not done after retry"; pass=0; }; ls $A/failed | grep -q 10-b-error && { echo "FAIL b wrongly failed"; pass=0; }
ls $A/failed | grep -q '^00-redo-10-c-degen' || { echo "FAIL c not failed after redo"; pass=0; }
ls $A/done | grep -q '^10-d-normal' || { echo "FAIL d not done"; pass=0; }
grep -q 'STOP:' $A/loop.log || { echo "FAIL loop did not stop on STOP"; pass=0; }
grep -q 'backing off' $A/loop.log || { echo "FAIL no backoff after errors-only turn"; pass=0; }
tmux kill-server 2>/dev/null; [ $pass = 1 ] && echo "ALL PASS" || echo "SOME FAILED"; rm -rf $T

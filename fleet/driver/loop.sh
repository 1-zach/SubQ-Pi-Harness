#!/bin/bash
# loop.sh v2 (2026-12-15): the box driver. It feeds queued task files, one per turn, to the persistent Pi RPC
# agent (tmux "agent", fed through in.jsonl by send.mjs) and supervises each turn.
#
# Changes from v1, from the orchestration review of 12-08..12-15:
#   - A turn's outcome is read from out.jsonl after a byte offset by turn-stats.mjs. v1 ran
#     "grep -c agent_settled" over the whole out.jsonl (hundreds of MB) every 15 s.
#   - Abnormal turns no longer silently consume a queued task. A turn is abnormal when it:
#     ended during a compaction within 120 s, wrote tool calls as text or wedged. If the task's receipt is
#     then missing, the task is re-queued once as 00-redo-<task>.txt, then moved to failed/ with the reason.
#     (a box lost a task this way on 12-14.) A turn that only hit rate-limit errors keeps its task in the queue
#     (no attempt is spent) and the loop backs off.
#   - A normal turn with no receipt is a multi-turn task in progress: moved to done/ as before, but logged.
#   - Turns that only hit errors back off exponentially (60 s .. 15 min) instead of firing again after
#     the normal pace. This stops 429 storms from burning quota.
#   - A wedged turn (no output for 15 min after the 60-min timeout) restarts the agent and re-queues the task.
#     v1 moved the task to done/ and sent the next prompt into a busy agent.
#   - STOP is honoured during every wait and sleep, not only between turns.
#   - A restart after a STOP exit is logged to stop-audit.log, so an unexplained resume leaves a trace.
#   - Every transition is appended to loop-state.jsonl.
#   - Repeated text-only tool calls (a degenerate session) raise ALERT-degenerate for the heartbeat and the
#     orchestrator. A fresh session is not forced here; LOOP_AUTO_FRESH=1 opts in.
# v2c (2026-12-16): context rotation. If ~/.agent/fresh-ctx-k holds a number N, a normal turn whose last call
#   read >= N K tokens of context ends the session: pi restarts WITHOUT --continue and a reorient task is queued
#   (~/.agent/reorient.template). At most one rotation per LOOP_FRESH_GAP s (3600). No file = off. Long histories of
#   one-call turns teach the model to keep making one call per response; fresh sessions measured 5-10x less
#   context per output token (orch perf-study, 2026-12-16).
# v2d (2026-12-16): adaptive pace, opt-in (LOOP_ADAPTIVE_PACE=1 or the file ~/.agent/adaptive-pace, read every turn).
#   A normal turn with no errors and >= 2 tool calls naps LOOP_MIN_PACE s (10) instead of the pace file. A turn with
#   errors, an idle turn (< 2 tool calls), an abnormal turn, or any turn within 3 turns of an error naps the pace file;
#   errors-only turns keep the backoff. Turns are polled every LOOP_POLL_ADAPTIVE s (5) and the quiet wait is
#   LOOP_QUIET_ADAPTIVE s (10) once this driver has seen a turn settle. Switch off = v2c exactly. A 24 h profile found
#   the idle time between turns at pace 120 was the largest time sink (one box: 10.3 h idle vs 7.6 h of model time).
# v2e (2026-12-17): spin detection. A turn counts as wedged also when it is past LOOP_TURN_TIMEOUT and no new model
#   call has finished (ok+err from turn-stats) for LOOP_SPIN_QUIET s (2700, above the 30 min bash timeout), even if
#   out.jsonl keeps growing. Seen live: pi wrote the same tool_execution_update 12x/s for 2 h after a finished cat
#   (34 KB/s, no model calls), which the mtime-based wedge check never caught.
# v2f (2026-12-17): mail batching. When the next task is a mail task (50-mail-*), every other queued mail task is
#   appended to it and moved to done/ as <name>-merged-<ts>, so N queued messages cost one turn, not N (mail was
#   15-28% of turns on the busiest boxes, each turn re-reading ~100K+ tokens of context for one short message).
set -u
H="$HOME/.agent"; OUT="$H/out.jsonl"; STATS="$H/turn-stats.mjs"
MAX=${LOOP_MAX_SECONDS:-604800}; DEADLINE=$(( $(date +%s) + MAX ))
TURN_TIMEOUT=${LOOP_TURN_TIMEOUT:-3600}; WEDGE_QUIET=${LOOP_WEDGE_QUIET:-900}
mkdir -p "$H/queue" "$H/done" "$H/failed" "$H/receipts"
log() { echo "[loop] $(date -Is) $*"; }
state() { printf '{"ts":"%s","event":"%s","task":"%s","detail":"%s"}\n' "$(date -Is)" "$1" "${2:-}" "${3:-}" >> "$H/loop-state.jsonl"; }
stopped() { [ -e "$H/STOP" ]; }
# Sleep N seconds in 15 s steps (or steps of $2); return 1 as soon as STOP appears.
nap() { local n=$1 s=${2:-${LOOP_NAP_STEP:-15}}; while [ "$n" -gt 0 ]; do stopped && return 1; sleep "$s"; n=$((n-s)); done; return 0; }
# Stable task key: redo prefixes never change it.
key() { local b=$1; while :; do case "$b" in 00-redo-*) b=${b#00-redo-} ;; *) break ;; esac; done; echo "$b"; }
# The receipt a task names ("Receipt: ~/.agent/receipts/X.md"), else receipts/<key>.md.
receipt_of() { local r; r=$(grep -oE 'receipts/[A-Za-z0-9._-]+\.md' "$1" 2>/dev/null | tail -1); echo "$H/${r:-receipts/$2.md}"; }
receipt_ok() { [ -s "$1" ] && [ "$(stat -c %Y "$1")" -ge "$2" ]; }   # any fresh, non-empty receipt (formats vary)

log "start v2 budget ${MAX}s"
last=$(tail -1 "$H/loop-state.jsonl" 2>/dev/null)
case "$last" in *'"event":"stop"'*) echo "$(date -Is) driver started after a STOP exit; STOP is now $( [ -e "$H/STOP" ] && echo present || echo ABSENT - someone removed it)" >> "$H/stop-audit.log"; state resume-after-stop ;; esac
errstreak=0; degen=0; lastfresh=$(cat "$H/fresh-last" 2>/dev/null || echo 0)
turns=0; lasterr=-9   # adaptive pace: turns this driver has seen, and the last one with errors

while :; do
  if stopped; then log "STOP: $(head -c 300 "$H/STOP")"; state stop "" "$(head -c 120 "$H/STOP" | tr '\n"' '  ')"; break; fi
  if [ "$(date +%s)" -gt "$DEADLINE" ]; then log "deadline reached"; state deadline; break; fi
  if ! tmux has-session -t agent 2>/dev/null; then log "agent session gone, restarting"; state agent-restart; bash "$H/agent.sh"; sleep 10; fi

  task=$(ls "$H/queue"/*.txt 2>/dev/null | sort | head -1)
  if [ -z "$task" ]; then
    n=$(( $(ls "$H/done" 2>/dev/null | wc -l) + 1 ))
    sed "s/{{N}}/$n/" "$H/continue.template" > "$H/queue/99-continue-$n.txt"
    task="$H/queue/99-continue-$n.txt"
  fi
  # Adaptive pace (v2d) is switched per turn, like fresh-ctx-k. It shortens the poll, and the quiet wait once this
  # driver has seen a turn settle (the first turn after a driver start keeps LOOP_QUIET: a turn may be in flight).
  ap=0; { [ "${LOOP_ADAPTIVE_PACE:-0}" = 1 ] || [ -e "$H/adaptive-pace" ]; } && ap=1
  qwait=${LOOP_QUIET:-45}; poll=${LOOP_POLL:-15}
  if [ "$ap" = 1 ]; then poll=${LOOP_POLL_ADAPTIVE:-5}; [ "$turns" -gt 0 ] && qwait=${LOOP_QUIET_ADAPTIVE:-10}; fi
  # Mail batching (v2f): fold every other queued mail task into this one.
  case "$(basename "$task")" in 50-mail-*)
    others=$(ls "$H/queue"/50-mail-*.txt 2>/dev/null | sort | grep -vxF "$task")
    if [ -n "$others" ]; then
      nm=1; mt=$(mktemp); { echo "SEVERAL MAIL MESSAGES (merged by loop.sh): handle all of them in this turn."; echo; cat "$task"; } > "$mt"
      for f in $others; do { echo; echo "----- next message ($(basename "$f" .txt)) -----"; cat "$f"; } >> "$mt"; mv "$f" "$H/done/$(basename "$f" .txt)-merged-$(date +%s)"; nm=$((nm+1)); done
      cat "$mt" > "$task"; rm -f "$mt"; log "merged $nm mail tasks into one turn"; state mail-merge "$(basename "$task" .txt)" "$nm"
    fi ;;
  esac
  # Let the agent go quiet first (a turn still streaming would interleave with the new prompt).
  while [ $(( $(date +%s) - $(stat -c %Y "$OUT" 2>/dev/null || echo 0) )) -lt "$qwait" ]; do stopped && break; sleep 5; done
  stopped && continue

  base=$(basename "$task" .txt); k=$(key "$base"); id="loop-$base"
  off=$(stat -c %s "$OUT" 2>/dev/null || echo 0); t0=$(date +%s)
  log "send $id"; state send "$base"
  if ! node "$H/send.mjs" "$task" "$id"; then log "send failed"; state send-failed "$base"; nap 30; continue; fi

  waited=0; outcome=settled; lastcalls=-1; lastprog=$(date +%s)
  while :; do
    st=$(node "$STATS" "$OUT" "$off" 2>/dev/null)
    case "$st" in *settled=1*) break ;; esac
    nok=$(printf '%s' "$st" | grep -oE '(^| )ok=[0-9]+' | cut -d= -f2); nerr=$(printf '%s' "$st" | grep -oE '(^| )err=[0-9]+' | cut -d= -f2); nc=$(( ${nok:-0} + ${nerr:-0} ))
    if [ "$nc" -ne "$lastcalls" ]; then lastcalls=$nc; lastprog=$(date +%s); fi
    if [ "$waited" -ge "$TURN_TIMEOUT" ] && [ $(( $(date +%s) - lastprog )) -ge ${LOOP_SPIN_QUIET:-2700} ]; then outcome=wedged; log "$id spinning: no model call finished for ${LOOP_SPIN_QUIET:-2700}s while out.jsonl kept changing"; break; fi
    if [ "$waited" -ge "$TURN_TIMEOUT" ]; then
      quiet=$(( $(date +%s) - $(stat -c %Y "$OUT" 2>/dev/null || echo 0) ))
      if [ "$quiet" -ge "$WEDGE_QUIET" ]; then outcome=wedged; break; fi
    fi
    sleep "$poll"; waited=$((waited+poll))
  done
  st=$(node "$STATS" "$OUT" "$off" 2>/dev/null); dur=$(( $(date +%s) - t0 ))
  v() { printf '%s' "$st" | grep -oE "(^| )$1=[0-9]+" | cut -d= -f2; }
  ok=$(v ok); err=$(v err); tools=$(v tools); comp=$(v compaction); dg=$(v degenerate)
  ctxk=$(v ctxk)
  ok=${ok:-0}; err=${err:-0}; tools=${tools:-0}; comp=${comp:-0}; dg=${dg:-0}; ctxk=${ctxk:-0}
  turns=$((turns+1)); [ "$err" -gt 0 ] && lasterr=$turns

  abnormal=""
  [ "$outcome" = wedged ] && abnormal="wedged"
  [ -z "$abnormal" ] && [ "$ok" -eq 0 ] && [ "$err" -gt 0 ] && abnormal="errors-only($err)"
  [ -z "$abnormal" ] && [ "$comp" -eq 1 ] && [ "$dur" -lt 120 ] && abnormal="compaction-cut"
  [ -z "$abnormal" ] && [ "$dg" -eq 1 ] && abnormal="degenerate"

  if [ "$dg" -eq 1 ]; then degen=$((degen+1)); else degen=0; fi
  if [ "$degen" -ge 3 ]; then
    echo "$(date -Is) $degen consecutive turns wrote tool calls as text (last: $base)" >> "$H/ALERT-degenerate"
    state alert-degenerate "$base" "$degen"
    if [ "${LOOP_AUTO_FRESH:-0}" = 1 ]; then log "degenerate session: fresh session (LOOP_AUTO_FRESH=1)"; sed "s/ --continue//" "$H/agent.sh" > /tmp/agent-fresh.sh; bash /tmp/agent-fresh.sh; sleep 20; degen=0; fi
  fi
  if [ "$outcome" = wedged ]; then log "$id wedged (no output ${WEDGE_QUIET}s after ${TURN_TIMEOUT}s): restarting the agent"; state wedged "$base"; bash "$H/agent.sh"; sleep 20; fi

  case "$base" in
    99-continue-*) [ -f "$task" ] && mv "$task" "$H/done/$base-$(date +%s)" ;;
    *)
      rc=$(receipt_of "$task" "$k")
      if receipt_ok "$rc" "$t0"; then
        [ -f "$task" ] && mv "$task" "$H/done/$base-$(date +%s)"; state done "$base" "receipt"
      elif [ "${abnormal#errors-only}" != "$abnormal" ]; then
        log "$id: errors only (rate limits), kept in the queue for the next turn"; state retry-later "$base" "$abnormal"
      elif [ -n "$abnormal" ]; then
        case "$base" in
          00-redo-*) [ -f "$task" ] && mv "$task" "$H/failed/$base-$(date +%s)"; log "$id failed again ($abnormal): moved to failed/"; state failed "$base" "$abnormal" ;;
          *) { echo "RETRY (loop.sh): the previous turn for this task ended abnormally ($abnormal) before a receipt was written. Re-read the task and finish it."; echo; cat "$task"; } > "$H/queue/00-redo-$base.txt"; rm -f "$task"; log "$id abnormal ($abnormal), no receipt: re-queued once as 00-redo-$base"; state requeue "$base" "$abnormal" ;;
        esac
      else
        [ -f "$task" ] && mv "$task" "$H/done/$base-$(date +%s)"; state done "$base" "no-receipt-yet"
      fi ;;
  esac
  # Adaptive pace (v2d): the nap after this turn. Logged before the done line, so a turn boundary still ends with
  # " done loop-" (install-v2c and reload-at-boundary wait for that line). Errors-only turns keep the backoff below.
  pp=""
  if [ "$ap" = 1 ] && ! { [ "$ok" -eq 0 ] && [ "$err" -gt 0 ]; }; then
    pp=$(cat "$H/pace" 2>/dev/null | tr -d ' \t\r\n'); case "$pp" in ''|*[!0-9]*) pp=300 ;; esac
    if [ -n "$abnormal" ]; then why="abnormal: $abnormal"
    elif [ "$err" -gt 0 ]; then why="errors this turn: err=$err"
    elif [ $((turns - lasterr)) -lt 3 ]; then why="errors in last 3 turns"
    elif [ "$tools" -lt 2 ]; then why="idle turn: tools=$tools"
    else why=""; fi
    if [ -z "$why" ]; then pm=adaptive; mp=${LOOP_MIN_PACE:-10}; [ "$mp" -lt "$pp" ] && pp=$mp; why="worked: tools=$tools err=0"; else pm=full; fi
    log "pace $pm ${pp}s ($why)"; state pace "$base" "$pm ${pp}s ($why)"
  fi
  log "done $id after ${dur}s ok=$ok err=$err tools=$tools ctx=${ctxk}K${abnormal:+ abnormal=$abnormal}"

  # Context rotation (v2c): a normal turn that read >= fresh-ctx-k K tokens ends the session.
  fk=$(tr -cd '0-9' < "$H/fresh-ctx-k" 2>/dev/null)
  if [ -n "$fk" ] && [ -z "$abnormal" ] && [ "$ctxk" -ge "$fk" ] && [ $(( $(date +%s) - lastfresh )) -ge ${LOOP_FRESH_GAP:-3600} ] && ! stopped; then
    lastfresh=$(date +%s); echo "$lastfresh" > "$H/fresh-last"
    log "context ${ctxk}K >= ${fk}K: fresh session"; state fresh-rotate "$base" "${ctxk}K"
    rt="$H/reorient.template"; [ -s "$rt" ] || rt=/dev/null
    { echo "FRESH SESSION (loop.sh context rotation at ${ctxk}K, $(date -u +%FT%TZ)). Nothing on disk was lost."; cat "$rt"; } > "$H/queue/00-00-00-reorient-$lastfresh.txt"
    sed "s/ --continue//" "$H/agent.sh" > "$H/agent-fresh.sh"; bash "$H/agent-fresh.sh"; sleep 20
  fi

  if [ "$ok" -eq 0 ] && [ "$err" -gt 0 ]; then
    errstreak=$((errstreak+1)); b=$(( ${LOOP_BACKOFF_BASE:-60} * (1 << (errstreak < 4 ? errstreak : 4)) )); [ "$b" -gt 900 ] && b=900
    log "errors-only turn #$errstreak: backing off ${b}s"; nap "$b" || continue
  elif [ -n "$pp" ]; then
    errstreak=0; ns=${LOOP_NAP_STEP:-15}; [ "$pp" -gt 0 ] && [ "$pp" -lt "$ns" ] && ns=$pp; nap "$pp" "$ns" || continue
  else
    errstreak=0; nap "$(cat "$H/pace" 2>/dev/null || echo 300)" || continue
  fi
done
log "exit"
state exit

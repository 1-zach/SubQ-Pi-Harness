#!/usr/bin/env bash
set -euo pipefail

# Usage:
# ./bin/pi-hermes-dispatch.sh <task-id> <mode: monorepo|standard> <budget-usd> "<prompt>" [max-turns] [timeout-seconds]
#
# Thin wrapper around bin/pi-rpc-worker.mjs. The task runs headlessly through `pi --mode rpc`
# in <repo>/.pi/worktrees/<task-id> on branch auto/<task-id> (the primary checkout is never
# touched) and the worker's JSON receipt is printed on stdout. Milestones go to stderr; the raw
# RPC event stream is kept in <repo>/.pi/worktrees/_logs/<task-id>.events.jsonl.
# Exit codes are the worker's: 0 completed, 1 failed, 2 usage error, 124 timed out.
#
# Optional environment overrides:
#   PI_MODEL                parent orchestrator model (overrides the mode default)
#   PI_THINKING             parent thinking level
#   PI_ALLOW_TOOLS          comma-separated tool allowlist for a trimmed autonomous run
#   PI_HARNESS_MODE         passed to pi as --harness-mode (only when set)
#   PI_ORCHESTRATOR_LOCK=0  drop --orchestrator-lock (on by default, as before)
#   PI_BASE                 base ref for a new task branch (default origin/HEAD, else HEAD)
#   PI_REPO                 repository to work on (default: git toplevel of the current directory)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ "$#" -lt 4 ]; then
  echo "missing arguments: need <task-id> <mode> <budget-usd> <prompt> [max-turns] [timeout-seconds]" >&2
  exit 2
fi
TASK_ID="$1"
if [ "$#" -gt 6 ]; then
  echo "too many arguments: expected <task-id> <mode> <budget-usd> <prompt> [max-turns] [timeout-seconds], got $#" >&2
  exit 2
fi
MODE="${2:-standard}"
BUDGET_USD="${3:-3.50}"
TASK_PROMPT="$4"
MAX_TURNS="${5:-50}"
TIMEOUT_SECONDS="${6:-3600}"

case "${MODE}" in
  monorepo|standard) ;;
  *) echo "mode must be monorepo or standard, got '${MODE}'" >&2; exit 2 ;;
esac

REPO_ROOT="${PI_REPO:-$(git rev-parse --show-toplevel)}"

# Select parent orchestrator model + thinking level by workload profile
if [[ "${MODE}" == "monorepo" ]]; then
  ORCH_MODEL="${PI_MODEL:-subq/subq-savant-1.4}"
  ORCH_THINKING="${PI_THINKING:-high}"
else
  ORCH_MODEL="${PI_MODEL:-anthropic/claude-sonnet-5-5}"
  ORCH_THINKING="${PI_THINKING:-medium}"
fi

if ! [[ "${TIMEOUT_SECONDS}" =~ ^[0-9]+$ ]] || [ "${TIMEOUT_SECONDS}" -eq 0 ]; then
  echo "timeout-seconds must be a positive integer, got '${TIMEOUT_SECONDS}'" >&2
  exit 2
fi
TIMEOUT_MIN="$(awk -v s="${TIMEOUT_SECONDS}" 'BEGIN { printf "%.4f", s / 60 }')"

WORKER_ARGS=(
  --repo "${REPO_ROOT}"
  --task "${TASK_PROMPT}"
  --branch "${TASK_ID}"
  --model "${ORCH_MODEL}"
  --thinking "${ORCH_THINKING}"
  --timeout-min "${TIMEOUT_MIN}"
  --budget-usd "${BUDGET_USD}"
  --max-session-turns "${MAX_TURNS}"
  --event-log "${REPO_ROOT}/.pi/worktrees/_logs/${TASK_ID}.events.jsonl"
  --pi-arg=--approve
)
if [ -n "${PI_BASE:-}" ]; then
  WORKER_ARGS+=(--base "${PI_BASE}")
fi
if [ -n "${PI_HARNESS_MODE:-}" ]; then
  WORKER_ARGS+=(--harness-mode "${PI_HARNESS_MODE}")
fi
if [ "${PI_ORCHESTRATOR_LOCK:-1}" != "0" ]; then
  WORKER_ARGS+=(--pi-arg=--orchestrator-lock)
fi
if [ -n "${PI_ALLOW_TOOLS:-}" ]; then
  WORKER_ARGS+=(--pi-arg=--tools "--pi-arg=${PI_ALLOW_TOOLS}")
fi

exec node "${SCRIPT_DIR}/pi-rpc-worker.mjs" "${WORKER_ARGS[@]}"

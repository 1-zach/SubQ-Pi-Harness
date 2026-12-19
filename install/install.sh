#!/usr/bin/env bash
# Install or update the SubQ harness config on this machine (idempotent).
#   install/install.sh [--profile cli|pots] [--role dev|cli|pots] [--extras a,b] [--dry-run]
# --extras adds opt-in package groups from config/settings.fragment.json
# "packagesExtras" (see docs/box-bootstrap.md); a later run without it keeps them.
set -euo pipefail
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
profile=cli role="" dry="" extras=""
while [ $# -gt 0 ]; do
  case "$1" in
    --profile) [ $# -ge 2 ] && [ -n "$2" ] || { echo "--profile needs cli or pots" >&2; exit 2; }; profile="$2"; shift 2 ;;
    --role) [ $# -ge 2 ] && [ -n "$2" ] || { echo "--role needs dev, cli or pots" >&2; exit 2; }; role="$2"; shift 2 ;;
    --extras) [ $# -ge 2 ] && [ -n "$2" ] || { echo "--extras needs a comma-separated list" >&2; exit 2; }; extras="$2"; shift 2 ;;
    --dry-run) dry="--dry-run"; shift ;;
    --help|-h) echo "Usage: install.sh [--profile cli|pots] [--role dev|cli|pots] [--extras a,b] [--dry-run]"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
command -v node >/dev/null || { echo "Node.js 22.19+ is required (Pots machines: 24+)." >&2; exit 1; }
node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=19)?0:1)' || { echo "Node.js 22.19+ is required; found $(node -v)" >&2; exit 1; }
command -v pi >/dev/null || { echo "Pi is not installed. Install it with the managed installer from https://pi.dev, then re-run." >&2; exit 1; }
args=("$repo/install/merge-config.mjs" --profile "$profile")
[ -n "$role" ] && args+=(--role "$role")
[ -n "$extras" ] && args+=(--extras "$extras")
[ -n "$dry" ] && args+=(--dry-run)
node "${args[@]}"
[ -n "$dry" ] && exit 0
[ "$role" = "dev" ] && git -C "$repo" config core.hooksPath .githooks
echo "Starting Pi once so it installs any newly configured packages..."
pi --list-models </dev/null >/dev/null 2>&1 || true
echo
echo "Checklist (only you can do these):"
[ -z "${SUBQ_API_KEY:-}" ] && echo "  - Set SUBQ_API_KEY (or add a subq key with pi login)"
echo "  - Anthropic: pi login anthropic (or ANTHROPIC_API_KEY)"
[ -z "${DEEPINFRA_API_KEY:-}" ] && echo "  - Optional: set DEEPINFRA_API_KEY to enable DeepSeek, MiMo, Kimi and GLM"
[ -z "${GITHUB_MCP_TOKEN:-}" ] && echo "  - Optional: set GITHUB_MCP_TOKEN and enable the github server in ~/.pi/agent/mcp.json"
echo "  - MCP sign-ins: /mcp-auth notion (Slack needs a registered Slack app)"
echo "Tip: node install/setup.mjs asks for the keys and saves them in Pi's auth.json."

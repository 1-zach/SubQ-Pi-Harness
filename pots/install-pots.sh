#!/usr/bin/env bash
# install-pots.sh: install the SubQ Pots kit on a dedicated Pots machine (Linux or macOS; Git Bash works too).
#
#   ./pots/install-pots.sh --yes-this-is-a-pots-machine [--pots-version=X.Y.Z]
#
# It refuses, and changes nothing, when:
#   * --yes-this-is-a-pots-machine is missing;
#   * <agent dir>/state/machine-role.json says "role":"dev", or exists but cannot be read (fails closed);
#     the agent dir is $PI_CODING_AGENT_DIR, or ~/.pi/agent;
#   * it runs as root (or from an elevated shell on Windows).
# Then it checks Node 24+, installs the pinned pi-durable-bot globally for this user, copies templates without
# overwriting, and PRINTS the steps a human runs. It never runs pots itself, and never runs `pots admin --setup`.
set -euo pipefail

PINNED_VERSION="0.9.1"   # pi-durable-bot; npm latest on 2026-12-07. Bump after reading the changelog.

KIT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$KIT_DIR/.." && pwd)"

refuse() { printf 'install-pots: REFUSING: %s\n' "$*" >&2; exit 2; }
die() { printf 'install-pots: ERROR: %s\n' "$*" >&2; exit 1; }
say() { printf 'install-pots: %s\n' "$*"; }

usage() {
  cat <<'EOF'
Usage: install-pots.sh --yes-this-is-a-pots-machine [--pots-version=X.Y.Z]

Installs pi-durable-bot (Pots) and the SubQ Pots kit on a dedicated Pots machine, as a standard (non-root) user.
Never run it on a development machine.
EOF
}

confirmed=0
version="$PINNED_VERSION"
for arg in "$@"; do
  case "$arg" in
    --yes-this-is-a-pots-machine) confirmed=1 ;;
    --pots-version=*) version="${arg#*=}" ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown argument: $arg" ;;
  esac
done

# --- Guard 1: explicit confirmation -----------------------------------------------------------------------------
if [ "$confirmed" != 1 ]; then
  refuse "pass --yes-this-is-a-pots-machine to confirm this is a dedicated Pots machine. Pots gets full control of the computer with no approval step; never install it on a development machine."
fi

# --- Guard 2: machine role (fails closed) ---------------------------------------------------------------------------
home="${HOME:-}"
[ -n "$home" ] || refuse "HOME is not set; cannot locate the machine role file"
agent_dir="${PI_CODING_AGENT_DIR:-$home/.pi/agent}"
# The "~/" branch matches a literal prefix on purpose: it is stripped and replaced with $home.
# shellcheck disable=SC2088
case "$agent_dir" in
  "~") agent_dir="$home" ;;
  "~/"*) agent_dir="$home/${agent_dir#\~/}" ;;
esac
role_file="$agent_dir/state/machine-role.json"
if [ -e "$role_file" ] || [ -L "$role_file" ]; then
  [ -f "$role_file" ] && [ -r "$role_file" ] || refuse "$role_file exists but is not a readable file (fails closed)"
  # Parse the role as JSON with Node (the installer needs it anyway): a regex
  # would let a nested "role" field hide the real top-level one. Anything
  # unparseable fails closed.
  if ! command -v node >/dev/null 2>&1; then
    refuse "node is required to read $role_file safely (fails closed)"
  fi
  role="$(node -e '
    const fs = require("fs");
    try {
      const raw = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const role = raw && !Array.isArray(raw) ? raw.role : undefined;
      if (typeof role === "string") process.stdout.write(role);
    } catch {}
  ' "$role_file")"
  [ -n "$role" ] || refuse "$role_file has no readable \"role\" (fails closed)"
  role_lc="$(printf '%s' "$role" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
  if [ "$role_lc" = "dev" ]; then
    refuse "$role_file says role \"$role\": this is a development machine. Pots must not be installed here."
  fi
  say "machine role: $role ($role_file)"
else
  say "no machine role file at $role_file; relying on --yes-this-is-a-pots-machine"
fi

# --- Guard 3: not root / not elevated -------------------------------------------------------------------------------
uid="$(id -u 2>/dev/null || echo 0)"
if [ "$uid" = "0" ]; then
  refuse "running as root. Use a standard, non-admin account; Pots runs as the user who installs it."
fi
case "$(uname -s 2>/dev/null || echo unknown)" in
  MINGW*|MSYS*|CYGWIN*)
    if net session >/dev/null 2>&1; then
      refuse "running in an elevated (administrator) shell. Use a standard account, or install-pots.ps1 from a normal PowerShell."
    fi
    ;;
esac

# --- Node 24+ ------------------------------------------------------------------------------------------------------------
command -v node >/dev/null 2>&1 || die "Node.js 24 or newer is required (https://nodejs.org)"
node_version="$(node -p 'process.versions.node' 2>/dev/null || true)"
node_major="${node_version%%.*}"
case "$node_major" in ''|*[!0-9]*) die "cannot read the Node.js version" ;; esac
[ "$node_major" -ge 24 ] || die "Node.js $node_version found; Pots needs Node 24 or newer"
say "node $node_version"

# --- pi-durable-bot, pinned -------------------------------------------------------------------------------------------
# A bash regex, not `printf | grep -q`: under pipefail grep can exit before printf finishes,
# making the pipeline report SIGPIPE (141) even though the version matched.
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || die "bad --pots-version: $version"
command -v npm >/dev/null 2>&1 || die "npm is required"
latest="$(npm view pi-durable-bot version 2>/dev/null || true)"   # read-only registry query
say "pi-durable-bot: pinned $version, registry latest ${latest:-unknown}"
if [ -n "$latest" ] && [ "$latest" != "$version" ]; then
  if [ "$version" = "$PINNED_VERSION" ]; then
    say "note: a different version ($latest) is published. This kit installs the tested one ($PINNED_VERSION). To use another, read its changelog first, then pass --pots-version=X.Y.Z."
  else
    say "note: installing $version, as you asked with --pots-version. This kit was tested with $PINNED_VERSION; the registry's latest is $latest."
  fi
fi
installed="$(npm ls -g pi-durable-bot --depth=0 --json 2>/dev/null \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(((j.dependencies||{})["pi-durable-bot"]||{}).version||"")}catch{}})' \
  || true)"
if [ "$installed" = "$version" ]; then
  say "pi-durable-bot $version is already installed"
else
  say "installing pi-durable-bot@$version globally for this user (was: ${installed:-none})"
  npm install -g "pi-durable-bot@$version" \
    || die "npm install -g failed. As a non-root user, npm's global prefix must be writable: use nvm/fnm, or 'npm config set prefix ~/.npm-global' and add ~/.npm-global/bin to PATH."
fi

# --- Templates (never overwritten) -------------------------------------------------------------------------------------
pots_home="${POTS_HOME:-$home/.pots}"
kit_home="$pots_home/kit"
mkdir -p "$kit_home" "$pots_home/state"
chmod 700 "$pots_home/state" 2>/dev/null || true

# install_file SRC DST [substitute-harness-repo]
install_file() {
  local src="$1" dst="$2" subst="${3:-}"
  if [ -e "$dst" ] || [ -L "$dst" ]; then
    # Compare the text this installer would write (with the repo path
    # substituted), not the raw template: otherwise a file it wrote itself is
    # reported as differing on every later run.
    if node -e '
      const fs = require("fs");
      const [src, dst, repo] = process.argv.slice(1);
      let text = fs.readFileSync(src, "utf8");
      if (repo) text = text.split("${HARNESS_REPO}").join(repo);
      process.exit(text === fs.readFileSync(dst, "utf8") ? 0 : 1);
    ' "$src" "$dst" "$subst"; then
      say "kept existing $dst"
    else
      say "kept existing $dst (differs from the kit; compare with: diff '$src' '$dst')"
    fi
    return 0
  fi
  # Exclusive create: never replaces a file that appeared meanwhile.
  node -e '
    const fs = require("fs");
    const [src, dst, repo] = process.argv.slice(1);
    let text = fs.readFileSync(src, "utf8");
    if (repo) text = text.split("${HARNESS_REPO}").join(repo);
    fs.writeFileSync(dst, text, { flag: "wx", mode: 0o600 });
  ' "$src" "$dst" "$subst" || die "could not write $dst"
  say "installed $dst"
}

repo_for_docs="$REPO_DIR"
if command -v cygpath >/dev/null 2>&1; then repo_for_docs="$(cygpath -m "$REPO_DIR")"; fi   # Git Bash: C:/...
install_file "$KIT_DIR/bot.template.json" "$kit_home/bot.template.json"
install_file "$KIT_DIR/bot.template.md" "$kit_home/bot.template.md"
install_file "$KIT_DIR/AGENTS.pots.md" "$kit_home/AGENTS.pots.md"
install_file "$KIT_DIR/AGENTS.pots.md" "$pots_home/AGENTS.md" "$repo_for_docs"

# --- Human steps (printed, never run) -----------------------------------------------------------------------------------
triage="$repo_for_docs/pots/scripts/snap-triage.mjs"
cat <<EOF

install-pots: done. Run the next steps yourself, as this user, in a terminal on this machine.
This script ran none of them.

  1. pots login
       Sign in to models, or add API keys. The bot model is subq/subq-savant-1.4, from the
       "subq" provider in ~/.pi/agent/models.json. Use a SubQ key for this machine only.

  2. pots init --name "<BOT_NAME>" --model subq/subq-savant-1.4 --judge off
       Then set "thinking": "low" in ~/.pots/bots/<bot-id>/bot.json.
       On Windows, if Windows asks whether to let Pots make changes (UAC), answer No.
       This kit never sets up 'pots admin'.

  3. Slack sign-in: in 'pots chat', say "join our Slack". The bot creates its own Slack app;
     you sign in and allow the install. Then merge $kit_home/bot.template.json
     into ~/.pots/bots/<bot-id>/bot.json: owner-only wakeFrom, judge off, maxChildren 8
     (see $kit_home/bot.template.md).

  4. pots service install
       (pots init normally does this. Run 'pots service restart' after an upgrade.)

  5. pots routine add snap-triage --bot <bot-id> --every 10m --timeout 10m --run "node '$triage'"
       Needs: gh authenticated (gh auth status), and the SubQ key in ~/.pots/secrets/subq.env as SUBQ_API_KEY=...

Never run 'pots admin --setup'. Health checks and rollback: $REPO_DIR/docs/pots-runbook.md
EOF

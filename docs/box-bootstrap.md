# Box bootstrap: optional tools and opt-in extras

Operator tools for the Linux boxes in the fleet and a Windows 10 desktop.
**Nothing here is installed by default.** The opt-in groups in section 1 are added
only when you ask for them (`install/install.sh --extras`, `install.ps1 -Extras`,
or the optional-groups question in `node install/setup.mjs`); every other line is
run by hand on the machine that needs it. Each line is pinned, except the apt
packages (fzf, aria2, bubblewrap, socat, ripgrep), which are the distro's version,
and `nvm install 24`, which pins only the major. Windows-only tools are in
[desktop-setup.md](desktop-setup.md) section 5.

Versions checked on 2026-12-11 against npm, PyPI, crates.io, winget-pkgs and
the GitHub release APIs. Lines marked **unverified** were not checked against
upstream docs; read upstream before running them.

## 1. Harness opt-in extras (`--extras`)

Pi packages that change agent behaviour are never in the default `packages`,
because whatever is default reaches all 21 boxes on the next rollout. They live
in `config/settings.fragment.json` under `packagesExtras` and are added only
when asked for:

```bash
install/install.sh --extras context-mode,pstack        # Linux boxes
```

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File install\install.ps1 -Extras plannotator
```

- An unknown group name is an error and nothing is written.
- A later run **without** `--extras` keeps extras you installed (same rule as
  `packagesUi` under the pots profile). A run **with** a group re-applies its
  pin in place. To remove an extra, delete it from `~/.pi/agent/settings.json`
  (or `pi remove <source>`).
- Try each group on one box first and A/B it with `pi-eval` before using it
  fleet-wide.

### The Trail of Bits skills (`--extras trailofbits`)

They are a special group: their licence is CC BY-SA 4.0, so they are kept in
their own folder (`packages/subq-harness/skills-ccbysa/trailofbits/`, marked
internal use only, never distributed, and never in an npm package) and are
**not** Pi packages. `--extras trailofbits` links that folder into the box's
`~/.pi/agent/skills/trailofbits`, which is how Pi finds it:

```bash
install/install.sh --extras trailofbits
```

A real `~/.pi/agent/skills/trailofbits` folder of your own is never replaced,
and a second run changes nothing. The group is in `skillsExtras`, not
`packagesExtras`, so it needs no registry version.

| Group | Package (pinned) | Purpose | Notes |
|---|---|---|---|
| `context-mode` | `npm:context-mode@2.2.14` | Keeps large tool output out of the context window | **Needs Node >= 24.15** (npm `engines`); ELv2 licence; its sandboxed code runs outside Pi's bash tool, so check the risk gate still sees it |
| `ponytail` | `git:github.com/DietrichGebert/ponytail@v5.3.3` | Extension + skills that push for smaller, simpler diffs | Injects rules every turn; writes `~/.config/ponytail/band/` |
| `compound-engineering` | `git:github.com/EveryInc/compound-engineering-plugin@compound-engineering-v3.40.0` | Plan/work/review/compound workflow (39 skills + extension) | Overlaps vendored superpowers skills; adds context |
| `pstack` | `git:github.com/michael-denyer/pstack-claude@v0.9.185`, filter `extensions: []`, `prompts: []`, `themes: []` | Skills only (poteto-mode, create-formal-verification-skill, ...) | Its extension is filtered out: it adds subagent and `/loop` tools that clash with pi-subagents and fleet-loop |
| `plannotator` | `npm:@plannotator/pi-extension@0.29.29` | Desktop UI: annotate and approve plans in a browser (`/plannotator-plan-mode`) | Desktop only; opens a browser UI; share links leave the machine |
| `pi-lens` | `npm:pi-lens@4.6.1` | Real-time code feedback: LSP, linters, formatters, type checking, structural analysis | MIT; npm `engines` Node >= 22.19; **unverified** (purpose, licence and engines are from npm, read 2026-12-19; not tried on a box) |
| `github-tools` | `npm:@gotgenes/pi-github-tools@6.1.1` | Deterministic GitHub CI, release and issue tools | MIT; npm `engines` Node >= 22; **unverified** (from npm, read 2026-12-19; not tried on a box). It gives the agent GitHub tools, so read what they can write before turning it on |

## 2. Node: nvm (pin Node 24 when below 22.19)

Purpose: the harness needs Node 22.19+ (`context-mode` and `portless` need 24).
Only install when `node -v` is below 22.19 or missing.

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.41.0/install.sh | bash   # read it first
. "$HOME/.nvm/nvm.sh" && nvm install 24 && nvm alias default 24
```

## 3. worktrunk (git worktree manager)

Purpose: audit the worktrees pi-rpc-worker leaves in `.pi/worktrees/`.

```bash
cargo install worktrunk --version 0.84.0 --locked && wt config shell install
# or, without Rust:
uv tool install worktrunk==0.84.0
```

- `wt list --full` lists every worktree with status; `wt step copy-ignored`
  shares `node_modules/` and other ignored build output into a worktree.
- Leave its LLM commit messages and summaries off: they call a model.
- Windows: `wt` clashes with Windows Terminal's `wt`; see desktop-setup.md.

## 4. fzf

Purpose: operators picking worktrees, receipts and sessions interactively.
Agents do not need it.

```bash
sudo apt-get install -y fzf      # distro version (Ubuntu lags upstream 0.75.0)
```

## 5. aria2

Purpose: fast multi-connection downloads for large eval fixtures and model files.

```bash
sudo apt-get install -y aria2    # upstream latest is 1.37.0
aria2c -x8 -s8 <url>
```

## 6. markitdown (CLI)

Purpose: convert PDF/DOCX/XLSX/PPTX/HTML to Markdown for long-context reading.
Use the CLI; the `markitdown-mcp` server is alpha.

```bash
pipx install "markitdown[all]==0.1.10"
markitdown path-to-file.pdf -o document.md
```

## 7. vercel-labs/skills (lockfile skill installs)

Purpose: install third-party skills from a committed `skills-lock.json` so
every box gets the same files.

```bash
export DISABLE_TELEMETRY=1                       # also disables its security-audit requests
npx -y skills@1.10.1 add <owner/repo> --agent pi # on one machine; commit skills-lock.json
npx -y skills@1.10.1 install --frozen-lockfile   # on each box
```

Needs Node >= 22.20. Run SkillSpector on any skill before committing it.

## 8. hunk (`hunkdiff`)

Purpose: review fleet branches (`auto/<task-id>`) in a terminal diff UI.
A desktop/operator tool, not for headless agents.

```bash
npm i -g hunkdiff@0.25.0
hunk diff          # current changes; hunk show <rev> for a commit
```

## 9. portless

Purpose: give each worktree's dev server a stable `https://<name>.localhost`
URL for Playwright and Chrome DevTools MCP.

```bash
npm install -D portless@0.19.0     # in the project; then "dev": "portless run <cmd>"
```

Needs Node 24. The first HTTPS run adds a local certificate authority and may
prompt for `sudo`: a human step. Pass `--no-tls` to stay on HTTP.

## 10. Sandboxes for workers

| Option | Install (pinned) | Purpose | Notes |
|---|---|---|---|
| anthropics/sandbox-runtime (`srt`) | `npm install -g @anthropic-ai/sandbox-runtime@0.0.83` and `sudo apt-get install -y bubblewrap socat ripgrep` | Wrap Linux-box workers (filesystem + network rules) | 0.0.x API; Windows support is alpha (separate setup, UAC) |
| mattpocock/sandcastle | `npm install @ai-hero/sandcastle@0.19.0` | Isolation layer under pi-rpc-worker (`bwrap`, docker or podman; has a Pi agent provider) | 0.x API; its Pi provider expects `ANTHROPIC_API_KEY` (map to SubQ) |
| microsoft/mxc | `npm install @microsoft/mxc-sdk@1.2.0` | Sandbox SDK; bubblewrap backend on Linux | Windows backends list **Windows 11** only; the desktop is Win10, so use it on the Linux boxes or not at all; Node 24 |

## 11. openstatus (idea, not installed)

Purpose: declare uptime monitors as YAML for project endpoints
and maybe a heartbeat page for the fleet's boxes, applied from
the openstatus CLI or CI. **Unverified:** the CLI install line and YAML schema
(see https://www.openstatus.dev/tooling/cli). AGPL-3.0 if self-hosted and
modified; use read-only API key scopes for agents. It is not an MCP entry here.

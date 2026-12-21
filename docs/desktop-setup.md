# Desktop workbenches and remote access (staged; you run these)

Everything below reads `~/.pi/agent` directly (`models.json`, `settings.json`,
packages, skills, sessions), so no extra configuration is needed. Nothing here
was downloaded or installed for you; these are the verified commands.

Checked on 2026-12-07 against the GitHub release APIs.

## 1. pi-desktop (DLYZZT/pi-desktop) v0.7.0

- Windows build: **`Pi-Agent-Desktop-Unsigned-Beta-Setup-0.7.0.exe`** (153 MB).
  It is an **unsigned beta**, so Windows SmartScreen will warn. The project lists
  Windows 11 x64; this PC runs Windows 10, which is untested.
- URL: https://github.com/DLYZZT/pi-desktop/releases/download/v0.7.0/Pi-Agent-Desktop-Unsigned-Beta-Setup-0.7.0.exe
- SHA-256: `81a3fbcd5342c46ae9a7e4b94ac6f40d99c4f8e58368b9f4ac7ceb3e88cc18ab`

```powershell
Invoke-WebRequest https://github.com/DLYZZT/pi-desktop/releases/download/v0.7.0/Pi-Agent-Desktop-Unsigned-Beta-Setup-0.7.0.exe -OutFile "$env:USERPROFILE\Downloads\pi-desktop-0.7.0.exe"
```

```powershell
(Get-FileHash "$env:USERPROFILE\Downloads\pi-desktop-0.7.0.exe" -Algorithm SHA256).Hash -eq "81A3FBCD5342C46AE9A7E4B94AC6F40D99C4F8E58368B9F4AC7CEB3E88CC18AB"
```

Run the installer only if that prints `True`.

**Routing setup inside pi-desktop:**
- Pick **`subq-router/auto`** in the chat model picker. The harness router then
  drives model selection (and `/harness-mode` limits it).
- Leave pi-desktop's own **Settings → Models → Auto routing OFF**, so two
  routers do not compete.
- `/router-ui` prints a `http://127.0.0.1:<port>/?token=…` link you can open in
  pi-desktop's right-side browser pane.

## 2. ThinkRail (JetBrains/thinkrail) v0.5.0

Option A, the install script (read it before running it):

```powershell
Invoke-WebRequest https://raw.githubusercontent.com/JetBrains/thinkrail/main/install.ps1 -OutFile "$env:USERPROFILE\Downloads\install-thinkrail.ps1"; notepad "$env:USERPROFILE\Downloads\install-thinkrail.ps1"
```

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\Downloads\install-thinkrail.ps1"
```

Option B, the release binary with a checksum:
- CLI: https://github.com/JetBrains/thinkrail/releases/download/v0.5.0/thinkrail-windows-x64.exe
  (260 MB), SHA-256 `af98024c2a06158175aaa068e27a06e6d6e5464bd7faee72c88c8be387b6d34c`
- Desktop: https://github.com/JetBrains/thinkrail/releases/download/v0.5.0/thinkrail-desktop-windows-x64.zip
  (58 MB), SHA-256 `b6eeb857dbb7337a87a7fe99913eca5ce8ba97b3a4097377e16b7ad4125144c6`
- All checksums: https://github.com/JetBrains/thinkrail/releases/download/v0.5.0/SHA256SUMS

Then check:

```powershell
thinkrail --version
```

In ThinkRail, confirm `subq-router/auto` is in the model picker and the harness
appears under **Settings → Extensions & skills**.

## 3. pi-gui (minghinmatthewlam/pi-gui), optional

No setup needed. Keep every physical provider in `~/.pi/agent/models.json`
(not only in an extension's `registerProvider`) so it shows in this and the
other pickers. The harness only registers the virtual `subq-router/auto` (and,
in tests, fixture providers).

## 3b. Antigravity IDE (and other VS Code-based editors)

Run once per machine (double-click `install/antigravity.cmd`, or `node install/antigravity.mjs`;
`--dry-run` shows the changes first). It is idempotent and keeps anything you already set.

- Installs **FrostPi** (`frostime.frostpi@0.17.3`, Open VSX, verified publisher). FrostPi starts
  *your* `pi`, so the harness, `subq-router/auto`, harness modes and slash commands such as
  `/mode`, `/harness-status` and `/router-ui` work as in the terminal. It adds no system prompt.
- Sets `frostpi.pi.executable` to `~/.pi/agent/bin/pi-launcher.js`: FrostPi runs a `.js`
  executable with `node.exe` (a `.cmd` would need a shell), and the launcher always runs the
  Pi version in `install/current-version`.
- Adds a **Pi (SubQ harness)** terminal profile (Terminal → the `+` menu) for Pi's TUI with the
  harness HUD.
- Backs up `settings.json` next to itself and writes a receipt to
  `~/.pi/agent/state/antigravity-setup.json`.

Why FrostPi: Antigravity IDE 1.107 has the VS Code 1.107 extension API, which rules out
Pendant (`cdervis.vscode-pi`, needs 1.109) and `pi0.pi-vscode` (1.110). Phi embeds its own
Pi SDK 1.5.2 instead of your Pi; Pi Agent Studio bundles its own subagent and permission-gate
extensions, which would compete with the harness.

When run from inside a packaged app (such as the Claude desktop app), writes under `AppData`
can be redirected into that app's private storage. Run the script from Explorer or a normal
terminal.

## 4. pi-anywhere (installed; idle until you run /anywhere)

`/anywhere` opens a **public Cloudflare Quick Tunnel** to this Pi session. The
only protection is the `?token=…` in the URL and QR code: anyone with the link
can drive an agent that runs shell commands. Stop it as soon as you are done.

It needs the `cloudflared` binary, whose download script npm held back. To
allow it (this downloads cloudflared from Cloudflare's GitHub releases):

```powershell
cd "$env:USERPROFILE\.pi\agent\npm"; npm approve-scripts cloudflared
```

## 5. Desktop tools and opt-ins (checked 2026-12-11)

Optional; nothing here is installed by `install.ps1`. Linux-box equivalents and
the full `-Extras` table are in [box-bootstrap.md](box-bootstrap.md).

- **Harness extras.** `install\install.ps1 -Extras plannotator` adds the
  Plannotator plan-review UI (`npm:@plannotator/pi-extension@0.29.29`). Other
  groups: `context-mode` (needs Node 24.15+), `ponytail`, `compound-engineering`,
  `pstack`. A later run without `-Extras` keeps them.
- **WSL** lets srt/bwrap sandboxed workers run on Windows 10 the way they do on
  the Linux boxes (this PC is build 19045; `wsl --install` needs 19041+):

  ```powershell
  wsl --install -d Ubuntu-24.04
  ```

  Then inside Ubuntu: `sudo apt-get install -y bubblewrap socat ripgrep` and
  `npm install -g @anthropic-ai/sandbox-runtime@0.0.83`. (srt also has an alpha
  native Windows mode; microsoft/mxc's Windows backends need Windows 11.)
- **worktrunk** audits `.pi/worktrees/`. On Windows `wt` is Windows Terminal's
  command, so winget installs Worktrunk as **`git-wt`** (winget has 0.83.0;
  upstream is 0.84.0):

  ```powershell
  winget install max-sixty.worktrunk --version 0.83.0; git-wt config shell install
  ```

  Then `git-wt list --full`. Leave its LLM commit messages off.
- **fzf** for picking worktrees and receipts: `winget install junegunn.fzf --version 0.75.0`
- **aria2** for large downloads: `winget install aria2.aria2 --version 1.37.0`
- **hunk** to review fleet branches: `npm i -g hunkdiff@0.25.0`, then `hunk diff`
  or `hunk show <rev>` (`--web` for a browser view).
- **markitdown** CLI for document-to-Markdown: `pipx install "markitdown[all]==0.1.10"`
- **vercel-labs/agent-desktop** (desktop only): `npm install -g agent-desktop@1.4.1`.
  Lets an agent operate real desktop apps through UI Automation (Windows 10 1809+).
  **Risk-gate every action**: it clicks and types in your real session, and its
  snapshots can capture private content. Never enable it on the boxes.
- **xerj** (desktop trial): the `xerj` MCP entry ships disabled. Install the
  v1.0.0-rc.106 release binary (read its installer first; it is a release
  candidate), start a local node on `http://localhost:9200`, `xerj autoindex`
  a project, then set `"enabled": true` for `xerj` in `~/.pi/agent/mcp.json`.
- **Other disabled MCP entries** in `~/.pi/agent/mcp.json` (each `description`
  says how to enable it): `code-review-graph`, `codebase-memory` (alternatives to
  the default `codegraph`: run one), `headroom` (only after a pi-eval long-context
  A/B), `scrapling` (gated: anti-bot evasion), `ai-memory` / `hindsight` (pick
  one; hindsight needs an LLM key), `zerogrep` (SubQ Repo RAM; spends outside
  the budget ledger, so turn it on per project with `/mcp-adapter enable zerogrep`
  and `/reload`; needs `uv` and `SUBQ_API_KEY` exported, and `.zerogrep/` belongs
  in your global gitignore).

## Known cosmetic issue

advisor-pi (third-party) puts ANSI color codes in its status text, which
desktop shells may show as raw escape characters. The harness itself emits
plain text only.

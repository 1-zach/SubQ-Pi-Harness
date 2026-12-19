# Pots runbook (SubQ harness v2)

Pots is the npm package `pi-durable-bot`, with the command `pots`. It is an always-on agent that lives in Slack
(and the terminal, through `pots chat`). It has **full control of the computer it runs on, with no approval step.**
This runbook covers provisioning, installing, updating, checking and rolling back a Pots machine, using the kit in
`pots/` of this repository.

> **Never install, configure or run Pots on a development machine.** Both installers refuse to run unless you
> confirm explicitly, refuse on a machine whose `machine-role.json` says `dev`, and refuse to run as admin or root.

## What is in the kit

| File | Purpose |
|---|---|
| `pots/install-pots.sh` / `pots/install-pots.ps1` | Guarded installer: pinned `pi-durable-bot`, templates, printed human steps. |
| `pots/bot.template.json` + `bot.template.md` | Reference `bot.json`: Slack and terminal, owner-only `wakeFrom`, judge off, `maxChildren` 8, the model choice. |
| `pots/AGENTS.pots.md` | The bot's operating rules. Installed as `~/.pots/AGENTS.md`, which every bot workspace inherits. |
| `pots/scripts/snap-triage.mjs` | Routine script: GitHub notifications, then one SubQ Snap 1.3 call, then `pots wake`. |
| `pots/test/` | `node --test "pots/test/*.test.mjs"`. Offline. Fakes `gh`, `pots` and `npm`, and stubs Snap. |

The pinned version is `pi-durable-bot` **0.9.1**, which was npm `latest` on 2026-12-07. It requires Node 24 or newer.

## 1. Provision the machine

* **A separate machine or VM**, used only for Pots. It is not a workstation, and nobody's personal files live
  there. A cloud VM or a spare box is fine. Linux is the best tested. macOS and Windows also work; Windows needs Git
  for Windows.
* **A standard, non-admin account.** Pots runs as the user who installs it. On Windows, do not install from an
  elevated shell. If `pots init` triggers a Windows "let Pots make changes" (UAC) prompt, answer **No**. That prompt
  creates the `pots admin` scheduled task, and this deployment never uses `pots admin` or `pots admin --setup`. On
  Linux, the account should not have passwordless sudo.
* **Separate credentials, issued only for this machine**, so you can revoke them without touching anything else:
  * a SubQ API key (for the bot model and for Snap), not the developer key;
  * a GitHub identity for `gh`: a bot account, or your account with a dedicated token. The notifications API needs
    a classic token with `notifications` (or `repo`) scope, or `gh auth login`'s OAuth token. Fine-grained tokens
    could not read notifications at the time of writing; check before relying on that;
  * the bot's own Slack app (the bot creates it when it joins Slack), with tokens kept in `~/.pots/secrets/`;
  * any MCP server logins (`pots mcp login <server>`).
* **Optional marker:** write `~/.pi/agent/state/machine-role.json` as `{"role": "pots"}`. On every dev machine,
  write `{"role": "dev"}`. Both installers refuse when it says `dev`, and also refuse when the file exists but cannot
  be read (they fail closed).
* Install Node.js 24 or newer, git and `gh`. Make npm's global prefix writable by the account. Use nvm or fnm, or
  run `npm config set prefix ~/.npm-global` and put `~/.npm-global/bin` on PATH. The Windows default
  (`%APPDATA%\npm`) is already per-user.

## 2. Install

```sh
git clone https://github.com/1-zach/SubQ-Pi-Harness.git ~/src/pi-subq-harness     # keep repos outside ~/.pots
cd ~/src/pi-subq-harness
./pots/install-pots.sh --yes-this-is-a-pots-machine                       # Linux / macOS
```

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\pots\install-pots.ps1 -YesThisIsAPotsMachine   # Windows
```

Or run the guided setup, `node install/setup.mjs`, and answer yes to "Turn Pots on for this machine?". It saves the
harness config with the `pots` role, then runs the same installer for you (`--pots` answers from a script). It refuses
on a machine marked `dev`, does not ask on the root account (the installer refuses root, and `--pots` is refused
there), and skips the installer on Node older than 24. When it cannot install Pots it keeps the configuration, says
what to do and exits with status 1.

The installer does the following, in order:

1. Checks the guards: the confirmation flag, the machine role and not-elevated.
2. Checks Node 24 or newer.
3. Prints the pinned and registry versions. The registry check is a read-only `npm view`.
4. Installs `pi-durable-bot@<pin>` globally with `npm` (`npm.cmd` on Windows), unless that version is already
   installed.
5. Copies the templates to `~/.pots/kit/` and the policy to `~/.pots/AGENTS.md`. It **never overwrites** an
   existing file. When an existing file differs from the kit, it prints a diff command.
6. Prints the human steps below. It runs none of them.

### Human steps (run them yourself, in this order)

1. **`pots login`.** Sign in to models and add keys. The bot model is `subq/subq-savant-1.4`, so
   `~/.pi/agent/models.json` must define the `subq` provider with this machine's SubQ key. Then
   `pots login --list` must show `subq/subq-savant-1.4`.
2. **`pots init --name "<BOT_NAME>" --model subq/subq-savant-1.4 --judge off`.** This creates
   `~/.pots/bots/<bot-id>/` and starts the gateway service. Set `"thinking": "low"` in its `bot.json`. Answer
   **No** to the Windows UAC prompt.
3. **Slack sign-in.** In `pots chat`, say "join our Slack". The bot creates its own Slack app from its
   `slack-channel` skill. You sign in and allow the install; a workspace admin may need to approve it. When the
   gateway log says `channel connected`, merge `~/.pots/kit/bot.template.json` into the bot's `bot.json`:
   * owner-only `wakeFrom` for `slack` (`slack:@<your member ID>`) and for `terminal`
     (`terminal:@<os user>`);
   * `judge: "off"` and `settings.maxChildren: 8`.

   See `~/.pots/kit/bot.template.md`. Edits apply within seconds.
4. **`pots service install`.** `pots init` normally does this already. Rerunning it is harmless.
5. **The triage routine:**
   ```sh
   pots routine add snap-triage --bot <bot-id> --every 10m --timeout 10m \
     --run "node '<repo>/pots/scripts/snap-triage.mjs'"
   ```
   It needs `gh auth status` to pass for the Pots account. It also needs the SubQ key, either in
   `~/.pots/secrets/subq.env` as `SUBQ_API_KEY=...` (preferred, because Pots masks values from its secrets folder in
   tool output) or in `~/.pi/agent/auth.json` as `subq.key`. Test it once by hand first with
   `node <repo>/pots/scripts/snap-triage.mjs --dry-run`. That run classifies and prints, but does not wake the bot or
   move the cursor.

On Windows, type `pots.cmd` in PowerShell (its default execution policy blocks the `.ps1` shim), or `pots` in cmd.

**Never run `pots admin --setup`.**

### The model decision

`subq-router/auto` is **not** the bot model. Pots 0.9.1 does register pi virtual models from extensions listed in
`~/.pots/settings.json`. However, it never binds an extension runner. So the router's `route()` would call an
uninitialised extension context and throw on every request. That was concluded from reading the source; it was not
run. Pots would then retry the model forever, with backoff. The fallback, `subq/subq-savant-1.4` at `thinking: "low"`,
is used instead. `pots/bot.template.md` has the evidence and a throwaway-bot probe to try the router on the Pots
machine later.

## 3. Update

```sh
cd ~/src/pi-subq-harness
git pull --ff-only
./pots/install-pots.sh --yes-this-is-a-pots-machine    # or install-pots.ps1 -YesThisIsAPotsMachine
pots service restart                                   # only when the pinned pi-durable-bot version changed
```

* `snap-triage.mjs` runs straight from the repo checkout, so `git pull` updates it. The next routine run uses the
  new code, with no restart.
* The installer does not overwrite templates or `~/.pots/AGENTS.md`. When the kit's copy changed, it prints the
  `diff` (or `fc.exe`) command. Merge by hand.
* To bump Pots:
  1. Read the new version's changelog. `npm view pi-durable-bot readme` and the GitHub `CHANGELOG.md` help.
  2. Recheck the `bot.json` keys in `src/bot/definition.ts`, and the extension and virtual-model handling in
     `src/agent/models.ts`.
  3. Update `PINNED_VERSION` in **both** installers. `pots/test/templates.test.mjs` checks that they match.
  4. Run `node --test "pots/test/*.test.mjs"` on a dev machine.
  5. Commit, pull on the Pots machine, rerun the installer, then `pots service restart`.
* Before any update, back up `~/.pots/bots/<bot-id>/bot.json`, `~/.pots/AGENTS.md`, `~/.pots/settings.json` and
  `~/.pots/state/`.

## 4. Health checks

Run these after install, after each update, and whenever the bot seems quiet:

| Check | Healthy |
|---|---|
| `pots status` | The gateway runs, the service is installed, each bot is running, there is no recent failed run, and the bot is not "waiting for its model". |
| `ls ~/.pots/bots/<bot-id>/bot.json.error` | **No such file.** If it exists, it holds the reason Pots rejected `bot.json`. The old definition stays in use until you fix it. |
| `pots trace` | Recent wakes show runs. The prompt-cache column shows **cache hits**: most input served from cache on consecutive requests. All misses means something in the system prompt keeps changing. |
| Slack round-trip | DM the bot "ping" from the owner's Slack account. It answers in the DM. Then message it from a non-owner account; it must **not** wake (`wakeFrom`). |
| `pots mcp list` | Every configured MCP server connects and lists its tools. |
| `pots routine list` | `snap-triage` has a next time and its last run succeeded. A failed run wakes the bot once, with the output. |
| `pots children` | No stuck children. At most 8 working at once. |
| `cat ~/.pots/state/triage-cursors.json` | `since` keeps moving forward, and `lastRunAt` is recent. |
| `pots service logs` | No repeated `channel connect failed` lines. |

## 5. Rollback

From the least to the most drastic:

1. **Bad `bot.json` edit.** Restore the backup copy. If you have no backup, revert the edited keys. Pots keeps the
   last good definition while `bot.json.error` exists.
2. **Bad kit change** (triage script or policy).
   ```sh
   cd ~/src/pi-subq-harness && git log --oneline -5 && git checkout <last-good-sha>
   ```
   Restore `~/.pots/AGENTS.md` from the backup if the policy changed. Return to `main` once fixed.
3. **Bad Pots version.**
   ```sh
   npm install -g pi-durable-bot@<previous-version>
   pots service restart
   pots status
   ```
   Also revert the pin in both installers so a later installer run does not upgrade again.
4. **Stop the triage only:** `pots routine remove snap-triage`. Add it back later with the command from section 2.
5. **Stop the bot's work now:** `pots children --stop-all`, then `pots service uninstall`. This stops the gateway and
   everything its commands left running. Start again with `pots service install`.
6. **Take the machine out of service:**
   1. Run `pots service uninstall`, then `npm uninstall -g pi-durable-bot`.
   2. Revoke this machine's SubQ key, GitHub token and Slack app tokens.
   3. Archive or delete `~/.pots/`.

   Pots keeps every bot in `~/.pots/` until that folder is deleted.

## What was verified, and what was assumed

The following were verified from the npm registry and the `Crokily/pi-durable-bot` sources and docs at 0.9.1 (read
only):

* the `bot.json` schema, `wakeFrom` semantics and the Slack channel entry;
* the syntax of `pots routine add` and `pots wake`. `pots wake` takes its text as **`--note`**, not as a positional
  argument. `--from` must be letters, digits, `-` or `_`, up to 64 characters. `--id` makes a repeated wake a
  no-op;
* that routine commands get `POTS_BOT` and `~/.pots/bin` on their PATH;
* how extension providers and virtual models are loaded;
* that `~/.pots/AGENTS.md` reaches bot workspaces. pi's context loader walks from the working directory up to the
  root.

The following were assumed, not run: everything live. Pots was deliberately not installed on the development
machine. That includes the Slack flow, `pots trace` output formats, the GitHub notifications token scopes, and the
router-in-Pots failure mode. Google Chat has no Pots adapter in 0.9.1 and is out of scope for now.

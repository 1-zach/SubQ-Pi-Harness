#!/usr/bin/env node
// ---------------------------------------------------------------------------
// Set up Antigravity IDE (a VS Code-based editor) to use the Pi SubQ harness.
//
//   node install/antigravity.mjs [--dry-run] [--cli <antigravity-ide.cmd>]
//                                [--user-dir <...\Antigravity IDE\User>] [--agent-dir <~/.pi/agent>]
//
// 1. Installs FrostPi (frostime.frostpi, pinned), a chat GUI that runs *your* `pi`, so the harness,
//    the subq-router/auto model, harness modes and slash commands load exactly as in the terminal.
// 2. Points FrostPi at the managed Pi launcher (<agent-dir>/bin/pi-launcher.js). FrostPi starts a
//    .js executable with node.exe, which avoids Windows' .cmd-needs-a-shell problem and always runs
//    the Pi version in install/current-version.
// 3. Adds a "Pi (SubQ harness)" terminal profile that opens Pi's TUI (with the harness HUD).
//
// - Idempotent: a second run reports no changes.
// - Non-destructive: a frostpi.pi.executable or terminal profile you already set is kept (reported).
// - settings.json is backed up next to itself before it changes.
// - Writes a receipt to <agent-dir>/state/antigravity-setup.json.
// Dependency-free (Node built-ins only).
// ---------------------------------------------------------------------------

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const EXTENSION_ID = "frostime.frostpi";
export const EXTENSION_VERSION = "0.17.3";
export const PROFILE_NAME = "Pi (SubQ harness)";

export function parseArgs(argv) {
  const opts = { dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    // A flag that takes a value must not fall through to the next one (or to
    // the default) when its value is missing: that silently used the wrong path.
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v === "" || v.startsWith("--")) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--cli") opts.cli = value();
    else if (a === "--user-dir") opts.userDir = value();
    else if (a === "--agent-dir") opts.agentDir = value();
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

/**
 * The settings this setup wants, merged into an existing settings object without clobbering.
 * Returns { settings, changes, kept }: the new object, what was added, and what was left as the user had it.
 */
export function mergeSettings(existing, { launcher, cmdPath }) {
  const settings = structuredClone(existing ?? {});
  const changes = [];
  const kept = [];

  const execKey = "frostpi.pi.executable";
  if (settings[execKey] === undefined || settings[execKey] === "") {
    settings[execKey] = launcher;
    changes.push(`set ${execKey} = ${launcher}`);
  } else if (settings[execKey] !== launcher) {
    kept.push(`${execKey} is already ${JSON.stringify(settings[execKey])}; left as is`);
  }

  const profilesKey = "terminal.integrated.profiles.windows";
  const profiles = settings[profilesKey];
  if (profiles !== undefined && (typeof profiles !== "object" || profiles === null || Array.isArray(profiles))) {
    kept.push(`${profilesKey} is not an object; the "${PROFILE_NAME}" profile was not added`);
  } else if (profiles?.[PROFILE_NAME] !== undefined) {
    const want = profileFor(cmdPath);
    if (JSON.stringify(profiles[PROFILE_NAME]) !== JSON.stringify(want)) kept.push(`terminal profile "${PROFILE_NAME}" already exists; left as is`);
  } else {
    settings[profilesKey] = { ...profiles, [PROFILE_NAME]: profileFor(cmdPath) };
    changes.push(`add terminal profile "${PROFILE_NAME}"`);
  }
  return { settings, changes, kept };
}

export function profileFor(cmdPath) {
  return { path: cmdPath, args: ["/d", "/c", "pi"], icon: "robot", overrideName: true };
}

/** The installed extensions, as id -> version, from `<cli> --list-extensions --show-versions` output. */
export function parseExtensionList(text) {
  const out = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*([A-Za-z0-9][\w.-]*\.[\w.-]+)@(\S+)\s*$/.exec(line);
    if (m) out.set(m[1].toLowerCase(), m[2]);
  }
  return out;
}

function runCli(cli, args) {
  // A .cmd needs a shell on Windows, so this runs one quoted command line. The arguments are this
  // script's own constants (no user input), and each is quoted because the CLI path contains spaces.
  const line = [cli, ...args].map((part) => `"${part}"`).join(" ");
  const r = spawnSync(line, { shell: true, encoding: "utf8", timeout: 300_000, windowsHide: true });
  if (r.error) throw r.error;
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function defaults(opts) {
  const home = os.homedir();
  const agentDir = opts.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? path.join(home, ".pi", "agent");
  if (process.platform !== "win32" && (!opts.cli || !opts.userDir)) {
    throw new Error("Outside Windows, pass --cli <path to the IDE's CLI> and --user-dir <its User settings folder>");
  }
  const localAppData = process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
  const appData = process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
  return {
    agentDir,
    cli: opts.cli ?? path.join(localAppData, "Programs", "Antigravity IDE", "bin", "antigravity-ide.cmd"),
    userDir: opts.userDir ?? path.join(appData, "Antigravity IDE", "User"),
    cmdPath: path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"),
  };
}

export function run(opts) {
  const d = defaults(opts);
  const receipt = { at: new Date().toISOString(), dryRun: opts.dryRun, cli: d.cli, userDir: d.userDir, changes: [], kept: [], warnings: [] };

  const launcher = path.join(d.agentDir, "bin", "pi-launcher.js");
  if (!fs.existsSync(launcher)) throw new Error(`Managed Pi launcher not found at ${launcher}; install Pi with its managed installer first`);
  if (!fs.existsSync(d.cli)) throw new Error(`Antigravity IDE CLI not found at ${d.cli}; pass --cli`);

  // 1. Extension.
  const listed = runCli(d.cli, ["--list-extensions", "--show-versions"]);
  if (listed.status !== 0) throw new Error(`listing extensions failed: ${listed.stderr.trim()}`);
  const before = parseExtensionList(listed.stdout).get(EXTENSION_ID);
  receipt.extension = { id: EXTENSION_ID, want: EXTENSION_VERSION, before: before ?? null };
  if (before === EXTENSION_VERSION) {
    receipt.extension.after = before;
  } else if (opts.dryRun) {
    receipt.changes.push(`would install ${EXTENSION_ID}@${EXTENSION_VERSION}${before ? ` (replacing ${before})` : ""}`);
  } else {
    const args = ["--install-extension", `${EXTENSION_ID}@${EXTENSION_VERSION}`, ...(before ? ["--force"] : [])];
    const inst = runCli(d.cli, args);
    const after = parseExtensionList(runCli(d.cli, ["--list-extensions", "--show-versions"]).stdout).get(EXTENSION_ID);
    receipt.extension.after = after ?? null;
    if (after !== EXTENSION_VERSION) throw new Error(`installing ${EXTENSION_ID}@${EXTENSION_VERSION} failed: ${(inst.stderr || inst.stdout).trim()}`);
    receipt.changes.push(`installed ${EXTENSION_ID}@${EXTENSION_VERSION}`);
  }

  // 2 + 3. Settings.
  const settingsPath = path.join(d.userDir, "settings.json");
  receipt.settingsPath = settingsPath;
  const raw = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, "utf8") : "";
  let existing;
  try {
    existing = raw.trim() ? JSON.parse(raw.replace(/^\uFEFF/, "")) : {};
  } catch {
    receipt.warnings.push(`${settingsPath} has comments or trailing commas, so it was not changed. Add by hand: "frostpi.pi.executable": ${JSON.stringify(launcher)}`);
    existing = undefined;
  }
  if (existing !== undefined) {
    const { settings, changes, kept } = mergeSettings(existing, { launcher, cmdPath: d.cmdPath });
    receipt.kept.push(...kept);
    if (changes.length > 0) {
      if (opts.dryRun) {
        receipt.changes.push(...changes.map((c) => `would ${c}`));
      } else {
        fs.mkdirSync(d.userDir, { recursive: true });
        if (raw) {
          const backup = `${settingsPath}.bak.${new Date().toISOString().replace(/[:.]/g, "-")}`;
          fs.copyFileSync(settingsPath, backup);
          receipt.backup = backup;
        }
        const tmp = `${settingsPath}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`);
        fs.renameSync(tmp, settingsPath);
        receipt.changes.push(...changes);
      }
    }
  }

  if (!opts.dryRun) {
    const stateDir = path.join(d.agentDir, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, "antigravity-setup.json"), `${JSON.stringify(receipt, null, 2)}\n`);
  }
  return receipt;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const receipt = run(parseArgs(process.argv.slice(2)));
    console.log(JSON.stringify(receipt, null, 2));
    console.log(receipt.changes.length === 0 ? "\nAntigravity IDE was already set up (no changes)." : `\n${receipt.changes.length} change(s).`);
    console.log("Open Antigravity IDE, then the FrostPi icon in the Activity Bar; pick subq-router/auto in its model picker.");
  } catch (error) {
    console.error(`antigravity setup failed: ${error.message}`);
    process.exitCode = 1;
  }
}

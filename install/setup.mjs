#!/usr/bin/env node
// ---------------------------------------------------------------------------
// Guided setup: asks for what the harness needs, then installs it.
//
//   node install/setup.mjs [--install-pi | --no-install-pi] [--pots | --no-pots]
//                          [--role dev|cli|pots] [--extras a,b] [--budget-usd <n>]
//                          [--agent-dir <dir>] [--non-interactive] [--no-verify] [--dry-run]
//
// What it asks for (each has a default; press Enter to take it):
// - when Pi is missing: whether to install it now, with Pi's official installer
//   (https://pi.dev/install.sh, or install.ps1 on Windows; npm when curl is missing);
// - Pots on or off (default off). On makes this a Pots machine (profile and role
//   "pots") and installs the Pots kit with pots/install-pots.sh or .ps1. Pots gets full
//   control of the computer, so it is refused on a machine marked as a dev machine and
//   on the root account (the kit installer refuses root, so the question is skipped there);
// - otherwise, whether you work on the harness itself (the dev role, which also
//   turns on this repo's git hooks);
// - optional package groups (config/settings.fragment.json "packagesExtras");
// - the spend cap (subqHarness.budgetUsd, 0 = no cap);
// - API keys: SubQ (required: SubQ Snap ranks every request), Anthropic (a Claude
//   sign-in with `pi login anthropic`, or an API key), DeepInfra and DeepSeek
//   (both optional).
//
// Where things go:
// - Config: install/merge-config.mjs merges the templates into the Pi agent
//   directory (default ~/.pi/agent), exactly as install.sh / install.ps1 do.
// - Keys: Pi's own credential file, <agent-dir>/auth.json, as
//   { "<provider>": { "type": "api_key", "key": "..." } }, written with mode 0600.
//   The agent directory must be outside this repository, so a key can never end
//   up in a commit; auth.json is also in .gitignore. Keys are read without echo
//   and are never printed, logged or put in a backup outside the agent dir.
// - Answers that are not secret (profile, extras) go to <agent-dir>/state/setup.json,
//   so a re-run offers them as defaults. A re-run keeps saved keys unless you
//   choose to replace them, and with the same answers changes nothing.
//
// A key you type is checked against the provider's API (GET /models) unless you
// pass --no-verify: a 401 or 403 means the key was refused and you are asked
// again; any other answer (or no network) is reported and the key is kept.
//
// Installers (Pi's, the Pots kit) and `pi login` run last, after the config and keys
// are written, with the terminal handed over to them.
// If an installer does not finish, the config and keys stay saved, the closing
// line says so, "Still to do" lists the step first, and the CLI exits 1.
//
// --non-interactive asks nothing: it takes flags, earlier answers and defaults,
// saves no keys, installs Pi only with --install-pi, and fails if no SubQ key is
// available (SUBQ_API_KEY or auth.json).
// Dependency-free (Node built-ins only).
// ---------------------------------------------------------------------------

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { fileURLToPath } from "node:url";
import { extrasPackages, run as mergeConfig } from "./merge-config.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.resolve(HERE, "..");

/** The keys setup asks for. `env` is the variable Pi and the harness also read. */
export const KEY_PROVIDERS = Object.freeze([
  {
    id: "subq",
    label: "SubQ",
    env: "SUBQ_API_KEY",
    required: true,
    why: "required: SubQ Snap ranks every request; Savant is the 4M-token model",
  },
  {
    id: "anthropic",
    label: "Anthropic",
    env: "ANTHROPIC_API_KEY",
    required: false,
    why: "optional: the Claude models (Haiku, Sonnet, Opus, Fable)",
  },
  {
    id: "deepinfra",
    label: "DeepInfra",
    env: "DEEPINFRA_API_KEY",
    required: false,
    why: "optional: the open-weight models DeepSeek, MiMo, Kimi and GLM",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    env: "DEEPSEEK_API_KEY",
    required: false,
    why: "optional: DeepSeek V4.1 Flash direct from DeepSeek",
  },
]);

export class SetupCancelled extends Error {
  constructor() {
    super("Setup cancelled; nothing was changed.");
    this.name = "SetupCancelled";
  }
}

export function parseArgs(argv) {
  const opts = { dryRun: false, nonInteractive: false, verify: true };
  let pots;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v === "" || v.startsWith("--")) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--profile") opts.profile = value();
    else if (a === "--pots" || a === "--no-pots") pots = pots === undefined || pots === (a === "--pots") ? a === "--pots" : null;
    else if (a === "--install-pi") opts.installPi = true;
    else if (a === "--no-install-pi") opts.installPi = false;
    else if (a === "--role") opts.role = value();
    else if (a === "--extras") opts.extras = value().split(",").map((x) => x.trim()).filter(Boolean);
    else if (a === "--budget-usd") opts.budgetUsd = parseBudget(value());
    else if (a === "--agent-dir") opts.agentDir = value();
    else if (a === "--non-interactive" || a === "--yes" || a === "-y") opts.nonInteractive = true;
    else if (a === "--no-verify") opts.verify = false;
    else if (a === "--dry-run") opts.dryRun = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  if (opts.profile !== undefined && !["cli", "pots"].includes(opts.profile)) throw new Error("--profile must be cli or pots");
  if (pots === null) throw new Error("--pots and --no-pots can't both be given");
  if (pots !== undefined) {
    const profile = pots ? "pots" : "cli";
    if (opts.profile !== undefined && opts.profile !== profile) throw new Error(`--${pots ? "" : "no-"}pots conflicts with --profile ${opts.profile}`);
    opts.profile = profile;
  }
  if (opts.profile === "pots" && opts.role === "dev") throw new Error("Pots must never run on a development machine, so --pots can't be combined with --role dev");
  if (opts.role !== undefined && !["dev", "cli", "pots"].includes(opts.role)) throw new Error("--role must be dev, cli or pots");
  if (opts.budgetUsd === null) throw new Error("--budget-usd must be a number of dollars, 0 or more (0 means no cap)");
  return opts;
}

/** A spend cap in dollars: a finite number >= 0 ("off" is 0), else null. */
export function parseBudget(text) {
  const t = String(text).trim().replace(/^\$/, "");
  if (t.toLowerCase() === "off") return 0;
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Why a typed key cannot be saved, or null when it looks usable. Pi runs a
 * stored value that starts with "!" as a shell command, so such a value is
 * never accepted from a prompt.
 */
export function keyProblem(key) {
  if (!key) return "nothing was entered";
  if (/\s/.test(key)) return "it contains a space or line break";
  if (key.startsWith("!") || key.startsWith("$")) return "it starts with ! or $, which Pi reads as a command or a variable";
  if (key.length < 8) return "it is too short to be an API key";
  return null;
}

/** Why this Node.js version is too old for setup (22.19+), or null. Says how to fix it. */
export function nodeProblem(version) {
  const [major, minor] = String(version).split(".").map(Number);
  if (major > 22 || (major === 22 && minor >= 19)) return null;
  return `Node.js 22.19+ is required; found ${version}. Install a current Node.js from https://nodejs.org (or with nvm or fnm), then run setup again.`;
}

/** True when `child` is `parent` or inside it. */
export function isInside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

const readJsonFile = (file) => {
  let text;
  try {
    // A byte-order mark (some Windows editors and PowerShell 5.1 add one) is not part of the JSON.
    text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  } catch {
    return undefined;
  }
  if (!text.trim()) return undefined; // an empty file holds nothing yet, and merge-config reads it that way too
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not a JSON object");
    return value;
  } catch (error) {
    throw new Error(`${file} is not a valid JSON object (${error.message}); fix or move it, then re-run setup.`, { cause: error });
  }
};

/** Where Pi keeps a provider's key, as "auth.json", "env" or null. Never returns the key. */
export function keySource(provider, { env, auth }) {
  const fromEnv = env[provider.env];
  if (typeof fromEnv === "string" && fromEnv.trim()) return "env";
  if (provider.id === "anthropic" && typeof env.ANTHROPIC_OAUTH_TOKEN === "string" && env.ANTHROPIC_OAUTH_TOKEN.trim()) return "env";
  const entry = auth?.[provider.id];
  if (entry && typeof entry === "object" && (typeof entry.key === "string" || typeof entry.access === "string" || typeof entry.refresh === "string" || typeof entry.type === "string")) return "auth.json";
  return null;
}

/** The URL and headers that list models for a provider, or null when setup cannot check it. */
export function verifyRequest(providerId, key, modelsTemplate) {
  if (providerId === "anthropic") {
    return { url: "https://api.anthropic.com/v1/models", headers: { "x-api-key": key, "anthropic-version": "2023-06-01" } };
  }
  const base = modelsTemplate?.providers?.[providerId]?.baseUrl;
  if (typeof base !== "string" || !base.startsWith("https://")) return null;
  return { url: `${base.replace(/\/+$/, "")}/models`, headers: { Authorization: `Bearer ${key}` } };
}

/**
 * Ask the provider whether it accepts a key: "ok" (2xx), "rejected" (401/403) or
 * "unknown" (anything else, including no network). The key only goes to that
 * provider's own API.
 */
export async function checkKey(providerId, key, { fetchImpl = globalThis.fetch, modelsTemplate, timeoutMs = 10_000 } = {}) {
  const req = verifyRequest(providerId, key, modelsTemplate);
  if (!req || typeof fetchImpl !== "function") return { result: "unknown", detail: "no check available" };
  try {
    const res = await fetchImpl(req.url, { method: "GET", headers: req.headers, signal: AbortSignal.timeout(timeoutMs) });
    if (res.status >= 200 && res.status < 300) return { result: "ok", detail: `HTTP ${res.status}` };
    if (res.status === 401 || res.status === 403) return { result: "rejected", detail: `HTTP ${res.status}` };
    return { result: "unknown", detail: `HTTP ${res.status}` };
  } catch (error) {
    return { result: "unknown", detail: error?.name === "TimeoutError" ? "timed out" : "no answer" };
  }
}

/** Write a file through a temp file and a rename, so a crash never leaves half a config. */
function writeAtomic(file, text, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, text, mode === undefined ? undefined : { mode });
    if (mode !== undefined) fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Nothing left to clean.
    }
    throw error;
  }
}

const stable = (v) => JSON.stringify(v, null, 2) + "\n";

/** Answers read from the terminal, a pipe or (in tests) a script. */
export function terminalIo(input = process.stdin, output = process.stdout) {
  const terminal = Boolean(input.isTTY && output.isTTY);
  const rl = readline.createInterface({ input, output, terminal });
  let muted = false;
  // readline echoes typed characters through _writeToOutput; muting it hides a key as it is typed.
  const write = typeof rl._writeToOutput === "function" ? rl._writeToOutput.bind(rl) : (s) => output.write(s);
  rl._writeToOutput = (s) => {
    if (!muted) write(s);
  };
  const lines = [];
  const waiting = [];
  let closed = false;
  rl.on("line", (line) => {
    const w = waiting.shift();
    if (w) w.resolve(line);
    else lines.push(line);
  });
  rl.on("close", () => {
    closed = true;
    for (const w of waiting.splice(0)) w.reject(new SetupCancelled());
  });
  rl.on("SIGINT", () => rl.close());
  const next = () => {
    if (lines.length) return Promise.resolve(lines.shift());
    if (closed) return Promise.reject(new SetupCancelled());
    return new Promise((resolve, reject) => waiting.push({ resolve, reject }));
  };
  const prompt = (q) => {
    rl.setPrompt(q);
    rl.prompt();
  };
  return {
    say: (text) => output.write(text + "\n"),
    async ask(q) {
      prompt(q);
      return (await next()).trim();
    },
    async askSecret(q) {
      prompt(q);
      muted = true;
      try {
        return (await next()).trim();
      } finally {
        muted = false;
        output.write("\n");
      }
    },
    // False when stdin is not a terminal (Git Bash on Windows): readline cannot hide what the terminal itself echoes.
    hidesTyping: terminal,
    close: () => rl.close(),
  };
}

/**
 * `text` as lines of at most `width` characters, broken at spaces (terminals break lines at the
 * window edge, mid-word). `first` starts the first line and `rest` every later one. A paragraph
 * (split at "\n") that starts with a space is a command and stays whole.
 */
export function wrapText(text, { width = 78, first = "", rest = "" } = {}) {
  const lines = [];
  let lead = first;
  for (const paragraph of String(text).split("\n")) {
    if (/^\s/.test(paragraph)) {
      lines.push(paragraph.trimEnd());
      continue;
    }
    let line = lead;
    let words = 0;
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      if (words && line.length + 1 + word.length > width) {
        lines.push(line);
        line = rest + word;
      } else {
        line += (words ? " " : "") + word;
      }
      words += 1;
    }
    if (words) lines.push(line);
    lead = rest;
  }
  return lines;
}

// On Windows, commands go through the shell so npm-style .cmd shims resolve; a
// command line that must not be read by cmd.exe (a PowerShell pipe) passes shell: false.
// `capture` keeps what the command printed on stderr, for a message that says why it failed.
const defaultRun = (cmd, args, { interactive = false, capture = false, shell = process.platform === "win32", env } = {}) =>
  spawnSync(shell && /\s/.test(cmd) ? `"${cmd}"` : cmd, args, {
    stdio: interactive ? "inherit" : capture ? ["ignore", "ignore", "pipe"] : "ignore",
    encoding: "utf8",
    shell,
    env,
    windowsHide: !interactive,
  });

/**
 * The pi command: "pi" when it is on PATH, else the launcher Pi's installer puts
 * in <agent dir>/bin (the installer doesn't change PATH for a running shell), else null.
 */
function defaultFindPi(runCmd, agentDir) {
  if (runCmd("pi", ["--version"]).status === 0) return "pi";
  const names = process.platform === "win32" ? ["pi.cmd", "pi.exe"] : ["pi"];
  for (const dir of new Set([path.join(os.homedir(), ".pi", "agent", "bin"), path.join(agentDir, "bin")])) {
    for (const name of names) {
      const file = path.join(dir, name);
      if (fs.existsSync(file) && runCmd(file, ["--version"]).status === 0) return file;
    }
  }
  return null;
}

/**
 * Whether a shell start-up file in `home` already puts `dir` on the PATH. Pi's installer offers to add that line
 * ("Add ... to your PATH in ~/.bashrc now?"); run without a terminal, or after an answer of n, it does not,
 * and then no new terminal finds pi either. A line counts when it is not a comment, names the PATH (or is fish's
 * fish_add_path), and spells the folder in full or relative to the home folder ($HOME/..., ~/...).
 */
export function profilePutsOnPath(dir, home = os.homedir()) {
  const files = [".bashrc", ".bash_profile", ".bash_login", ".profile", ".zshrc", ".zprofile", ".zshenv", path.join(".config", "fish", "config.fish")];
  const spellings = [dir];
  const inHome = path.relative(home, dir);
  if (inHome && !inHome.startsWith("..") && !path.isAbsolute(inHome)) {
    const rel = inHome.split(path.sep).join("/");
    spellings.push(`$HOME/${rel}`, `\${HOME}/${rel}`, `~/${rel}`);
  }
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(path.join(home, file), "utf8");
    } catch {
      continue; // no such file
    }
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (line.startsWith("#") || !/\bPATH\b|\bfish_add_path\b/.test(line)) continue;
      if (spellings.some((spelling) => line.includes(spelling))) return true;
    }
  }
  return false;
}

const PI_NPM_ARGS = ["install", "-g", "--ignore-scripts", "@earendil-works/pi-coding-agent@1"];
const PI_NPM_COMMAND = `npm ${PI_NPM_ARGS.join(" ")}`;
const PI_DOWNLOAD_HINT = "What Pi's installer printed above says why. The usual cause is the network: check that this computer can reach https://pi.dev (internet connection, proxy or firewall). More ways to install Pi: https://pi.dev";
const PI_NPM_HINT = "If npm said EACCES (permission denied), its global folder isn't writable by your account. Install Node.js with nvm or fnm in your home folder, or give npm a folder of your own:\n  npm config set prefix ~/.npm-global\nThen add ~/.npm-global/bin to your PATH. More ways to install Pi: https://pi.dev";

/**
 * How to install Pi here: Pi's official installer (https://pi.dev), or npm when
 * there is no curl. `has(cmd)` says whether a command runs. Null when neither works.
 * `failHint` is what to tell the person when the install does not finish.
 */
export function piInstallCommand(platform, has) {
  if (platform === "win32") {
    return {
      cmd: "powershell",
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://pi.dev/install.ps1 | iex"],
      shell: false,
      label: "Pi's official installer (irm https://pi.dev/install.ps1 | iex)",
      official: true,
      failHint: PI_DOWNLOAD_HINT,
    };
  }
  if (has("curl")) {
    // Download, then run: in `curl ... | sh` the exit status is sh's, and sh runs an empty script without a
    // complaint, so an offline, blocked or failing pi.dev used to look like a finished install. The temporary
    // file goes away however the script ends, signals included (dash skips the EXIT trap when it is killed).
    const script = [
      'tmp=$(mktemp "${TMPDIR:-/tmp}/pi-install.XXXXXX") || exit 1',
      "trap 'rm -f \"$tmp\"' EXIT",
      "trap 'exit 1' HUP INT TERM",
      'curl -fsSL https://pi.dev/install.sh -o "$tmp" || exit $?',
      '[ -s "$tmp" ] || { echo "pi.dev sent an empty installer." >&2; exit 1; }',
      'sh "$tmp"',
    ].join("; ");
    return { cmd: "sh", args: ["-c", script], label: "Pi's official installer (https://pi.dev/install.sh)", official: true, failHint: PI_DOWNLOAD_HINT };
  }
  if (has("npm")) {
    // The harness supports Pi 1.x (packages/subq-harness/package.json peerDependencies), so npm stays on major 1.
    return { cmd: "npm", args: [...PI_NPM_ARGS], label: `npm (${PI_NPM_COMMAND})`, official: false, failHint: PI_NPM_HINT };
  }
  return null;
}

/** The Pots kit installer for this platform, with its confirmation flag. */
export function potsKitCommand(platform, repo) {
  if (platform === "win32") {
    const script = path.join(repo, "pots", "install-pots.ps1");
    return { cmd: "powershell", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-YesThisIsAPotsMachine"], shell: false, label: "pots\\install-pots.ps1" };
  }
  return { cmd: "bash", args: [path.join(repo, "pots", "install-pots.sh"), "--yes-this-is-a-pots-machine"], label: "pots/install-pots.sh" };
}

/**
 * The whole setup. Every outside effect comes through `deps`, so a test can run
 * it with scripted answers, a fake fetch and a temp agent directory.
 */
export async function setup(opts, deps = {}) {
  const io = deps.io;
  const env = deps.env ?? process.env;
  const runCmd = deps.run ?? defaultRun;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const repo = deps.repo ?? REPO;
  const say = io.say;
  // Long messages are broken at spaces: a terminal breaks a long line at the window edge, mid-word.
  // A command the person has to copy goes on a line of its own, indented, which wrapText keeps whole:
  // pasted in two halves, `node` alone starts the Node REPL.
  const sayWrapped = (text, first = "", rest = "") => {
    for (const line of wrapText(text, { first, rest })) say(line);
  };
  const interactive = !opts.nonInteractive;

  const agentDir = path.resolve(opts.agentDir ?? env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent"));
  if (isInside(agentDir, repo)) {
    throw new Error(`The Pi agent directory ${agentDir} is inside this repository; keys saved there could be committed. Use a directory outside the clone.`);
  }
  // The command that picks setup up again after a fix (it remembers the earlier answers). The hints may send the
  // person to a new terminal, which opens in the home folder, so the script is named by its full path.
  const shown = (p) => (/^[\w@%+=:,./\\-]+$/.test(p) ? p : `"${p}"`);
  const setupCommand = `node ${shown(path.join(repo, "install", "setup.mjs"))}`;
  const rerun = `${setupCommand}${opts.agentDir ? ` --agent-dir ${shown(agentDir)}` : ""}`;

  const fragment = JSON.parse(fs.readFileSync(path.join(repo, "config", "settings.fragment.json"), "utf8"));
  const modelsTemplate = JSON.parse(fs.readFileSync(path.join(repo, "config", "models.json"), "utf8"));
  const authFile = path.join(agentDir, "auth.json");
  const settingsFile = path.join(agentDir, "settings.json");
  const stateFile = path.join(agentDir, "state", "setup.json");
  const roleFile = path.join(agentDir, "state", "machine-role.json");
  const auth = readJsonFile(authFile) ?? {};
  const settings = readJsonFile(settingsFile) ?? {};
  const previous = readJsonFile(stateFile) ?? {};
  const previousRole = readJsonFile(roleFile)?.role;
  // deps.hasPi (true/false) is the simple test hook; deps.findPi returns a command or null.
  const findPi = deps.findPi ?? (deps.hasPi ? () => (deps.hasPi() ? "pi" : null) : () => defaultFindPi(runCmd, agentDir));
  const platform = deps.platform ?? process.platform;
  const nodeMajor = Number((deps.nodeVersion ?? process.versions.node).split(".")[0]);
  // Windows has no getuid; the Pots installer there checks for an elevated shell itself.
  const isRoot = deps.isRoot ?? (typeof process.getuid === "function" && process.getuid() === 0);
  // An explicit request for Pots that can only be refused is refused before the first question, not after
  // the person has answered "install Pi?" for a run that was never going to happen.
  // A machine marked dev must never get Pots (it has full control of the computer);
  // pots/install-pots.* refuse such a machine too. An explicit --role reclassifies it.
  const markedDev = previousRole === "dev" && opts.role === undefined;
  const devRefusal = "This machine is marked as a development machine (state/machine-role.json), and Pots must never run where you develop. Use a separate machine for Pots (docs/pots-runbook.md).";
  // The Pots kit installer also refuses the root account, so asking a root user about Pots only
  // sends them through every question before the installer says no (as a fresh container's user, root is common).
  const rootRefusal = "Pots can't be turned on from the root account: its installer refuses it, because Pots gets full control of the computer. Sign in as a standard (non-admin) user and run setup again.";
  if (opts.profile === "pots" && markedDev) throw new Error(devRefusal);
  if (opts.profile === "pots" && isRoot) throw new Error(rootRefusal);
  const commandRuns = (cmd) => runCmd(cmd, ["--version"]).status === 0;
  // Windows: Pi's installer puts itself on the user's PATH; a new terminal sees it.
  const onShellPath = deps.onShellPath ?? ((dir) => platform === "win32" || profilePutsOnPath(dir));
  let piCmd = findPi();

  say("SubQ harness setup");
  sayWrapped(`Pi agent directory: ${agentDir}`);
  say("");

  // --- asking ------------------------------------------------------------------
  const askChoice = async (q, choices, def) => {
    for (;;) {
      const a = (await io.ask(`${q} [${def}]: `)).toLowerCase();
      if (!a) return def;
      const byNumber = choices[Number(a) - 1];
      if (/^\d+$/.test(a) && byNumber) return byNumber;
      if (choices.includes(a)) return a;
      say(`  Please answer ${choices.join(" or ")}.`);
    }
  };
  const askYesNo = async (q, def) => {
    for (;;) {
      const a = (await io.ask(`${q} [${def ? "Y/n" : "y/N"}]: `)).toLowerCase();
      if (!a) return def;
      if (["y", "yes"].includes(a)) return true;
      if (["n", "no"].includes(a)) return false;
      say("  Please answer y or n.");
    }
  };

  // --- Pi ----------------------------------------------------------------------
  let piInstall = null;
  // Things the person asked setup to do that did not happen: they change the closing line and the exit status.
  const problems = [];
  // What to tell the person about Pi at the end, when it is still missing.
  let piTodo = interactive
    ? `Install Pi: run setup again and say yes when it offers to, or follow https://pi.dev and then run setup again:\n    ${rerun}`
    : `Install Pi: follow https://pi.dev, or let setup do it:\n    ${rerun} --install-pi`;
  if (!piCmd) {
    const method = piInstallCommand(platform, commandRuns);
    say("Pi isn't installed on this computer yet (https://pi.dev).");
    if (!method) {
      sayWrapped("Setup can't install it here: that needs curl or npm. Setup still saves your config; install Pi, then re-run setup.");
      piTodo = `Install Pi by following https://pi.dev (setup needs curl or npm to do it for you), then run setup again:\n    ${rerun}`;
      if (opts.installPi) problems.push("Pi is not installed: setup needs curl or npm to install it");
    } else {
      let install = opts.installPi ?? false;
      if (interactive && opts.installPi === undefined) {
        sayWrapped(`Setup can install it for you with ${method.label}. It runs at the end, after your answers are saved.`);
        install = await askYesNo("Install Pi now?", true);
      }
      if (install) piInstall = method;
      else say("Setup still saves your config; install Pi, then re-run setup.");
    }
    say("");
  }

  // --- machine -------------------------------------------------------------------
  let profile = opts.profile ?? (["cli", "pots"].includes(previous.profile) ? previous.profile : "cli");
  if (profile === "pots" && markedDev) profile = "cli";
  const askPots = interactive && opts.profile === undefined;
  if (askPots && isRoot) {
    // An earlier "Pots on" stays as it is; setup only does not offer the question here.
    sayWrapped("Setup isn't asking about Pots: it can't be turned on from the root account (its installer refuses root). To use Pots, sign in as a standard (non-admin) user and run setup again.");
  } else if (askPots) {
    sayWrapped("Pots is an always-on bot (Slack or terminal) with full control of this computer and no approval step. Turn it on only for a dedicated machine (docs/pots-runbook.md).");
    const on = await askYesNo("Turn Pots on for this machine?", profile === "pots");
    if (on && markedDev) sayWrapped(`${devRefusal} Pots stays off.`, "  ", "  ");
    profile = on && !markedDev ? "pots" : "cli";
  }

  let role;
  if (profile === "pots") role = opts.role ?? "pots";
  else {
    role = opts.role ?? (previousRole === "dev" ? "dev" : "cli");
    if (interactive && opts.role === undefined) {
      sayWrapped("The dev role is for people who change the harness code itself: it also turns on this repo's git hooks.");
      const dev = await askYesNo("Will you change the harness code on this machine?", role === "dev");
      role = dev ? "dev" : "cli";
    }
  }

  const groups = [...Object.keys(fragment.packagesExtras ?? {}), ...Object.keys(fragment.skillsExtras ?? {})];
  let extras = opts.extras ?? (Array.isArray(previous.extras) ? previous.extras.filter((g) => groups.includes(g)) : []);
  if (interactive && opts.extras === undefined && groups.length) {
    say("");
    sayWrapped(`Optional package groups: ${groups.join(", ")} (see docs/box-bootstrap.md). Groups added before stay installed.`);
    for (;;) {
      const a = await io.ask(`Groups to add, comma-separated [${extras.join(",") || "none"}]: `);
      if (!a) break;
      const picked = a.toLowerCase() === "none" ? [] : a.split(",").map((x) => x.trim()).filter(Boolean);
      const unknown = picked.filter((g) => !groups.includes(g));
      if (!unknown.length) {
        extras = picked;
        break;
      }
      say(`  Unknown group(s): ${unknown.join(", ")}.`);
    }
  }
  extrasPackages(fragment, extras); // unknown names from a flag fail here, before anything is written

  const currentBudget = settings.subqHarness?.budgetUsd;
  let budgetUsd = opts.budgetUsd ?? (typeof currentBudget === "number" ? currentBudget : fragment.subqHarness?.budgetUsd ?? 50);
  if (interactive && opts.budgetUsd === undefined) {
    say("");
    say("The harness stops spending when it reaches the cap.");
    for (;;) {
      const a = await io.ask(`Spend cap in US dollars (0 = no cap) [${budgetUsd}]: `);
      if (!a) break;
      const n = parseBudget(a);
      if (n !== null) {
        budgetUsd = n;
        break;
      }
      say("  Please enter a number such as 50, or 0 for no cap.");
    }
  }

  // --- keys --------------------------------------------------------------------
  /** provider id -> key to save. Only keys typed in this run are written. */
  const newKeys = {};
  let anthropicLogin = false;

  const askKey = async (provider) => {
    for (let tries = 0; ; tries++) {
      const key = await io.askSecret(`${provider.label} API key${provider.required ? "" : " (Enter to skip)"}: `);
      if (!key && !provider.required) return null;
      const problem = keyProblem(key);
      if (problem) {
        say(`  That key can't be used: ${problem}.`);
        continue;
      }
      if (opts.verify) {
        const check = await checkKey(provider.id, key, { fetchImpl, modelsTemplate, timeoutMs: deps.timeoutMs });
        if (check.result === "ok") say(`  ${provider.label} accepted the key.`);
        else if (check.result === "rejected") {
          say(`  ${provider.label} refused that key (${check.detail}).`);
          if (tries < 2 || (await askYesNo("Try another key?", true))) continue;
          if (provider.required) throw new Error(`No working ${provider.label} key was entered; nothing was changed.`);
          return null;
        } else sayWrapped(`Couldn't confirm the key with ${provider.label} (${check.detail}); it is saved as entered.`, "  ", "  ");
      }
      return key;
    }
  };

  if (interactive) {
    say("");
    if (io.hidesTyping === false) {
      sayWrapped(`API keys are saved in ${authFile}, which only you can read.`);
      const [notOne, runFrom] = platform === "win32" ? ["Git Bash is not", "PowerShell or Windows Terminal"] : ["a pipe or an editor's output pane is not", "a terminal window"];
      sayWrapped(`Typing is hidden only in a real terminal, and this one may not be (${notOne}). If you can see a key as you type it, press Ctrl-C and run setup from ${runFrom}, or set SUBQ_API_KEY in the environment instead.`);
    } else {
      sayWrapped(`API keys are saved in ${authFile}, which only you can read. Typing is hidden.`);
    }
  }
  for (const provider of interactive ? KEY_PROVIDERS : []) {
    const source = keySource(provider, { env, auth });
    say("");
    sayWrapped(`${provider.label}: ${provider.why}.`, "", "  ");
    if (source === "env") {
      say(`  Using ${provider.id === "anthropic" ? "your Anthropic environment variable" : provider.env} from your environment.`);
      continue;
    }
    if (source === "auth.json") {
      const what = provider.id === "anthropic" && auth.anthropic?.type === "oauth" ? "A Claude sign-in" : `A ${provider.label} key`;
      if (!(await askYesNo(`  ${what} is already saved. Replace it?`, false))) continue;
    }
    if (provider.id === "anthropic") {
      say("  1) sign in with your Claude account (runs `pi login anthropic` after setup)");
      say("  2) paste an Anthropic API key");
      say("  3) skip (Claude models stay off)");
      const pick = await askChoice("  Anthropic", ["1", "2", "3"], "1");
      if (pick === "1") anthropicLogin = true;
      else if (pick === "2") {
        const key = await askKey(provider);
        if (key) newKeys.anthropic = key;
      }
      continue;
    }
    const key = await askKey(provider);
    if (key) newKeys[provider.id] = key;
  }

  const subq = KEY_PROVIDERS[0];
  if (!newKeys.subq && !keySource(subq, { env, auth })) {
    throw new Error("A SubQ API key is required: set SUBQ_API_KEY, or run setup without --non-interactive and enter it.");
  }

  // --- plan --------------------------------------------------------------------
  const mergeOpts = { agentDir, profile, role, extras };
  const merge = mergeConfig({ ...mergeOpts, dryRun: true });
  const changes = [...merge.changes];
  if ((typeof currentBudget === "number" ? currentBudget : fragment.subqHarness?.budgetUsd) !== budgetUsd) {
    changes.push(`set the spend cap to ${budgetUsd === 0 ? "no cap" : `$${budgetUsd}`} in settings.json`);
  }
  const savedNames = Object.keys(newKeys).map((id) => KEY_PROVIDERS.find((p) => p.id === id)?.label ?? id);
  if (savedNames.length) changes.push(`save the ${savedNames.join(", ")} key${savedNames.length > 1 ? "s" : ""} in auth.json`);
  const state = { profile, extras };
  if (stable(previous) !== stable(state)) changes.push("remember these answers in state/setup.json");
  if (piInstall) changes.push(`install Pi with ${piInstall.label}`);
  const todo = [];
  let potsKit = null;
  let potsBlocked = false; // the configuration says Pots, but this run cannot install it
  if (profile === "pots" && !commandRuns("pots")) {
    const kit = potsKitCommand(platform, repo);
    if (isRoot) {
      potsBlocked = true;
      say("");
      sayWrapped("Pots can't be installed from the root account (its installer refuses it). Setup keeps the Pots configuration and doesn't install Pots.");
      todo.push(`Sign in as a standard (non-admin) user and run setup again to install Pots:\n    ${setupCommand}`);
      problems.push("Pots is not installed: its installer refuses the root account");
    } else if (nodeMajor >= 24) {
      potsKit = kit;
      changes.push(`install Pots (pi-durable-bot) with ${kit.label}`);
    } else {
      potsBlocked = true;
      say("");
      sayWrapped(`Pots needs Node.js 24 or newer; this is ${nodeMajor}. Setup saves the Pots config but doesn't install Pots yet.`);
      todo.push(`Install Node.js 24 or newer (https://nodejs.org), then run setup again to install Pots:\n    ${rerun}`);
      problems.push(`Pots is not installed: it needs Node.js 24 or newer (this is ${nodeMajor})`);
    }
  }
  if (profile !== "pots" && previous.profile === "pots" && commandRuns("pots")) {
    todo.push("Pots is still installed. To remove it (docs/pots-runbook.md), run:\n    pots service uninstall\n    npm uninstall -g pi-durable-bot");
  }

  say("");
  // With a step that did not finish, "everything is set up" would be said right before "not everything finished".
  if (!changes.length) say(problems.length ? "Nothing in the configuration needs changing." : "Everything is already set up; nothing to change.");
  else {
    say(`${opts.dryRun ? "Would" : "Setup will"}:`);
    for (const c of changes) sayWrapped(c, "  - ", "    ");
  }
  if (opts.dryRun) return { agentDir, changes, written: false, problems };
  if (changes.length && interactive && !(await askYesNo("Go ahead?", true))) throw new SetupCancelled();

  // --- apply -------------------------------------------------------------------
  const result = mergeConfig(mergeOpts);
  const backupDir = path.join(agentDir, "backups", `harness-setup-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  const backup = (file, mode) => {
    if (!fs.existsSync(file)) return;
    const to = path.join(backupDir, path.basename(file));
    fs.mkdirSync(backupDir, { recursive: true });
    fs.copyFileSync(file, to);
    if (mode !== undefined) fs.chmodSync(to, mode);
  };

  const merged = readJsonFile(settingsFile) ?? {};
  if (merged.subqHarness?.budgetUsd !== budgetUsd) {
    backup(settingsFile);
    merged.subqHarness = { ...merged.subqHarness, budgetUsd };
    writeAtomic(settingsFile, stable(merged));
  }

  if (Object.keys(newKeys).length) {
    // Re-read just before writing: Pi may have refreshed a sign-in while setup waited.
    const latest = readJsonFile(authFile) ?? {};
    backup(authFile, 0o600);
    for (const [id, key] of Object.entries(newKeys)) latest[id] = { type: "api_key", key };
    writeAtomic(authFile, stable(latest), 0o600);
  }

  if (stable(previous) !== stable(state)) writeAtomic(stateFile, stable(state));
  if (role === "dev") {
    // shell: false. git is a real program, and on Windows a clone path with a space must reach it as one argument.
    const hooks = runCmd("git", ["-C", repo, "config", "core.hooksPath", ".githooks"], { shell: false, capture: true });
    if (hooks.status !== 0) {
      const said = String(hooks.stderr ?? "").trim().split("\n")[0];
      const why = hooks.error?.code === "ENOENT" ? "git isn't installed, or isn't on the PATH" : said ? `git said: ${said}` : `git exited with status ${hooks.status}`;
      sayWrapped(`Couldn't turn on this repo's git hooks (${why}).`);
      todo.push("Turn on the git hooks yourself, from the clone:\n    git config core.hooksPath .githooks");
      problems.push("The git hooks are not on");
    }
  }

  // Pi and the Pots kit find the agent directory through PI_CODING_AGENT_DIR.
  const piEnv = { ...env, PI_CODING_AGENT_DIR: agentDir };
  // Installers and the sign-in talk to the terminal themselves, so setup stops reading it first.
  if (piInstall || potsKit || anthropicLogin) io.close?.();

  if (piInstall) {
    say("");
    sayWrapped(`Installing Pi with ${piInstall.label}...`);
    // Pi's own installer asks questions of its own (confirm the install, add a PATH line, start Pi).
    if (piInstall.official) sayWrapped("The installer may ask a few questions of its own: press Enter to accept its defaults, but answer n if it offers to start Pi when it finishes (setup carries on either way).");
    const run = runCmd(piInstall.cmd, piInstall.args, { interactive: true, shell: piInstall.shell });
    piCmd = findPi();
    if (piCmd) say("Pi is installed.");
    else if (run.status === 0) {
      say("Pi's installer finished, but the pi command can't be found yet.");
      piTodo = `Open a new terminal and run: pi --version. If it isn't found, follow https://pi.dev and then run setup again:\n    ${rerun}`;
    } else {
      say("Pi's install did not finish.");
      sayWrapped(piInstall.failHint);
      // The official installer needs pi.dev; npm may still reach its own registry.
      if (piInstall.official && commandRuns("npm")) sayWrapped(`You can also install Pi with npm:\n  ${PI_NPM_COMMAND}`);
      piTodo = `Install Pi (see the hint above), then run setup again:\n    ${rerun}`;
      problems.push("Pi is not installed: its installer did not finish");
    }
  }
  // Pi was found by its full path only: this terminal cannot run `pi`. A new one can only if a shell profile
  // puts the folder on the PATH, which Pi's installer does when it is asked and not when it runs unattended.
  const piShown = piCmd ? shown(piCmd) : piCmd;
  let piOnNewPath = true;
  if (piCmd && piCmd !== "pi") {
    const piDir = path.dirname(piCmd);
    piOnNewPath = onShellPath(piDir);
    // A path with a space would be cut in two by wrapping, and PowerShell needs & in front of a quoted one: no inline hint.
    if (piOnNewPath) todo.push(platform === "win32" ? "Open a new terminal so the pi command is on your PATH." : `Open a new terminal so the pi command is on your PATH. This terminal can run Pi by its full path:\n    ${piShown}`);
    else todo.push(`Put Pi on your PATH, so that pi works in a new terminal: add this line to your shell profile (~/.bashrc, ~/.zshrc or similar):\n    export PATH="${piDir}:$PATH"`);
  }
  if (piCmd) {
    sayWrapped("Starting Pi once so it installs your configured packages (the first time this can take a minute or two)...");
    runCmd(piCmd, ["--list-models"], { env: piEnv });
  }
  if (potsKit) {
    say("");
    say(`Installing Pots with ${potsKit.label}...`);
    const run = runCmd(potsKit.cmd, potsKit.args, { interactive: true, shell: potsKit.shell, env: piEnv });
    if (run.status === 0) todo.push("Finish Pots with the steps the Pots installer printed above (pots login, pots init, Slack sign-in); see docs/pots-runbook.md");
    else {
      say("The Pots installer stopped; its message above says why.");
      todo.push(`Fix what the Pots installer reported above, then run setup again to install Pots:\n    ${rerun}`);
      problems.push("Pots is not installed: its installer did not finish");
    }
  } else if (profile === "pots" && !potsBlocked) {
    say("Pots is already installed; to update it, run the Pots kit installer again (docs/pots-runbook.md).");
  }
  if (anthropicLogin && piCmd && !deps.skipLogin) {
    say("Opening the Claude sign-in (pi login anthropic)...");
    const login = runCmd(piCmd, ["login", "anthropic"], { interactive: true, env: piEnv });
    if (login.status !== 0) {
      say("The sign-in did not finish; run `pi login anthropic` later.");
      problems.push("The Claude sign-in did not finish");
    } else anthropicLogin = false;
  }

  say("");
  if (problems.length) say(changes.length ? "Setup saved your configuration, but not everything finished." : "Your configuration was already up to date, but not everything finished.");
  else say(result.written || changes.length ? "Setup is done." : "Setup is done; nothing needed changing.");
  // No "cd ... && pi": Windows PowerShell 5.1 has no &&.
  if (piCmd) {
    if (piCmd === "pi") say("To start Pi, open a terminal in your project folder and run:  pi");
    else if (piOnNewPath) say("To start Pi, open a new terminal in your project folder and run:  pi");
    else {
      say("To start Pi, open a terminal in your project folder and run:");
      say(`    ${piShown}`);
    }
    // Pi loads the harness by this clone's absolute path; a moved clone silently drops the router.
    say("Pi loads the harness from this folder, so keep it where it is:");
    say(`    ${repo}`);
  }
  // Pi comes first: the Claude sign-in and the rest need it.
  if (anthropicLogin) todo.unshift("Sign in to Claude: pi login anthropic");
  if (!piCmd) todo.unshift(piTodo);
  todo.push("Optional: set GITHUB_MCP_TOKEN and enable the github server in ~/.pi/agent/mcp.json");
  todo.push("Optional MCP sign-ins: /mcp-auth notion inside Pi");
  say("Still to do (only you can):");
  for (const t of todo) sayWrapped(t, "  - ", "    ");
  return { agentDir, changes, written: true, problems };
}

const USAGE = `Usage: node install/setup.mjs [options]
Asks for what the SubQ harness needs (Pi, Pots on or off, spend cap, API keys),
saves the keys in Pi's auth.json and installs the config. Safe to re-run.
  --install-pi           install Pi if it is missing (Pi's official installer)
  --no-install-pi        don't install Pi, and don't ask
  --pots, --no-pots      turn Pots on (this is a dedicated Pots machine) or off
  --profile cli|pots     same as --no-pots / --pots (default: last answer, else cli)
  --role dev|cli|pots    machine role (dev also turns on this repo's git hooks)
  --extras a,b           optional package groups to add
  --budget-usd <n>       spend cap in dollars (0 = no cap)
  --agent-dir <dir>      Pi agent directory (default ~/.pi/agent)
  --no-verify            don't check typed keys with the provider
  --non-interactive, -y  ask nothing; use flags, earlier answers and defaults;
                         saves no keys and needs SUBQ_API_KEY or a saved key
  --dry-run              show what would change, write nothing
  --help, -h             this text`;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`setup: ${error.message}`);
    console.error(USAGE);
    process.exit(2);
  }
  if (opts.help) {
    console.log(USAGE);
    process.exit(0);
  }
  const tooOld = nodeProblem(process.versions.node);
  if (tooOld) {
    console.error(`setup: ${tooOld}`);
    process.exit(1);
  }
  const io = terminalIo();
  try {
    const outcome = await setup(opts, { io });
    io.close();
    // A step the person asked for did not finish (Pi, Pots): say so to scripts too.
    if (outcome.problems?.length) process.exitCode = 1;
  } catch (error) {
    io.close();
    console.error(error instanceof SetupCancelled ? `\n${error.message}` : `setup: ${error.message}`);
    process.exit(error instanceof SetupCancelled ? 130 : 1);
  }
}

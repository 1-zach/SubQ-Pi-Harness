#!/usr/bin/env node
// ---------------------------------------------------------------------------
// Guided setup: asks for what the harness needs, then installs it.
//
//   node install/setup.mjs [--profile cli|pots] [--role dev|cli|pots]
//                          [--extras a,b] [--budget-usd <n>] [--agent-dir <dir>]
//                          [--non-interactive] [--no-verify] [--dry-run]
//
// What it asks for (each has a default; press Enter to take it):
// - the machine profile (cli or pots) and whether you work on the harness itself
//   (the dev role, which also turns on this repo's git hooks);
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
// --non-interactive asks nothing: it takes flags, earlier answers and defaults,
// saves no keys, and fails if no SubQ key is available (SUBQ_API_KEY or auth.json).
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
    why: "required: SubQ Snap ranks every request, and SubQ Savant is the 4M-token model",
  },
  {
    id: "anthropic",
    label: "Anthropic",
    env: "ANTHROPIC_API_KEY",
    required: false,
    why: "optional: the Claude models (Haiku, Sonnet, Opus, Fable) in the router roster",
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
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v === "" || v.startsWith("--")) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--profile") opts.profile = value();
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

/** True when `child` is `parent` or inside it. */
export function isInside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

const readJsonFile = (file) => {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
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
  if (typeof base !== "string" || !/^https:\/\//.test(base)) return null;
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
    close: () => rl.close(),
  };
}

const defaultRun = (cmd, args, { interactive = false } = {}) =>
  spawnSync(cmd, args, {
    stdio: interactive ? "inherit" : "ignore",
    shell: process.platform === "win32",
    windowsHide: true,
  });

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
  const interactive = !opts.nonInteractive;

  const agentDir = path.resolve(opts.agentDir ?? env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent"));
  if (isInside(agentDir, repo)) {
    throw new Error(`The Pi agent directory ${agentDir} is inside this repository; keys saved there could be committed. Use a directory outside the clone.`);
  }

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
  const hasPi = (deps.hasPi ?? (() => runCmd("pi", ["--version"]).status === 0))();

  say("SubQ harness setup");
  say(`Pi agent directory: ${agentDir}`);
  if (!hasPi) say("Pi is not installed yet (https://pi.dev). Setup still saves your config; install Pi, then re-run setup.");
  say("");

  // --- machine ---------------------------------------------------------------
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

  let profile = opts.profile ?? (["cli", "pots"].includes(previous.profile) ? previous.profile : "cli");
  if (interactive && opts.profile === undefined) {
    say("What kind of machine is this?");
    say("  1) cli   a desktop or laptop where you run Pi yourself");
    say("  2) pots  a headless Pots bot machine (see docs/pots-runbook.md)");
    profile = await askChoice("Profile", ["cli", "pots"], profile);
  }

  const plainRole = profile === "pots" ? "pots" : "cli";
  let role = opts.role ?? (previousRole === "dev" ? "dev" : plainRole);
  if (interactive && opts.role === undefined) {
    const dev = await askYesNo("Will you change the harness code itself on this machine? (turns on this repo's git hooks)", role === "dev");
    role = dev ? "dev" : plainRole;
  }

  const groups = [...Object.keys(fragment.packagesExtras ?? {}), ...Object.keys(fragment.skillsExtras ?? {})];
  let extras = opts.extras ?? (Array.isArray(previous.extras) ? previous.extras.filter((g) => groups.includes(g)) : []);
  if (interactive && opts.extras === undefined && groups.length) {
    say("");
    say(`Optional package groups: ${groups.join(", ")} (see docs/box-bootstrap.md).`);
    say("Groups added before stay installed.");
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
    for (;;) {
      const a = await io.ask(`Spend cap in US dollars; the harness stops spending past it (0 = no cap) [${budgetUsd}]: `);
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
        } else say(`  Couldn't confirm the key with ${provider.label} (${check.detail}); it is saved as entered.`);
      }
      return key;
    }
  };

  if (interactive) {
    say("");
    say(`API keys are saved in ${authFile}, which only you can read. Typing is hidden.`);
  }
  for (const provider of interactive ? KEY_PROVIDERS : []) {
    const source = keySource(provider, { env, auth });
    say("");
    say(`${provider.label}: ${provider.why}.`);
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

  say("");
  if (!changes.length) say("Everything is already set up; nothing to change.");
  else {
    say(`${opts.dryRun ? "Would" : "Setup will"}:`);
    for (const c of changes) say(`  - ${c}`);
  }
  if (opts.dryRun) return { agentDir, changes, written: false };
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
  if (role === "dev") runCmd("git", ["-C", repo, "config", "core.hooksPath", ".githooks"]);

  if (hasPi) {
    say("Starting Pi once so it installs any newly configured packages...");
    runCmd("pi", ["--list-models"]);
  }
  if (anthropicLogin && hasPi && !deps.skipLogin) {
    say("Opening the Claude sign-in (pi login anthropic)...");
    io.close?.();
    const login = runCmd("pi", ["login", "anthropic"], { interactive: true });
    if (login.status !== 0) say("The sign-in did not finish; run `pi login anthropic` later.");
    else anthropicLogin = false;
  }

  say("");
  say(result.written || changes.length ? "Setup is done." : "Setup is done; nothing needed changing.");
  const todo = [];
  if (anthropicLogin) todo.push("Sign in to Claude: pi login anthropic");
  if (!hasPi) todo.push("Install Pi from https://pi.dev, then re-run this setup");
  todo.push("Optional: set GITHUB_MCP_TOKEN and enable the github server in ~/.pi/agent/mcp.json");
  todo.push("Optional MCP sign-ins: /mcp-auth notion inside Pi");
  say("Still to do (only you can):");
  for (const t of todo) say(`  - ${t}`);
  return { agentDir, changes, written: true };
}

const USAGE = `Usage: node install/setup.mjs [options]
Asks for what the SubQ harness needs (machine profile, spend cap, API keys),
saves the keys in Pi's auth.json and installs the config. Safe to re-run.
  --profile cli|pots     machine profile (default: last answer, else cli)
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
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 19)) {
    console.error(`setup: Node.js 22.19+ is required; found ${process.versions.node}`);
    process.exit(1);
  }
  const io = terminalIo();
  try {
    await setup(opts, { io });
    io.close();
  } catch (error) {
    io.close();
    console.error(error instanceof SetupCancelled ? `\n${error.message}` : `setup: ${error.message}`);
    process.exit(error instanceof SetupCancelled ? 130 : 1);
  }
}

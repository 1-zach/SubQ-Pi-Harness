#!/usr/bin/env node
// pi-rpc-worker.mjs: run one coding task headlessly through Pi in RPC mode, inside an
// isolated git worktree, and print a single JSON receipt on stdout.
//
// Usage:
//   node bin/pi-rpc-worker.mjs --repo <path> --task "<prompt>" --branch <slug>
//     [--model subq-router/auto] [--thinking medium] [--harness-mode <name>]
//     [--timeout-min 25] [--base origin/HEAD] [--budget-usd <n>] [--max-session-turns <n>]
//     [--task-file <path>] [--pi-arg <arg>]... [--event-log <file>] [--sandbox srt|sandcastle|none]
//
// The task runs in <repo>/.pi/worktrees/<slug> on branch auto/<slug> (created from --base,
// falling back to HEAD when origin/HEAD is missing, or reused when it already exists).
// The primary checkout is never modified; .pi/worktrees/ is ignored via .git/info/exclude.
//
// stdout carries only the receipt. Milestones and Pi's own stderr go to stderr.
// Exit codes: 0 completed, 1 failed, 2 usage error, 124 timed out.
//
// Environment:
//   PI_RPC_WORKER_PI_CMD          Pi executable to run instead of the managed install
//                                 (a .js/.mjs/.cjs file runs under this Node; used by tests).
//   PI_RPC_WORKER_ABORT_GRACE_MS  after a timeout, wait this long for agent_settled (15000)
//   PI_RPC_WORKER_CLOSE_GRACE_MS  after closing Pi's stdin, wait this long for exit (10000)
//   PI_RPC_WORKER_TERM_GRACE_MS   after SIGTERM, wait this long before killing (5000)
//   PI_RPC_WORKER_SANDBOX         default for --sandbox (none)
//   PI_RPC_WORKER_SRT_CMD         srt executable to use instead of `srt` on PATH (a .js/.mjs
//                                 file runs under this Node; used by tests)
//   PI_RPC_WORKER_SRT_SETTINGS    an srt settings file to use instead of the generated one
//   PI_RPC_WORKER_SANDBOX_ALLOW   extra comma-separated hosts for the generated allowlist
//
// Sandbox (opt-in, default none): --sandbox srt runs pi under anthropics/sandbox-runtime as
// `srt --settings <file> -- <pi ...>` (bubblewrap on Linux, sandbox-exec on macOS). The
// generated settings allow network only to the SubQ and Anthropic APIs, npm and GitHub
// (SANDBOX_ALLOWED_DOMAINS), writes only to the worktree, the repo's .git, the Pi agent dir and
// the temp dir, and hide ~/.ssh. A missing srt is a usage error (exit 2), never a silent
// unsandboxed run. --sandbox sandcastle is recognised but refused with a usage error:
// sandcastle (@ai-hero/sandcastle) is a TypeScript library whose CLI only scaffolds and builds
// images, so it has no command wrapper to put in front of pi.
//
// Why not Pi's exported RpcClient: it always spawns `node <cliPath>` (so it cannot run the
// `pi` launcher or a test double), has no public way to write an extension_ui_response (its
// private send() waits for a `response` record that UI replies never get), and its stop()
// sends SIGTERM straight away instead of closing stdin first. Its LF-only JSONL framing is
// reproduced below (see createLfFramer), as the RPC docs require.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

export const DEFAULTS = Object.freeze({
  model: "subq-router/auto",
  thinking: "medium",
  timeoutMin: 25,
  base: "origin/HEAD",
});
export const EXIT = Object.freeze({ completed: 0, failed: 1, usage: 2, timed_out: 124 });

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
// Extension UI methods that expect no extension_ui_response (rpc-extension-ui.md).
const FIRE_AND_FORGET = new Set(["notify", "setStatus", "setWidget", "setTitle", "set_editor_text"]);
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const VALUE_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+=-]*$/;
// Arguments that may cross cmd.exe when Pi is a .cmd/.bat shim. Every argument is
// quoted, so a space is safe; a quote, % (expansion), ! (delayed expansion), ^
// and the redirection/chain characters are not.
const SHELL_ARG_RE = /^[A-Za-z0-9._:/\\@+=,~ -]+$/;

/** The first argument cmd.exe could reinterpret even inside quotes, or undefined. */
export function unsafeShellArg(args) {
  return args.find((a) => !SHELL_ARG_RE.test(a));
}
// Flags the worker owns; a --pi-arg must not override them.
export const RESERVED_PI_FLAGS = new Set(["--mode", "--model", "--thinking", "--print", "-p", "--help", "-h", "--version", "-v"]);
const EXCLUDE_ENTRY = "/.pi/worktrees/";
export const SANDBOXES = Object.freeze(["none", "srt", "sandcastle"]);
/** The largest delay setTimeout honours; anything above is clamped to 1 ms. */
export const MAX_TIMER_MS = 2_147_483_647;
// Hosts a sandboxed run may reach: the SubQ and Anthropic APIs, npm and GitHub.
export const SANDBOX_ALLOWED_DOMAINS = Object.freeze([
  "api.subq.ai",
  "*.subq.ai",
  "api.anthropic.com",
  "registry.npmjs.org",
  "*.npmjs.org",
  "npmjs.org",
  "github.com",
  "*.github.com",
  "*.githubusercontent.com",
]);

const USAGE = `Usage: node bin/pi-rpc-worker.mjs --repo <path> (--task "<prompt>" | --task-file <path>) --branch <slug>
         [--model ${DEFAULTS.model}] [--thinking ${DEFAULTS.thinking}] [--harness-mode <name>]
         [--timeout-min ${DEFAULTS.timeoutMin}] [--base ${DEFAULTS.base}]
         [--budget-usd <n>] [--max-session-turns <n>] [--pi-arg <arg>]... [--event-log <file>]
         [--sandbox srt|sandcastle|none]

Runs the task through \`pi --mode rpc\` in <repo>/.pi/worktrees/<slug> on branch auto/<slug>
and prints one JSON receipt on stdout. Exit: 0 completed, 1 failed, 2 usage, 124 timed out.
`;

export class UsageError extends Error {}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const OPTIONS = {
  repo: "value",
  task: "value",
  "task-file": "value",
  branch: "value",
  model: "value",
  thinking: "value",
  "harness-mode": "value",
  "timeout-min": "value",
  base: "value",
  "budget-usd": "value",
  "max-session-turns": "value",
  "pi-arg": "list",
  "event-log": "value",
  sandbox: "value",
  help: "flag",
};

/** Parse worker argv. A value is always the next argv entry, even if it starts with "-". */
export function parseCli(argv, env = process.env) {
  const raw = { "pi-arg": [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) throw new UsageError(`unexpected argument '${token}'`);
    const eq = token.indexOf("=");
    const name = token.slice(2, eq === -1 ? undefined : eq);
    const kind = OPTIONS[name];
    if (!kind) throw new UsageError(`unknown option --${name}`);
    if (kind === "flag") {
      raw[name] = true;
      continue;
    }
    let value;
    if (eq !== -1) value = token.slice(eq + 1);
    else if (i + 1 < argv.length) value = argv[++i];
    else throw new UsageError(`--${name} needs a value`);
    if (kind === "list") raw[name].push(value);
    else raw[name] = value;
  }
  if (raw.help) return { help: true };

  if (!raw.repo) throw new UsageError("--repo is required");
  if (raw.task !== undefined && raw["task-file"] !== undefined) {
    throw new UsageError("use either --task or --task-file, not both");
  }
  let task = raw.task;
  if (raw["task-file"] !== undefined) {
    try {
      task = fs.readFileSync(raw["task-file"], "utf8");
    } catch (err) {
      throw new UsageError(`cannot read --task-file: ${err.message}`);
    }
  }
  if (task === undefined || !task.trim()) throw new UsageError("--task (or --task-file) is required and must not be empty");

  if (raw.branch === undefined) throw new UsageError("--branch is required");
  let slug = raw.branch.trim();
  if (slug.startsWith("auto/")) slug = slug.slice("auto/".length);
  if (!SLUG_RE.test(slug) || slug.includes("..") || slug.endsWith(".lock") || slug.endsWith(".")) {
    throw new UsageError(`--branch must be a slug of [A-Za-z0-9._-] (no '..', no '/'): '${raw.branch}'`);
  }

  const model = raw.model ?? DEFAULTS.model;
  if (!VALUE_RE.test(model)) throw new UsageError(`invalid --model '${model}'`);
  const thinking = raw.thinking ?? DEFAULTS.thinking;
  if (!THINKING_LEVELS.has(thinking)) {
    throw new UsageError(`invalid --thinking '${thinking}' (expected ${[...THINKING_LEVELS].join(", ")})`);
  }
  const harnessMode = raw["harness-mode"];
  if (harnessMode !== undefined && !VALUE_RE.test(harnessMode)) throw new UsageError(`invalid --harness-mode '${harnessMode}'`);

  const timeoutMin = raw["timeout-min"] === undefined ? DEFAULTS.timeoutMin : Number(raw["timeout-min"]);
  if (!Number.isFinite(timeoutMin) || timeoutMin <= 0) throw new UsageError(`invalid --timeout-min '${raw["timeout-min"]}'`);
  // setTimeout clamps anything over 2^31-1 ms to 1 ms: a huge timeout would
  // abort the run instantly instead of waiting.
  const timeoutMs = Math.round(timeoutMin * 60_000);
  if (timeoutMs > MAX_TIMER_MS) {
    throw new UsageError(`--timeout-min ${raw["timeout-min"]} is too large: the timer cannot exceed ${Math.floor(MAX_TIMER_MS / 60_000)} minutes`);
  }

  const base = raw.base ?? DEFAULTS.base;
  if (!base || base.startsWith("-") || /[\s\0]/.test(base)) throw new UsageError(`invalid --base '${base}'`);

  const budgetUsd = raw["budget-usd"];
  if (budgetUsd !== undefined && !/^(\d+(\.\d+)?|off)$/.test(budgetUsd)) throw new UsageError(`invalid --budget-usd '${budgetUsd}'`);
  const maxSessionTurns = raw["max-session-turns"];
  if (maxSessionTurns !== undefined && !/^\d+$/.test(maxSessionTurns)) {
    throw new UsageError(`invalid --max-session-turns '${maxSessionTurns}'`);
  }

  for (const arg of raw["pi-arg"]) {
    // oxlint-disable-next-line no-control-regex -- intentional: matching control characters is the purpose
    if (/[\0-\x1f]/.test(arg)) throw new UsageError("--pi-arg must not contain control characters");
    const flag = arg.split("=")[0];
    if (RESERVED_PI_FLAGS.has(flag)) throw new UsageError(`--pi-arg ${flag} is set by the worker`);
  }

  const sandbox = (raw.sandbox ?? env.PI_RPC_WORKER_SANDBOX ?? "").trim() || "none";
  if (!SANDBOXES.includes(sandbox)) throw new UsageError(`invalid --sandbox '${sandbox}' (expected ${SANDBOXES.join(", ")})`);

  return {
    repo: raw.repo,
    task,
    slug,
    branch: `auto/${slug}`,
    model,
    thinking,
    harnessMode,
    timeoutMs,
    base,
    baseExplicit: raw.base !== undefined,
    budgetUsd,
    maxSessionTurns,
    piArgs: raw["pi-arg"],
    eventLog: raw["event-log"],
    sandbox,
  };
}

/** Arguments for `pi`: RPC mode, model, thinking, then optional passthrough flags. */
export function buildPiArgs(cfg) {
  const args = ["--mode", "rpc", "--model", cfg.model, "--thinking", cfg.thinking];
  if (cfg.harnessMode !== undefined) args.push("--harness-mode", cfg.harnessMode);
  if (cfg.budgetUsd !== undefined) args.push("--budget-usd", cfg.budgetUsd);
  if (cfg.maxSessionTurns !== undefined) args.push("--max-session-turns", cfg.maxSessionTurns);
  args.push(...(cfg.piArgs ?? []));
  return args;
}

// ---------------------------------------------------------------------------
// Protocol helpers
// ---------------------------------------------------------------------------

/**
 * Strict JSONL framing: decode UTF-8 across chunk boundaries and split only on LF
 * (dropping one trailing CR). Never node:readline, which also splits on U+2028/U+2029.
 */
export function createLfFramer(onLine) {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  const emit = (line) => onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
  return {
    push(chunk) {
      buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
      let start = 0;
      let nl;
      while ((nl = buffer.indexOf("\n", start)) !== -1) {
        const line = buffer.slice(start, nl);
        start = nl + 1;
        emit(line);
      }
      if (start > 0) buffer = buffer.slice(start);
    },
    end() {
      buffer += decoder.end();
      if (buffer.length > 0) {
        const line = buffer;
        buffer = "";
        emit(line);
      }
    },
  };
}

/**
 * The reply to an extension_ui_request, or null for fire-and-forget methods.
 * Fails closed: confirm -> not confirmed; select/input/editor (and unknown dialogs) -> cancelled.
 */
export function uiResponseFor(request) {
  if (FIRE_AND_FORGET.has(request.method)) return null;
  if (request.method === "confirm") return { type: "extension_ui_response", id: request.id, confirmed: false };
  return { type: "extension_ui_response", id: request.id, cancelled: true };
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (v) => (v === undefined || v === null ? "" : String(v));
const oneLine = (v, max = 160) => {
  // Drop ANSI escapes (extension status texts are often colored), collapse whitespace.
  // oxlint-disable-next-line no-control-regex -- intentional: matching control characters is the purpose
  const s = str(v).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

function summarizeToolArgs(args) {
  if (!args || typeof args !== "object") return "";
  const pick = args.command ?? args.path ?? args.file_path ?? args.pattern ?? args.url;
  return pick === undefined ? "" : oneLine(pick, 100);
}

/**
 * Folds RPC records into run state. `respond` sends a record to Pi; `onResponse` gets
 * command responses; `onSettled` fires on agent_settled (never on agent_end).
 */
export function createRunCollector({ respond = () => {}, onResponse = () => {}, onSettled = () => {}, log = () => {} } = {}) {
  const state = {
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 },
    routerDecisions: [],
    blockedApprovals: [],
    notices: [],
    extensionErrors: [],
    lastAssistantText: null,
    lastStopReason: null,
    lastErrorMessage: null,
    assistantMessages: 0,
    turns: 0,
    toolCalls: { total: 0, errors: 0, names: [] },
    agentEnds: 0,
    settled: false,
    settledAborted: false,
  };
  const seenModels = new Set();
  const statusByKey = new Map();

  function handleUiRequest(rec) {
    const reply = uiResponseFor(rec);
    switch (rec.method) {
      case "confirm":
        state.blockedApprovals.push({ title: str(rec.title), message: str(rec.message) });
        log(`BLOCKED confirm "${oneLine(rec.title, 80)}": ${oneLine(rec.message, 120)} -> confirmed:false`);
        break;
      case "notify":
        if (state.notices.length < 50) state.notices.push({ notifyType: rec.notifyType ?? "info", message: str(rec.message) });
        log(`notify[${rec.notifyType ?? "info"}] ${oneLine(rec.message)}`);
        break;
      case "setStatus": {
        const text = rec.statusText ?? null;
        if (statusByKey.get(rec.statusKey) !== text) {
          statusByKey.set(rec.statusKey, text);
          if (text !== null) log(`status ${rec.statusKey}: ${oneLine(text, 120)}`);
        }
        break;
      }
      default:
        if (reply) log(`cancelled ${rec.method} "${oneLine(rec.title, 80)}"`);
    }
    if (reply) respond(reply);
  }

  function handleMessageEnd(message) {
    if (message?.role !== "assistant") return;
    state.assistantMessages++;
    const usage = message.usage ?? {};
    state.usage.input += num(usage.input);
    state.usage.output += num(usage.output);
    state.usage.cacheRead += num(usage.cacheRead);
    state.usage.cacheWrite += num(usage.cacheWrite);
    state.usage.costUsd += num(usage.cost?.total);
    if (message.provider !== undefined || message.model !== undefined) {
      const key = `${message.provider}\u0000${message.model}`;
      if (!seenModels.has(key)) {
        seenModels.add(key);
        state.routerDecisions.push({ provider: message.provider ?? null, model: message.model ?? null });
      }
    }
    const text = textOf(message.content);
    if (text.trim()) state.lastAssistantText = text;
    state.lastStopReason = message.stopReason ?? null;
    state.lastErrorMessage = message.errorMessage ?? null;
    const cost = num(usage.cost?.total);
    log(
      `assistant ${message.provider}/${message.model} stop=${message.stopReason} ` +
        `in=${num(usage.input)} out=${num(usage.output)} $${cost.toFixed(4)}` +
        (message.errorMessage ? ` error="${oneLine(message.errorMessage, 100)}"` : text.trim() ? ` "${oneLine(text, 80)}"` : ""),
    );
  }

  function handle(rec) {
    if (!rec || typeof rec !== "object") return;
    switch (rec.type) {
      case "response":
        onResponse(rec);
        break;
      case "extension_ui_request":
        handleUiRequest(rec);
        break;
      case "message_end":
        handleMessageEnd(rec.message);
        break;
      case "turn_end":
        state.turns++;
        break;
      case "tool_execution_start":
        log(`tool ${rec.toolName} ${summarizeToolArgs(rec.args)}`.trimEnd());
        break;
      case "tool_execution_end":
        state.toolCalls.total++;
        if (rec.isError) state.toolCalls.errors++;
        state.toolCalls.names.push(rec.toolName ?? "?");
        log(`tool ${rec.toolName} ${rec.isError ? "FAILED" : "ok"}${rec.durationMs !== undefined ? ` ${rec.durationMs}ms` : ""}`);
        break;
      case "agent_start":
        log("agent_start");
        break;
      case "agent_end":
        // Not terminal: retries, compaction recovery and queued messages can follow.
        state.agentEnds++;
        log(`agent_end (willRetry=${Boolean(rec.willRetry)}); waiting for agent_settled`);
        break;
      case "agent_settled":
        state.settled = true;
        state.settledAborted = Boolean(rec.aborted);
        log(`agent_settled (aborted=${state.settledAborted})`);
        onSettled(state.settledAborted);
        break;
      case "auto_retry_start":
        log(`retry ${rec.attempt}/${rec.maxAttempts} in ${rec.delayMs}ms: ${oneLine(rec.errorMessage, 100)}`);
        break;
      case "auto_retry_end":
        log(`retry ${rec.success ? "succeeded" : `gave up: ${oneLine(rec.finalError, 100)}`}`);
        break;
      case "compaction_start":
        log(`compaction (${rec.reason})`);
        break;
      case "compaction_end":
        log(`compaction done${rec.aborted ? " (aborted)" : rec.errorMessage ? `: ${oneLine(rec.errorMessage, 100)}` : ""}`);
        break;
      case "extension_error":
        if (state.extensionErrors.length < 20) {
          state.extensionErrors.push({ extensionPath: str(rec.extensionPath), event: str(rec.event), error: str(rec.error) });
        }
        log(`extension_error ${path.basename(str(rec.extensionPath))} (${rec.event}): ${oneLine(rec.error, 120)}`);
        break;
      default:
        break;
    }
  }

  return { state, handle };
}

// ---------------------------------------------------------------------------
// git / worktree
// ---------------------------------------------------------------------------

function git(cwd, args, { allowFail = false } = {}) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (result.error) throw new Error(`git ${args.join(" ")}: ${result.error.message}`);
  if (result.status !== 0 && !allowFail) {
    throw new Error(`git ${args.join(" ")} failed (exit ${result.status}): ${oneLine(result.stderr, 400)}`);
  }
  return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function canonicalPath(p) {
  let resolved;
  try {
    resolved = fs.realpathSync.native(p);
  } catch {
    resolved = path.resolve(p);
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function listWorktrees(root) {
  const out = git(root, ["worktree", "list", "--porcelain"]).stdout;
  const entries = [];
  let current = null;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      current = { path: line.slice("worktree ".length), branch: null };
      entries.push(current);
    } else if (current && line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length);
    }
  }
  return entries;
}

/** Parse `git status --porcelain=v1 -z` output into [{status, path, from?}]. */
export function parsePorcelainZ(out) {
  const parts = out.split("\0");
  const files = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry) continue;
    const file = { status: entry.slice(0, 2), path: entry.slice(3) };
    // Renames and copies are "XY to\0from\0" in -z mode.
    if (file.status[0] === "R" || file.status[0] === "C") file.from = parts[++i];
    files.push(file);
  }
  return files;
}

function ensureExcluded(root) {
  const rel = git(root, ["rev-parse", "--git-path", "info/exclude"]).stdout.trim();
  const excludePath = path.resolve(root, rel);
  let text = "";
  try {
    text = fs.readFileSync(excludePath, "utf8");
  } catch {
    // Missing exclude file: create it below.
  }
  const lines = new Set(text.split(/\r?\n/).map((l) => l.trim()));
  if ([EXCLUDE_ENTRY, ".pi/worktrees/", "/.pi/worktrees", ".pi/worktrees"].some((l) => lines.has(l))) return excludePath;
  fs.mkdirSync(path.dirname(excludePath), { recursive: true });
  const sep = text.length > 0 && !text.endsWith("\n") ? "\n" : "";
  fs.appendFileSync(excludePath, `${sep}# pi-rpc-worker task worktrees\n${EXCLUDE_ENTRY}\n`);
  return excludePath;
}

function resolveBase(root, base, explicit) {
  const tryRef = (ref) => {
    const r = git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { allowFail: true });
    return r.code === 0 ? r.stdout.trim() : null;
  };
  const sha = tryRef(base);
  if (sha) return { ref: base, sha };
  if (!explicit || base === DEFAULTS.base) {
    const head = tryRef("HEAD");
    if (head) return { ref: "HEAD", sha: head, fallbackFrom: base };
  }
  throw new Error(`base '${base}' does not resolve to a commit${explicit ? "" : " and HEAD has no commits"}`);
}

/** Create or reuse <root>/.pi/worktrees/<slug> on auto/<slug>. Never touches the primary checkout. */
export function prepareWorktree(cfg, log = () => {}) {
  const repoPath = path.resolve(cfg.repo);
  if (!fs.existsSync(repoPath)) throw new Error(`--repo does not exist: ${repoPath}`);
  const top = git(repoPath, ["rev-parse", "--show-toplevel"]).stdout.trim();
  if (!top) throw new Error(`not inside a git work tree: ${repoPath}`);
  const root = path.resolve(top);
  const worktreePath = path.join(root, ".pi", "worktrees", cfg.slug);
  const branch = cfg.branch;

  git(root, ["check-ref-format", "--branch", branch]);
  ensureExcluded(root);
  const base = resolveBase(root, cfg.base, cfg.baseExplicit);
  if (base.fallbackFrom) log(`base ${base.fallbackFrom} not found; using HEAD (${base.sha.slice(0, 10)})`);

  git(root, ["worktree", "prune"], { allowFail: true });
  const target = canonicalPath(worktreePath);
  const existing = listWorktrees(root).find((w) => canonicalPath(w.path) === target);
  if (existing) {
    if (existing.branch !== `refs/heads/${branch}`) {
      throw new Error(`${worktreePath} is a worktree on ${existing.branch ?? "a detached HEAD"}, expected ${branch}`);
    }
    log(`reusing worktree ${worktreePath} (${branch})`);
    return { root, worktreePath, branch, base, reused: true };
  }

  if (fs.existsSync(worktreePath)) {
    if (fs.readdirSync(worktreePath).length > 0) {
      throw new Error(`${worktreePath} exists but is not a registered git worktree; refusing to overwrite it`);
    }
    fs.rmdirSync(worktreePath);
  }
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  const branchExists = git(root, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { allowFail: true }).code === 0;
  if (branchExists) {
    git(root, ["worktree", "add", worktreePath, branch]);
    log(`created worktree ${worktreePath} on existing ${branch}`);
  } else {
    git(root, ["worktree", "add", "--no-track", "-b", branch, worktreePath, base.sha]);
    log(`created worktree ${worktreePath} on new ${branch} from ${base.ref} (${base.sha.slice(0, 10)})`);
  }
  return { root, worktreePath, branch, base, reused: false };
}

function collectChanges(worktreePath, baseSha) {
  const filesChanged = parsePorcelainZ(
    git(worktreePath, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]).stdout,
  );
  let commits = [];
  if (baseSha) {
    const out = git(worktreePath, ["log", "-n", "50", "--format=%H%x09%s", `${baseSha}..HEAD`], { allowFail: true }).stdout;
    commits = out
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const tab = line.indexOf("\t");
        return { sha: line.slice(0, tab), subject: line.slice(tab + 1) };
      });
  }
  return { filesChanged, commits };
}

// ---------------------------------------------------------------------------
// Locating and running Pi
// ---------------------------------------------------------------------------

function pathDirs(env) {
  return str(env.PATH ?? env.Path).split(path.delimiter).filter(Boolean);
}

function findOnPath(name, env) {
  const names = process.platform === "win32" && !path.extname(name) ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`] : [name];
  for (const dir of pathDirs(env)) {
    for (const n of names) {
      const candidate = path.join(dir, n);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // Not here.
      }
    }
  }
  return null;
}

function commandForFile(file, source) {
  if (/\.(mjs|cjs|js)$/i.test(file)) {
    return { command: process.execPath, prefixArgs: [file], shell: false, env: {}, label: `${source}: node ${file}` };
  }
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(file)) {
    return { command: file, prefixArgs: [], shell: true, env: {}, label: `${source}: ${file} (via cmd.exe)` };
  }
  return { command: file, prefixArgs: [], shell: false, env: {}, label: `${source}: ${file}` };
}

/** Resolve the managed install's CLI the same way ~/.pi/agent/bin/pi-launcher.js does. */
function findManagedPiCli(env) {
  const agentDirs = [];
  for (const dir of pathDirs(env)) {
    if (fs.existsSync(path.join(dir, "pi-launcher.js"))) agentDirs.push(path.dirname(dir));
  }
  if (env.PI_CODING_AGENT_DIR) agentDirs.push(env.PI_CODING_AGENT_DIR);
  agentDirs.push(path.join(os.homedir(), ".pi", "agent"));
  for (const agentDir of agentDirs) {
    try {
      const installRoot = path.join(agentDir, "install");
      const version = fs.readFileSync(path.join(installRoot, "current-version"), "utf8").trim();
      if (!/^[0-9A-Za-z._+-]+$/.test(version) || version === "." || version === "..") continue;
      const packageDir = path.join(installRoot, "releases", version, "node_modules", "@earendil-works", "pi-coding-agent");
      const pkg = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
      const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.pi;
      if (!bin) continue;
      const cliPath = path.resolve(packageDir, bin);
      if (!fs.statSync(cliPath).isFile()) continue;
      return { cliPath, installRoot, version };
    } catch {
      // Not a managed install; try the next candidate.
    }
  }
  return null;
}

/**
 * How to start Pi. Prefer running the managed install's cli.js under this Node directly:
 * the `pi` shims start Pi through a second Node process (spawnSync, inherited stdio), and on
 * Windows through cmd.exe as well, so signals sent to the shim never reach Pi.
 */
export function resolvePiCommand(env = process.env) {
  const override = env.PI_RPC_WORKER_PI_CMD?.trim();
  if (override) {
    const hasDir = override.includes("/") || override.includes("\\");
    return commandForFile(hasDir ? path.resolve(override) : (findOnPath(override, env) ?? override), "PI_RPC_WORKER_PI_CMD");
  }
  const managed = findManagedPiCli(env);
  if (managed) {
    return {
      command: process.execPath,
      prefixArgs: [managed.cliPath],
      shell: false,
      env: { PI_MANAGED_INSTALL_ROOT: managed.installRoot },
      label: `managed pi ${managed.version}`,
    };
  }
  const onPath = findOnPath("pi", env);
  if (onPath) return commandForFile(onPath, "PATH");
  return { command: "pi", prefixArgs: [], shell: false, env: {}, label: "pi" };
}

/**
 * How to start the sandbox wrapper for --sandbox. Throws UsageError when it cannot be used, so a
 * requested sandbox never degrades into an unsandboxed run.
 */
export function resolveSandboxCommand(sandbox, env = process.env) {
  if (!sandbox || sandbox === "none") return null;
  if (sandbox === "sandcastle") {
    throw new UsageError(
      "--sandbox sandcastle is not supported: sandcastle (@ai-hero/sandcastle) is a TypeScript library " +
        "whose CLI only scaffolds and builds images, with no command wrapper to run pi under. Use --sandbox srt.",
    );
  }
  if (sandbox !== "srt") throw new UsageError(`unknown sandbox '${sandbox}'`);
  const override = env.PI_RPC_WORKER_SRT_CMD?.trim();
  let file = null;
  if (override) {
    const hasDir = override.includes("/") || override.includes("\\");
    file = hasDir ? (fs.existsSync(path.resolve(override)) ? path.resolve(override) : null) : findOnPath(override, env);
  } else {
    file = findOnPath("srt", env);
  }
  if (!file) {
    throw new UsageError(
      `--sandbox srt needs the srt binary (${override ? `PI_RPC_WORKER_SRT_CMD=${override} not found` : "not on PATH"}); ` +
        "install it with: npm install -g @anthropic-ai/sandbox-runtime",
    );
  }
  return commandForFile(file, "sandbox srt");
}

/** srt settings for one run: network allowlist, writable paths, unreadable secrets. */
export function srtSettings({ worktreePath, root, env = process.env }) {
  const extra = String(env.PI_RPC_WORKER_SANDBOX_ALLOW ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const agentDir = env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  // Absolute paths, not "~/...": the settings must not depend on srt expanding a tilde.
  const home = os.homedir();
  return {
    network: { allowedDomains: [...new Set([...SANDBOX_ALLOWED_DOMAINS, ...extra])], deniedDomains: [] },
    filesystem: {
      denyRead: [path.join(home, ".ssh"), path.join(home, ".aws"), path.join(home, ".gnupg")],
      allowRead: [],
      // The worktree's git metadata and objects live in the primary repo's .git.
      allowWrite: [worktreePath, path.join(root, ".git"), agentDir, os.tmpdir(), path.join(home, ".npm")],
      denyWrite: [],
    },
  };
}

/** Put the sandbox wrapper in front of the pi command: srt --settings <file> -- <pi...>. */
export function wrapPiCommand(piCommand, sandboxCommand, settingsFile) {
  return {
    command: sandboxCommand.command,
    prefixArgs: [...sandboxCommand.prefixArgs, "--settings", settingsFile, "--", piCommand.command, ...piCommand.prefixArgs],
    shell: sandboxCommand.shell,
    env: { ...piCommand.env, ...sandboxCommand.env },
    label: `${sandboxCommand.label} -> ${piCommand.label}`,
  };
}

const quoteForCmd = (arg) => `"${arg}"`;

export function envMs(name, fallback, env = process.env) {
  const raw = env[name];
  // An empty variable (an unset value in a CI matrix) means "unset", not 0 ms.
  if (raw === undefined || String(raw).trim() === "") return fallback;
  const v = Number(raw);
  // Same 2^31-1 ms limit as setTimeout; a bigger grace would fire at once.
  return Number.isFinite(v) && v >= 0 ? Math.min(v, MAX_TIMER_MS) : fallback;
}

/** Resolve true if `promise` settles within `ms`, false otherwise. */
function within(promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    promise.then(
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      () => {
        clearTimeout(timer);
        resolve(true);
      },
    );
  });
}

function terminate(child, signal) {
  if (process.platform === "win32" && child.pid) {
    // Windows has no graceful SIGTERM (Node's kill() is TerminateProcess), so take the whole
    // tree down: a cmd.exe shim and Pi's own tool subprocesses would otherwise linger.
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  }
  try {
    child.kill(signal);
  } catch {
    // Already gone.
  }
}

/** Windows process table as pid -> {ppid, created, exe}, or null if it cannot be read. */
function windowsProcessTable() {
  const ps = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Get-CimInstance Win32_Process | ForEach-Object { '{0}|{1}|{2}|{3}' -f $_.ProcessId, $_.ParentProcessId, $_.CreationDate.ToFileTimeUtc(), $_.ExecutablePath }",
    ],
    { encoding: "utf8", windowsHide: true, timeout: 20_000 },
  );
  if (ps.status !== 0 || !ps.stdout) return null;
  const table = new Map();
  for (const line of ps.stdout.split(/\r?\n/)) {
    const [pid, ppid, created, exe = ""] = line.trim().split("|");
    if (pid && ppid && /^\d+$/.test(created ?? "")) table.set(Number(pid), { ppid: Number(ppid), created, exe });
  }
  return table;
}

/** Git Bash (MSYS) processes from its own `ps -l`: [{pid, ppid, winpid}] in MSYS pid space. */
function msysProcessTable(psExe) {
  const r = spawnSync(psExe, ["-l"], { encoding: "utf8", windowsHide: true, timeout: 10_000 });
  if (r.status !== 0 || !r.stdout) return [];
  const rows = [];
  for (const line of r.stdout.split(/\r?\n/)) {
    // Columns: [status] PID PPID PGID WINPID ...; the first column may hold a status letter.
    const m = /^.\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), winpid: Number(m[4]) });
  }
  return rows;
}

/**
 * Descendants of `rootPid` (Windows only), snapshotted before an abort so leftovers can be
 * reaped after shutdown. On Windows, Pi's abort kills a bash tool's shell but not the commands
 * it started, and Git Bash's fork/exec emulation leaves those commands without a live Windows
 * parent from the start. So walk Windows parent links, then MSYS's own parent links (via the
 * Git `ps.exe` next to any MSYS process in the tree), starting only from processes in the tree.
 */
/** Linux process table: pid -> { ppid, created (start time) }, or undefined elsewhere. */
function posixProcessTable() {
  if (process.platform === "win32") return undefined;
  let names;
  try {
    names = fs.readdirSync("/proc");
  } catch {
    return undefined;
  }
  const table = new Map();
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, "utf8");
      // Fields after "(comm)": state ppid ... starttime is the 22nd field overall.
      const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const ppid = Number(rest[1]);
      if (Number.isFinite(ppid)) table.set(Number(name), { ppid, created: rest[19] ?? "0" });
    } catch {
      // the process went away while we read it
    }
  }
  return table;
}

function snapshotDescendants(rootPid) {
  if (!rootPid) return [];
  if (process.platform !== "win32") {
    const posix = posixProcessTable();
    if (!posix?.has(rootPid)) return [];
    const found = new Map();
    const queue = [rootPid];
    while (queue.length > 0) {
      const parent = queue.shift();
      for (const [pid, info] of posix) {
        if (info.ppid === parent && pid !== parent && !found.has(pid)) {
          found.set(pid, info.created);
          queue.push(pid);
        }
      }
    }
    return [...found].map(([pid, created]) => ({ pid, created }));
  }
  const table = windowsProcessTable();
  if (!table?.has(rootPid)) return [];
  const found = new Map();
  const queue = [rootPid];
  while (queue.length > 0) {
    const parent = queue.shift();
    const parentCreated = table.get(parent)?.created ?? "0";
    for (const [pid, info] of table) {
      // A child is never older than its parent; older "children" are PID reuse.
      if (info.ppid === parent && pid !== parent && !found.has(pid) && BigInt(info.created) >= BigInt(parentCreated)) {
        found.set(pid, info.created);
        queue.push(pid);
      }
    }
  }

  const psExes = new Set();
  for (const pid of found.keys()) {
    const exe = table.get(pid)?.exe;
    if (!exe) continue;
    const dir = path.dirname(exe);
    for (const candidate of [path.join(dir, "ps.exe"), path.join(dir, "..", "usr", "bin", "ps.exe")]) {
      if (fs.existsSync(candidate)) psExes.add(path.resolve(candidate));
    }
  }
  for (const psExe of psExes) {
    const rows = msysProcessTable(psExe);
    const inTree = new Set(rows.filter((r) => found.has(r.winpid)).map((r) => r.pid));
    for (let grew = true; grew; ) {
      grew = false;
      for (const r of rows) {
        if (inTree.has(r.ppid) && !inTree.has(r.pid)) {
          inTree.add(r.pid);
          grew = true;
        }
      }
    }
    for (const r of rows) {
      if (inTree.has(r.pid) && !found.has(r.winpid) && table.has(r.winpid)) found.set(r.winpid, table.get(r.winpid).created);
    }
  }
  return [...found].map(([pid, created]) => ({ pid, created }));
}

function reapLeftovers(snapshot, log) {
  if (snapshot.length === 0) return 0;
  if (process.platform !== "win32") {
    const table = posixProcessTable();
    if (!table) return 0;
    let killed = 0;
    for (const { pid, created } of snapshot) {
      // The start time guards against killing an unrelated process that reused the pid.
      if (table.get(pid)?.created !== created) continue;
      try {
        process.kill(pid, "SIGKILL");
        killed++;
      } catch {
        // already gone
      }
    }
    if (killed > 0) log(`killed ${killed} leftover process(es) from the aborted run`);
    return killed;
  }
  const table = windowsProcessTable();
  if (!table) return 0;
  let killed = 0;
  for (const { pid, created } of snapshot) {
    if (table.get(pid)?.created !== created) continue;
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    killed++;
  }
  if (killed > 0) log(`killed ${killed} leftover process(es) from the aborted run`);
  return killed;
}

/**
 * Spawn Pi in RPC mode in `cwd`, send the task, answer UI requests, wait for agent_settled
 * (or the deadline), then shut down: close stdin, wait, SIGTERM, wait, kill.
 */
export async function runPi({ cfg, cwd, piCommand, log }) {
  const grace = {
    abort: envMs("PI_RPC_WORKER_ABORT_GRACE_MS", 15_000),
    close: envMs("PI_RPC_WORKER_CLOSE_GRACE_MS", 10_000),
    term: envMs("PI_RPC_WORKER_TERM_GRACE_MS", 5_000),
  };
  const piArgs = buildPiArgs(cfg);
  if (piCommand.shell) {
    const unsafe = unsafeShellArg([...piCommand.prefixArgs, ...piArgs]);
    if (unsafe !== undefined) throw new Error(`argument is not safe to pass through cmd.exe: ${unsafe}`);
    if (/["%^&|<>!]/.test(piCommand.command)) throw new Error(`pi path is not safe to run through cmd.exe: ${piCommand.command}`);
  }
  const argv = [...piCommand.prefixArgs, ...piArgs];
  log(`starting ${piCommand.label}: pi ${piArgs.join(" ")}`);

  const child = spawn(
    piCommand.shell ? quoteForCmd(piCommand.command) : piCommand.command,
    piCommand.shell ? argv.map(quoteForCmd) : argv,
    {
      cwd,
      env: { ...process.env, ...piCommand.env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: piCommand.shell,
    },
  );

  const run = {
    sessionFile: null,
    exitCode: null,
    signal: null,
    shutdown: null,
    stderrTail: "",
    promptDisposition: null,
    leftoverProcessesKilled: 0,
  };
  let outcome = null;
  let resolveFinished;
  const finished = new Promise((resolve) => (resolveFinished = resolve));
  const finish = (reason, error = null) => {
    if (outcome) return;
    outcome = { reason, error };
    resolveFinished();
  };

  let exited = false;
  let resolveExited;
  const exitedP = new Promise((resolve) => (resolveExited = resolve));
  let resolveStdoutClosed;
  const stdoutClosed = new Promise((resolve) => (resolveStdoutClosed = resolve));
  let settleWaiters = [];

  const eventLogFd = cfg.eventLog ? openEventLog(cfg.eventLog, log) : null;

  const send = (record) => {
    const stdin = child.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) return false;
    // Few, small records: Node queues writes, so ordering holds even under backpressure.
    stdin.write(`${JSON.stringify(record)}\n`);
    return true;
  };

  const collector = createRunCollector({
    respond: send,
    log,
    onResponse(rec) {
      if (rec.id === "run-1") {
        if (!rec.success) {
          finish("prompt_rejected", `prompt rejected: ${str(rec.error)}`);
          return;
        }
        run.promptDisposition = rec.data?.disposition ?? null;
        log(`prompt accepted (${run.promptDisposition})`);
        if (run.promptDisposition === "handled") finish("handled");
      } else if (rec.id === "state-1") {
        if (rec.success) {
          run.sessionFile = rec.data?.sessionFile ?? null;
          const m = rec.data?.model;
          log(`pi ready: model ${m ? `${m.provider}/${m.id}` : "(none)"} thinking ${rec.data?.thinkingLevel}`);
        } else {
          log(`get_state failed: ${oneLine(rec.error)}`);
        }
      } else if (rec.id === "abort-1") {
        log("abort acknowledged");
      } else if (!rec.success) {
        log(`${rec.command ?? "command"} failed: ${oneLine(rec.error)}`);
      }
    },
    onSettled() {
      const waiters = settleWaiters;
      settleWaiters = [];
      for (const w of waiters) w();
      finish("settled");
    },
  });

  const stdoutFramer = createLfFramer((line) => {
    if (!line.trim()) return;
    if (eventLogFd !== null) {
      try {
        fs.writeSync(eventLogFd, `${line}\n`);
      } catch {
        // Event log is best effort.
      }
    }
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      log(`non-JSON stdout line ignored: ${oneLine(line, 120)}`);
      return;
    }
    try {
      collector.handle(record);
    } catch (err) {
      log(`error handling ${record?.type}: ${err.message}`);
    }
  });
  child.stdout.on("data", (chunk) => stdoutFramer.push(chunk));
  child.stdout.on("close", () => {
    stdoutFramer.end();
    resolveStdoutClosed();
  });

  let stderrBuf = "";
  const stderrFramer = createLfFramer((line) => {
    if (line.trim()) process.stderr.write(`[pi] ${line.length > 300 ? `${line.slice(0, 299)}…` : line}\n`);
  });
  // Decode across chunk boundaries: a multibyte character can be split between
  // two pipe reads, and pre-decoding each chunk would turn it into U+FFFD.
  const stderrDecoder = new StringDecoder("utf8");
  child.stderr.on("data", (chunk) => {
    stderrBuf = (stderrBuf + stderrDecoder.write(chunk)).slice(-16_384);
    stderrFramer.push(chunk);
  });
  child.stderr.on("close", () => {
    const rest = stderrDecoder.end();
    if (rest) stderrBuf = (stderrBuf + rest).slice(-16_384);
    stderrFramer.end();
  });
  child.stdin.on("error", (err) => log(`pi stdin: ${err.code ?? err.message}`));

  child.once("error", (err) => {
    if (child.pid === undefined) {
      exited = true;
      resolveExited();
      resolveStdoutClosed();
    }
    finish("spawn_error", `failed to start pi (${piCommand.label}): ${err.message}`);
  });
  child.once("exit", (code, signal) => {
    exited = true;
    run.exitCode = code;
    run.signal = signal;
    resolveExited();
    // Let buffered stdout (possibly agent_settled) drain before calling it an early exit.
    within(stdoutClosed, 2_000).then(() =>
      finish("exit", `pi exited before agent_settled (code ${code}${signal ? `, signal ${signal}` : ""})`),
    );
  });

  let signals = 0;
  const onSignal = (sig) => {
    signals++;
    if (signals > 1) {
      terminate(child, "SIGKILL");
      process.exit(130);
    }
    finish("interrupted", `worker received ${sig}`);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const timer = setTimeout(
    () => finish("timeout", `wall-clock timeout after ${(cfg.timeoutMs / 60_000).toFixed(2)} min`),
    cfg.timeoutMs,
  );

  send({ id: "state-1", type: "get_state" });
  send({ id: "run-1", type: "prompt", message: cfg.task });

  await finished;
  clearTimeout(timer);

  let descendants = [];
  if ((outcome.reason === "timeout" || outcome.reason === "interrupted") && !exited) {
    descendants = snapshotDescendants(child.pid);
    log(`${outcome.error}; sending abort`);
    const settledAgain = new Promise((resolve) => settleWaiters.push(resolve));
    send({ id: "abort-1", type: "abort" });
    await within(Promise.race([settledAgain, exitedP]), grace.abort);
  }

  // Shutdown ladder: close stdin -> wait -> SIGTERM -> wait -> kill.
  if (exited) {
    run.shutdown = "exited";
  } else {
    log("closing pi stdin");
    try {
      child.stdin.end();
    } catch {
      // Already closed.
    }
    if (await within(exitedP, grace.close)) {
      run.shutdown = "stdin-close";
    } else {
      log(`pi still running ${grace.close}ms after stdin close; SIGTERM`);
      terminate(child, "SIGTERM");
      if (await within(exitedP, grace.term)) {
        run.shutdown = "sigterm";
      } else {
        log(`pi still running ${grace.term}ms after SIGTERM; killing`);
        terminate(child, "SIGKILL");
        await within(exitedP, 5_000);
        run.shutdown = "sigkill";
      }
    }
  }
  run.leftoverProcessesKilled = reapLeftovers(descendants, log);
  await within(stdoutClosed, 2_000);
  child.stdout.destroy();
  child.stderr.destroy();
  // destroy()'s close handler is asynchronous, and it flushes the framer's last
  // partial line into the event log. Flush it here, before the fd is closed, or
  // that write lands on a closed fd and is silently swallowed.
  stdoutFramer.end();
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
  if (eventLogFd !== null) fs.closeSync(eventLogFd);
  log(`pi exited (code ${run.exitCode}${run.signal ? `, signal ${run.signal}` : ""}) via ${run.shutdown}`);

  run.stderrTail = stderrBuf.split(/\r?\n/).filter((l) => l.trim()).slice(-20).join("\n").slice(-2_000);
  return { outcome, state: collector.state, run };
}

function openEventLog(file, log) {
  try {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    return fs.openSync(file, "a");
  } catch (err) {
    log(`cannot open --event-log ${file}: ${err.message}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Receipt
// ---------------------------------------------------------------------------

export function decideStatus(outcome, state) {
  switch (outcome.reason) {
    case "timeout":
      return { status: "timed_out", error: outcome.error };
    case "handled":
      return { status: "completed", error: null };
    case "settled":
      if (state.settledAborted) return { status: "failed", error: "run was aborted" };
      if (state.lastStopReason === "error" || state.lastStopReason === "aborted") {
        return { status: "failed", error: state.lastErrorMessage ?? `last assistant message stopped with ${state.lastStopReason}` };
      }
      return { status: "completed", error: null };
    default:
      return { status: "failed", error: outcome.error ?? outcome.reason };
  }
}

function emptyReceipt(cfg) {
  return {
    status: "failed",
    exitCode: null,
    worktreePath: null,
    branch: cfg?.branch ?? null,
    filesChanged: [],
    blockedApprovals: [],
    lastAssistantText: null,
    usageSummary: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 },
    routerDecisions: [],
    mode: cfg?.harnessMode ?? null,
    sandbox: cfg?.sandbox ?? null,
    error: null,
    model: cfg?.model ?? null,
    thinking: cfg?.thinking ?? null,
    base: null,
    worktreeReused: null,
    commits: [],
    turns: 0,
    toolCalls: { total: 0, errors: 0, names: [] },
    notices: [],
    extensionErrors: [],
    sessionFile: null,
    shutdown: null,
    piSignal: null,
    leftoverProcessesKilled: 0,
    durationMs: 0,
    stderrTail: "",
  };
}

function writeReceipt(receipt, exitCode) {
  return new Promise((resolve) => {
    process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`, () => resolve(exitCode));
  });
}

export async function main(argv) {
  const startedAt = Date.now();
  const log = (msg) => process.stderr.write(`[pi-rpc-worker ${((Date.now() - startedAt) / 1000).toFixed(1)}s] ${msg}\n`);

  let cfg;
  try {
    cfg = parseCli(argv);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    process.stderr.write(`pi-rpc-worker: ${err.message}\n\n${USAGE}`);
    const receipt = emptyReceipt(null);
    receipt.error = `usage: ${err.message}`;
    return writeReceipt(receipt, EXIT.usage);
  }
  if (cfg.help) {
    process.stdout.write(USAGE);
    return EXIT.completed;
  }

  const receipt = emptyReceipt(cfg);
  // Resolve the sandbox before touching the repo: a missing wrapper is a usage error.
  let sandboxCommand = null;
  try {
    sandboxCommand = resolveSandboxCommand(cfg.sandbox, process.env);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    process.stderr.write(`pi-rpc-worker: ${err.message}\n`);
    receipt.error = `usage: ${err.message}`;
    return writeReceipt(receipt, EXIT.usage);
  }
  const done = (status) => {
    receipt.status = status;
    receipt.durationMs = Date.now() - startedAt;
    log(`${status}${receipt.error ? `: ${oneLine(receipt.error, 200)}` : ""}`);
    return writeReceipt(receipt, EXIT[status]);
  };

  let wt;
  try {
    wt = prepareWorktree(cfg, log);
  } catch (err) {
    receipt.error = err.message;
    return done("failed");
  }
  receipt.worktreePath = wt.worktreePath;
  receipt.branch = wt.branch;
  receipt.base = wt.base;
  receipt.worktreeReused = wt.reused;

  let result;
  let generatedSettings = null;
  try {
    let piCommand = resolvePiCommand(process.env);
    if (sandboxCommand) {
      let settingsFile = process.env.PI_RPC_WORKER_SRT_SETTINGS?.trim();
      if (!settingsFile) {
        generatedSettings = path.join(os.tmpdir(), `pi-rpc-worker-srt-${cfg.slug}-${process.pid}.json`);
        fs.writeFileSync(generatedSettings, `${JSON.stringify(srtSettings({ worktreePath: wt.worktreePath, root: wt.root, env: process.env }), null, 2)}\n`);
        settingsFile = generatedSettings;
      }
      piCommand = wrapPiCommand(piCommand, sandboxCommand, settingsFile);
      log(`sandbox ${cfg.sandbox}: settings ${settingsFile}`);
    }
    result = await runPi({ cfg, cwd: wt.worktreePath, piCommand, log });
  } catch (err) {
    receipt.error = err.message;
    return done("failed");
  } finally {
    if (generatedSettings) fs.rmSync(generatedSettings, { force: true });
  }

  const { outcome, state, run } = result;
  const { status, error } = decideStatus(outcome, state);
  const lastStderrLine = run.stderrTail.split("\n").pop();
  receipt.error = outcome.reason === "exit" && lastStderrLine ? `${error}: ${oneLine(lastStderrLine, 300)}` : error;
  receipt.exitCode = run.exitCode;
  receipt.piSignal = run.signal;
  receipt.shutdown = run.shutdown;
  receipt.leftoverProcessesKilled = run.leftoverProcessesKilled;
  receipt.sessionFile = run.sessionFile;
  receipt.stderrTail = run.stderrTail;
  receipt.blockedApprovals = state.blockedApprovals;
  receipt.lastAssistantText = state.lastAssistantText;
  receipt.usageSummary = { ...state.usage, costUsd: Math.round(state.usage.costUsd * 1e6) / 1e6 };
  receipt.routerDecisions = state.routerDecisions;
  receipt.turns = state.turns;
  receipt.toolCalls = state.toolCalls;
  receipt.notices = state.notices;
  receipt.extensionErrors = state.extensionErrors;

  try {
    const changes = collectChanges(wt.worktreePath, wt.base?.sha);
    receipt.filesChanged = changes.filesChanged;
    receipt.commits = changes.commits;
  } catch (err) {
    log(`could not read worktree changes: ${err.message}`);
  }
  return done(status);
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`pi-rpc-worker: ${err?.stack ?? err}\n`);
      const receipt = emptyReceipt(null);
      receipt.error = `internal error: ${err?.message ?? err}`;
      writeReceipt(receipt, EXIT.failed).then((code) => process.exit(code));
    },
  );
}

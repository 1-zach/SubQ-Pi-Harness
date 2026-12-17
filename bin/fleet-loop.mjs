#!/usr/bin/env node
// fleet-loop.mjs: a supervised task loop with an explicit receipt protocol.
//
// A queued task is one .txt file in the queue directory. The loop hands one task
// at a time to the agent and supervises the turn:
//
//   receipt   A task counts complete only when the agent writes a receipt file
//             <receipts>/<task-key>.md containing "STATUS: DONE" or
//             "STATUS: BLOCKED". A DONE receipt must also carry verifiable
//             evidence - at least one line starting EXIT:, TESTS:, ARTIFACT: or
//             SHA256: - and the loop checks it: EXIT must be 0, every ARTIFACT
//             must exist and every SHA256 must match the file it names. No
//             valid receipt -> the task is requeued once (as 00-redo-<key>.txt)
//             -> a second miss moves it to failed/ with a logged reason.
//   exempt    Continuation turns (99-continue-*) never need a receipt.
//   driver    A crashed agent (non-zero exit) or a wedged turn (no output for
//             --idle-ms) is restarted with exponential backoff, at most
//             --max-restarts times; after that the task is escalated to failed/
//             and the loop moves on. The task is never silently dropped.
//   gate      Opt-in (--gate-cmd): after a DONE receipt verifies, the loop runs one more
//             command (through the shell, in the loop's cwd) before it accepts the task.
//             Exit 0 (and, with --gate-match, stdout+stderr matching the regex) passes;
//             anything else rejects the receipt exactly like missing evidence (requeue
//             once, then failed/). The gate gets FLEET_TASK, FLEET_TASK_KEY and
//             FLEET_RECEIPT. Example, kunchenguid/no-mistakes as the pre-push gate (Linux;
//             the agent must have committed on a feature branch):
//               --gate-cmd 'no-mistakes axi run --intent-file "$FLEET_TASK" --yes --wait 30m'
//               --gate-match 'checks-passed' --gate-timeout-ms 2400000
//   log       Every transition is appended to loop-state.jsonl.
//
// Usage:
//   node bin/fleet-loop.mjs --queue ~/.agent/queue [--run "pi -p"]
//     [--receipts dir] [--state file] [--idle-ms 600000] [--base-delay-ms 1000]
//     [--max-delay-ms 60000] [--max-attempts 2] [--max-restarts 3] [--once]
//     [--gate-cmd "<shell command>"] [--gate-match <regex>] [--gate-timeout-ms 1800000]
//
// The agent command gets the task text on stdin and the task file path in
// FLEET_TASK; its stdout/stderr are forwarded and count as activity for the idle
// watchdog. Tests inject their own runner.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REDO = "00-redo-";
const CONTINUATION = /^99-continue-/;
export const DEFAULTS = Object.freeze({
  idleMs: 10 * 60_000,
  baseDelayMs: 1_000,
  maxDelayMs: 60_000,
  maxAttempts: 2,
  maxRestarts: 3,
  gateTimeoutMs: 30 * 60_000,
});

/** Stable task key: redo prefixes never change it, so the retry counter converges. */
export function taskKey(fileName) {
  // Strip a .txt suffix and every redo prefix until nothing changes: a key
  // must be stable under taskKey itself, or the retry counter can loop
  // (e.g. "00-redo-.txt" -> ".txt" -> "").
  let key = String(fileName);
  for (;;) {
    const before = key;
    key = key.replace(/\.txt$/, "");
    while (key.startsWith(REDO)) key = key.slice(REDO.length);
    if (key === before) return key;
  }
}

/** Continuation turns are exempt from the receipt protocol. */
export function isContinuation(fileName) {
  return CONTINUATION.test(taskKey(fileName));
}

/** Structured evidence lines in a receipt; free-form prose is ignored. */
export function parseEvidence(text) {
  const evidence = { exit: undefined, tests: undefined, artifacts: [], hashes: [] };
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*(EXIT|TESTS?|ARTIFACT|SHA256):\s*(.+?)\s*$/i.exec(line);
    if (!m) continue;
    const field = m[1].toUpperCase();
    const value = m[2];
    if (field === "EXIT") {
      const n = Number(value);
      if (Number.isInteger(n)) evidence.exit = n;
    } else if (field === "TEST" || field === "TESTS") {
      evidence.tests = value;
    } else if (field === "ARTIFACT") {
      evidence.artifacts.push(value);
    } else {
      const h = /^([0-9a-f]{64})\s+(.+)$/i.exec(value);
      if (h) evidence.hashes.push({ sha256: h[1].toLowerCase(), file: h[2] });
    }
  }
  return evidence;
}

/** SHA-256 of a file, lower-case hex. */
export function sha256File(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** Read a receipt: { status: "DONE" | "BLOCKED" | undefined, text, evidence }. */
export function readReceipt(file) {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { status: undefined, text: "", evidence: parseEvidence("") };
  }
  const status = /^\s*STATUS:\s*DONE\b/im.test(text)
    ? "DONE"
    : /^\s*STATUS:\s*BLOCKED\b/im.test(text)
      ? "BLOCKED"
      : undefined;
  return { status, text, evidence: parseEvidence(text) };
}

/**
 * Check what a DONE receipt claims: it needs evidence, a 0 exit, existing
 * artifacts and matching hashes. Non-DONE receipts pass (nothing to verify).
 */
export function verifyReceipt(receipt, { cwd = process.cwd() } = {}) {
  if (!receipt || receipt.status !== "DONE") {
    return { ok: true, reason: receipt?.status ? `receipt STATUS: ${receipt.status}` : "no receipt" };
  }
  const evidence = receipt.evidence ?? parseEvidence(receipt.text ?? "");
  const problems = [];
  const claimed =
    evidence.exit !== undefined || evidence.tests || evidence.artifacts.length > 0 || evidence.hashes.length > 0;
  if (!claimed) problems.push("STATUS: DONE without evidence (EXIT/TESTS/ARTIFACT/SHA256)");
  if (evidence.exit !== undefined && evidence.exit !== 0) problems.push(`EXIT: ${evidence.exit} is not 0`);
  for (const artifact of evidence.artifacts) {
    if (!fs.existsSync(path.resolve(cwd, artifact))) problems.push(`ARTIFACT not found: ${artifact}`);
  }
  for (const { sha256, file } of evidence.hashes) {
    let actual;
    try {
      actual = sha256File(path.resolve(cwd, file));
    } catch {
      problems.push(`SHA256 file not readable: ${file}`);
      continue;
    }
    if (actual !== sha256) problems.push(`SHA256 mismatch: ${file}`);
  }
  return problems.length ? { ok: false, reason: problems.join("; ") } : { ok: true, reason: "receipt evidence verified" };
}

/**
 * What to do with a finished task.
 * attempt is the number of failed attempts already spent (0 on the first try).
 * Returns { action: "done"|"blocked"|"requeue"|"failed", attempt, reason }.
 */
export function decideTask({ name, receiptStatus, attempt = 0, maxAttempts = DEFAULTS.maxAttempts }) {
  if (isContinuation(name)) return { action: "done", attempt, reason: "continuation turn (exempt)" };
  if (receiptStatus === "DONE") return { action: "done", attempt, reason: "receipt STATUS: DONE" };
  if (receiptStatus === "BLOCKED") return { action: "blocked", attempt, reason: "receipt STATUS: BLOCKED" };
  const next = attempt + 1;
  if (next < maxAttempts) return { action: "requeue", attempt: next, reason: "no DONE/BLOCKED receipt; requeued once" };
  return { action: "failed", attempt: next, reason: `no DONE/BLOCKED receipt after ${maxAttempts} attempts` };
}

/** Exponential backoff with a ceiling: base, 2*base, 4*base ... maxDelay. */
export function backoffMs(attempt, baseDelayMs = DEFAULTS.baseDelayMs, maxDelayMs = DEFAULTS.maxDelayMs) {
  return Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt - 1));
}

/**
 * Run a gate command through the shell. Resolves { code, output } (output is the
 * stdout+stderr tail); a timeout kills it and resolves code null. Never rejects.
 */
export function runGateCommand(command, { cwd, env, timeoutMs = DEFAULTS.gateTimeoutMs } = {}) {
  return new Promise((resolve) => {
    let output = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const keep = (chunk) => {
      output = (output + chunk.toString("utf8")).slice(-64 * 1024);
      process.stderr.write(chunk);
    };
    let child;
    let timer;
    try {
      child = spawn(command, { cwd, env, shell: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (err) {
      finish({ code: null, output: String(err?.message ?? err), timedOut: false });
      return;
    }
    timer = setTimeout(() => {
      // Kill the whole tree (the shell's children would otherwise keep running), and do not
      // wait for the pipes: an orphaned grandchild can hold them open.
      if (process.platform === "win32" && child.pid) spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      finish({ code: null, output, timedOut: true });
    }, timeoutMs);
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.once("error", (err) => finish({ code: null, output: `${output}${err.message}`, timedOut: false }));
    child.once("close", (code) => finish({ code, output, timedOut: false }));
  });
}

/** Judge a gate result: exit 0 and, when given, output matching `match`. */
export function judgeGate(result, match) {
  if (result.timedOut) return { ok: false, reason: "gate command timed out" };
  if (result.code !== 0) {
    const tail = String(result.output ?? "").trim().split(/\r?\n/).slice(-3).join(" | ").slice(0, 300);
    return { ok: false, reason: `gate command exited ${result.code}${tail ? `: ${tail}` : ""}` };
  }
  if (match && !new RegExp(match, "m").test(String(result.output ?? ""))) return { ok: false, reason: `gate output did not match /${match}/` };
  return { ok: true, reason: "gate passed" };
}

function readRetries(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

function writeRetries(file, retries) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(retries, null, 2)}\n`);
}

function firstTask(queueDir) {
  try {
    return fs
      .readdirSync(queueDir)
      .filter((f) => f.endsWith(".txt"))
      .sort()[0];
  } catch {
    return undefined;
  }
}

/** The task loop. Deps are injectable so tests never spawn a real agent. */
export class SupervisedLoop {
  constructor(opts = {}) {
    if (!opts.queueDir) throw new Error("queueDir is required");
    this.queueDir = opts.queueDir;
    this.doneDir = opts.doneDir ?? path.join(opts.queueDir, "..", "done");
    this.blockedDir = opts.blockedDir ?? path.join(opts.queueDir, "..", "blocked");
    this.failedDir = opts.failedDir ?? path.join(opts.queueDir, "..", "failed");
    this.receiptsDir = opts.receiptsDir ?? path.join(opts.queueDir, "..", "receipts");
    this.stateFile = opts.stateFile ?? path.join(opts.queueDir, "..", "loop-state.jsonl");
    this.retriesFile = opts.retriesFile ?? path.join(opts.queueDir, "..", "retries.json");
    this.idleMs = opts.idleMs ?? DEFAULTS.idleMs;
    this.baseDelayMs = opts.baseDelayMs ?? DEFAULTS.baseDelayMs;
    this.maxDelayMs = opts.maxDelayMs ?? DEFAULTS.maxDelayMs;
    this.maxAttempts = opts.maxAttempts ?? DEFAULTS.maxAttempts;
    this.maxRestarts = opts.maxRestarts ?? DEFAULTS.maxRestarts;
    this.killGraceMs = opts.killGraceMs ?? 5_000;
    this.killForceMs = opts.killForceMs ?? 1_000;
    this.cwd = opts.cwd ?? process.cwd();
    this.runAgent = opts.runAgent; // (taskFile, { onActivity }) => { promise: Promise<{code}>, kill(): void }
    this.now = opts.now ?? (() => Date.now());
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.rename = opts.rename ?? fs.renameSync;
    this.gateCmd = opts.gateCmd ?? null;
    this.gateMatch = opts.gateMatch ?? null;
    this.gateTimeoutMs = opts.gateTimeoutMs ?? DEFAULTS.gateTimeoutMs;
    this.runGate = opts.runGate ?? runGateCommand; // (cmd, { cwd, env, timeoutMs }) => Promise<{code, output, timedOut}>
    for (const dir of [this.queueDir, this.doneDir, this.blockedDir, this.failedDir, this.receiptsDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    if (typeof this.runAgent !== "function") throw new Error("runAgent is required");
  }

  log(event) {
    const record = { t: new Date(this.now()).toISOString(), ...event };
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    fs.appendFileSync(this.stateFile, `${JSON.stringify(record)}\n`);
    return record;
  }

  /** Run the agent for one task, killing it on a wedged turn. Resolves "settled"|"crash"|"wedge". */
  supervise(taskFile) {
    const delay = (ms) => new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
    });
    return new Promise((resolve) => {
      let finished = false;
      let wedged = false;
      let idleTimer;
      const finish = (value) => {
        if (finished) return;
        finished = true;
        clearTimeout(idleTimer);
        resolve(value);
      };
      const armIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          // A wedged turn is killed for real: SIGTERM, a grace period, then
          // SIGKILL - and only then is the loop free to start the next agent,
          // or the old one could still be running beside it.
          wedged = true;
          void (async () => {
            try {
              handle?.kill?.();
            } catch {
              // already gone
            }
            await Promise.race([Promise.resolve(handle?.promise).catch(() => {}), delay(this.killGraceMs)]);
            if (!finished) {
              try {
                handle?.forceKill?.();
              } catch {
                // already gone
              }
              await Promise.race([Promise.resolve(handle?.promise).catch(() => {}), delay(this.killForceMs)]);
            }
            finish("wedge");
          })();
        }, this.idleMs);
      };
      let handle;
      try {
        handle = this.runAgent(taskFile, { onActivity: armIdle });
      } catch {
        // A runner that throws synchronously is a crash, not the end of the loop.
        finish("crash");
        return;
      }
      armIdle();
      Promise.resolve(handle.promise).then(
        (result) => finish(wedged ? "wedge" : !result || result.code === 0 ? "settled" : "crash"),
        () => finish(wedged ? "wedge" : "crash"),
      );
    });
  }

  /** Drop the retry counter of a task that settled, so a later task of the same name starts fresh. */
  clearRetries(key) {
    const retries = readRetries(this.retriesFile);
    if (!(key in retries)) return;
    delete retries[key];
    writeRetries(this.retriesFile, retries);
  }

  /** One task from queue to done/blocked/failed. Returns the decision, or undefined when the queue is empty. */
  async runOnce() {
    const name = firstTask(this.queueDir);
    if (!name) return undefined;
    const taskFile = path.join(this.queueDir, name);
    const key = taskKey(name);
    const attempt = readRetries(this.retriesFile)[key] ?? 0;

    let restarts = 0;
    for (;;) {
      this.log({ event: "start", task: key, file: name, attempt, restarts });
      const outcome = await this.supervise(taskFile);
      if (outcome === "settled") break;
      restarts += 1;
      const delayMs = backoffMs(restarts, this.baseDelayMs, this.maxDelayMs);
      this.log({ event: outcome, task: key, restarts, delayMs });
      if (restarts >= this.maxRestarts) {
        const reason = `agent ${outcome} ${restarts} times; escalated (hard stop)`;
        this.log({ event: "escalate", task: key, restarts, reason });
        this.rename(taskFile, path.join(this.failedDir, `${name}-${this.now()}`));
        return { action: "failed", attempt, restarts, reason };
      }
      await this.sleep(delayMs);
    }

    const receiptFile = path.join(this.receiptsDir, `${key}.md`);
    const receipt = readReceipt(receiptFile);
    let verdict = verifyReceipt(receipt, { cwd: this.cwd });
    if (!verdict.ok) this.log({ event: "receipt-rejected", task: key, status: receipt.status ?? "none", reason: verdict.reason });
    let gateFailed = false;
    if (verdict.ok && receipt.status === "DONE" && this.gateCmd && !isContinuation(name)) {
      this.log({ event: "gate-start", task: key });
      let result;
      try {
        result = await this.runGate(this.gateCmd, {
          cwd: this.cwd,
          env: { ...process.env, FLEET_TASK: taskFile, FLEET_TASK_KEY: key, FLEET_RECEIPT: receiptFile },
          timeoutMs: this.gateTimeoutMs,
        });
      } catch (err) {
        result = { code: null, output: String(err?.message ?? err) };
      }
      const gate = judgeGate(result ?? { code: null }, this.gateMatch);
      this.log({ event: gate.ok ? "gate-passed" : "gate-rejected", task: key, reason: gate.reason });
      if (!gate.ok) {
        verdict = gate;
        gateFailed = true;
      }
    }
    const decision = decideTask({
      name,
      receiptStatus: verdict.ok ? receipt.status : undefined,
      attempt,
      maxAttempts: this.maxAttempts,
    });
    if (gateFailed) decision.reason = `${verdict.reason}; ${decision.action === "requeue" ? "requeued once" : `failed after ${this.maxAttempts} attempts`}`;
    this.log({ event: "receipt", task: key, status: receipt.status ?? "none", action: decision.action, attempt: decision.attempt, reason: decision.reason });

    const stamp = this.now();
    if (decision.action === "done") {
      this.rename(taskFile, path.join(this.doneDir, `${name}-${stamp}`));
      this.clearRetries(key);
    } else if (decision.action === "blocked") {
      this.rename(taskFile, path.join(this.blockedDir, `${name}-${stamp}`));
      this.clearRetries(key);
    } else if (decision.action === "requeue") {
      writeRetries(this.retriesFile, { ...readRetries(this.retriesFile), [key]: decision.attempt });
      const body = fs.readFileSync(taskFile, "utf8").replace(/^REDO - [^\n]*\n\n/, "");
      const note = gateFailed
        ? `REDO - the previous attempt wrote a DONE receipt but the pre-push gate rejected it (${verdict.reason.slice(0, 300)}). Fix what the gate reported, then write ${this.receiptsDir}/${key}.md with STATUS: DONE and the evidence.`
        : `REDO - the previous attempt produced no DONE receipt. Finish it, then write ${this.receiptsDir}/${key}.md with STATUS: DONE and the evidence.`;
      const redoPath = path.join(this.queueDir, `${REDO}${key}.txt`);
      // Write through a temp file and only remove the old task when it is a
      // different path: a redo of a redo must not overwrite and then delete itself.
      const tmp = `${redoPath}.tmp`;
      fs.writeFileSync(tmp, `${note}\n\n${body}`);
      fs.renameSync(tmp, redoPath);
      if (path.resolve(redoPath) !== path.resolve(taskFile)) fs.rmSync(taskFile, { force: true });
    } else {
      writeRetries(this.retriesFile, { ...readRetries(this.retriesFile), [key]: decision.attempt });
      this.rename(taskFile, path.join(this.failedDir, `${name}-${stamp}`));
      this.log({ event: "failed", task: key, reason: decision.reason });
    }
    return decision;
  }

  /** Drain the queue (or stop after one task with once=true). */
  async run({ once = false } = {}) {
    const results = [];
    for (;;) {
      const decision = await this.runOnce();
      if (!decision) break;
      results.push(decision);
      if (once) break;
    }
    return results;
  }
}

/** Spawn a real agent command for one task: text on stdin, task path in FLEET_TASK. */
export function spawnAgentCommand(command, args, taskFile, { cwd, onActivity } = {}) {
  const child = spawn(command, args, {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, FLEET_TASK: taskFile },
  });
  // Any output is activity: the idle watchdog must not kill a working turn.
  const touch = () => {
    try {
      onActivity?.();
    } catch {
      // a broken watchdog callback must not kill the agent
    }
  };
  touch();
  child.stdout.on("data", (chunk) => {
    touch();
    process.stdout.write(chunk);
  });
  child.stderr.on("data", (chunk) => {
    touch();
    process.stderr.write(chunk);
  });
  // Always close stdin: an agent that reads until EOF would hang forever if a
  // vanished task file left the pipe open.
  let body = "";
  try {
    body = fs.readFileSync(taskFile, "utf8");
  } catch {
    // the task may have been moved meanwhile
  }
  child.stdin.end(body);
  return {
    promise: new Promise((resolve) => {
      child.once("exit", (code) => resolve({ code: code ?? 1 }));
      child.once("error", () => resolve({ code: 1 }));
    }),
    kill: () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // already gone
      }
    },
    forceKill: () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    },
  };
}

export function parseCli(argv) {
  // The task goes to the agent on stdin, so the default must be a command that
  // reads a prompt from stdin: `pi -p` (print mode) does; `pi --mode rpc` ignores
  // plain text and would silently never see the task.
  const opts = { queueDir: path.join(process.env.HOME ?? ".", ".agent", "queue"), command: "pi", commandArgs: ["-p"], once: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => argv[++i];
    const text = () => {
      const v = value();
      // "--queue --once" must not take the next flag as the queue path.
      if (v === undefined || v === "" || v.startsWith("--")) throw new Error(`${a} needs a value`);
      return v;
    };
    // A NaN or negative timeout would silently disable the guard it configures.
    const number = ({ positive = false } = {}) => {
      const raw = text();
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0 || (positive && n === 0)) {
        throw new Error(`${a} needs a ${positive ? "positive" : "non-negative"} number, got ${raw}`);
      }
      return n;
    };
    if (a === "--queue") opts.queueDir = text();
    else if (a === "--receipts") opts.receiptsDir = text();
    else if (a === "--state") opts.stateFile = text();
    else if (a === "--idle-ms") opts.idleMs = number({ positive: true });
    else if (a === "--base-delay-ms") opts.baseDelayMs = number();
    else if (a === "--max-delay-ms") opts.maxDelayMs = number();
    else if (a === "--max-attempts") opts.maxAttempts = number();
    else if (a === "--max-restarts") opts.maxRestarts = number();
    else if (a === "--once") opts.once = true;
    else if (a === "--gate-cmd") opts.gateCmd = text();
    else if (a === "--gate-match") {
      opts.gateMatch = text();
      try {
        new RegExp(opts.gateMatch, "m");
      } catch (err) {
        throw new Error(`--gate-match is not a valid regex: ${err.message}`);
      }
    } else if (a === "--gate-timeout-ms") opts.gateTimeoutMs = number({ positive: true });
    else if (a === "--run") {
      const parts = String(text()).trim().split(/\s+/).filter(Boolean);
      if (!parts.length) throw new Error("--run needs a command");
      opts.command = parts[0];
      opts.commandArgs = parts.slice(1);
    } else if (a === "--help" || a === "-h") opts.help = true;
    else throw new Error(`unknown option: ${a}`);
  }
  if ((opts.gateMatch || opts.gateTimeoutMs) && !opts.gateCmd) throw new Error("--gate-match and --gate-timeout-ms need --gate-cmd");
  return opts;
}

async function main(argv) {
  const opts = parseCli(argv);
  if (opts.help) {
    console.log(
      [
        "usage: node bin/fleet-loop.mjs --queue <dir> [--run \"<agent command>\"] [--once] [--idle-ms N] [--base-delay-ms N] [--max-delay-ms N] [--max-attempts N] [--max-restarts N] [--gate-cmd \"<shell command>\"] [--gate-match <regex>] [--gate-timeout-ms N]",
        "",
        "defaults: --run \"pi -p\" (the task goes on stdin), --idle-ms " + String(DEFAULTS.idleMs) + ", --base-delay-ms " + String(DEFAULTS.baseDelayMs) + ",",
        "  --max-delay-ms " + String(DEFAULTS.maxDelayMs) + ", --max-attempts " + String(DEFAULTS.maxAttempts) + ", --max-restarts " + String(DEFAULTS.maxRestarts) + ", --gate-timeout-ms " + String(DEFAULTS.gateTimeoutMs) + ".",
        "The queue is ~/.agent/queue unless --queue says otherwise; the state log is loop-state.jsonl beside it.",
      ].join("\n"),
    );
    return 0;
  }
  const loop = new SupervisedLoop({
    ...opts,
    runAgent: (taskFile, ctx) => spawnAgentCommand(opts.command, opts.commandArgs, taskFile, { cwd: process.cwd(), ...ctx }),
  });
  const results = await loop.run({ once: opts.once });
  for (const r of results) console.log(`${r.action} (${r.reason})`);
  return 0;
}

/** True when this file is the process entry point (not imported by a test). */
function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`fleet-loop: ${err?.message ?? err}`);
      process.exit(1);
    },
  );
}

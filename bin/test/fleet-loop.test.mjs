// Tests for bin/fleet-loop.mjs. Run: node --test bin/test/
// No agent is ever spawned: the loop takes an injected runAgent, and the file
// system is a disposable temp dir per test. The spawn/CLI tests below start
// plain `node` children, never an agent.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  backoffMs,
  decideTask,
  isContinuation,
  parseCli,
  parseEvidence,
  readReceipt,
  runGateCommand,
  sha256File,
  spawnAgentCommand,
  SupervisedLoop,
  taskKey,
  verifyReceipt,
} from "../fleet-loop.mjs";

const LOOP = fileURLToPath(new URL("../fleet-loop.mjs", import.meta.url));

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-loop-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  return dir;
}

function setup(t, { runAgent, idleMs = 10_000, maxAttempts = 2, maxRestarts = 3, killGraceMs = 25, killForceMs = 25 } = {}) {
  const dir = tempDir(t);
  const queueDir = path.join(dir, "queue");
  fs.mkdirSync(queueDir);
  const sleeps = [];
  const loop = new SupervisedLoop({
    queueDir,
    receiptsDir: path.join(dir, "receipts"),
    stateFile: path.join(dir, "loop-state.jsonl"),
    retriesFile: path.join(dir, "retries.json"),
    cwd: dir,
    idleMs,
    maxAttempts,
    maxRestarts,
    // The wedge tests care about the decision, not the wall time: the waits
    // after a kill are covered by the explicit-grace tests below.
    killGraceMs,
    killForceMs,
    runAgent,
    sleep: async (ms) => sleeps.push(ms),
  });
  const receipt = (key, text) => fs.writeFileSync(path.join(dir, "receipts", `${key}.md`), text);
  return { dir, queueDir, loop, sleeps, receipt };
}

/** A runner that plays one behaviour per attempt (the last one repeats). */
function runner(behaviours) {
  const calls = [];
  const fn = (taskFile) => {
    calls.push(path.basename(taskFile));
    const behaviour = behaviours[Math.min(calls.length - 1, behaviours.length - 1)];
    return behaviour();
  };
  fn.calls = calls;
  return fn;
}
const exits = (code) => () => ({ promise: Promise.resolve({ code }), kill: () => {} });

test("taskKey strips any number of redo prefixes, so the retry counter converges", () => {
  assert.equal(taskKey("50-mail-1.txt"), "50-mail-1");
  assert.equal(taskKey("00-redo-50-mail-1.txt"), "50-mail-1");
  assert.equal(taskKey("00-redo-00-redo-00-redo-50-mail-1.txt"), "50-mail-1");
});

test("continuation turns are exempt from the receipt protocol", () => {
  assert.equal(isContinuation("99-continue-12.txt"), true);
  assert.equal(isContinuation("00-redo-99-continue-12.txt"), true);
  assert.equal(isContinuation("50-mail-1.txt"), false);
});

test("readReceipt parses DONE and BLOCKED, else undefined", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-loop-receipt-"));
  try {
    const f = path.join(dir, "r.md");
    fs.writeFileSync(f, "did the thing\nSTATUS: DONE\n");
    assert.equal(readReceipt(f).status, "DONE");
    fs.writeFileSync(f, "status: blocked\nreason: no key\n");
    assert.equal(readReceipt(f).status, "BLOCKED");
    fs.writeFileSync(f, "no marker here\n");
    assert.equal(readReceipt(f).status, undefined);
    assert.equal(readReceipt(path.join(dir, "missing.md")).status, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("decideTask: no receipt requeues once, then fails; DONE/BLOCKED/continuation settle", () => {
  assert.deepEqual(decideTask({ name: "a.txt", receiptStatus: undefined, attempt: 0 }).action, "requeue");
  assert.equal(decideTask({ name: "a.txt", receiptStatus: undefined, attempt: 0 }).attempt, 1);
  assert.equal(decideTask({ name: "a.txt", receiptStatus: undefined, attempt: 1 }).action, "failed");
  assert.equal(decideTask({ name: "a.txt", receiptStatus: "DONE" }).action, "done");
  assert.equal(decideTask({ name: "a.txt", receiptStatus: "BLOCKED" }).action, "blocked");
  assert.equal(decideTask({ name: "99-continue-1.txt", receiptStatus: undefined }).action, "done");
});

test("backoff doubles per attempt and is capped", () => {
  assert.equal(backoffMs(1, 1_000, 60_000), 1_000);
  assert.equal(backoffMs(2, 1_000, 60_000), 2_000);
  assert.equal(backoffMs(3, 1_000, 60_000), 4_000);
  assert.equal(backoffMs(10, 1_000, 60_000), 60_000);
});

test("no receipt: requeued as 00-redo once, then failed with a logged reason", async (t) => {
  const { dir, queueDir, loop } = setup(t, { runAgent: runner([exits(0)]) });
  fs.writeFileSync(path.join(queueDir, "do-it.txt"), "task body\n");

  const first = await loop.runOnce();
  assert.equal(first.action, "requeue");
  assert.deepEqual(fs.readdirSync(queueDir), ["00-redo-do-it.txt"]);
  assert.match(fs.readFileSync(path.join(queueDir, "00-redo-do-it.txt"), "utf8"), /REDO/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "retries.json"), "utf8")), { "do-it": 1 });

  // The redo keeps the SAME key, so the second miss converges to failed instead of nesting.
  const second = await loop.runOnce();
  assert.equal(second.action, "failed");
  assert.equal(fs.readdirSync(queueDir).length, 0);
  assert.equal(fs.readdirSync(path.join(dir, "failed")).length, 1);
  const log = fs.readFileSync(path.join(dir, "loop-state.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(log.some((e) => e.event === "failed" && /no DONE\/BLOCKED receipt/.test(e.reason)));
});

test("STATUS: DONE moves the task to done", async (t) => {
  const { dir, queueDir, loop, receipt } = setup(t, {
    runAgent: () => {
      return { promise: Promise.resolve({ code: 0 }), kill: () => {} };
    },
  });
  fs.writeFileSync(path.join(queueDir, "a.txt"), "x");
  receipt("a", "STATUS: DONE\nTESTS: node --test -> 11 pass\nran the tests, all green\n");
  assert.equal((await loop.runOnce()).action, "done");
  assert.equal(fs.readdirSync(queueDir).length, 0);
  assert.equal(fs.readdirSync(path.join(dir, "done")).length, 1);
});

test("STATUS: BLOCKED moves the task to blocked", async (t) => {
  const { dir, queueDir, loop, receipt } = setup(t, {
    runAgent: () => ({ promise: Promise.resolve({ code: 0 }), kill: () => {} }),
  });
  fs.writeFileSync(path.join(queueDir, "a.txt"), "x");
  receipt("a", "STATUS: BLOCKED\nneeds a credential\n");
  assert.equal((await loop.runOnce()).action, "blocked");
  assert.equal(fs.readdirSync(path.join(dir, "blocked")).length, 1);
});

test("continuation turns complete without a receipt", async (t) => {
  const { dir, queueDir, loop } = setup(t, { runAgent: runner([exits(0)]) });
  fs.writeFileSync(path.join(queueDir, "99-continue-7.txt"), "keep going");
  assert.equal((await loop.runOnce()).action, "done");
  assert.equal(fs.readdirSync(path.join(dir, "done")).length, 1);
});

test("the driver survives an agent crash: backoff, restart, and the task is never dropped", async (t) => {
  const { dir, queueDir, loop, sleeps, receipt } = setup(t, {
    runAgent: runner([
      exits(1), // crash
      () => {
        receipt("a", "STATUS: DONE\nEXIT: 0\n");
        return { promise: Promise.resolve({ code: 0 }), kill: () => {} };
      },
    ]),
  });
  fs.writeFileSync(path.join(queueDir, "a.txt"), "x");
  assert.equal((await loop.runOnce()).action, "done");
  assert.deepEqual(sleeps, [1_000], "one backoff before the restart");
  const log = fs.readFileSync(path.join(dir, "loop-state.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(log.some((e) => e.event === "crash" && e.task === "a" && e.restarts === 1));
  assert.equal(log.filter((e) => e.event === "start").length, 2);
});

test("a wedged turn is killed on idle and restarted, then settles", async (t) => {
  let killed = 0;
  const { queueDir, loop, receipt } = setup(t, {
    idleMs: 20,
    runAgent: runner([
      () => ({ promise: new Promise(() => {}), kill: () => killed++ }),
      () => {
        receipt("a", "STATUS: DONE\nEXIT: 0\n");
        return { promise: Promise.resolve({ code: 0 }), kill: () => {} };
      },
    ]),
  });
  fs.writeFileSync(path.join(queueDir, "a.txt"), "x");
  assert.equal((await loop.runOnce()).action, "done");
  assert.equal(killed, 1, "the wedged agent was killed");
});

test("agent output counts as activity: a busy turn is not killed on idle", async (t) => {
  let killed = false;
  const { queueDir, loop, receipt } = setup(t, {
    idleMs: 40,
    runAgent: (taskFile, { onActivity }) => {
      const tick = setInterval(onActivity, 10);
      const promise = new Promise((resolve) =>
        setTimeout(() => {
          clearInterval(tick);
          receipt("a", "STATUS: DONE\nEXIT: 0\n");
          resolve({ code: 0 });
        }, 120),
      );
      return {
        promise,
        kill: () => {
          killed = true;
          clearInterval(tick);
        },
      };
    },
  });
  fs.writeFileSync(path.join(queueDir, "a.txt"), "x");
  assert.equal((await loop.runOnce()).action, "done");
  assert.equal(killed, false, "activity kept the idle watchdog from firing");
});

test("the driver hard-stops after max restarts and escalates the task", async (t) => {
  const { dir, queueDir, loop, sleeps } = setup(t, { maxRestarts: 2, runAgent: runner([exits(1)]) });
  fs.writeFileSync(path.join(queueDir, "a.txt"), "x");
  const decision = await loop.runOnce();
  assert.equal(decision.action, "failed");
  assert.match(decision.reason, /escalated \(hard stop\)/);
  assert.equal(fs.readdirSync(queueDir).length, 0, "the task is not left in the queue");
  assert.equal(fs.readdirSync(path.join(dir, "failed")).length, 1);
  assert.deepEqual(sleeps, [1_000], "one backoff between the two attempts");
  const log = fs.readFileSync(path.join(dir, "loop-state.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(log.some((e) => e.event === "escalate" && e.task === "a" && e.restarts === 2));
});

test("a redo of a redo keeps one prefix and never deletes the task", async (t) => {
  const { queueDir, loop } = setup(t, { maxAttempts: 3, runAgent: runner([exits(0)]) });
  fs.writeFileSync(path.join(queueDir, "do-it.txt"), "body\n");
  assert.equal((await loop.runOnce()).action, "requeue");
  assert.deepEqual(fs.readdirSync(queueDir), ["00-redo-do-it.txt"]);
  assert.equal((await loop.runOnce()).action, "requeue");
  assert.deepEqual(fs.readdirSync(queueDir), ["00-redo-do-it.txt"], "still one task, still one prefix");
  const text = fs.readFileSync(path.join(queueDir, "00-redo-do-it.txt"), "utf8");
  assert.equal(text.match(/^REDO - /gm).length, 1, "the redo note is not stacked");
  assert.match(text, /body/);
  assert.equal((await loop.runOnce()).action, "failed");
  assert.equal(fs.readdirSync(queueDir).length, 0);
});

test("parseEvidence reads only structured lines", () => {
  const sha = "a".repeat(64);
  const evidence = parseEvidence(
    `EXIT: 0\nTESTS: 12 pass\nARTIFACT: a.txt\nARTIFACT: b/c.txt\nSHA256: ${sha} a.txt\nexit: nope\nnot evidence\n`,
  );
  assert.equal(evidence.exit, 0);
  assert.equal(evidence.tests, "12 pass");
  assert.deepEqual(evidence.artifacts, ["a.txt", "b/c.txt"]);
  assert.deepEqual(evidence.hashes, [{ sha256: sha, file: "a.txt" }]);
});

test("a DONE receipt without evidence is rejected and requeued", async (t) => {
  const { dir, queueDir, loop, receipt } = setup(t, { maxAttempts: 10, runAgent: runner([exits(0)]) });
  fs.writeFileSync(path.join(queueDir, "a.txt"), "x");
  receipt("a", "STATUS: DONE\nI think it works\n");
  assert.equal((await loop.runOnce()).action, "requeue");
  const log = fs.readFileSync(path.join(dir, "loop-state.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(log.some((e) => e.event === "receipt-rejected" && /without evidence/.test(e.reason)));
});

test("receipt evidence is checked: exit status, artifact path and hash", async (t) => {
  const { dir, queueDir, loop, receipt } = setup(t, { maxAttempts: 10, runAgent: runner([exits(0)]) });
  fs.mkdirSync(path.join(dir, "out"));
  fs.writeFileSync(path.join(dir, "out", "artifact.txt"), "hello\n");
  const digest = sha256File(path.join(dir, "out", "artifact.txt"));
  fs.writeFileSync(path.join(queueDir, "a.txt"), "x");

  receipt("a", "STATUS: DONE\nEXIT: 1\n");
  assert.equal((await loop.runOnce()).action, "requeue", "a non-zero exit is not DONE");

  receipt("a", "STATUS: DONE\nEXIT: 0\nARTIFACT: out/missing.txt\n");
  assert.equal((await loop.runOnce()).action, "requeue", "a missing artifact is not DONE");

  receipt("a", `STATUS: DONE\nSHA256: ${"0".repeat(64)} out/artifact.txt\n`);
  assert.equal((await loop.runOnce()).action, "requeue", "a wrong hash is not DONE");

  receipt(
    "a",
    `STATUS: DONE\nEXIT: 0\nARTIFACT: out/artifact.txt\nSHA256: ${digest} out/artifact.txt\nTESTS: node --test -> 11 pass\n`,
  );
  assert.equal((await loop.runOnce()).action, "done");
});

test("verifyReceipt passes non-DONE receipts and rejects an unreadable hash file", () => {
  assert.deepEqual(verifyReceipt({ status: "BLOCKED", evidence: parseEvidence("") }), {
    ok: true,
    reason: "receipt STATUS: BLOCKED",
  });
  assert.equal(verifyReceipt({ status: undefined }).ok, true);
  const sha = "b".repeat(64);
  const verdict = verifyReceipt({ status: "DONE", evidence: parseEvidence(`SHA256: ${sha} nope.txt`) });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /not readable/);
});

test("run(): drains the whole queue, or stops after one task with once", async (t) => {
  const { queueDir, loop, receipt } = setup(t, {
    runAgent: () => ({ promise: Promise.resolve({ code: 0 }), kill: () => {} }),
  });
  fs.writeFileSync(path.join(queueDir, "a.txt"), "x");
  fs.writeFileSync(path.join(queueDir, "b.txt"), "y");
  receipt("a", "STATUS: DONE\nTESTS: node --test -> 1 pass\n");
  receipt("b", "STATUS: BLOCKED\nneeds an owner\n");

  const once = await loop.run({ once: true });
  assert.equal(once.length, 1, "once stops after the first settled task");
  assert.equal(fs.existsSync(path.join(queueDir, "b.txt")), true, "the second task is untouched");

  const rest = await loop.run();
  assert.deepEqual(rest.map((r) => r.action), ["blocked"]);
  assert.deepEqual(await loop.run(), [], "an empty queue ends the drain");
});

test("run(): a missing queue directory reads as empty instead of crashing", async (t) => {
  const { queueDir, loop } = setup(t, { runAgent: () => ({ promise: Promise.resolve({ code: 0 }), kill: () => {} }) });
  fs.rmSync(queueDir, { recursive: true, force: true });
  assert.deepEqual(await loop.run(), []);
});

test("a wedged turn whose kill() throws still escalates instead of hanging", async (t) => {
  const { queueDir, loop } = setup(t, {
    idleMs: 5,
    maxRestarts: 1,
    runAgent: () => ({ promise: new Promise(() => {}), kill: () => { throw new Error("already gone"); } }),
  });
  fs.writeFileSync(path.join(queueDir, "w.txt"), "x");
  const decision = await loop.runOnce();
  assert.equal(decision.action, "failed");
  assert.match(decision.reason, /hard stop/);
});

test("parseCli: defaults, every option, --run splitting, --help and an unknown flag", () => {
  const defaults = parseCli([]);
  assert.equal(defaults.queueDir, path.join(process.env.HOME ?? ".", ".agent", "queue"));
  assert.equal(defaults.command, "pi");
  assert.deepEqual(defaults.commandArgs, ["-p"], "the default must read the task from stdin");
  assert.equal(defaults.once, false);
  // A missing value must not swallow the next flag.
  assert.throws(() => parseCli(["--queue", "--once"]), /--queue needs a value/);
  assert.throws(() => parseCli(["--gate-cmd", "--once"]), /--gate-cmd needs a value/);

  const opts = parseCli([
    "--queue", "/q",
    "--receipts", "/r",
    "--state", "/s.jsonl",
    "--idle-ms", "1000",
    "--base-delay-ms", "10",
    "--max-delay-ms", "20",
    "--max-attempts", "3",
    "--max-restarts", "4",
    "--once",
    "--run", "node fake-agent.mjs --flag",
  ]);
  assert.equal(opts.queueDir, "/q");
  assert.equal(opts.receiptsDir, "/r");
  assert.equal(opts.stateFile, "/s.jsonl");
  assert.equal(opts.idleMs, 1000);
  assert.equal(opts.baseDelayMs, 10);
  assert.equal(opts.maxDelayMs, 20);
  assert.equal(opts.maxAttempts, 3);
  assert.equal(opts.maxRestarts, 4);
  assert.equal(opts.once, true);
  assert.equal(opts.command, "node");
  assert.deepEqual(opts.commandArgs, ["fake-agent.mjs", "--flag"]);

  assert.equal(parseCli(["--help"]).help, true);
  assert.equal(parseCli(["-h"]).help, true);
  assert.throws(() => parseCli(["--nope"]), /unknown option: --nope/);
});

test("spawnAgentCommand feeds the task on stdin, exports FLEET_TASK and forwards output", async (t) => {
  const dir = tempDir(t);
  const taskFile = path.join(dir, "task.txt");
  const stdinCopy = path.join(dir, "stdin.txt");
  const envCopy = path.join(dir, "env.txt");
  fs.writeFileSync(taskFile, "the task body\n");

  const script = `
    const fs = require("fs");
    let data = "";
    process.stdin.on("data", (d) => { data += d; });
    process.stdin.on("end", () => {
      fs.writeFileSync(${JSON.stringify(stdinCopy)}, data);
      fs.writeFileSync(${JSON.stringify(envCopy)}, process.env.FLEET_TASK ?? "");
      process.stdout.write("out-line");
      process.stderr.write("err-line");
      process.exit(0);
    });
  `;
  let activity = 0;
  const handle = spawnAgentCommand(process.execPath, ["-e", script], taskFile, {
    cwd: dir,
    onActivity: () => { activity += 1; },
  });
  const result = await handle.promise;
  assert.equal(result.code, 0);
  assert.equal(fs.readFileSync(stdinCopy, "utf8"), "the task body\n");
  assert.equal(fs.readFileSync(envCopy, "utf8"), taskFile);
  assert.ok(activity >= 2, "stdout and stderr output both count as activity");
});

test("spawnAgentCommand: a bad command resolves as a failure and kill() stops a live child", async (t) => {
  const dir = tempDir(t);
  const taskFile = path.join(dir, "task.txt");
  fs.writeFileSync(taskFile, "x");

  const missing = spawnAgentCommand(path.join(dir, "no-such-binary"), [], taskFile, { cwd: dir });
  assert.equal((await missing.promise).code, 1);

  const live = spawnAgentCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"], taskFile, { cwd: dir });
  live.kill();
  const result = await live.promise;
  assert.equal(typeof result.code, "number");
});

test("the CLI entry point: --help prints usage, an unknown flag exits 1", () => {
  const help = spawnSync(process.execPath, [LOOP, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /usage: node bin\/fleet-loop\.mjs/);

  const bad = spawnSync(process.execPath, [LOOP, "--nope"], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /fleet-loop: unknown option: --nope/);
});

test("spawnAgentCommand: a broken watchdog callback and a vanished task file do not kill the child", async (t) => {
  const dir = tempDir(t);
  const taskFile = path.join(dir, "task.txt");
  fs.writeFileSync(taskFile, "x");

  const broken = spawnAgentCommand(process.execPath, ["-e", "process.stdin.resume(); process.stdin.on('end', () => process.exit(0))"], taskFile, {
    cwd: dir,
    onActivity: () => { throw new Error("watchdog exploded"); },
  });
  assert.equal((await broken.promise).code, 0);

  const vanished = spawnAgentCommand(process.execPath, ["-e", "process.stdin.resume(); process.stdin.on('end', () => process.exit(0))"], path.join(dir, "gone.txt"), { cwd: dir });
  assert.equal((await vanished.promise).code, 0, "an unreadable task still runs with an empty stdin");
});

test("the CLI entry point: --once on an empty queue exits 0 with no decisions", (t) => {
  const dir = tempDir(t);
  const queue = path.join(dir, "queue");
  fs.mkdirSync(queue);
  const run = spawnSync(process.execPath, [LOOP, "--queue", queue, "--once"], { encoding: "utf8" });
  assert.equal(run.status, 0);
  assert.equal(run.stdout.trim(), "");
});

test("parseCli reads every option, splits --run, and rejects bad values", () => {
  const opts = parseCli([
    "--queue",
    "/tmp/q",
    "--receipts",
    "/tmp/r",
    "--state",
    "/tmp/s.jsonl",
    "--idle-ms",
    "5000",
    "--base-delay-ms",
    "10",
    "--max-delay-ms",
    "20",
    "--max-attempts",
    "3",
    "--max-restarts",
    "4",
    "--run",
    "pi -p --model subq-router/auto",
    "--once",
  ]);
  assert.equal(opts.queueDir, "/tmp/q");
  assert.equal(opts.receiptsDir, "/tmp/r");
  assert.equal(opts.stateFile, "/tmp/s.jsonl");
  assert.equal(opts.idleMs, 5000);
  assert.equal(opts.baseDelayMs, 10);
  assert.equal(opts.maxDelayMs, 20);
  assert.equal(opts.maxAttempts, 3);
  assert.equal(opts.maxRestarts, 4);
  assert.equal(opts.command, "pi");
  assert.deepEqual(opts.commandArgs, ["-p", "--model", "subq-router/auto"]);
  assert.equal(opts.once, true);

  assert.equal(parseCli([]).command, "pi");
  assert.equal(parseCli(["-h"]).help, true);
  assert.throws(() => parseCli(["--nope"]), /unknown option/);
  assert.throws(() => parseCli(["--queue"]), /needs a value/);
  assert.throws(() => parseCli(["--idle-ms", "abc"]), /positive number/);
  assert.throws(() => parseCli(["--idle-ms", "0"]), /positive number/);
  assert.throws(() => parseCli(["--max-restarts", "-1"]), /non-negative number/);
  assert.throws(() => parseCli(["--run", "  "]), /needs a command/);
});

test("a runner that throws synchronously is a crash the driver survives", async (t) => {
  const { dir, queueDir, loop } = setup(t, {
    maxRestarts: 1,
    runAgent: () => {
      throw new Error("spawn exploded");
    },
  });
  fs.writeFileSync(path.join(queueDir, "a.txt"), "x");
  const decision = await loop.runOnce();
  assert.equal(decision.action, "failed");
  const log = fs.readFileSync(path.join(dir, "loop-state.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(log.some((e) => e.event === "crash" && e.task === "a"));
});

test("run({once}) handles one task; run() drains the queue", async (t) => {
  const { dir, queueDir, loop } = setup(t, { runAgent: runner([exits(0)]) });
  fs.writeFileSync(path.join(queueDir, "99-continue-1.txt"), "one");
  fs.writeFileSync(path.join(queueDir, "99-continue-2.txt"), "two");
  const once = await loop.run({ once: true });
  assert.equal(once.length, 1);
  assert.equal(fs.readdirSync(queueDir).length, 1);
  const all = await loop.run();
  assert.equal(all.length, 1);
  assert.equal(fs.readdirSync(queueDir).length, 0);
  assert.equal(fs.readdirSync(path.join(dir, "done")).length, 2);
});

test("spawnAgentCommand feeds the task on stdin, exports FLEET_TASK, and forwards activity", async (t) => {
  const dir = tempDir(t);
  const taskFile = path.join(dir, "task.txt");
  fs.writeFileSync(taskFile, "do the thing\n");
  const out = path.join(dir, "observed.json");
  const script = [
    "const fs = require('fs');",
    "const input = fs.readFileSync(0, 'utf8');",
    "fs.writeFileSync(process.argv[1], JSON.stringify({ task: process.env.FLEET_TASK, input }));",
    "process.stdout.write('working');",
  ].join("");
  let activity = 0;
  const handle = spawnAgentCommand(process.execPath, ["-e", script, out], taskFile, {
    cwd: dir,
    onActivity: () => activity++,
  });
  assert.deepEqual(await handle.promise, { code: 0 });
  assert.deepEqual(JSON.parse(fs.readFileSync(out, "utf8")), { task: taskFile, input: "do the thing\n" });
  assert.ok(activity >= 1, "output and the initial spawn count as activity");
});

test("spawnAgentCommand reports a non-zero exit code", async (t) => {
  const dir = tempDir(t);
  const taskFile = path.join(dir, "task.txt");
  fs.writeFileSync(taskFile, "x");
  const handle = spawnAgentCommand(process.execPath, ["-e", "process.exit(5)"], taskFile, { cwd: dir });
  assert.deepEqual(await handle.promise, { code: 5 });
});

// decideTask is the loop's state machine: over random inputs it must always
// answer one of its four actions and never lose a settlement.
test("decideTask settles DONE/BLOCKED at any attempt and only ever counts up", () => {
  const actions = new Set(["done", "blocked", "requeue", "failed"]);
  let seed = 0xdec1de;
  const next = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  for (let round = 0; round < 300; round++) {
    const attempt = Math.floor(next() * 5);
    const maxAttempts = 1 + Math.floor(next() * 4);
    const receiptStatus = [undefined, "DONE", "BLOCKED"][Math.floor(next() * 3)];
    const name = next() < 0.3 ? `${String(Math.floor(next() * 90)).padStart(2, "0")}-continue-${String(round)}.txt` : `task-${String(round)}.txt`;
    const d = decideTask({ name, receiptStatus, attempt, maxAttempts });
    assert.ok(actions.has(d.action), `round ${round}: ${d.action}`);
    assert.ok(d.attempt >= attempt, `round ${round}: attempt went backwards`);
    if (receiptStatus === "DONE") assert.equal(d.action, "done");
    else if (receiptStatus === "BLOCKED") assert.equal(d.action, "blocked");
    else if (!name.includes("-continue-")) assert.ok(d.action === "requeue" || d.action === "failed");
    // A requeue is always one attempt on, and a failure only at the cap.
    if (d.action === "requeue") assert.equal(d.attempt, attempt + 1);
    if (d.action === "failed") assert.ok(d.attempt >= maxAttempts, `round ${round}: failed before the cap`);
  }
});

test("the backoff doubles from the base, never shrinks and never passes the ceiling", () => {
  const base = 1_000;
  const max = 60_000;
  let previous = 0;
  for (let attempt = 1; attempt <= 20; attempt++) {
    const ms = backoffMs(attempt, base, max);
    assert.ok(ms >= previous, `attempt ${attempt}: ${ms} < ${previous}`);
    assert.ok(ms <= max, `attempt ${attempt}: ${ms} > the ceiling`);
    assert.ok(ms >= base, `attempt ${attempt}: ${ms} < the base`);
    if (attempt <= 6) assert.equal(ms, base * 2 ** (attempt - 1), `attempt ${attempt} is not the exact doubling`);
    previous = ms;
  }
  assert.equal(backoffMs(1, base, max), base);
  assert.equal(backoffMs(0, base, max), base, "a zero attempt is treated as the first");
  assert.equal(backoffMs(10, base, max), max);
});

test("parseEvidence reads only structured lines, whatever the text", () => {
  let seed = 0x0e71d;
  const next = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const words = ["EXIT:", "0", "3", "TESTS:", "ok", "ARTIFACT:", "a.txt", "SHA256:", "a".repeat(64), "STATUS:", "DONE", "not evidence", "\n", " ", "-1", "exit:"];
  for (let round = 0; round < 300; round++) {
    const text = Array.from({ length: Math.floor(next() * 10) }, () => words[Math.floor(next() * words.length)]).join(next() < 0.5 ? " " : "\n");
    const evidence = parseEvidence(text);
    assert.ok(evidence.artifacts.every((a) => typeof a === "string" && a.length > 0), `round ${round}`);
    // A value is only taken from a line that starts with the keyword.
    if (evidence.exit !== undefined) assert.ok(/^\s*EXIT:\s*-?\d+\s*$/im.test(text), `round ${round}: EXIT without its line`);
    if (evidence.tests !== undefined) assert.ok(/^\s*TESTS:/im.test(text), `round ${round}: TESTS without its line`);
  }
});

test("taskKey is idempotent, strips every redo prefix, and never returns one", () => {
  let seed = 0x7a5c;
  const next = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const pieces = ["00-redo-", "00-redo-00-redo-", "", "task", "99-continue-", ".txt", "-", "a"];
  for (let round = 0; round < 300; round++) {
    const name = Array.from({ length: 1 + Math.floor(next() * 4) }, () => pieces[Math.floor(next() * pieces.length)]).join("");
    const key = taskKey(name);
    assert.ok(!key.startsWith("00-redo-"), `round ${round}: ${key} still has a redo prefix`);
    assert.equal(taskKey(key), key, `round ${round}: not idempotent`);
    // A .txt suffix never changes the key (when the name has none already).
    if (!name.endsWith(".txt")) assert.equal(taskKey(`${name}.txt`), taskKey(name));
  }
  assert.equal(taskKey("00-redo-00-redo-task.txt"), "task");
});

test("runGateCommand reports the exit code, and a timeout as null plus timedOut", async () => {
  // The commands are node one-liners: shell:true is sh on POSIX but cmd.exe on Windows, where
  // "a; exit 3" is one echo and "sleep" does not exist. Double quotes and no shell operators
  // read the same in both.
  const ok = await runGateCommand(`node -e "process.stdout.write('gate-output'); process.exit(0)"`);
  assert.equal(ok.code, 0);
  assert.match(ok.output, /gate-output/);
  assert.equal(ok.timedOut, false);

  const bad = await runGateCommand(`node -e "process.stderr.write('boom'); process.exit(3)"`);
  assert.equal(bad.code, 3);
  assert.match(bad.output, /boom/, "stderr is captured too");
  assert.equal(bad.timedOut, false);

  // A command that outlives its budget is killed, not awaited.
  const slow = await runGateCommand(`node -e "setTimeout(function () {}, 30000)"`, { timeoutMs: 100 });
  assert.equal(slow.code, null);
  assert.equal(slow.timedOut, true);
});

test("every loop event is one timestamped JSON line, and the state dir is made", async (t) => {
  const { dir, loop } = setup(t, { runAgent: () => ({ promise: Promise.resolve({ code: 0 }), kill: () => {} }) });
  const stateFile = path.join(dir, "deep", "state", "loop.jsonl");
  loop.stateFile = stateFile;
  const record = loop.log({ event: "probe", action: "requeue", attempt: 2 });
  assert.equal(record.event, "probe");
  assert.match(record.t, /^\d{4}-\d{2}-\d{2}T/);
  loop.log({ event: "second" });
  const lines = fs.readFileSync(stateFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.event), ["probe", "second"], "one line per event, in order");
  assert.equal(lines[0].attempt, 2, "the event's own fields are kept");
});

test("a wedged agent is escalated to SIGKILL before the loop moves on", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-wedge-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const events = [];
  const stuck = new Promise(() => {});
  const loop = new SupervisedLoop({
    queueDir: dir,
    idleMs: 10,
    killGraceMs: 30,
    killForceMs: 30,
    runAgent: () => ({ promise: stuck, kill: () => events.push("term"), forceKill: () => events.push("kill") }),
  });
  const started = Date.now();
  assert.equal(await loop.supervise(path.join(dir, "task.txt")), "wedge");
  assert.deepEqual(events, ["term", "kill"]);
  assert.ok(Date.now() - started >= 25, "it waited the grace period");
});

test("an agent that exits on SIGTERM is still reported as wedged, not crashed", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-wedge2-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let exit;
  const loop = new SupervisedLoop({
    queueDir: dir,
    idleMs: 10,
    killGraceMs: 1_000,
    runAgent: () => ({ promise: new Promise((resolve) => { exit = resolve; }), kill: () => exit({ code: 1 }) }),
  });
  assert.equal(await loop.supervise(path.join(dir, "task.txt")), "wedge");
});

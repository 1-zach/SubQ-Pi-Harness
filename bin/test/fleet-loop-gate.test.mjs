// Tests for fleet-loop's opt-in pre-push gate (--gate-cmd). Run: node --test bin/test/
// No agent and no real gate (e.g. no-mistakes) runs: the agent is injected, and the gate is
// either injected or a plain `node -e` command.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { judgeGate, parseCli, runGateCommand, SupervisedLoop } from "../fleet-loop.mjs";

function setup(t, { gateCmd = "gate", gateMatch, runGate, receiptText = "STATUS: DONE\nTESTS: 3 passed\n", maxAttempts = 2 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-gate-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const queueDir = path.join(dir, "queue");
  fs.mkdirSync(queueDir);
  const gateCalls = [];
  const loop = new SupervisedLoop({
    queueDir,
    receiptsDir: path.join(dir, "receipts"),
    stateFile: path.join(dir, "loop-state.jsonl"),
    retriesFile: path.join(dir, "retries.json"),
    cwd: dir,
    maxAttempts,
    gateCmd,
    gateMatch,
    runGate: async (cmd, opts) => {
      gateCalls.push({ cmd, env: opts.env, cwd: opts.cwd, timeoutMs: opts.timeoutMs });
      return runGate(cmd, opts);
    },
    // The agent "works" by writing its receipt.
    runAgent: (taskFile) => {
      const key = path.basename(taskFile, ".txt").replace(/^(00-redo-)+/, "");
      if (receiptText !== null) fs.writeFileSync(path.join(dir, "receipts", `${key}.md`), receiptText);
      return { promise: Promise.resolve({ code: 0 }), kill: () => {} };
    },
    sleep: async () => {},
  });
  const events = () => fs.readFileSync(path.join(dir, "loop-state.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { dir, queueDir, loop, gateCalls, events };
}

test("judgeGate: exit 0 passes, anything else (or a non-matching output) rejects", () => {
  assert.equal(judgeGate({ code: 0, output: "" }).ok, true);
  assert.equal(judgeGate({ code: 0, output: "outcome: checks-passed\n" }, "checks-passed").ok, true);
  assert.match(judgeGate({ code: 0, output: "gate: review\n" }, "checks-passed").reason, /did not match/);
  assert.match(judgeGate({ code: 1, output: "a\nb\nfinding F1: unused import\n" }).reason, /exited 1: .*F1/);
  assert.match(judgeGate({ code: null, timedOut: true }).reason, /timed out/);
});

test("a passing gate accepts the DONE receipt and sees the task, key and receipt", async (t) => {
  const { dir, queueDir, loop, gateCalls, events } = setup(t, { runGate: async () => ({ code: 0, output: "ok" }) });
  fs.writeFileSync(path.join(queueDir, "10-task.txt"), "do it");
  const decision = await loop.runOnce();
  assert.equal(decision.action, "done");
  assert.equal(gateCalls.length, 1);
  assert.equal(gateCalls[0].cmd, "gate");
  assert.equal(gateCalls[0].env.FLEET_TASK_KEY, "10-task");
  assert.equal(gateCalls[0].env.FLEET_TASK, path.join(queueDir, "10-task.txt"));
  assert.equal(gateCalls[0].env.FLEET_RECEIPT, path.join(dir, "receipts", "10-task.md"));
  assert.ok(events().some((e) => e.event === "gate-passed"));
  assert.equal(fs.readdirSync(path.join(dir, "done")).length, 1);
});

test("a failing gate rejects the receipt: requeued once with the reason, then failed", async (t) => {
  const { dir, queueDir, loop, gateCalls, events } = setup(t, { runGate: async () => ({ code: 2, output: "finding F1: test deleted\n" }) });
  fs.writeFileSync(path.join(queueDir, "10-task.txt"), "do it");
  const first = await loop.runOnce();
  assert.equal(first.action, "requeue");
  assert.match(first.reason, /gate command exited 2: finding F1/);
  const redo = path.join(queueDir, "00-redo-10-task.txt");
  assert.ok(fs.existsSync(redo));
  assert.match(fs.readFileSync(redo, "utf8"), /^REDO - .*pre-push gate rejected it .*F1/);
  assert.match(fs.readFileSync(redo, "utf8"), /do it$/);
  const second = await loop.runOnce();
  assert.equal(second.action, "failed");
  assert.equal(gateCalls.length, 2);
  assert.equal(events().filter((e) => e.event === "gate-rejected").length, 2);
  assert.equal(fs.readdirSync(path.join(dir, "failed")).length, 1);
});

test("--gate-match: exit 0 without the expected outcome is still a rejection", async (t) => {
  const { loop, queueDir } = setup(t, { gateMatch: "outcome: checks-passed", runGate: async () => ({ code: 0, output: "gate: review\nfindings: 2\n" }) });
  fs.writeFileSync(path.join(queueDir, "10-task.txt"), "do it");
  assert.equal((await loop.runOnce()).action, "requeue");
});

test("the gate is skipped for BLOCKED receipts, unverified receipts and continuation turns", async (t) => {
  const blocked = setup(t, { receiptText: "STATUS: BLOCKED\nneeds a key\n", runGate: async () => ({ code: 1 }) });
  fs.writeFileSync(path.join(blocked.queueDir, "10-task.txt"), "x");
  assert.equal((await blocked.loop.runOnce()).action, "blocked");
  assert.equal(blocked.gateCalls.length, 0);

  const noEvidence = setup(t, { receiptText: "STATUS: DONE\n", runGate: async () => ({ code: 0 }) });
  fs.writeFileSync(path.join(noEvidence.queueDir, "10-task.txt"), "x");
  assert.equal((await noEvidence.loop.runOnce()).action, "requeue");
  assert.equal(noEvidence.gateCalls.length, 0, "an unverified receipt never reaches the gate");

  const cont = setup(t, { receiptText: null, runGate: async () => ({ code: 1 }) });
  fs.writeFileSync(path.join(cont.queueDir, "99-continue-1.txt"), "x");
  assert.equal((await cont.loop.runOnce()).action, "done");
  assert.equal(cont.gateCalls.length, 0);
});

test("a gate runner that throws is a rejection, not a crash", async (t) => {
  const { loop, queueDir } = setup(t, {
    runGate: async () => {
      throw new Error("spawn EACCES");
    },
  });
  fs.writeFileSync(path.join(queueDir, "10-task.txt"), "x");
  const d = await loop.runOnce();
  assert.equal(d.action, "requeue");
  assert.match(d.reason, /EACCES/);
});

test("runGateCommand runs through the shell, captures output and honours the timeout", async () => {
  const node = JSON.stringify(process.execPath);
  const ok = await runGateCommand(`${node} -e "console.log('outcome: checks-passed'); process.exit(0)"`, { cwd: os.tmpdir(), env: process.env });
  assert.equal(ok.code, 0);
  assert.match(ok.output, /checks-passed/);
  const bad = await runGateCommand(`${node} -e "process.exit(3)"`, { cwd: os.tmpdir(), env: process.env });
  assert.equal(bad.code, 3);
  const slow = await runGateCommand(`${node} -e "setTimeout(() => {}, 30000)"`, { cwd: os.tmpdir(), env: process.env, timeoutMs: 300 });
  assert.equal(slow.timedOut, true);
  assert.equal(judgeGate(slow).ok, false);
});

test("parseCli: --gate-cmd, --gate-match, --gate-timeout-ms", () => {
  const o = parseCli(["--gate-cmd", "no-mistakes axi run --yes", "--gate-match", "checks-passed", "--gate-timeout-ms", "60000"]);
  assert.equal(o.gateCmd, "no-mistakes axi run --yes");
  assert.equal(o.gateMatch, "checks-passed");
  assert.equal(o.gateTimeoutMs, 60000);
  assert.equal(parseCli([]).gateCmd, undefined, "off by default");
  assert.throws(() => parseCli(["--gate-match", "x"]), /need --gate-cmd/);
  assert.throws(() => parseCli(["--gate-cmd", "x", "--gate-match", "("]), /not a valid regex/);
  assert.throws(() => parseCli(["--gate-cmd", "x", "--gate-timeout-ms", "0"]), /positive/);
  assert.throws(() => parseCli(["--gate-cmd"]), /needs a value/);
});

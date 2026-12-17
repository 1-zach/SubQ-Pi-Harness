import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { discoverVerifyCommands, packageManager, runStep, runVerifySteps, stepStatus } from "../src/verify-core.ts";

function dir(t: any) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "verify-core-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

const write = (d: string, rel: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true });
  fs.writeFileSync(path.join(d, rel), content);
};

test("the declared package manager wins over a stray lockfile, and unknown ones are ignored", (t) => {
  const d = dir(t);
  write(d, "package.json", JSON.stringify({ packageManager: "pnpm@9.1.0" }));
  write(d, "package-lock.json", "{}");
  assert.equal(packageManager(d), "pnpm");
  write(d, "package.json", JSON.stringify({ packageManager: "not-a-manager@1" }));
  assert.equal(packageManager(d), "npm", "an unknown declaration falls back to the lockfiles");
  write(d, "yarn.lock", "");
  assert.equal(packageManager(d), "yarn");
  assert.equal(packageManager(d), "yarn", "yarn outranks bun when both lockfiles exist");
  fs.unlinkSync(path.join(d, "yarn.lock"));
  write(d, "bun.lock", "");
  assert.equal(packageManager(d), "bun");
});

test("trusted project settings win; an untrusted project falls back to package.json scripts", (t) => {
  const d = dir(t);
  write(d, ".pi/settings.json", JSON.stringify({ subqHarness: { verify: ["node --test x"] } }));
  write(d, "package.json", JSON.stringify({ scripts: { test: "node --test", lint: "oxlint", dev: "watch" } }));
  assert.deepEqual(discoverVerifyCommands(d, true), { commands: ["node --test x"], source: ".pi/settings.json subqHarness.verify" });
  assert.deepEqual(discoverVerifyCommands(d, false), { commands: ["npm run lint", "npm test"], source: "package.json scripts" });
});

test("no manifest, no scripts or broken JSON means no commands", (t) => {
  const d = dir(t);
  assert.deepEqual(discoverVerifyCommands(d, false), { commands: [], source: "none" });
  write(d, "package.json", "{ not json");
  assert.deepEqual(discoverVerifyCommands(d, false), { commands: [], source: "none" });
  write(d, ".pi/settings.json", JSON.stringify({ subqHarness: { verify: [1, "", "  "] } }));
  assert.deepEqual(discoverVerifyCommands(d, true), { commands: [], source: "none" });
});

const node = (code: string) => `"${process.execPath}" -e "${code}"`;

test("a timed-out step is never a pass, even when it exits 0", () => {
  assert.equal(stepStatus({ exitCode: 0, timedOut: false }), "pass");
  assert.equal(stepStatus({ exitCode: 0, timedOut: true }), "timeout", "trapping SIGTERM and exiting 0 is still a timeout");
  assert.equal(stepStatus({ exitCode: null, timedOut: true }), "timeout");
  assert.equal(stepStatus({ exitCode: 3, timedOut: false }), "fail");
});

test("runStep reports the exit code and the output tail", async (t) => {
  const d = dir(t);
  const ok = await runStep(node("console.log('hello from the step')"), d);
  assert.equal(ok.exitCode, 0);
  assert.match(ok.outputTail, /hello from the step/);
  assert.equal(ok.timedOut, false);
  const bad = await runStep(node("console.error('boom'); process.exit(3)"), d);
  assert.equal(bad.exitCode, 3);
  assert.match(bad.outputTail, /boom/);
});

test("a multibyte character split across stdout chunks is not corrupted", async (t) => {
  const d = dir(t);
  const script = 'const fs=require("fs"),b1=Buffer.from([0xe2,0x82]),b2=Buffer.from([0xac]);fs.writeSync(1,b1);Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,100);fs.writeSync(1,b2);';
  // A file, not -e: the command runs through the platform shell, and cmd.exe
  // does not treat single quotes as quoting.
  fs.writeFileSync(path.join(d, "multibyte.cjs"), script);
  const step = await runStep(`"${process.execPath}" multibyte.cjs`, d);
  assert.match(step.outputTail, /€/);
  assert.doesNotMatch(step.outputTail, /\uFFFD/);
});

test("runStep times out instead of waiting forever", async (t) => {
  const d = dir(t);
  const started = Date.now();
  const step = await runStep(node("setTimeout(() => {}, 10000)"), d, undefined, 200);
  assert.equal(step.timedOut, true);
  assert.ok(Date.now() - started < 8_000, "the step was killed, not awaited");
});

test("runStep honours an abort signal", async (t) => {
  const d = dir(t);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  const started = Date.now();
  const step = await runStep(node("setTimeout(() => {}, 10000)"), d, controller.signal);
  assert.ok(Date.now() - started < 8_000, "the step was killed, not awaited");
  assert.equal(step.command, node("setTimeout(() => {}, 10000)"));
});

test("runVerifySteps batches up to the width, keeps order and stops after a failure", async () => {
  const make = () => {
    let active = 0;
    let maxActive = 0;
    const run = async (command: string) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 10));
      active -= 1;
      return { command, exitCode: command === "b" ? 1 : 0, durationMs: 10, timedOut: false, outputTail: "" };
    };
    return { run, max: () => maxActive };
  };

  const wide = make();
  const out = await runVerifySteps(["a", "b", "c", "d"], 3, wide.run);
  assert.equal(wide.max(), 3, "three ran at once");
  assert.deepEqual(out.map((s) => s.command), ["a", "b", "c"], "the batch with the failure ends the run");
  assert.equal(stepStatus(out[1]!), "fail");

  const narrow = make();
  const serial = await runVerifySteps(["a", "b", "c"], 1, narrow.run);
  assert.equal(narrow.max(), 1, "serial by default");
  assert.deepEqual(serial.map((s) => s.command), ["a", "b"], "serial stops at the first failure");
});

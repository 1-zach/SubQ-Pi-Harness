import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { buildTaskText, parseWorkerReceipt, registerDelegateTool, runDelegation, validateBrief } from "../src/tools/delegate.ts";

test("a brief needs a goal and at least one acceptance command", () => {
  const ok = validateBrief({ goal: "apply the rename", acceptance: ["node --test"] });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.ok && ok.brief.acceptance, ["node --test"]);
  for (const bad of [{}, { goal: "x" }, { acceptance: ["x"] }, { goal: "x", acceptance: [] }, { goal: "x", acceptance: ["a"], timeoutMin: 0 }, { goal: "x", acceptance: ["a"], timeoutMin: 61 }, { goal: "x".repeat(2_001), acceptance: ["a"] }, { goal: "x", acceptance: ["a"], context: "c".repeat(20_001) }]) {
    const r = validateBrief(bad);
    assert.equal(r.ok, false, JSON.stringify(bad).slice(0, 60));
  }
  assert.equal(validateBrief({ goal: "x", acceptance: Array.from({ length: 9 }, (_, i) => `c${i}`) }).ok, false);
});

test("the task text is self-contained", () => {
  const text = buildTaskText({ goal: "rename foo to bar", context: "foo lives in a.ts", acceptance: ["node --test", "npx tsc --noEmit"] });
  assert.match(text, /GOAL: rename foo to bar/);
  assert.match(text, /CONTEXT/);
  assert.match(text, /- node --test/);
  assert.match(text, /- npx tsc --noEmit/);
  assert.doesNotMatch(buildTaskText({ goal: "g", acceptance: ["a"] }), /CONTEXT/);
});

test("a receipt is found after log lines, and garbage is refused", () => {
  assert.deepEqual(parseWorkerReceipt('log line\n{"status":"completed","worktreePath":"/w"}'), { status: "completed", worktreePath: "/w" });
  assert.equal(parseWorkerReceipt("no json here"), undefined);
  // The worker pretty-prints, after its log lines.
  assert.deepEqual(parseWorkerReceipt('log line\n{\n  "status": "completed",\n  "filesChanged": [1]\n}\n'), { status: "completed", filesChanged: [1] });
  assert.equal(parseWorkerReceipt(""), undefined);
  assert.equal(parseWorkerReceipt("[1,2]"), undefined);
});

function fake(calls: string[], opts: { acceptanceCode?: number; diff?: string } = {}) {
  return {
    exec(command: string, args: string[], execOpts: { cwd: string; stdin?: string }) {
      calls.push(`${command} ${args.join(" ")}`);
      const joined = args.join(" ");
      if (command === "git" && joined.includes("diff --cached")) return { status: 0, stdout: opts.diff ?? "diff --git a/a.txt b/a.txt\n", stderr: "" };
      if (command === "git" && joined.includes("diff --name-only")) return { status: 0, stdout: "a.txt\n", stderr: "" };
      if (command === "git" && joined.includes("apply --check")) return { status: 0, stdout: "", stderr: "" };
      if (command === "git") return { status: 0, stdout: "", stderr: "" };
      void execOpts;
      return { status: opts.acceptanceCode ?? 0, stdout: opts.acceptanceCode ? "boom" : "ok", stderr: "" };
    },
  };
}

test("a result is accepted only after it applies and the acceptance commands pass", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const worker = path.join(dir, "worker.mjs");
  fs.writeFileSync(worker, "");
  const worktree = path.join(dir, "wt");
  fs.mkdirSync(worktree);
  const calls: string[] = [];
  const runner = {
    ...fake(calls),
    run: async () => ({ code: 0, stdout: JSON.stringify({ status: "completed", worktreePath: worktree, lastAssistantText: "renamed it", usageSummary: { costUsd: 0.01 } }), stderr: "" }),
  };
  const out = await runDelegation({ goal: "g", acceptance: ["node --test"] }, { cwd: dir, workerPath: worker, runner });
  assert.equal(out.ok, true, out.summary);
  assert.deepEqual(out.files, ["a.txt"]);
  assert.equal(out.costUsd, 0.01);
  assert.ok(calls.some((c) => c.startsWith("git apply -")), "the diff was applied");
});

test("a failing acceptance command reverts the change", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const worker = path.join(dir, "worker.mjs");
  fs.writeFileSync(worker, "");
  const worktree = path.join(dir, "wt");
  fs.mkdirSync(worktree);
  const calls: string[] = [];
  const runner = {
    ...fake(calls, { acceptanceCode: 1 }),
    run: async () => ({ code: 0, stdout: JSON.stringify({ status: "completed", worktreePath: worktree, lastAssistantText: "did it" }), stderr: "" }),
  };
  const out = await runDelegation({ goal: "g", acceptance: ["node --test"] }, { cwd: dir, workerPath: worker, runner });
  assert.equal(out.ok, false);
  assert.match(out.summary, /acceptance failed/);
  assert.ok(calls.some((c) => c.includes("apply -R")), "the applied diff was reverted");
});

test("a missing worker script is a clear rejection, not a crash", async () => {
  const out = await runDelegation({ goal: "g", acceptance: ["node --test"] }, { cwd: process.cwd(), workerPath: "/no/such/worker.mjs" });
  assert.equal(out.ok, false);
  assert.match(out.summary, /no worker script/);
});

test("the delegate tool refuses an invalid brief and a missing worker", async () => {
  let def: any;
  registerDelegateTool({ registerTool: (d: any) => (def = d) } as any, { workerPath: "/no/such/worker.mjs" });
  const bad = await def.execute("c1", { goal: "x", acceptance: [] }, undefined, undefined, { cwd: process.cwd() });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /acceptance/);
  const good = await def.execute("c2", { goal: "do it", acceptance: ["node --test"] }, undefined, undefined, { cwd: process.cwd() });
  assert.equal(good.isError, true);
  assert.match(good.content[0].text, /DELEGATE REJECTED/);
  assert.match(good.content[0].text, /no worker script/);
});

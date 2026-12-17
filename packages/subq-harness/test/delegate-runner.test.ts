import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runDelegation } from "../src/tools/delegate.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

/**
 * Drives runDelegation through the DEFAULT runner (no runner option), so the real spawn of the
 * worker and the real git calls are what the test exercises - the part a fake runner never
 * reaches. The worker is a tiny script that edits its worktree and prints the receipt.
 */
test("a delegation runs the real worker and applies its diff", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-real-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "t@example.invalid");
  git(repo, "config", "user.name", "test");
  // Windows git defaults to core.autocrlf=true: the applied diff would come back
  // as CRLF and the assertion below would test the platform, not the delegation.
  git(repo, "config", "core.autocrlf", "false");
  fs.writeFileSync(path.join(repo, "a.txt"), "before\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");

  const worktree = path.join(dir, "wt");
  git(repo, "worktree", "add", "-q", worktree, "-b", "worker-1");

  // The worker changes its worktree and prints the receipt the parent reads.
  const worker = path.join(dir, "worker.mjs");
  fs.writeFileSync(
    worker,
    `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(path.join(worktree, "a.txt"))}, "after\\n");
console.log("worker log line");
console.log(JSON.stringify({ status: "completed", worktreePath: ${JSON.stringify(worktree)}, lastAssistantText: "changed a.txt" }));
`,
  );

  const result = await runDelegation({ goal: "change a.txt", acceptance: ["true"] }, { cwd: repo, workerPath: worker });
  assert.equal(result.ok, true, result.summary);
  assert.deepEqual(result.files, ["a.txt"]);
  assert.deepEqual(result.tests, [{ command: "true", code: 0 }]);
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "after\n");
});

test("a delegation whose acceptance fails is reverted, never left applied", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-real-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "t@example.invalid");
  git(repo, "config", "user.name", "test");
  git(repo, "config", "core.autocrlf", "false");
  fs.writeFileSync(path.join(repo, "a.txt"), "before\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  const worktree = path.join(dir, "wt");
  git(repo, "worktree", "add", "-q", worktree, "-b", "worker-2");
  const worker = path.join(dir, "worker.mjs");
  fs.writeFileSync(
    worker,
    `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(path.join(worktree, "a.txt"))}, "after\\n");
console.log(JSON.stringify({ status: "completed", worktreePath: ${JSON.stringify(worktree)} }));
`,
  );
  const result = await runDelegation({ goal: "change a.txt", acceptance: ["exit 1"] }, { cwd: repo, workerPath: worker });
  assert.equal(result.ok, false);
  assert.match(result.summary, /acceptance failed/);
  assert.match(result.summary, /reverted/);
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "before\n");
});

test("a worker that prints no receipt is refused with its exit code", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-real-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const worker = path.join(dir, "worker.mjs");
  fs.writeFileSync(worker, `console.log("no receipt here"); process.exit(3);\n`);
  const result = await runDelegation({ goal: "x", acceptance: ["true"] }, { cwd: dir, workerPath: worker });
  assert.equal(result.ok, false);
  assert.match(result.summary, /no receipt \(exit 3\)/);
});

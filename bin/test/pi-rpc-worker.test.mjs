// Tests for bin/pi-rpc-worker.mjs. Run: node --test bin/test/
// No network and no model calls: Pi is replaced by bin/test/fake-pi.mjs via PI_RPC_WORKER_PI_CMD,
// and every run uses a disposable git repo in the OS temp dir.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildPiArgs, createLfFramer, createRunCollector, decideStatus, envMs, EXIT, parseCli, parsePorcelainZ, prepareWorktree, resolvePiCommand, uiResponseFor, srtSettings, unsafeShellArg, wrapPiCommand } from "../pi-rpc-worker.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.resolve(HERE, "..", "pi-rpc-worker.mjs");
const FAKE_PI = path.join(HERE, "fake-pi.mjs");

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function commit(repo, file, content, message) {
  fs.writeFileSync(path.join(repo, file), content);
  git(repo, "add", file);
  git(repo, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

/** A disposable repo with one commit on main, removed after the test. */
function makeRepo(t) {
  // realpathSync.native expands Windows 8.3 short names (RUNNER~1 on CI), matching the worker's canonical paths.
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-rpc-worker-test-")));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  const head = commit(repo, "README.md", "# test\n", "init");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  return { dir, repo, head };
}

function readLog(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function runWorker(dir, args, { scenario, env = {}, timeout = 60_000 } = {}) {
  const logFile = path.join(dir, `fake-pi-${scenario}-${Date.now()}-${Math.random().toString(36).slice(2)}.log`);
  const started = Date.now();
  const result = spawnSync(process.execPath, [WORKER, ...args], {
    encoding: "utf8",
    timeout,
    env: {
      ...process.env,
      PI_RPC_WORKER_PI_CMD: FAKE_PI,
      FAKE_PI_SCENARIO: scenario,
      FAKE_PI_LOG: logFile,
      PI_RPC_WORKER_ABORT_GRACE_MS: "300",
      PI_RPC_WORKER_CLOSE_GRACE_MS: "1000",
      PI_RPC_WORKER_TERM_GRACE_MS: "1000",
      ...env,
    },
  });
  let receipt;
  try {
    receipt = JSON.parse(result.stdout);
  } catch {
    assert.fail(`stdout must be exactly one JSON receipt.\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  }
  return { code: result.status, receipt, stderr: result.stderr, fakeLog: readLog(logFile), elapsedMs: Date.now() - started };
}

const inbound = (fakeLog) => fakeLog.filter((e) => e.kind === "in").map((e) => e.record);

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

test("LF framing keeps U+2028/U+2029 inside records and splits only on LF", () => {
  const lines = [];
  const framer = createLfFramer((line) => lines.push(line));
  const first = `${JSON.stringify({ type: "message_end", text: "a b c" })}\n`;
  const second = `${JSON.stringify({ type: "x", text: "crlf" })}\r\n`;
  const bytes = Buffer.from(first + second + '{"type":"tail"}', "utf8");
  // Feed one byte at a time so multi-byte separators straddle chunk boundaries.
  for (let i = 0; i < bytes.length; i++) framer.push(bytes.subarray(i, i + 1));
  assert.equal(lines.length, 2);
  framer.end();
  assert.equal(lines.length, 3);
  assert.equal(JSON.parse(lines[0]).text, "a b c");
  assert.equal(JSON.parse(lines[1]).text, "crlf", "a CR before LF is stripped");
  assert.equal(JSON.parse(lines[2]).type, "tail", "an unterminated final record is flushed on end()");
  assert.ok(!lines.some((l) => l.includes("\n")));
});

test("UI requests fail closed: confirm -> false, dialogs cancelled, notices unanswered", () => {
  assert.deepEqual(uiResponseFor({ id: "1", method: "confirm", title: "t" }), { type: "extension_ui_response", id: "1", confirmed: false });
  for (const method of ["select", "input", "editor", "somethingNew"]) {
    assert.deepEqual(uiResponseFor({ id: "2", method }), { type: "extension_ui_response", id: "2", cancelled: true });
  }
  for (const method of ["notify", "setStatus", "setWidget", "setTitle", "set_editor_text"]) {
    assert.equal(uiResponseFor({ id: "3", method }), null);
  }

  const sent = [];
  const { state, handle } = createRunCollector({ respond: (r) => sent.push(r) });
  handle({ type: "extension_ui_request", id: "c", method: "confirm", title: "Push?", message: "git push --force" });
  handle({ type: "extension_ui_request", id: "n", method: "notify", message: "hello", notifyType: "warning" });
  assert.deepEqual(sent, [{ type: "extension_ui_response", id: "c", confirmed: false }]);
  assert.deepEqual(state.blockedApprovals, [{ title: "Push?", message: "git push --force" }]);
  assert.deepEqual(state.notices, [{ notifyType: "warning", message: "hello" }]);
});

test("collector settles only on agent_settled", () => {
  let settled = 0;
  const { state, handle } = createRunCollector({ onSettled: () => settled++ });
  handle({ type: "agent_end", messages: [], willRetry: true });
  handle({ type: "agent_end", messages: [], willRetry: false });
  assert.equal(settled, 0);
  assert.equal(state.settled, false);
  handle({ type: "agent_settled", aborted: false });
  assert.equal(settled, 1);
  assert.equal(state.settled, true);
});

test("parseCli: the sandbox comes from the flag, else the environment, else none", () => {
  const base = ["--repo", ".", "--task", "t", "--branch", "b"];
  assert.equal(parseCli(base, {}).sandbox, "none");
  assert.equal(parseCli(base, { PI_RPC_WORKER_SANDBOX: "srt" }).sandbox, "srt");
  // An explicit flag wins over the environment, and blank values fall back.
  assert.equal(parseCli([...base, "--sandbox", "none"], { PI_RPC_WORKER_SANDBOX: "srt" }).sandbox, "none");
  assert.equal(parseCli(base, { PI_RPC_WORKER_SANDBOX: "  " }).sandbox, "none");
});

test("parseCli applies defaults and validates input", () => {
  const cfg = parseCli(["--repo", ".", "--task", "do it", "--branch", "fix-1"]);
  assert.equal(cfg.branch, "auto/fix-1");
  assert.equal(cfg.model, "subq-router/auto");
  assert.equal(cfg.thinking, "medium");
  assert.equal(cfg.timeoutMs, 25 * 60_000);
  assert.equal(cfg.base, "origin/HEAD");
  assert.equal(cfg.baseExplicit, false);
  assert.deepEqual(buildPiArgs(cfg), ["--mode", "rpc", "--model", "subq-router/auto", "--thinking", "medium"]);

  const full = parseCli([
    "--repo=.", "--task", "x", "--branch", "auto/fix-2", "--model", "subq/subq-savant-1.4", "--thinking", "high",
    "--harness-mode", "frugal", "--budget-usd", "2.5", "--max-session-turns", "40", "--pi-arg", "--approve", "--timeout-min", "0.5",
  ]);
  assert.equal(full.slug, "fix-2");
  assert.equal(full.timeoutMs, 30_000);
  assert.deepEqual(buildPiArgs(full), [
    "--mode", "rpc", "--model", "subq/subq-savant-1.4", "--thinking", "high",
    "--harness-mode", "frugal", "--budget-usd", "2.5", "--max-session-turns", "40", "--approve",
  ]);

  const bad = [
    ["--task", "x", "--branch", "a"],
    ["--repo", ".", "--branch", "a"],
    ["--repo", ".", "--task", "x", "--branch", "../evil"],
    ["--repo", ".", "--task", "x", "--branch", "a/b"],
    ["--repo", ".", "--task", "x", "--branch", "a", "--thinking", "huge"],
    ["--repo", ".", "--task", "x", "--branch", "a", "--timeout-min", "0"],
    ["--repo", ".", "--task", "x", "--branch", "a", "--timeout-min", "40000"],
    ["--repo", ".", "--task", "x", "--branch", "a", "--budget-usd", "1;rm"],
    ["--repo", ".", "--task", "x", "--branch", "a", "--pi-arg", "--mode"],
    ["--repo", ".", "--task", "x", "--branch", "a", "--pi-arg", "--mode=rpc"],
    ["--repo", ".", "--task", "x", "--branch", "a", "--pi-arg", "-p"],
    ["--repo", ".", "--task", "x", "--branch", "a", "--pi-arg", "-h"],
    ["--repo", ".", "--task", "x", "--branch", "a", "--pi-arg", "-v"],
    ["--repo", ".", "--task", "x", "--branch", "a", "--nope"],
    ["positional"],
    ["--repo"],
    ["--repo", ".", "--task", "x", "--branch", "a", "--task-file", "/no/such/file"],
    ["--repo", ".", "--task", "x", "--branch", "a", "--task", ""],
    ["--repo", ".", "--task", "x", "--branch", "a."],
    ["--repo", ".", "--task", "x", "--branch", "a.lock"],
    ["--repo", ".", "--task", "x", "--branch", "a", "--model", "bad model"],
    ["--repo", ".", "--task", "x", "--branch", "a", "--harness-mode", "bad mode"],
    ["--repo", ".", "--task", "x", "--branch", "a", "--max-session-turns", "x"],
    ["--repo", ".", "--task", "x", "--branch", "a", "--pi-arg", "bad\narg"],
  ];
  for (const argv of bad) assert.throws(() => parseCli(argv), undefined, argv.join(" "));

  assert.equal(parseCli(["--help"]).help, true);
  // Just under the setTimeout limit is still accepted.
  assert.equal(parseCli(["--repo", ".", "--task", "x", "--branch", "a", "--timeout-min", "35791"]).timeoutMs, 2_147_460_000);
  const taskFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "task-")), "task.txt");
  fs.writeFileSync(taskFile, "from a file\n");
  assert.equal(parseCli(["--repo", ".", "--task-file", taskFile, "--branch", "f1"]).task, "from a file\n");
});

test("parsePorcelainZ handles untracked, modified, renamed and spaced paths", () => {
  const out = "?? hello.txt\0 M src/a b.ts\0R  new.txt\0old.txt\0C  copy.txt\0source.txt\0";
  assert.deepEqual(parsePorcelainZ(out), [
    { status: "??", path: "hello.txt" },
    { status: " M", path: "src/a b.ts" },
    { status: "R ", path: "new.txt", from: "old.txt" },
    { status: "C ", path: "copy.txt", from: "source.txt" },
  ]);
});

// ---------------------------------------------------------------------------
// End-to-end with the fake pi
// ---------------------------------------------------------------------------

test("full run: answers UI requests, keeps U+2028 payloads, writes a complete receipt", (t) => {
  const { dir, repo, head } = makeRepo(t);
  const task = "create hello.txt containing hi";
  const { code, receipt, fakeLog } = runWorker(
    dir,
    ["--repo", repo, "--task", task, "--branch", "full-1", "--model", "subq/subq-savant-1.4", "--thinking", "low",
      "--harness-mode", "frugal", "--budget-usd", "2.5", "--max-session-turns", "7"],
    { scenario: "full" },
  );

  assert.equal(code, EXIT.completed);
  // Receipt shape.
  const required = {
    status: "string", exitCode: "number", worktreePath: "string", branch: "string", filesChanged: "array",
    blockedApprovals: "array", lastAssistantText: "string", usageSummary: "object", routerDecisions: "array",
  };
  for (const [key, type] of Object.entries(required)) {
    const actual = Array.isArray(receipt[key]) ? "array" : typeof receipt[key];
    assert.equal(actual, type, `receipt.${key}`);
  }
  assert.ok("mode" in receipt);
  assert.deepEqual(Object.keys(receipt.usageSummary).sort(), ["cacheRead", "cacheWrite", "costUsd", "input", "output"]);

  assert.equal(receipt.status, "completed");
  assert.equal(receipt.exitCode, 0);
  assert.equal(receipt.error, null);
  assert.equal(receipt.mode, "frugal");
  assert.equal(receipt.branch, "auto/full-1");
  assert.equal(fs.realpathSync(receipt.worktreePath), fs.realpathSync(path.join(repo, ".pi", "worktrees", "full-1")));
  assert.equal(receipt.shutdown, "stdin-close");
  assert.equal(receipt.sessionFile, "/fake/session.jsonl");

  // U+2028/U+2029 survive framing, including a chunk split inside the code point.
  assert.equal(receipt.lastAssistantText, "Done. Created hello.txt ok");

  // UI requests: confirm answered false and recorded; dialogs cancelled; notices not answered.
  assert.deepEqual(receipt.blockedApprovals, [{ title: "Allow rm -rf?", message: "bash wants to run: rm -rf build/" }]);
  const replies = Object.fromEntries(inbound(fakeLog).filter((r) => r.type === "extension_ui_response").map((r) => [r.id, r]));
  assert.deepEqual(replies["c-1"], { type: "extension_ui_response", id: "c-1", confirmed: false });
  for (const id of ["sel-1", "in-1", "ed-1"]) assert.deepEqual(replies[id], { type: "extension_ui_response", id, cancelled: true });
  assert.equal(replies["n-1"], undefined);
  assert.equal(replies["st-1"], undefined);
  assert.deepEqual(receipt.notices, [{ notifyType: "info", message: "budget 1% used" }]);

  // Usage summed over assistant messages; distinct physical models in order.
  assert.deepEqual(receipt.usageSummary, { input: 300, output: 60, cacheRead: 55, cacheWrite: 1, costUsd: 0.003 });
  assert.deepEqual(receipt.routerDecisions, [
    { provider: "subq", model: "subq-savant-1.4" },
    { provider: "anthropic", model: "claude-sonnet-5-5" },
  ]);
  assert.deepEqual(receipt.toolCalls, { total: 1, errors: 0, names: ["write"] });

  // Pi was started in RPC mode in the worktree with passthrough flags, and got the prompt.
  const argvEntry = fakeLog.find((e) => e.kind === "argv");
  assert.deepEqual(argvEntry.argv, [
    "--mode", "rpc", "--model", "subq/subq-savant-1.4", "--thinking", "low",
    "--harness-mode", "frugal", "--budget-usd", "2.5", "--max-session-turns", "7",
  ]);
  assert.equal(fs.realpathSync(argvEntry.cwd), fs.realpathSync(receipt.worktreePath));
  assert.deepEqual(inbound(fakeLog).find((r) => r.type === "prompt"), { id: "run-1", type: "prompt", message: task });

  // The change lives in the worktree; the primary checkout is untouched and clean.
  assert.deepEqual(receipt.filesChanged, [{ status: "??", path: "hello.txt" }]);
  assert.equal(fs.readFileSync(path.join(receipt.worktreePath, "hello.txt"), "utf8"), "hi\n");
  assert.equal(git(receipt.worktreePath, "rev-parse", "--abbrev-ref", "HEAD"), "auto/full-1");
  assert.ok(!fs.existsSync(path.join(repo, "hello.txt")));
  assert.equal(git(repo, "status", "--porcelain", "--untracked-files=all"), "");
  assert.equal(git(repo, "rev-parse", "--abbrev-ref", "HEAD"), "main");
  assert.equal(git(repo, "rev-parse", "HEAD"), head);
  assert.match(fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8"), /^\/\.pi\/worktrees\/$/m);
  // No origin: the base falls back to HEAD.
  assert.deepEqual(receipt.base, { ref: "HEAD", sha: head, fallbackFrom: "origin/HEAD" });
});

test("waits for agent_settled, not agent_end", (t) => {
  const { dir, repo } = makeRepo(t);
  const { code, receipt, fakeLog } = runWorker(dir, ["--repo", repo, "--task", "retry me", "--branch", "late-1"], {
    scenario: "late-settle",
  });
  assert.equal(code, EXIT.completed);
  assert.equal(receipt.status, "completed");
  assert.equal(receipt.lastAssistantText, "final answer after agent_end");
  assert.deepEqual(receipt.usageSummary, { input: 20, output: 3, cacheRead: 0, cacheWrite: 0, costUsd: 0.0003 });
  const agentEnd = fakeLog.find((e) => e.kind === "emitted" && e.what === "agent_end");
  const settled = fakeLog.find((e) => e.kind === "emitted" && e.what === "agent_settled");
  const stdinEnd = fakeLog.find((e) => e.kind === "stdin-end");
  assert.ok(agentEnd && settled && stdinEnd);
  assert.ok(settled.t - agentEnd.t >= 1_000, "fixture spaces agent_end and agent_settled by over a second");
  assert.ok(stdinEnd.t >= settled.t, "stdin is closed only after agent_settled");
});

test("timeout: sends abort, closes stdin, reports timed_out", (t) => {
  const { dir, repo } = makeRepo(t);
  const { code, receipt, fakeLog, elapsedMs } = runWorker(
    dir,
    ["--repo", repo, "--task", "never finishes", "--branch", "hang-1", "--timeout-min", "0.01"],
    { scenario: "hang" },
  );
  assert.equal(code, EXIT.timed_out);
  assert.equal(receipt.status, "timed_out");
  assert.match(receipt.error, /wall-clock timeout/);
  assert.equal(receipt.shutdown, "stdin-close");
  const abortIdx = fakeLog.findIndex((e) => e.kind === "in" && e.record.type === "abort");
  const endIdx = fakeLog.findIndex((e) => e.kind === "stdin-end");
  assert.ok(abortIdx !== -1, "abort was sent");
  assert.ok(endIdx > abortIdx, "stdin closed after abort");
  assert.ok(elapsedMs < 20_000, `took ${elapsedMs}ms`);
});

test("timeout: escalates past stdin close to SIGTERM/kill when pi will not exit", (t) => {
  const { dir, repo } = makeRepo(t);
  const { code, receipt, fakeLog, elapsedMs } = runWorker(
    dir,
    ["--repo", repo, "--task", "stuck", "--branch", "hang-2", "--timeout-min", "0.01"],
    { scenario: "hang-hard" },
  );
  assert.equal(code, EXIT.timed_out);
  assert.equal(receipt.status, "timed_out");
  assert.ok(["sigterm", "sigkill"].includes(receipt.shutdown), `shutdown=${receipt.shutdown}`);
  assert.ok(fakeLog.some((e) => e.kind === "stdin-end"), "stdin was closed before signalling");
  assert.ok(elapsedMs < 20_000, `took ${elapsedMs}ms`);
});

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

/** Gone, or (on Linux) only an unreaped zombie: kill(pid, 0) succeeds for a zombie. */
function isGone(pid) {
  if (!isAlive(pid)) return true;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 1).trim().startsWith("Z");
  } catch {
    return false;
  }
}

/** Init may reap an orphan late, so wait with a deadline instead of racing it. */
async function waitGone(pid, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (!isGone(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  return isGone(pid);
}

const GIT_BASH = path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "usr", "bin", "bash.exe");

for (const [scenario, label, skip] of [
  ["hang-orphan", "a plain process tree", process.platform !== "win32" && "Windows-only"],
  [
    "hang-msys",
    "Git Bash (MSYS loses the Windows parent link)",
    process.platform !== "win32" ? "Windows-only" : !fs.existsSync(GIT_BASH) && `Git Bash not found at ${GIT_BASH}`,
  ],
]) {
  test(`timeout on Windows: reaps commands orphaned by the aborted tool, via ${label}`, { skip }, async (t) => {
    const { dir, repo } = makeRepo(t);
    const { code, receipt, fakeLog } = runWorker(
      dir,
      ["--repo", repo, "--task", "orphan", "--branch", `orphan-${scenario}`, "--timeout-min", "0.03"],
      { scenario, env: { FAKE_PI_BASH: GIT_BASH } },
    );
    const spawned = fakeLog.find((e) => e.kind === "spawned");
    assert.ok(spawned, "fixture started its shell before the timeout");
    t.after(() => {
      if (isAlive(spawned.grandchildPid)) process.kill(spawned.grandchildPid);
    });
    assert.equal(code, EXIT.timed_out);
    assert.equal(receipt.status, "timed_out");
    assert.equal(receipt.shutdown, "stdin-close");
    assert.ok(receipt.leftoverProcessesKilled >= 1, `leftoverProcessesKilled=${receipt.leftoverProcessesKilled}`);
    assert.equal(await waitGone(spawned.grandchildPid), true, "orphaned grandchild was killed");
  });
}

test("timeout on POSIX: reaps commands orphaned by the aborted tool", { skip: process.platform === "win32" ? "POSIX process table" : false }, async (t) => {
  const { dir, repo } = makeRepo(t);
  const { code, receipt, fakeLog } = runWorker(
    dir,
    ["--repo", repo, "--task", "orphan", "--branch", "orphan-posix", "--timeout-min", "0.03"],
    { scenario: "hang-orphan" },
  );
  const spawned = fakeLog.find((e) => e.kind === "spawned");
  assert.ok(spawned, "fixture started its shell before the timeout");
  t.after(() => {
    if (isAlive(spawned.grandchildPid)) process.kill(spawned.grandchildPid);
  });
  assert.equal(code, EXIT.timed_out);
  assert.ok(receipt.leftoverProcessesKilled >= 1, `leftoverProcessesKilled=${receipt.leftoverProcessesKilled}`);
  assert.equal(await waitGone(spawned.grandchildPid), true, "orphaned grandchild was killed");
});

test("a quoted argument may contain spaces but not cmd.exe metacharacters", () => {
  assert.equal(unsafeShellArg(["C:\\Program Files\\nodejs\\node.exe", "--mode", "rpc"]), undefined);
  assert.equal(unsafeShellArg(["ok", 'a"b']), 'a"b');
  assert.equal(unsafeShellArg(["100%"]), "100%");
  assert.equal(unsafeShellArg(["a!b"]), "a!b");
  assert.equal(unsafeShellArg(["a&b"]), "a&b");
});

test("an empty grace variable means the default, not zero", () => {
  assert.equal(envMs("PI_X", 15_000, {}), 15_000);
  assert.equal(envMs("PI_X", 15_000, { PI_X: "" }), 15_000);
  assert.equal(envMs("PI_X", 15_000, { PI_X: "   " }), 15_000);
  assert.equal(envMs("PI_X", 15_000, { PI_X: "250" }), 250);
  assert.equal(envMs("PI_X", 15_000, { PI_X: "9999999999" }), 2_147_483_647);
  assert.equal(envMs("PI_X", 15_000, { PI_X: "nope" }), 15_000);
});

test("a multibyte character split across stderr chunks is not corrupted", (t) => {
  const { dir, repo } = makeRepo(t);
  const { code, receipt } = runWorker(dir, ["--repo", repo, "--task", "x", "--branch", "split-1"], { scenario: "exit-split-stderr" });
  assert.equal(code, EXIT.failed);
  assert.match(receipt.stderrTail, /café-flag/);
  assert.doesNotMatch(receipt.stderrTail, /\uFFFD/);
});

test("failure: pi exiting before agent_settled yields a failed receipt", (t) => {
  const { dir, repo } = makeRepo(t);
  const { code, receipt } = runWorker(dir, ["--repo", repo, "--task", "x", "--branch", "dies-1", "--harness-mode", "nope"], {
    scenario: "exit-early",
  });
  assert.equal(code, EXIT.failed);
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.exitCode, 3);
  assert.match(receipt.error, /exited before agent_settled/);
  assert.match(receipt.stderrTail, /Unknown option: --harness-mode/);
  assert.equal(receipt.shutdown, "exited");
});

test("worktree: cut from origin/HEAD rather than local HEAD, reused on rerun", (t) => {
  const { dir, repo, head: pushed } = makeRepo(t);
  const remote = path.join(dir, "remote.git");
  git(dir, "init", "-q", "--bare", remote);
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-q", "origin", "main");
  git(repo, "remote", "set-head", "origin", "main");
  const localOnly = commit(repo, "local.txt", "local\n", "local only");
  assert.notEqual(localOnly, pushed);

  const first = runWorker(dir, ["--repo", repo, "--task", "x", "--branch", "reuse-1"], { scenario: "quick" });
  assert.equal(first.receipt.status, "completed");
  assert.deepEqual(first.receipt.base, { ref: "origin/HEAD", sha: pushed });
  assert.equal(first.receipt.worktreeReused, false);
  assert.equal(git(first.receipt.worktreePath, "rev-parse", "HEAD"), pushed);
  assert.equal(first.receipt.lastAssistantText, "quick done");

  // Work committed on the branch survives a rerun with the same slug.
  const onBranch = commit(first.receipt.worktreePath, "work.txt", "work\n", "work on branch");
  const second = runWorker(dir, ["--repo", repo, "--task", "y", "--branch", "reuse-1"], { scenario: "quick" });
  assert.equal(second.receipt.status, "completed");
  assert.equal(second.receipt.worktreeReused, true);
  assert.equal(second.receipt.worktreePath, first.receipt.worktreePath);
  assert.equal(git(second.receipt.worktreePath, "rev-parse", "HEAD"), onBranch);
  assert.deepEqual(second.receipt.commits, [{ sha: onBranch, subject: "work on branch" }]);
  assert.equal(git(repo, "rev-parse", "HEAD"), localOnly, "primary checkout HEAD unchanged");
  assert.equal(git(repo, "status", "--porcelain", "--untracked-files=all"), "");
});

test("usage errors still print a failed receipt and create nothing", (t) => {
  const { dir, repo } = makeRepo(t);
  const { code, receipt, fakeLog } = runWorker(dir, ["--repo", repo, "--task", "x", "--branch", "../evil"], { scenario: "quick" });
  assert.equal(code, EXIT.usage);
  assert.equal(receipt.status, "failed");
  assert.match(receipt.error, /^usage:/);
  assert.equal(fakeLog.length, 0, "pi was never started");
  assert.ok(!fs.existsSync(path.join(repo, ".pi")));
});

test("decideStatus maps every outcome", () => {
  assert.deepEqual(decideStatus({ reason: "timeout", error: "wall clock" }, {}), { status: "timed_out", error: "wall clock" });
  assert.deepEqual(decideStatus({ reason: "handled" }, {}), { status: "completed", error: null });
  assert.deepEqual(decideStatus({ reason: "settled" }, { settledAborted: true }), { status: "failed", error: "run was aborted" });
  assert.deepEqual(decideStatus({ reason: "settled" }, { lastStopReason: "error", lastErrorMessage: "boom" }), { status: "failed", error: "boom" });
  assert.deepEqual(decideStatus({ reason: "settled" }, { lastStopReason: "aborted" }), { status: "failed", error: "last assistant message stopped with aborted" });
  assert.deepEqual(decideStatus({ reason: "settled" }, { lastStopReason: "stop" }), { status: "completed", error: null });
  assert.deepEqual(decideStatus({ reason: "exit", error: "pi exited" }, {}), { status: "failed", error: "pi exited" });
  assert.deepEqual(decideStatus({ reason: "unexpected" }, {}), { status: "failed", error: "unexpected" });
});

function worktreeCfg(repo, slug) {
  return { repo, slug, branch: `auto/${slug}`, base: "HEAD", baseExplicit: false };
}

test("worktree: refuses to overwrite an unregistered non-empty dir", (t) => {
  const { repo } = makeRepo(t);
  const wt = path.join(repo, ".pi", "worktrees", "guard-me");
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, "precious.txt"), "do not delete");
  assert.throws(() => prepareWorktree(worktreeCfg(repo, "guard-me")), /refusing to overwrite/);
  assert.equal(fs.readFileSync(path.join(wt, "precious.txt"), "utf8"), "do not delete", "nothing was touched");
});

test("worktree: refuses a registered worktree on another branch", (t) => {
  const { repo } = makeRepo(t);
  const wt = path.join(repo, ".pi", "worktrees", "taken");
  git(repo, "worktree", "add", "-q", "-b", "someone-else", wt);
  assert.throws(() => prepareWorktree(worktreeCfg(repo, "taken")), /expected auto\/taken/);
});

test("worktree: an empty leftover dir is replaced", (t) => {
  const { repo } = makeRepo(t);
  fs.mkdirSync(path.join(repo, ".pi", "worktrees", "empty-one"), { recursive: true });
  const result = prepareWorktree(worktreeCfg(repo, "empty-one"));
  assert.equal(result.reused, false);
  assert.equal(git(result.worktreePath, "rev-parse", "--abbrev-ref", "HEAD"), "auto/empty-one");
});

test("resolvePiCommand prefers the managed install's cli.js", (t) => {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "managed-pi-"));
  t.after(() => fs.rmSync(agentDir, { recursive: true, force: true }));
  const installRoot = path.join(agentDir, "install");
  const pkgDir = path.join(installRoot, "releases", "9.9.9", "node_modules", "@earendil-works", "pi-coding-agent");
  fs.mkdirSync(path.join(pkgDir, "dist"), { recursive: true });
  fs.writeFileSync(path.join(installRoot, "current-version"), "9.9.9\n");
  fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ bin: { pi: "dist/cli.js" } }));
  const cli = path.join(pkgDir, "dist", "cli.js");
  fs.writeFileSync(cli, "// cli\n");

  const cmd = resolvePiCommand({ PI_CODING_AGENT_DIR: agentDir });
  assert.equal(cmd.command, process.execPath);
  assert.deepEqual(cmd.prefixArgs, [cli]);
  assert.equal(cmd.shell, false);
  assert.equal(cmd.env.PI_MANAGED_INSTALL_ROOT, installRoot);
  assert.equal(cmd.label, "managed pi 9.9.9");

  // A path-traversal version is refused: it never resolves to the traversal path
  // (the fallback may be the plain `pi` or a real managed install on this machine).
  fs.writeFileSync(path.join(installRoot, "current-version"), "..\n");
  const afterBad = resolvePiCommand({ PI_CODING_AGENT_DIR: agentDir });
  assert.notEqual(afterBad.label, "managed pi ..");
  assert.ok(!afterBad.prefixArgs.some((arg) => arg.includes("..")), "a traversal version is refused");

  // An explicit override wins.
  const override = resolvePiCommand({ PI_RPC_WORKER_PI_CMD: cli });
  assert.equal(override.command, process.execPath);
  assert.deepEqual(override.prefixArgs, [cli]);
});

test("worktree: an existing branch is checked out without -b", (t) => {
  const { repo } = makeRepo(t);
  git(repo, "branch", "auto/keep-me");
  const result = prepareWorktree(worktreeCfg(repo, "keep-me"));
  assert.equal(result.reused, false);
  assert.equal(git(result.worktreePath, "rev-parse", "--abbrev-ref", "HEAD"), "auto/keep-me");
});

test("an unrunnable pi command yields a failed receipt, not a crash", (t) => {
  const { dir, repo } = makeRepo(t);
  const r = runWorker(dir, ["--repo", repo, "--task", "x", "--branch", "spawn-err"], {
    env: { PI_RPC_WORKER_PI_CMD: path.join(dir, "no-such-pi-binary") },
  });
  assert.equal(r.receipt.status, "failed");
  assert.match(r.receipt.error, /failed to start pi/);
  assert.equal(r.receipt.worktreePath !== null, true, "the worktree was still prepared");
});

test("a --repo that is not a git repository fails the receipt cleanly", (t) => {
  const { dir } = makeRepo(t);
  const plain = path.join(dir, "plain-dir");
  fs.mkdirSync(plain);
  const r = runWorker(dir, ["--repo", plain, "--task", "x", "--branch", "not-a-repo"]);
  assert.equal(r.receipt.status, "failed");
  assert.match(r.receipt.error, /not a git repository|rev-parse/i);
  assert.equal(r.receipt.worktreePath, null);
});

test("--help prints the usage text and exits 0 without a receipt", () => {
  const r = spawnSync(process.execPath, [WORKER, "--help"], { encoding: "utf8" });
  assert.equal(r.status, EXIT.completed);
  assert.match(r.stdout, /^Usage: node bin\/pi-rpc-worker\.mjs/);
});

test("a rejected prompt yields a failed receipt", (t) => {
  const { dir, repo } = makeRepo(t);
  const r = runWorker(dir, ["--repo", repo, "--task", "x", "--branch", "reject-1"], { scenario: "reject-prompt" });
  assert.equal(r.receipt.status, "failed");
  assert.match(r.receipt.error, /prompt rejected: model not found/);
});

test("a handled prompt completes without waiting for agent_settled", (t) => {
  const { dir, repo } = makeRepo(t);
  const r = runWorker(dir, ["--repo", repo, "--task", "x", "--branch", "handled-1"], { scenario: "handled-prompt" });
  assert.equal(r.receipt.status, "completed");
});

test("a failed get_state does not fail the run", (t) => {
  const { dir, repo } = makeRepo(t);
  const r = runWorker(dir, ["--repo", repo, "--task", "x", "--branch", "state-fails"], { scenario: "state-fails" });
  assert.equal(r.receipt.status, "completed");
  assert.equal(r.receipt.sessionFile, null);
});

test("--event-log captures the raw RPC lines", (t) => {
  const { dir, repo } = makeRepo(t);
  const logFile = path.join(dir, "events.jsonl");
  const r = runWorker(dir, ["--repo", repo, "--task", "x", "--branch", "evlog-1", "--event-log", logFile], { scenario: "quick" });
  assert.equal(r.receipt.status, "completed");
  const lines = fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(lines.some((l) => l.type === "message_end"), "RPC records are kept");
  assert.ok(lines.some((l) => l.type === "agent_settled"));
});

test("an explicit --base that does not resolve is an error", (t) => {
  const { dir, repo } = makeRepo(t);
  const r = runWorker(dir, ["--repo", repo, "--task", "x", "--branch", "badbase-1", "--base", "no/such/ref"]);
  assert.equal(r.receipt.status, "failed");
  assert.match(r.receipt.error, /does not resolve to a commit/);
});

test("without origin/HEAD the base falls back to HEAD", (t) => {
  const { dir, repo, head } = makeRepo(t);
  const r = runWorker(dir, ["--repo", repo, "--task", "x", "--branch", "nobase-1"], { scenario: "quick" });
  assert.equal(r.receipt.status, "completed");
  assert.equal(r.receipt.base.ref, "HEAD");
  assert.equal(r.receipt.base.sha, head);
});

test("srt settings keep writes in the worktree and hide the ssh keys", () => {
  const s = srtSettings({ worktreePath: "/repo/wt", root: "/repo", env: { PI_RPC_WORKER_SANDBOX_ALLOW: "extra.example.com", PI_CODING_AGENT_DIR: "/home/u/.pi/agent" } });
  assert.ok(s.filesystem.allowWrite.includes("/repo/wt"), "the worktree is writable");
  assert.ok(s.filesystem.allowWrite.includes(path.join("/repo", ".git")), "its git metadata is writable");
  assert.ok(s.filesystem.denyRead.includes(path.join(os.homedir(), ".ssh")), "ssh keys are unreadable by absolute path");
  assert.ok(!s.filesystem.allowWrite.some((x) => x.startsWith("~")), "no writable path depends on tilde expansion");
  assert.ok(s.network.allowedDomains.includes("extra.example.com"), "the env allowlist extends the defaults");
});

test("wrapPiCommand puts srt in front with the settings file", () => {
  const w = wrapPiCommand({ command: "pi", prefixArgs: ["-p", "x"], env: { A: "1" } }, { command: "srt", prefixArgs: [], shell: false, env: { B: "2" } }, "/tmp/settings.json");
  assert.equal(w.command, "srt");
  assert.deepEqual(w.prefixArgs, ["--settings", "/tmp/settings.json", "--", "pi", "-p", "x"]);
  assert.deepEqual(w.env, { A: "1", B: "2" });
});

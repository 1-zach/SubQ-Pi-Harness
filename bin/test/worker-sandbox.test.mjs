// Tests for pi-rpc-worker's opt-in --sandbox wrapper. Run: node --test bin/test/
// No sandbox is ever started: srt is replaced by bin/test/fake-srt.mjs (via PI_RPC_WORKER_SRT_CMD),
// which records its arguments and settings and then runs the fake pi it was handed.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { EXIT, parseCli, resolveSandboxCommand, SANDBOX_ALLOWED_DOMAINS, srtSettings, UsageError, wrapPiCommand } from "../pi-rpc-worker.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.resolve(HERE, "..", "pi-rpc-worker.mjs");
const FAKE_PI = path.join(HERE, "fake-pi.mjs");
const FAKE_SRT = path.join(HERE, "fake-srt.mjs");

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function makeRepo(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-rpc-worker-sandbox-")));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "README.md"), "# test\n");
  git(repo, "add", "README.md");
  git(repo, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  return { dir, repo };
}

const readLines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

function runWorker(dir, args, env = {}) {
  const piLog = path.join(dir, `pi-${Math.random().toString(36).slice(2)}.log`);
  const srtLog = path.join(dir, `srt-${Math.random().toString(36).slice(2)}.log`);
  const r = spawnSync(process.execPath, [WORKER, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      PI_RPC_WORKER_SANDBOX: "",
      PI_RPC_WORKER_PI_CMD: FAKE_PI,
      FAKE_PI_SCENARIO: "quick",
      FAKE_PI_LOG: piLog,
      FAKE_SRT_LOG: srtLog,
      PI_RPC_WORKER_CLOSE_GRACE_MS: "1000",
      PI_RPC_WORKER_TERM_GRACE_MS: "1000",
      ...env,
    },
  });
  return { code: r.status, receipt: JSON.parse(r.stdout), stderr: r.stderr, piLog: readLines(piLog), srtLog: readLines(srtLog) };
}

test("--sandbox defaults to none, honours PI_RPC_WORKER_SANDBOX and rejects unknown values", () => {
  const base = ["--repo", ".", "--task", "x", "--branch", "a"];
  assert.equal(parseCli(base, {}).sandbox, "none");
  assert.equal(parseCli(base, { PI_RPC_WORKER_SANDBOX: "srt" }).sandbox, "srt");
  assert.equal(parseCli([...base, "--sandbox", "none"], { PI_RPC_WORKER_SANDBOX: "srt" }).sandbox, "none", "the flag wins");
  assert.equal(parseCli([...base, "--sandbox=sandcastle"], {}).sandbox, "sandcastle");
  assert.throws(() => parseCli([...base, "--sandbox", "docker"], {}), UsageError);
  assert.throws(() => parseCli(base, { PI_RPC_WORKER_SANDBOX: "firejail" }), UsageError);
});

test("resolveSandboxCommand fails fast when the wrapper is missing, and refuses sandcastle", (t) => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "no-srt-"));
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  assert.equal(resolveSandboxCommand("none", {}), null);
  assert.throws(() => resolveSandboxCommand("srt", { PATH: empty }), /srt binary .*not on PATH.*sandbox-runtime/);
  assert.throws(() => resolveSandboxCommand("srt", { PI_RPC_WORKER_SRT_CMD: path.join(empty, "srt") }), UsageError);
  assert.throws(() => resolveSandboxCommand("sandcastle", { PATH: empty }), /no command wrapper/);
  const found = resolveSandboxCommand("srt", { PI_RPC_WORKER_SRT_CMD: FAKE_SRT });
  assert.equal(found.command, process.execPath);
  assert.deepEqual(found.prefixArgs, [FAKE_SRT]);
});

test("srt settings allow only the model APIs, npm and GitHub, and the run's own paths", () => {
  const s = srtSettings({ worktreePath: "/r/.pi/worktrees/x", root: "/r", env: { PI_CODING_AGENT_DIR: "/home/u/.pi/agent", PI_RPC_WORKER_SANDBOX_ALLOW: "api.deepinfra.com, ,api.subq.ai" } });
  for (const host of ["api.subq.ai", "api.anthropic.com", "registry.npmjs.org", "github.com", "api.deepinfra.com"]) {
    assert.ok(s.network.allowedDomains.includes(host), host);
  }
  assert.equal(s.network.allowedDomains.filter((h) => h === "api.subq.ai").length, 1, "deduplicated");
  assert.ok(s.filesystem.allowWrite.includes("/r/.pi/worktrees/x"));
  assert.ok(s.filesystem.allowWrite.includes(path.join("/r", ".git")));
  assert.ok(s.filesystem.allowWrite.includes("/home/u/.pi/agent"));
  assert.ok(s.filesystem.denyRead.includes(path.join(os.homedir(), ".ssh")), "denied by absolute path");
  assert.deepEqual(
    wrapPiCommand({ command: "node", prefixArgs: ["cli.js"], shell: false, env: { A: "1" }, label: "pi" }, { command: "srt", prefixArgs: [], shell: false, env: {}, label: "srt" }, "/tmp/s.json").prefixArgs,
    ["--settings", "/tmp/s.json", "--", "node", "cli.js"],
  );
});

test("--sandbox srt without srt is a usage error and creates nothing", (t) => {
  const { dir, repo } = makeRepo(t);
  const missing = path.join(dir, "no-such-srt");
  const { code, receipt, piLog } = runWorker(dir, ["--repo", repo, "--task", "x", "--branch", "sb-missing", "--sandbox", "srt"], { PI_RPC_WORKER_SRT_CMD: missing });
  assert.equal(code, EXIT.usage);
  assert.equal(receipt.status, "failed");
  assert.match(receipt.error, /^usage: --sandbox srt needs the srt binary/);
  assert.equal(piLog.length, 0, "pi never started");
  assert.ok(!fs.existsSync(path.join(repo, ".pi")), "no worktree");
});

test("--sandbox sandcastle is refused with a usage error", (t) => {
  const { dir, repo } = makeRepo(t);
  const { code, receipt } = runWorker(dir, ["--repo", repo, "--task", "x", "--branch", "sb-sc"], { PI_RPC_WORKER_SANDBOX: "sandcastle" });
  assert.equal(code, EXIT.usage);
  assert.match(receipt.error, /sandcastle/);
});

test("--sandbox srt wraps pi: srt --settings <generated> -- pi --mode rpc ...", (t) => {
  const { dir, repo } = makeRepo(t);
  const { code, receipt, piLog, srtLog } = runWorker(
    dir,
    ["--repo", repo, "--task", "say hi", "--branch", "sb-ok", "--sandbox", "srt", "--pi-arg", "-e", "--pi-arg", "npm:context-mode@2.2.14"],
    { PI_RPC_WORKER_SRT_CMD: FAKE_SRT, PI_RPC_WORKER_SANDBOX_ALLOW: "example.internal" },
  );
  assert.equal(code, EXIT.completed, receipt.error);
  assert.equal(receipt.status, "completed");
  assert.equal(receipt.sandbox, "srt");
  assert.equal(receipt.lastAssistantText, "quick done");
  assert.equal(srtLog.length, 1, "srt ran once");
  const [srt] = srtLog;
  assert.equal(srt.own[0], "--settings");
  assert.equal(srt.command[0], process.execPath);
  assert.equal(srt.command[1], FAKE_PI);
  assert.deepEqual(srt.command.slice(2, 4), ["--mode", "rpc"]);
  assert.ok(srt.settings.network.allowedDomains.includes("api.subq.ai"));
  assert.ok(srt.settings.network.allowedDomains.includes("example.internal"));
  assert.ok(srt.settings.filesystem.allowWrite.includes(receipt.worktreePath));
  for (const host of SANDBOX_ALLOWED_DOMAINS) assert.ok(srt.settings.network.allowedDomains.includes(host));
  assert.ok(!fs.existsSync(srt.settingsFile), "the generated settings file is removed after the run");
  const argv = piLog.find((e) => e.kind === "argv").argv;
  assert.deepEqual(argv.slice(-2), ["-e", "npm:context-mode@2.2.14"]);
});

test("PI_RPC_WORKER_SRT_SETTINGS replaces the generated settings", (t) => {
  const { dir, repo } = makeRepo(t);
  const own = path.join(dir, "my-srt.json");
  fs.writeFileSync(own, JSON.stringify({ network: { allowedDomains: [] }, filesystem: { allowWrite: ["."] } }));
  const { code, srtLog } = runWorker(dir, ["--repo", repo, "--task", "x", "--branch", "sb-own", "--sandbox", "srt"], { PI_RPC_WORKER_SRT_CMD: FAKE_SRT, PI_RPC_WORKER_SRT_SETTINGS: own });
  assert.equal(code, EXIT.completed);
  assert.equal(srtLog[0].settingsFile, own);
  assert.deepEqual(srtLog[0].settings.network.allowedDomains, []);
  assert.ok(fs.existsSync(own), "a caller's settings file is never deleted");
});

// SIGTERM to a running worker: the shutdown ladder must run and a receipt
// must still be written. POSIX only (Windows has no catchable signal).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.resolve(HERE, "..", "pi-rpc-worker.mjs");
const FAKE_PI = path.join(HERE, "fake-pi.mjs");
const skip = process.platform === "win32" ? "POSIX signals" : false;

test("SIGTERM shuts pi down and still writes a receipt", { skip, timeout: 60_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-signal-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  const git = (...args) => spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "README.md"), "# t\n");
  git("add", "README.md");
  git("-c", "user.name=t", "-c", "user.email=t@e.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init");

  const child = spawn(process.execPath, [WORKER, "--repo", repo, "--task", "x", "--branch", "sig-1"], {
    env: {
      ...process.env,
      PI_RPC_WORKER_PI_CMD: FAKE_PI,
      FAKE_PI_SCENARIO: "hang",
      FAKE_PI_LOG: path.join(dir, "fake.log"),
      PI_RPC_WORKER_ABORT_GRACE_MS: "300",
      PI_RPC_WORKER_CLOSE_GRACE_MS: "1000",
      PI_RPC_WORKER_TERM_GRACE_MS: "1000",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  child.stdout.on("data", (d) => (stdout += d));
  await new Promise((r) => setTimeout(r, 1500));
  child.kill("SIGTERM");
  const code = await new Promise((resolve) => child.on("close", resolve));
  const receipt = JSON.parse(stdout);
  assert.equal(receipt.status, "failed");
  assert.match(receipt.error, /worker received SIGTERM/);
  assert.ok(receipt.shutdown, "a shutdown path is reported");
  assert.notEqual(code, 0);
});

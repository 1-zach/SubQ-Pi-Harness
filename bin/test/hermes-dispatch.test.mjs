// pi-hermes-dispatch.sh is a thin wrapper that maps a mode and environment
// variables onto pi-rpc-worker arguments. It execs the worker from its own
// directory, so a temp copy next to a stub worker records exactly what it sends.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const DISPATCH = path.resolve(here, "..", "pi-hermes-dispatch.sh");
const hasBash = spawnSync("bash", ["-c", "exit 0"], { windowsHide: true }).status === 0;
const skip =
  process.platform === "win32"
    ? "the dispatch wrapper is POSIX (Git Bash is not assumed)"
    : hasBash
      ? false
      : "bash not available";

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.copyFileSync(DISPATCH, path.join(dir, "pi-hermes-dispatch.sh"));
  const argsFile = path.join(dir, "args.json");
  fs.writeFileSync(
    path.join(dir, "pi-rpc-worker.mjs"),
    `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));\n`,
  );
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  return { dir, argsFile, repo };
}

function run(s, args, env = {}) {
  // Strip the ambient PI_* of the running harness: only what this test sets may apply.
  const base = { ...process.env };
  for (const key of Object.keys(base)) if (key.startsWith("PI_")) delete base[key];
  const r = spawnSync("bash", [path.join(s.dir, "pi-hermes-dispatch.sh"), ...args], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...base, PI_REPO: s.repo, ...env },
  });
  const argv = fs.existsSync(s.argsFile) ? JSON.parse(fs.readFileSync(s.argsFile, "utf8")) : undefined;
  return { ...r, argv };
}

const valueOf = (argv, flag) => argv[argv.indexOf(flag) + 1];

test("monorepo mode defaults to Savant at high thinking, with the lock on", { skip }, (t) => {
  const s = sandbox(t);
  const r = run(s, ["task-1", "monorepo", "2.00", "do the thing", "7", "90"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(valueOf(r.argv, "--repo"), s.repo);
  assert.equal(valueOf(r.argv, "--branch"), "task-1");
  assert.equal(valueOf(r.argv, "--model"), "subq/subq-savant-1.4");
  assert.equal(valueOf(r.argv, "--thinking"), "high");
  assert.equal(valueOf(r.argv, "--budget-usd"), "2.00");
  assert.equal(valueOf(r.argv, "--max-session-turns"), "7");
  assert.equal(valueOf(r.argv, "--timeout-min"), "1.5000");
  assert.equal(valueOf(r.argv, "--task"), "do the thing");
  assert.ok(r.argv.includes("--pi-arg=--approve"));
  assert.ok(r.argv.includes("--pi-arg=--orchestrator-lock"), "lock on by default");
});

test("an unknown mode or extra arguments is a usage error, not a silent default", { skip }, (t) => {
  const s = sandbox(t);
  const badMode = run(s, ["task-1", "fancy", "2.00", "prompt"]);
  assert.equal(badMode.status, 2);
  assert.match(badMode.stderr, /mode must be monorepo or standard/);
  assert.equal(badMode.argv, undefined, "the worker must not run");
  const extra = run(s, ["task-1", "standard", "2.00", "prompt", "5", "60", "surprise"]);
  assert.equal(extra.status, 2);
  assert.match(extra.stderr, /too many arguments/);
});

test("standard mode and environment overrides", { skip }, (t) => {
  const s = sandbox(t);
  const r = run(s, ["t2", "standard", "5", "prompt", "50", "3600"], {
    PI_ALLOW_TOOLS: "read,bash",
    PI_ORCHESTRATOR_LOCK: "0",
    PI_HARNESS_MODE: "subq-only",
    PI_BASE: "origin/main",
    PI_MODEL: "custom/model",
    PI_THINKING: "low",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(valueOf(r.argv, "--model"), "custom/model");
  assert.equal(valueOf(r.argv, "--thinking"), "low");
  assert.equal(valueOf(r.argv, "--harness-mode"), "subq-only");
  assert.equal(valueOf(r.argv, "--base"), "origin/main");
  assert.ok(!r.argv.includes("--pi-arg=--orchestrator-lock"), "PI_ORCHESTRATOR_LOCK=0 drops it");
  assert.ok(r.argv.includes("--pi-arg=--tools"));
  assert.ok(r.argv.includes("--pi-arg=read,bash"));
});

test("a zero timeout is a usage error and never starts the worker", { skip }, (t) => {
  const s = sandbox(t);
  const r = run(s, ["t3", "standard", "1", "p", "5", "0"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /timeout-seconds must be a positive integer/);
  assert.equal(r.argv, undefined, "worker not started");
});

test("a missing task prompt stops before the worker", { skip }, (t) => {
  const s = sandbox(t);
  const r = run(s, ["t4", "standard", "1"]);
  assert.notEqual(r.status, 0);
  assert.equal(r.argv, undefined);
});

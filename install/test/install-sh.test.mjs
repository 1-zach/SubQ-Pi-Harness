// The main installer entry point (install.sh) had no tests: it parses the
// flags, checks Node/pi, runs merge-config into the agent dir and, for a dev
// role, points core.hooksPath at .githooks. Stubs keep it off the real repo.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const INSTALL = path.resolve(here, "..", "install.sh");
const hasBash = spawnSync("bash", ["-c", "exit 0"], { windowsHide: true }).status === 0;
const skip =
  process.platform === "win32"
    ? "install.sh is the POSIX installer (install.ps1 covers Windows)"
    : hasBash
      ? false
      : "bash not available";

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "install-sh-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  const stub = (name, body) => {
    const f = path.join(bin, name);
    fs.writeFileSync(f, `#!/bin/sh\n${body}\n`);
    fs.chmodSync(f, 0o755);
  };
  stub("pi", "exit 0");
  const gitLog = path.join(dir, "git.log");
  stub("git", `printf '%s\\n' "$*" >> '${gitLog}'`);
  const env = {
    ...process.env,
    HOME: dir,
    PI_CODING_AGENT_DIR: path.join(dir, "agent"),
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
  };
  return { dir, env, gitLog, agentDir: path.join(dir, "agent") };
}

const run = (args, env) => spawnSync("bash", [INSTALL, ...args], { env, encoding: "utf8", windowsHide: true });

test("install.sh: an unknown option is a usage error", { skip }, (t) => {
  const s = sandbox(t);
  const r = run(["--nope"], s.env);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown option/);
});

test("install.sh: a dry run writes nothing to the agent dir", { skip }, (t) => {
  const s = sandbox(t);
  const r = run(["--dry-run"], s.env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(fs.existsSync(s.agentDir), false);
});

test("install.sh: a real run populates the agent dir; a dev role points hooks at .githooks", { skip }, (t) => {
  const s = sandbox(t);
  const r = run(["--role", "dev"], s.env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const rel of ["settings.json", "models.json", "AGENTS.md"]) {
    assert.ok(fs.existsSync(path.join(s.agentDir, rel)), `${rel} written`);
  }
  assert.match(fs.readFileSync(s.gitLog, "utf8"), /config core\.hooksPath \.githooks/);
});

test("install.sh: --extras is passed to merge-config; an unknown group fails", { skip }, (t) => {
  const s = sandbox(t);
  const ok = run(["--extras", "context-mode"], s.env);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  const settings = JSON.parse(fs.readFileSync(path.join(s.agentDir, "settings.json"), "utf8"));
  assert.ok(settings.packages.includes("npm:context-mode@2.2.14"));
  const bad = run(["--extras", "nope", "--dry-run"], s.env);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Unknown --extras group/);
  assert.equal(run(["--extras"], s.env).status, 2);
  // An empty list is as useless as a missing one (and would install nothing).
  const empty = run(["--extras", ""], s.env);
  assert.equal(empty.status, 2);
  assert.match(empty.stderr, /--extras needs/);
});

// The two installers must forward the same options to merge-config: a flag
// added to one and not the other is a box that installs differently by OS.
test("install.sh and install.ps1 forward the same merge-config options", () => {
  const root = path.resolve(here, "..", "..");
  const sh = fs.readFileSync(path.join(root, "install", "install.sh"), "utf8");
  const ps1 = fs.readFileSync(path.join(root, "install", "install.ps1"), "utf8");
  for (const flag of ["--profile", "--role", "--extras", "--dry-run"]) {
    assert.ok(sh.includes(flag), `install.sh does not pass ${flag}`);
    const ps1Flag = flag.replace(/^--/, "-").replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
    assert.ok(ps1.includes(ps1Flag) || ps1.includes(flag), `install.ps1 does not pass ${flag} (${ps1Flag})`);
  }
});

test("install.sh refuses an empty value for every option that takes one", { skip }, (t) => {
  const s = sandbox(t);
  for (const flag of ["--profile", "--role", "--extras"]) {
    const r = run([flag, ""], s.env);
    assert.equal(r.status, 2, flag);
    assert.match(r.stderr, new RegExp(`${flag} needs`), flag);
  }
});

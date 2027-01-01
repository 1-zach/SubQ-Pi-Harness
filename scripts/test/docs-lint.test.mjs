// node --test scripts/test/*.test.mjs
// docs-lint is report-only: it exits 0 whatever harper reports, and 1 only
// when harper cannot run at all. A fake harper proves both.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const script = path.join(repo, "scripts", "ci", "docs-lint.mjs");

// A fake harper-cli on PATH that prints `line`. Windows cannot run a shell script by name (spawnSync
// finds only .exe and .com), so there the fake is a copy of node named harper-cli.exe, and a preload
// that runs only in that copy prints the line and exits before node looks at harper's arguments.
function fakeHarper(t, line, { asExe = process.platform === "win32" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harper-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const PATH = `${dir}${path.delimiter}${process.env.PATH}`;
  if (!asExe) {
    fs.writeFileSync(path.join(dir, "harper-cli"), `#!/usr/bin/env bash\necho ${JSON.stringify(line)}\n`, { mode: 0o755 });
    return { dir, env: { ...process.env, PATH } };
  }
  const exe = path.join(dir, process.platform === "win32" ? "harper-cli.exe" : "harper-cli");
  fs.copyFileSync(process.execPath, exe);
  fs.chmodSync(exe, 0o755);
  const preload = path.join(dir, "fake-harper.cjs");
  fs.writeFileSync(preload, `if (require("node:path").basename(process.execPath).startsWith("harper-cli")) { process.stdout.write(${JSON.stringify(`${line}\n`)}); process.exit(0); }\n`);
  return { dir, env: { ...process.env, PATH, NODE_OPTIONS: `--require ${JSON.stringify(preload)}` } };
}

test("docs-lint reports harper's lints and still exits 0", (t) => {
  const { env } = fakeHarper(t, "README.md:1:1: Clarity::LintGroup: a lint");
  const r = spawnSync(process.execPath, [script], { cwd: repo, env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Harper docs lint \(report-only\): 1 lint\(s\)/);
  assert.match(r.stdout, /Clarity::LintGroup/);
});

test("docs-lint writes the step summary when GitHub asks for one", (t) => {
  const { env } = fakeHarper(t, "README.md:2:3: Style::Group: another");
  const summary = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "summary-")), "s.md");
  t.after(() => fs.rmSync(path.dirname(summary), { recursive: true, force: true }));
  const r = spawnSync(process.execPath, [script], { cwd: repo, env: { ...env, GITHUB_STEP_SUMMARY: summary }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(fs.readFileSync(summary, "utf8"), /\| Style::Group \| 1 \|/);
});

test("docs-lint exits 1 only when harper cannot run", (t) => {
  // A harper-cli that exists but cannot be executed: git is still there.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harper-noexec-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "harper-cli"), "#!/usr/bin/env bash\n", { mode: 0o644 });
  const env = { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}` };
  const r = spawnSync(process.execPath, [script], { cwd: repo, env, encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /cannot run harper-cli/);
});

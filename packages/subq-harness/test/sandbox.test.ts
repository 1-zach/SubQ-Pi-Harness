import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { bwrapArgs, parseSandboxNetwork, detectSandbox, parseSandbox, sandboxCommand, sandboxStatus, sandboxWritable, shellQuote } from "../src/sandbox.ts";

test("sandbox detection and the setting", () => {
  assert.equal(detectSandbox(["bwrap"]), "bwrap");
  assert.equal(detectSandbox(["srt"]), undefined, "srt is not implemented yet");
  assert.equal(detectSandbox([]), undefined);
  assert.equal(parseSandbox(""), "off");
  assert.equal(parseSandbox("off"), "off");
  assert.equal(parseSandbox("bwrap"), "bwrap");
  assert.equal(parseSandbox(undefined), "off");
  assert.equal(parseSandbox("auto"), "auto");
});

test("bwrap argv keeps the tree read-only except the cwd and /tmp", () => {
  const args = bwrapArgs("echo hi > x", { cwd: "/repo", network: false, writable: ["/extra"] });
  const pairs = args.join(" ");
  assert.match(pairs, /--ro-bind \/ \//);
  assert.match(pairs, /--tmpfs \/tmp/);
  assert.match(pairs, /--bind \/repo \/repo/);
  assert.match(pairs, /--bind \/extra \/extra/);
  assert.match(pairs, /--unshare-net/);
  assert.match(pairs, /--chdir \/repo -- sh -c echo hi > x$/);
  assert.match(bwrapArgs("x", { cwd: "/r" }).join(" "), /--share-net/, "network is kept by default");
});

test("sandboxCommand quotes safely and is a no-op when off", () => {
  assert.equal(sandboxCommand("echo hi", { kind: undefined, cwd: "/r" }), "echo hi");
  const wrapped = sandboxCommand("echo 'a b'", { kind: "bwrap", cwd: "/r" });
  assert.match(wrapped, /^bwrap /);
  assert.match(wrapped, /'echo '\\''a b'\\'''$/, "the inner command is one quoted word");
  assert.equal(shellQuote("plain/path.ts"), "plain/path.ts");
  assert.equal(shellQuote("a b"), "'a b'");
  assert.equal(shellQuote("it's"), "'it'\\''s'");
});

test("the writable set is the cwd tree plus the temp dir", () => {
  assert.equal(sandboxWritable("src/a.ts", { cwd: "/repo" }), true);
  assert.equal(sandboxWritable("/repo/deep/x", { cwd: "/repo" }), true);
  assert.equal(sandboxWritable("/tmp/x", { cwd: "/repo", tmpDir: "/tmp" }), true);
  assert.equal(sandboxWritable("../escape.txt", { cwd: "/repo" }), false);
  assert.equal(sandboxWritable("/home/user/x", { cwd: "/repo" }), false);
  assert.equal(sandboxWritable("/repo-evil/x", { cwd: "/repo" }), false, "a sibling with the same prefix is outside");
  assert.equal(sandboxWritable("/extra/x", { cwd: "/repo", writable: ["/extra"] }), true);
});

test("a symlink inside the working tree cannot point a write outside it", (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-real-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const cwd = path.join(base, "repo");
  const outside = path.join(base, "outside");
  const tmp = path.join(base, "tmp");
  for (const dir of [cwd, outside, tmp]) fs.mkdirSync(dir);
  try {
    fs.symlinkSync(outside, path.join(cwd, "link"));
  } catch (e) {
    // A Windows box without developer mode or the privilege cannot make a symlink (EPERM): nothing to test there.
    if (["EPERM", "EACCES", "ENOSYS"].includes((e as { code?: string }).code ?? "")) {
      t.skip("this platform cannot make a symlink");
      return;
    }
    throw e;
  }
  assert.equal(sandboxWritable("link/x.txt", { cwd, tmpDir: tmp }), false, "the symlink resolves outside");
  assert.equal(sandboxWritable("ok.txt", { cwd, tmpDir: tmp }), true, "a plain path in the tree stays allowed");
});

const hasBwrap = (process.env.PATH ?? "").split(path.delimiter).some((dir) => dir && fs.existsSync(path.join(dir, "bwrap")));

test("bwrap really contains writes (integration; skipped without bwrap)", { skip: hasBwrap ? false : "bwrap is not installed" }, (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "bwrap-int-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const escape = path.join(os.homedir(), `sandbox-integration-escape-${process.pid}.txt`);
  const run = (command: string) => spawnSync("bwrap", bwrapArgs(command, { cwd }), { encoding: "utf8" });

  const inside = run("echo hi > inside.txt");
  assert.equal(inside.status, 0, inside.stderr);
  assert.equal(fs.readFileSync(path.join(cwd, "inside.txt"), "utf8").trim(), "hi");

  const outside = run(`echo hi > ${escape}`);
  assert.notEqual(outside.status, 0, "a write outside the writable set must fail");
  assert.equal(fs.existsSync(escape), false);
});

test("sandboxStatus explains what is missing", () => {
  assert.deepEqual(sandboxStatus(["bwrap"]), { kind: "bwrap" });
  assert.match(sandboxStatus([]).note!, /bubblewrap is not installed/);
  assert.match(sandboxStatus(["srt"]).note!, /srt is installed but not supported yet/);
});

test("shellQuote round-trips every argument through sh -c", () => {
  // The quoting is what keeps a model-authored command from escaping bwrap's argv.
  const nasty = ["", "a b", "it's", 'say "hi"', "$(id)", "`id`", "a;b", "a\nb", "~", "*", "--bind", "/etc/passwd", "x'y\"z`$()", "back\\slash"];
  for (const value of nasty) {
    const r = spawnSync("sh", ["-c", `printf %s ${shellQuote(value)}`], { encoding: "utf8" });
    assert.equal(r.stdout, value, `round-trip failed for ${JSON.stringify(value)}`);
  }
});

test("a TMPDIR outside /tmp is mounted writable too", () => {
  const base = bwrapArgs("echo hi", { cwd: "/work" });
  assert.ok(base.join(" ").includes("--tmpfs /tmp"));
  const custom = bwrapArgs("echo hi", { cwd: "/work", tmpDir: "/var/tmp" });
  assert.ok(custom.join(" ").includes("--tmpfs /var/tmp"), "the policy's temp dir is writable");
  assert.ok(custom.join(" ").includes("--tmpfs /tmp"));
});

test("network is kept unless the setting says off", () => {
  assert.equal(parseSandboxNetwork(undefined), true);
  assert.equal(parseSandboxNetwork("on"), true);
  assert.equal(parseSandboxNetwork(false), false);
  for (const v of ["off", "none", "false", "0", "no"]) assert.equal(parseSandboxNetwork(v), false, v);
  assert.ok(bwrapArgs("echo hi", { cwd: "/work", network: false }).includes("--unshare-net"));
  assert.ok(!bwrapArgs("echo hi", { cwd: "/work" }).includes("--unshare-net"));
});

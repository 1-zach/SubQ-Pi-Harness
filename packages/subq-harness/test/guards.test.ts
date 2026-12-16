import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  CommandLoopGuard,
  EditChurnGuard,
  bashWriteTargets,
  bashWritesOutsideWorkspace,
  decideEdit,
  extractPathArgs,
  isInsideWorkspace,
  withinScope,
  READ_ONLY_TOOLS,
} from "../src/guards.ts";

const cwd = "/repo";

test("a symlink inside _workspace cannot smuggle a write outside it", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "guards-link-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.mkdirSync(path.join(root, "_workspace"));
  try {
    fs.symlinkSync(outside, path.join(root, "_workspace", "link"), "dir");
  } catch {
    t.skip("symlinks need privileges here");
    return;
  }
  assert.equal(isInsideWorkspace(root, "_workspace/link/evil.txt"), false, "the link resolves outside");
  assert.equal(isInsideWorkspace(root, "_workspace/ok.txt"), true);
});

test("isInsideWorkspace resolves relative and absolute paths", () => {
  assert.equal(isInsideWorkspace(cwd, "_workspace/tasks/a.md"), true);
  assert.equal(isInsideWorkspace(cwd, "/repo/_workspace/x"), true);
  assert.equal(isInsideWorkspace(cwd, "src/index.ts"), false);
  assert.equal(isInsideWorkspace(cwd, "_workspace/../src/index.ts"), false);
});

test("bashWritesOutsideWorkspace detects redirects", () => {
  assert.equal(bashWritesOutsideWorkspace("echo hi > src/a.ts", cwd).outside, true);
  assert.equal(bashWritesOutsideWorkspace("echo hi > _workspace/a.md", cwd).outside, false);
  assert.equal(bashWritesOutsideWorkspace("echo hi >> _workspace/logs/x.log", cwd).outside, false);
  assert.equal(bashWritesOutsideWorkspace("cat file", cwd).writes, false);
});

test("bashWritesOutsideWorkspace catches every redirect form, with or without a space", () => {
  // No whitespace before the operator: `cat a>/tmp/x` still writes /tmp/x.
  assert.equal(bashWritesOutsideWorkspace("cat a>/tmp/x", cwd).outside, true);
  assert.deepEqual(bashWritesOutsideWorkspace("cat a>/tmp/x", cwd).targets, ["/tmp/x"]);
  // `>|` (clobber), `&>` (both streams), `2>` (stderr) and `>>` (append).
  assert.equal(bashWritesOutsideWorkspace("echo x >| /tmp/y", cwd).outside, true);
  assert.equal(bashWritesOutsideWorkspace("echo x &>/tmp/z", cwd).outside, true);
  assert.equal(bashWritesOutsideWorkspace("cmd 2>/tmp/e", cwd).outside, true);
  assert.equal(bashWritesOutsideWorkspace("cat a >>/tmp/x", cwd).outside, true);
  // A no-space redirect into the workspace stays allowed.
  assert.equal(bashWritesOutsideWorkspace("cat a>/repo/_workspace/x", cwd).outside, false);
  assert.equal(bashWritesOutsideWorkspace("echo hi>>_workspace/x", cwd).outside, false);
  // `2>&1` duplicates a descriptor and is not a file target.
  assert.equal(bashWritesOutsideWorkspace("npm test 2>&1", cwd).writes, false);
});

test("the lock treats the Snap control-plane tools as read-only", () => {
  for (const tool of ["snap_route_task", "snap_curate_files", "snap_verify_gate"]) {
    assert.equal(READ_ONLY_TOOLS.has(tool), true, tool);
  }
});

test("bashWritesOutsideWorkspace treats cp/mv destinations as the write target", () => {
  assert.equal(bashWritesOutsideWorkspace("cp /tmp/x _workspace/tasks/x.md", cwd).outside, false);
  assert.equal(bashWritesOutsideWorkspace("cp _workspace/x src/y.ts", cwd).outside, true);
  assert.equal(bashWritesOutsideWorkspace("mv src/a.ts src/b.ts", cwd).outside, true);
});

test("bashWritesOutsideWorkspace detects in-place edits and git mutations", () => {
  assert.equal(bashWritesOutsideWorkspace("sed -i 's/a/b/' src/x.ts", cwd).outside, true);
  assert.equal(bashWritesOutsideWorkspace("git checkout -- src/x.ts", cwd).outside, true);
  assert.equal(bashWritesOutsideWorkspace("git reset", cwd).outside, true);
  assert.equal(bashWritesOutsideWorkspace("npm install left-pad", cwd).outside, true);
});

test("extractPathArgs finds nested path fields", () => {
  assert.deepEqual(
    extractPathArgs({ path: "a.ts", nested: { file_path: "b.ts" }, list: [{ target: "c.ts" }] }),
    ["a.ts", "b.ts", "c.ts"],
  );
});

test("CommandLoopGuard blocks after three failures and resets on success", () => {
  const guard = new CommandLoopGuard();
  for (let i = 0; i < 3; i++) guard.recordResult("npm test", true);
  assert.equal(guard.check("npm test").block, true);
  guard.recordResult("npm test", false);
  assert.equal(guard.check("npm test").block, false);
  assert.equal(guard.failureCount("npm test"), 0);
});

test("EditChurnGuard blocks after repeated edits to one file", () => {
  const guard = new EditChurnGuard();
  for (let i = 0; i < 12; i++) guard.record("src/a.ts");
  assert.equal(guard.check("src/a.ts").block, true);
  assert.equal(guard.check("src/b.ts").block, false);
});

test("a write-lock block is not recorded by the churn guard", () => {
  const guard = new EditChurnGuard();
  for (let i = 0; i < 20; i++) {
    const d = decideEdit(guard, "src/a.ts", { locked: true, cwd: cwd, tool: "edit" });
    assert.match(d.block!, /ORCHESTRATOR WRITE-LOCK: Direct edit on 'src\/a\.ts'/);
    assert.equal(d.churnBlocked, undefined, "the lock, not the model, blocked it");
  }
  assert.equal(guard.editCount("src/a.ts"), 0, "blocked attempts never count");
  assert.equal(guard.check("src/a.ts").block, false);

  // An edit allowed to run is still recorded, and the breaker still fires.
  for (let i = 0; i < 12; i++) {
    assert.deepEqual(decideEdit(guard, "_workspace/x.ts", { locked: true, cwd: cwd }), {});
  }
  const blocked = decideEdit(guard, "_workspace/x.ts", { locked: false, cwd: cwd });
  assert.equal(blocked.churnBlocked, true);
  assert.match(blocked.block!, /CHURN BREAKER/);
});

test("the write-lock only inspects the write command's own segment", () => {
  // A later, unrelated command must not contribute write targets.
  assert.deepEqual(bashWritesOutsideWorkspace("mkdir -p _workspace/tasks && echo done", cwd), {
    writes: true,
    outside: false,
    targets: ["_workspace/tasks"],
  });
  assert.deepEqual(bashWritesOutsideWorkspace("rm -rf build && npm test", cwd).targets, ["build"]);
  // cp/mv/ln: the destination is the last token of their segment, not of the line.
  assert.deepEqual(bashWritesOutsideWorkspace("cp src/a.ts _workspace/a.ts && echo ok", cwd), {
    writes: true,
    outside: false,
    targets: ["_workspace/a.ts"],
  });
  // A pipe ends the segment too.
  assert.deepEqual(bashWritesOutsideWorkspace("tee _workspace/log.txt | cat", cwd).targets, ["_workspace/log.txt"]);
  // An operator inside quotes is not a separator, and a quoted path stays one token.
  assert.deepEqual(bashWritesOutsideWorkspace('rm -rf "build dir" && echo ok', cwd).targets, ["build dir"]);
});

test("every write command in a line is a target, not only the first", () => {
  // The guard is best effort: it must not stop after the first write it sees.
  assert.deepEqual(bashWriteTargets("rm a.txt && cp b.txt /etc/c.txt"), ["a.txt", "/etc/c.txt"]);
  assert.equal(bashWritesOutsideWorkspace("rm _workspace/a && rm /etc/passwd", "/repo").outside, true);
  assert.equal(bashWritesOutsideWorkspace("rm _workspace/a && rm _workspace/b", "/repo").outside, false);
});

test("the loop breaker ignores spacing differences", () => {
  const guard = new CommandLoopGuard();
  for (let i = 0; i < 3; i++) guard.recordResult(i % 2 ? "npm  test" : "npm test", true);
  assert.equal(guard.check("npm test").block, true);
  assert.equal(guard.check("npm   test").block, true);
  guard.recordResult("npm test", false);
  assert.equal(guard.check("npm test").block, false, "a success clears the count");
});

test("an agent's declared scope bounds its write targets", () => {
  assert.equal(withinScope("/repo", "src/a.ts", ["src/**"]), true);
  assert.equal(withinScope("/repo", "./src/deep/a.ts", ["src/**"]), true);
  assert.equal(withinScope("/repo", "test/a.ts", ["src/**"]), false);
  assert.equal(withinScope("/repo", "docs/x.md", ["**/*.md"]), true);
  assert.equal(withinScope("/repo", "x.md", ["**/*.md"]), true);
  assert.equal(withinScope("/repo", "/etc/passwd", ["**"]), false, "outside cwd is never in scope");
  assert.equal(withinScope("/repo", "../sibling/x.ts", ["**"]), false);
  assert.equal(withinScope("/repo", "anything", []), true, "no scope means no restriction");
});

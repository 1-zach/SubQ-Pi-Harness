import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SPILL_KEEP, spillToDir } from "../src/runtime/spill.ts";

test("spilled tool output is private, sanitized and bounded", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spill-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "state", "tool-results");

  const file = spillToDir(dir, "hello", { toolName: "ba/sh", toolCallId: "id 1" }, 1000);
  assert.ok(file);
  assert.equal(fs.readFileSync(file, "utf8"), "hello");
  assert.equal(path.basename(file), "1000-ba_sh-id_1.log", "unsafe characters are replaced");
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, "the spill file is private");
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700, "the spill directory is private");
    const loose = path.join(root, "loose");
    fs.mkdirSync(loose, { mode: 0o755 });
    fs.chmodSync(loose, 0o755);
    spillToDir(loose, "x");
    assert.equal(fs.statSync(loose).mode & 0o777, 0o700, "an existing directory is tightened too");
  }

  // Bounded: only the newest SPILL_KEEP files remain.
  for (let i = 0; i < SPILL_KEEP + 5; i++) spillToDir(dir, "x", { toolName: "t", toolCallId: String(i) }, 2000 + i);
  assert.equal(fs.readdirSync(dir).length, SPILL_KEEP);
  assert.ok(!fs.existsSync(file), "the oldest spill was pruned");

  // Pruning is bounded to our own .log files: anything else in the directory
  // (a user's file, another tool's output) is never deleted.
  const foreign = path.join(dir, "keep-me.json");
  fs.writeFileSync(foreign, "{}");
  for (let i = 0; i < SPILL_KEEP + 3; i++) spillToDir(dir, "x", { toolName: "t", toolCallId: `again-${String(i)}` }, 5000 + i);
  assert.ok(fs.existsSync(foreign), "a non-spill file survives the prune");

  // An unusable location degrades to undefined instead of throwing.
  fs.writeFileSync(path.join(root, "file-parent"), "not a directory");
  assert.equal(spillToDir(path.join(root, "file-parent", "tool-results"), "x"), undefined);
});

test("two spills in the same millisecond do not overwrite each other", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spill-dup-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = spillToDir(root, "first", { toolName: "bash", toolCallId: "c1" }, 1000);
  const second = spillToDir(root, "second", { toolName: "bash", toolCallId: "c1" }, 1000);
  assert.ok(first && second && first !== second);
  assert.equal(fs.readFileSync(first, "utf8"), "first");
  assert.equal(fs.readFileSync(second, "utf8"), "second");
});

test("the just-written spill survives retention even when the clock went backwards", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spill-skew-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Files with later timestamps already exist (a clock that jumped forward, or
  // another process). The new spill sorts as the oldest and must not be the
  // one retention deletes.
  for (let i = 0; i < SPILL_KEEP; i++) fs.writeFileSync(path.join(dir, `9000000000000-t-${i}.log`), "old");
  const file = spillToDir(dir, "new", { toolName: "t", toolCallId: "new" }, 1);
  assert.ok(file);
  assert.ok(fs.existsSync(file), "the file just written was deleted by retention");
});

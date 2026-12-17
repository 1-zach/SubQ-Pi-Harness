// node --test scripts/test/*.test.mjs
// scripts/check-audit-note.mjs: a note's "Files read whole" claims are checked against the root.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { checkNote } from "../check-audit-note.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const script = path.join(repo, "scripts", "check-audit-note.mjs");

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-note-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t) {
  const root = tempDir(t);
  fs.mkdirSync(path.join(root, "sub"));
  fs.writeFileSync(path.join(root, "a.ts"), "1\n2\n3\n");
  fs.writeFileSync(path.join(root, "sub", "b.ts"), "1\n2");
  return root;
}

const note = (bullets, notRead = "") => `# Audit note - x y (files read whole)

## Files read whole

${bullets}

## Checked and found sound

held.

## Not read

${notRead}
`;

test("a note whose counts are right has no error", (t) => {
  const root = fixture(t);
  assert.deepEqual(checkNote(note("- `a.ts` (3) - the a.\n- `sub/b.ts` (2) - the b."), root), {
    errors: [],
    warnings: [],
  });
});

test("a wrong line count and a missing file are errors", (t) => {
  const root = fixture(t);
  const { errors } = checkNote(note("- `a.ts` (4) - the a.\n- `gone.ts` (1) - gone."), root);
  assert.deepEqual(errors, [
    "a.ts: note says 4 lines, the file has 3",
    "gone.ts: not under the root",
  ]);
});

test("a file named as read and under Not read is an error", (t) => {
  const root = fixture(t);
  const { errors, warnings } = checkNote(note("- `a.ts` (3) - the a.", "- `a.ts` was not read."), root);
  assert.deepEqual(errors, ["a.ts: named as read and under Not read"]);
  assert.deepEqual(warnings, []);
});

test("a base name under Not read is a warning, and so is a missing count", (t) => {
  const root = fixture(t);
  const { errors, warnings } = checkNote(note("- `sub/b.ts` - the b.", "- `b.ts` was not read."), root);
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, ["sub/b.ts: no line count", "sub/b.ts: its base name is under Not read"]);
});

test("--prefix is where a note's paths start", (t) => {
  const root = fixture(t);
  const text = note("- `a.ts` (3) - the a.\n- `b.ts` (2) - the b.");
  assert.deepEqual(checkNote(text, root, "sub").errors, ["a.ts: not under the root"]);
  assert.deepEqual(checkNote(note("- `b.ts` (2) - the b."), root, "sub").errors, []);
});

test("a path outside the root is refused", (t) => {
  const root = fixture(t);
  assert.deepEqual(checkNote(note("- `../escape.ts` (1) - no."), root).errors, ["../escape.ts: outside the root"]);
});

test("the CLI exits 1 on an error, 0 clean, 2 without --root", (t) => {
  const root = fixture(t);
  const dir = tempDir(t);
  const good = path.join(dir, "good.md");
  const bad = path.join(dir, "bad.md");
  fs.writeFileSync(good, note("- `a.ts` (3) - the a."));
  fs.writeFileSync(bad, note("- `a.ts` (9) - the a."));
  assert.equal(spawnSync(process.execPath, [script, good, "--root", root]).status, 0);
  const failed = spawnSync(process.execPath, [script, bad, "--root", root], { encoding: "utf8" });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /note says 9 lines, the file has 3/);
  assert.equal(spawnSync(process.execPath, [script, good]).status, 2);
});

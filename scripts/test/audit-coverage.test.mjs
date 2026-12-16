// node --test scripts/test/*.test.mjs
// The audit coverage report: which source files a note has covered, counted by base name.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { byDirectory, mentioned, notesText, stale, uncovered, walk } from "../audit-coverage.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const script = path.join(repo, "scripts", "audit-coverage.mjs");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-cov-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const src = path.join(dir, "src");
  const notes = path.join(dir, "notes");
  fs.mkdirSync(path.join(src, "nested"), { recursive: true });
  fs.mkdirSync(path.join(src, "node_modules", "skip-me"), { recursive: true });
  fs.mkdirSync(notes);
  fs.writeFileSync(path.join(src, "a.ts"), "");
  fs.writeFileSync(path.join(src, "nested", "b.ts"), "");
  fs.writeFileSync(path.join(src, "c.js"), "");
  fs.writeFileSync(path.join(src, "node_modules", "skip-me", "d.ts"), "");
  fs.writeFileSync(path.join(notes, "x.md"), "read a.ts whole\n");
  return { dir, src, notes };
}

test("walk skips node_modules and takes only the asked extensions", (t) => {
  const { src } = fixture(t);
  const files = walk(src, [".ts"]).map((f) => path.basename(f));
  assert.deepEqual(files, ["a.ts", "b.ts"]);
});

test("a file counts as covered when a note names its base name", (t) => {
  const { src, notes } = fixture(t);
  assert.equal(notesText(notes).includes("a.ts"), true);
  const left = uncovered(src, [".ts"], notesText(notes)).map((f) => path.basename(f));
  assert.deepEqual(left, ["b.ts"]);
});

test("mentioned takes file-like names only, and stale finds the ones no file has", (t) => {
  const { src, notes } = fixture(t);
  const text = `${notesText(notes)} see b.ts and gone.ts, also *.test.ts and x.md\n`;
  assert.deepEqual(mentioned(text), ["a.ts", "b.ts", "gone.ts"]);
  assert.deepEqual(stale([src], [".ts"], text), ["gone.ts"]);
});

test("a missing notes directory covers nothing", (t) => {
  const { src, dir } = fixture(t);
  assert.equal(notesText(path.join(dir, "absent")), "");
  assert.equal(uncovered(src, [".ts"], "").length, 2);
});

test("the script reports counts and exits 0 whatever the count", (t) => {
  const { src, notes } = fixture(t);
  const out = execFileSync(process.execPath, [script, src, "--notes", notes, "--ext", "ts"], { encoding: "utf8" });
  assert.match(out, /1\/2 covered by notes/);
  assert.match(out, /not noted: nested\/b\.ts/);
  // The default extensions include .js, so the same tree is 1/3 without --ext.
  assert.match(execFileSync(process.execPath, [script, src, "--notes", notes], { encoding: "utf8" }), /1\/3 covered/);
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "audit-none-"));
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  const none = execFileSync(process.execPath, [script, empty], { encoding: "utf8" });
  assert.match(none, /0\/0 covered/);
});

test("byDirectory groups by the first segment, the most uncovered first", (t) => {
  const { dir, src, notes } = fixture(t);
  fs.mkdirSync(path.join(dir, "other"));
  fs.writeFileSync(path.join(dir, "other", "e.ts"), "");
  fs.writeFileSync(path.join(dir, "top.ts"), "");
  fs.writeFileSync(path.join(src, "z.ts"), "");
  const rows = byDirectory(dir, [".ts"], notesText(notes));
  assert.deepEqual(rows.map((r) => r.dir), ["src", ".", "other"]);
  const srcRow = rows.find((r) => r.dir === "src");
  assert.deepEqual(srcRow, { dir: "src", total: 3, covered: 1, uncovered: 2 });
  assert.deepEqual(rows.find((r) => r.dir === "."), { dir: ".", total: 1, covered: 0, uncovered: 1 });
});

test("the script prints groups with --groups and still emits valid JSON", (t) => {
  const { src, notes } = fixture(t);
  const out = execFileSync(process.execPath, [script, src, "--notes", notes, "--ext", "ts", "--groups"], { encoding: "utf8" });
  assert.match(out, /by directory under/);
  assert.match(out, /nested: 0\/1 covered \(1 left\)/);
  assert.match(out, /\.: 1\/1 covered \(0 left\)/);
  const json = JSON.parse(execFileSync(process.execPath, [script, src, "--notes", notes, "--ext", "ts", "--groups", "--json"], { encoding: "utf8" }));
  assert.equal(json.groups[0].groups[0].dir, "nested");
  assert.equal(json.stale, undefined);
});

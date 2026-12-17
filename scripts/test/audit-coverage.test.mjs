// node --test scripts/test/*.test.mjs
// The audit coverage report: which source files a note has covered, counted by base name.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { baselineDiff, byDirectory, coveredPaths, lineCount, mentioned, nextSlices, notesText, stale, uncovered, unreadFiles, walk, weakCovered, withoutNotRead } from "../audit-coverage.mjs";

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

test("a name in a note's Not read section is not coverage", (t) => {
  const { src, notes } = fixture(t);
  fs.writeFileSync(
    path.join(notes, "y.md"),
    "read a.ts whole\n\n## Not read\n\n`b.ts`, gone.ts and c.js were not read whole here.\n\n## Checked and found sound\n\nsee a.ts\n",
  );
  const text = notesText(notes);
  // b.ts is named only under Not read: it must stay uncovered, though it is mentioned.
  assert.equal(mentioned(text).includes("b.ts"), true);
  const left = uncovered(src, [".ts"], withoutNotRead(text)).map((f) => path.basename(f));
  assert.deepEqual(left, ["b.ts"]);
  // A name after the section still counts.
  assert.equal(withoutNotRead(text).includes("a.ts"), true);
  // stale still sees the whole text: gone.ts is named only under Not read.
  assert.equal(withoutNotRead(text).includes("gone.ts"), false);
  assert.equal(stale([src], [".ts"], text).includes("gone.ts"), true);
});

test("a Not read section ends at the next note's title, not at its first ## heading", () => {
  // Notes are concatenated, so a section that ran to the next "## " swallowed the next
  // note's title and intro: a name there was silently not coverage.
  const first = "read a.ts whole\n\n## Not read\n\nb.ts\n";
  const second = "# Second note\n\nintro names c.ts\n\n## Files read whole\n\n- d.ts\n";
  const kept = withoutNotRead(first + second);
  assert.equal(kept.includes("b.ts"), false);
  assert.equal(kept.includes("c.ts"), true);
  assert.equal(kept.includes("d.ts"), true);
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

test("weakCovered names only covered files whose base name another file shares", (t) => {
  const { src, notes } = fixture(t);
  fs.mkdirSync(path.join(src, "other"));
  fs.writeFileSync(path.join(src, "other", "a.ts"), "");
  // The note names a.ts once; both a.ts files count as covered, and only those are weak.
  assert.deepEqual(weakCovered(src, [".ts"], notesText(notes)), ["a.ts", path.join("other", "a.ts")]);
  // b.ts is unique: naming it is a strong match.
  assert.deepEqual(weakCovered(src, [".ts"], "b.ts"), []);
  // The caller passes the text without its Not read sections: a name there covers nothing, so nothing is weak.
  const raw = "b.ts\n\n## Not read\n\na.ts\n";
  assert.deepEqual(weakCovered(src, [".ts"], raw), ["a.ts", path.join("other", "a.ts")]);
  assert.deepEqual(weakCovered(src, [".ts"], withoutNotRead(raw)), []);
});

test("a weak match stops being weak once a note names a longer unique suffix", (t) => {
  const { dir, src } = fixture(t);
  fs.mkdirSync(path.join(src, "other"));
  fs.writeFileSync(path.join(src, "other", "a.ts"), "");
  // Both files are named a.ts, so a bare base name is weak for both...
  assert.deepEqual(weakCovered(dir, [".ts"], "a.ts"), [path.join("src", "a.ts"), path.join("src", "other", "a.ts")]);
  // ...and a path only one of them can have settles that one.
  assert.deepEqual(weakCovered(dir, [".ts"], "src/a.ts"), [path.join("src", "other", "a.ts")]);
  assert.deepEqual(weakCovered(dir, [".ts"], "other/a.ts"), [path.join("src", "a.ts")]);
});

test("the script prints weak matches only with --weak", (t) => {
  const { src, notes } = fixture(t);
  fs.mkdirSync(path.join(src, "other"));
  fs.writeFileSync(path.join(src, "other", "a.ts"), "");
  const run = (...args) => execFileSync(process.execPath, [script, src, "--notes", notes, "--ext", "ts", ...args], { encoding: "utf8" });
  assert.doesNotMatch(run(), /weak/);
  assert.match(run("--weak", "--quiet"), /weak \(shared base name\) under/);
  assert.match(run("--weak", "--quiet"), /weak: other\/a\.ts/);
  const plain = JSON.parse(run("--json"));
  assert.equal(plain.weak, undefined);
  const json = JSON.parse(run("--weak", "--json"));
  assert.deepEqual(json.weak[0].files, ["a.ts", path.join("other", "a.ts")]);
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

test("lineCount counts a last line without a newline", (t) => {
  const { src } = fixture(t);
  const file = path.join(src, "a.ts");
  assert.equal(lineCount(file), 0);
  fs.writeFileSync(file, "one\ntwo\n");
  assert.equal(lineCount(file), 2);
  fs.writeFileSync(file, "one\ntwo");
  assert.equal(lineCount(file), 2);
  assert.equal(lineCount(path.join(src, "absent.ts")), 0);
});

test("nextSlices ranks the unread directories by unread lines", (t) => {
  const { src, notes } = fixture(t);
  fs.mkdirSync(path.join(src, "other"));
  fs.writeFileSync(path.join(src, "nested", "b.ts"), "1\n2\n3\n");
  fs.writeFileSync(path.join(src, "c.js"), "1\n2\n3\n4\n5\n6\n7\n");
  fs.writeFileSync(path.join(src, "other", "deep.ts"), Array.from({ length: 10 }, () => "x").join("\n"));
  // a.ts is covered by the fixture's note; c.js is not a .ts; the rest are unread.
  assert.deepEqual(nextSlices(src, [".ts"], withoutNotRead(notesText(notes))), [
    { dir: "other", files: 1, lines: 10 },
    { dir: "nested", files: 1, lines: 3 },
  ]);
  // A name only under Not read is still unread, so it ranks.
  const raw = "a.ts\n\n## Not read\n\nnested/b.ts\n";
  assert.deepEqual(nextSlices(src, [".ts"], withoutNotRead(raw)).map((r) => r.dir), ["other", "nested"]);
  assert.deepEqual(nextSlices(src, [".ts"], withoutNotRead(raw), 1).map((r) => r.dir), ["other"]);
});

test("the script prints the next slices with --next and still emits valid JSON", (t) => {
  const { src, notes } = fixture(t);
  fs.writeFileSync(path.join(src, "nested", "b.ts"), "1\n2\n3\n");
  const run = (...args) => execFileSync(process.execPath, [script, src, "--notes", notes, "--ext", "ts", ...args], { encoding: "utf8" });
  assert.doesNotMatch(run(), /next by unread lines/);
  assert.match(run("--next", "--quiet"), /next by unread lines under/);
  assert.match(run("--next", "--quiet"), /3 lines in 1 file\(s\): nested/);
  const json = JSON.parse(run("--next", "--json"));
  assert.deepEqual(json.next[0].slices, [{ dir: "nested", files: 1, lines: 3 }]);
});

test("unreadFiles lists the unread files under a prefix with line counts, heaviest first", (t) => {
  const { src, notes } = fixture(t);
  fs.writeFileSync(path.join(src, "nested", "b.ts"), "1\n2\n3\n");
  fs.writeFileSync(path.join(src, "c.ts"), "1\n2\n");
  fs.writeFileSync(path.join(src, "other.ts"), "1\n2\n3\n4\n");
  const text = withoutNotRead(notesText(notes));
  // a.ts is covered by the fixture's note; c.js is not a .ts.
  assert.deepEqual(unreadFiles(src, [".ts"], text), [
    { file: "other.ts", lines: 4 },
    { file: "nested/b.ts", lines: 3 },
    { file: "c.ts", lines: 2 },
  ]);
  // The prefix selects one folder (a trailing slash is fine), and a file path selects one file.
  assert.deepEqual(unreadFiles(src, [".ts"], text, "nested"), [{ file: "nested/b.ts", lines: 3 }]);
  assert.deepEqual(unreadFiles(src, [".ts"], text, "nested/"), [{ file: "nested/b.ts", lines: 3 }]);
  assert.deepEqual(unreadFiles(src, [".ts"], text, "c.ts"), [{ file: "c.ts", lines: 2 }]);
  assert.deepEqual(unreadFiles(src, [".ts"], text, "nest"), []);
});

test("the script prints the unread files with --unread and still emits valid JSON", (t) => {
  const { src, notes } = fixture(t);
  fs.writeFileSync(path.join(src, "nested", "b.ts"), "1\n2\n3\n");
  const run = (...args) => execFileSync(process.execPath, [script, src, "--notes", notes, "--ext", "ts", ...args], { encoding: "utf8" });
  assert.doesNotMatch(run(), /unread under/);
  assert.match(run("--unread", "nested"), /unread under .*: 1 file\(s\), 3 lines/);
  assert.match(run("--unread", "nested"), /3\s+nested\/b\.ts/);
  const json = JSON.parse(run("--unread", "nested", "--json"));
  assert.deepEqual(json.unread[0].files, [{ file: "nested/b.ts", lines: 3 }]);
  assert.equal(json.next, undefined);
});

test("coveredPaths is the baseline set, relative and sorted", (t) => {
  const { src, notes } = fixture(t);
  assert.deepEqual(coveredPaths(src, [".ts"], notesText(notes)), ["a.ts"]);
});

test("baselineDiff names what became covered and what a note lost", (t) => {
  const { src, notes } = fixture(t);
  assert.deepEqual(baselineDiff(src, [".ts"], "read b.ts whole", ["a.ts"]), { added: ["nested/b.ts"], removed: ["a.ts"] });
  assert.deepEqual(baselineDiff(src, [".ts"], notesText(notes), ["a.ts"]), { added: [], removed: [] });
});

test("--save-baseline then --baseline reports the changes", (t) => {
  const { dir, src, notes } = fixture(t);
  const baseline = path.join(dir, "baseline.json");
  const run = (...args) => execFileSync(process.execPath, [script, src, "--notes", notes, "--ext", "ts", ...args], { encoding: "utf8" });
  run("--save-baseline", baseline);
  assert.deepEqual(JSON.parse(fs.readFileSync(baseline, "utf8")), { [src]: ["a.ts"] });
  assert.match(run("--baseline", baseline), /baseline under .*: 0 new, 0 gone/);
  fs.writeFileSync(path.join(notes, "x.md"), "nothing here\n");
  fs.writeFileSync(path.join(notes, "y.md"), "read b.ts whole\n");
  const out = run("--baseline", baseline);
  assert.match(out, /1 new, 1 gone/);
  assert.match(out, /new: nested\/b\.ts/);
  assert.match(out, /gone: a\.ts/);
  const json = JSON.parse(run("--baseline", baseline, "--json"));
  assert.deepEqual(json.baseline[0].added, ["nested/b.ts"]);
  assert.deepEqual(json.baseline[0].removed, ["a.ts"]);
});

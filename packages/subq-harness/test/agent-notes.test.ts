import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { NOTES_MARKER, readAgentNotes } from "../src/runtime/agent-notes.ts";

function dir(t: any) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "agent-notes-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  fs.mkdirSync(path.join(d, ".pi", "notes"), { recursive: true });
  return d;
}

test("notes are read in a fixed order and labelled", (t) => {
  const d = dir(t);
  fs.writeFileSync(path.join(d, ".pi", "notes", "findings.md"), "f");
  fs.writeFileSync(path.join(d, ".pi", "notes", "todo.md"), "t");
  const notes = readAgentNotes(d);
  assert.deepEqual(notes.included, ["todo.md", "findings.md"]);
  assert.match(notes.text, /SESSION NOTES/);
  assert.ok(notes.text.indexOf("todo.md") < notes.text.indexOf("findings.md"));
  assert.equal(readAgentNotes(path.join(d, "nowhere")).text, "");
});

test("each file and the whole section are capped", (t) => {
  const d = dir(t);
  fs.writeFileSync(path.join(d, ".pi", "notes", "todo.md"), "x".repeat(500));
  fs.writeFileSync(path.join(d, ".pi", "notes", "decisions.md"), "y".repeat(500));
  fs.writeFileSync(path.join(d, ".pi", "notes", "findings.md"), "z".repeat(500));
  const perFile = readAgentNotes(d, { maxPerFile: 100, maxTotal: 1000 });
  assert.equal(perFile.included.length, 3);
  for (const part of perFile.text.split("### ").slice(1)) assert.ok(part.length < 200, "each file is bounded");
  const total = readAgentNotes(d, { maxPerFile: 1000, maxTotal: 150 });
  assert.ok(total.chars <= 150);
  assert.ok(total.skipped.length >= 1, `skipped: ${total.skipped.join(",")}`);
  assert.match(NOTES_MARKER, /subq-notes/);
});

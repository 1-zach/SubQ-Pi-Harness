import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { collectNestedAgentsNotes, nestedAgentsSection } from "../src/runtime/nested-agents.ts";

function tree(t: any) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nested-agents-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files: Record<string, string> = {
    "AGENTS.md": "root rules are loaded by Pi already",
    "docs/AGENTS.md": "docs rules",
    "packages/a/AGENTS.md": "package a rules",
    "packages/a/deep/CLAUDE.md": "deep rules",
    "node_modules/x/AGENTS.md": "must be ignored",
    ".hidden/AGENTS.md": "must be ignored",
  };
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

test("collects the rules files below the root, shallowest first, ignoring vendored and hidden dirs", (t) => {
  const dir = tree(t);
  const result = collectNestedAgentsNotes(dir);
  assert.deepEqual(result.notes.map((n) => n.path), ["docs/AGENTS.md", "packages/a/AGENTS.md", "packages/a/deep/CLAUDE.md"]);
  assert.equal(result.notes[0]?.text, "docs rules");
  assert.equal(result.skipped, 0);
});

test("the file and character budgets are respected and reported", (t) => {
  const dir = tree(t);
  const two = collectNestedAgentsNotes(dir, { maxFiles: 2 });
  assert.equal(two.notes.length, 2);
  assert.equal(two.skipped, 1);
  const tiny = collectNestedAgentsNotes(dir, { maxChars: 12 });
  assert.equal(tiny.notes.length, 1);
  assert.ok(tiny.chars <= 12);
  assert.ok(tiny.skipped >= 1);
});

test("no nested rules gives an empty section", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nested-none-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "AGENTS.md"), "only the root");
  const result = collectNestedAgentsNotes(dir);
  assert.deepEqual(result.notes, []);
  assert.equal(nestedAgentsSection(result), "");
});

test("an untrusted project's notes are labelled as untrusted", (t) => {
  const dir = tree(t);
  const section = nestedAgentsSection(collectNestedAgentsNotes(dir), { untrusted: true });
  assert.match(section, /UNTRUSTED project content/);
  assert.doesNotMatch(section, /more specific file wins/);
});

test("the section names each file and says the specific one wins", (t) => {
  const dir = tree(t);
  const section = nestedAgentsSection(collectNestedAgentsNotes(dir));
  assert.match(section, /NESTED AGENTS NOTES/);
  assert.match(section, /### packages\/a\/AGENTS\.md/);
  assert.match(section, /more specific file wins/);
});

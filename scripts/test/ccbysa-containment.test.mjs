// node --test scripts/test/*.test.mjs
// The Trail of Bits skills are CC BY-SA 4.0 and stay contained: their text, and any
// fingerprint of it, exists only inside packages/subq-harness/skills-ccbysa.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CONTAINED = path.join("packages", "subq-harness", "skills-ccbysa");
const SKIP = new Set(["node_modules", ".git", "_workspace", "runs", "dist", ".wrangler", ".open-next"]);
// Files allowed to NAME the licence (never to quote it): the docs that mark the folder, as
// the owner requires, and the two scripts that generate or check that marking. Naming is
// not copying - the fingerprint test below is what catches copied TEXT.
const MAY_NAME_IT = new Set([
  path.join("packages", "subq-harness", ".npmignore"),
  path.join("scripts", "gen-skills-doc.mjs"),
  path.join("scripts", "test", "ccbysa-containment.test.mjs"),
]);
const LICENCE = /CC[ -]BY[ -]SA|Attribution-ShareAlike/i;

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

const contained = path.join(repo, CONTAINED);
const outside = walk(repo).filter((f) => !path.relative(repo, f).startsWith(CONTAINED));
const inside = walk(contained);

test("the licence is only NAMED where the folder is marked", () => {
  const bad = [];
  // A broken walk would make this pass having checked nothing.
  assert.ok(outside.length > 100, `only ${outside.length} files outside the marked folder`);
  for (const file of outside) {
    const rel = path.relative(repo, file);
    if (MAY_NAME_IT.has(rel) || rel.endsWith(".md")) continue; // a doc may name it; quoting is caught below
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (LICENCE.test(text)) bad.push(path.relative(repo, file));
  }
  assert.deepEqual(bad, [], "CC BY-SA text outside its folder (docs may describe and link, never quote)");
});

test("no file's text was copied out of the folder", () => {
  // A fingerprint of every distinctive line: if any appears elsewhere, text was copied.
  const hash = (line) => createHash("sha256").update(line.trim()).digest("hex").slice(0, 16);
  const prints = new Map();
  for (const file of inside) {
    if (!/\.(md|py|yaml|toml|txt|json)$/.test(file)) continue;
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      // Long enough to be distinctive, and not a generic markdown or code line.
      if (line.trim().length < 60) continue;
      if (/^(#|\||-{3,}|`{3,})/.test(line.trim())) continue;
      prints.set(hash(line), path.relative(repo, file));
    }
  }
  assert.ok(prints.size > 200, `only ${prints.size} fingerprints; the reader is broken`);
  const leaks = [];
  for (const file of outside) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (line.trim().length < 60) continue;
      const from = prints.get(hash(line));
      if (from) leaks.push(`${path.relative(repo, file)} copies a line from ${from}`);
    }
  }
  assert.deepEqual(leaks.slice(0, 5), []);
});

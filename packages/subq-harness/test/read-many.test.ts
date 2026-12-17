import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { expandPaths, readMany, registerReadManyTool, renderReadMany } from "../src/tools/read-many.ts";

function tree(t: any) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "read-many-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "src", "deep"), { recursive: true });
  fs.mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "a.txt"), "one\ntwo\n");
  fs.writeFileSync(path.join(root, "src", "deep", "b.txt"), "three\n");
  fs.writeFileSync(path.join(root, "node_modules", "pkg", "x.js"), "ignored\n");
  fs.writeFileSync(path.join(root, "big.txt"), "x".repeat(5_000));
  fs.writeFileSync(path.join(root, "bin.dat"), Buffer.from([0x41, 0x00, 0x42]));
  return root;
}

test("paths expand from files, directories and globs, never outside the tree", (t) => {
  const root = tree(t);
  assert.deepEqual(expandPaths(root, ["src"]), ["src/a.txt", "src/deep/b.txt"]);
  assert.deepEqual(expandPaths(root, ["*.txt"]), ["big.txt"], "a glob without / is root-level only");
  assert.deepEqual(expandPaths(root, ["**/*.txt"]), ["big.txt", "src/a.txt", "src/deep/b.txt"]);
  assert.deepEqual(expandPaths(root, ["../outside"]), []);
  assert.deepEqual(expandPaths(root, ["src", "src/a.txt"]), ["src/a.txt", "src/deep/b.txt"], "deduplicated");
});

test("the read is capped, numbered, and reports what it skipped", (t) => {
  const root = tree(t);
  const result = readMany(root, ["src", "big.txt", "bin.dat"], { maxTokens: 1_000 });
  // big.txt comes first and eats the whole 4,000-char budget, so the rest is skipped by budget.
  assert.deepEqual(result.files.map((f) => f.path), ["big.txt"]);
  assert.ok(result.totalChars <= 4_000 + 10);
  assert.ok(result.skipped.some((s) => s.path === "src/a.txt" && /token budget/.test(s.reason)));
  assert.equal(result.files[0]!.truncated, true, "the 5,000-char file hits the cap");
  const wide = readMany(root, ["bin.dat"], { maxTokens: 100_000 });
  assert.ok(wide.skipped.some((s) => s.path === "bin.dat" && /binary/.test(s.reason)));
  const text = renderReadMany(result);
  assert.match(text, /^## big\.txt \(truncated\)/m);
  assert.match(text, /^    1\t/m, "lines are numbered");
  assert.match(text, /Skipped:/);

  assert.match(text, /Read 1 file\(s\)/);
});

test("the read_many tool numbers the files it reads", async (t) => {
  const root = tree(t);
  let def: any;
  registerReadManyTool({ registerTool: (d: any) => (def = d) } as any);
  const out = await def.execute("c1", { paths: ["src"] }, undefined, undefined, { cwd: root });
  assert.match(out.content[0].text, /## src\/a\.txt/);
  assert.match(out.content[0].text, /    1\tone/);
  assert.deepEqual(out.details.files, ["src/a.txt", "src/deep/b.txt"]);
});

test("a truncated file never ends inside a surrogate pair", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "read-many-surrogate-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // 3 ASCII chars first, so the emoji file gets an odd number of UTF-16 units.
  fs.writeFileSync(path.join(root, "a-small.txt"), "abc");
  fs.writeFileSync(path.join(root, "emoji.txt"), "😀".repeat(3_000));
  const result = readMany(root, ["emoji.txt", "a-small.txt"], { maxTokens: 1_000 });
  const emoji = result.files.find((f) => f.path === "emoji.txt")!;
  assert.equal(emoji.truncated, true);
  assert.equal(emoji.text.length % 2, 0, "an even number of UTF-16 units: no half of a surrogate pair at the cut");
  assert.ok([...emoji.text].every((ch) => ch.length === 2), "every kept character is a whole astral code point");
});

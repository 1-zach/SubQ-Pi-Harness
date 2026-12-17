import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { draftAgentsMd, writeAgentsMd } from "../src/runtime/init-agents.ts";

function tree(t: any) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "init-agents-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "docs"));
  fs.mkdirSync(path.join(dir, "src", "deep"), { recursive: true });
  fs.mkdirSync(path.join(dir, "one"));
  fs.mkdirSync(path.join(dir, ".pi"));
  fs.mkdirSync(path.join(dir, "node_modules", "x"), { recursive: true });
  fs.writeFileSync(path.join(dir, "docs", "a.md"), "# a");
  fs.writeFileSync(path.join(dir, "docs", "b.md"), "# b");
  fs.writeFileSync(path.join(dir, "src", "one.ts"), "1");
  fs.writeFileSync(path.join(dir, "src", "deep", "two.ts"), "2");
  fs.writeFileSync(path.join(dir, "one", "only.ts"), "1");
  fs.writeFileSync(path.join(dir, "node_modules", "x", "junk.js"), "x");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "node --test", lint: "oxlint", build: "tsc", dev: "watch" } }));
  fs.writeFileSync(path.join(dir, ".pi", "settings.json"), JSON.stringify({ subqHarness: { verify: ["node --test test/"] } }));
  fs.writeFileSync(path.join(dir, "README.md"), "# demo\n\n[![ci](x)](y)\n\nA tiny demo project.\n\nMore detail.\n");
  return dir;
}

test("the draft reads the real tree: gate commands, docs and directory sizes", (t) => {
  const dir = tree(t);
  const draft = draftAgentsMd(dir);
  assert.equal(draft.path, path.join(dir, "AGENTS.md"));
  assert.equal(draft.exists, false);
  assert.match(draft.content, /# AGENTS\.md - init-agents-/);
  assert.match(draft.content, /`node --test test\/`/);
  assert.match(draft.content, /`npm run test`/);
  assert.match(draft.content, /`npm run lint`/);
  assert.match(draft.content, /`npm run build`/);
  assert.doesNotMatch(draft.content, /npm run dev/);
  assert.match(draft.content, /`src\/` \(2 files\)/);
  assert.match(draft.content, /`one\/` \(1 file\)/);
  assert.doesNotMatch(draft.content, /node_modules/);
  assert.match(draft.content, /`docs\/a\.md`/);
  // The README's first prose line says what the project is; badges and
  // headings are skipped and only that one line is taken.
  assert.match(draft.content, /A tiny demo project\./);
  assert.doesNotMatch(draft.content, /More detail|\[!\[ci\]/);
  assert.match(draft.content, /`docs\/b\.md`/);
});

test("writing refuses to overwrite, and --force replaces", (t) => {
  const dir = tree(t);
  const first = writeAgentsMd(dir);
  assert.equal(first.written, true);
  assert.ok(fs.existsSync(path.join(dir, "AGENTS.md")));
  fs.writeFileSync(path.join(dir, "AGENTS.md"), "hand written");
  const second = writeAgentsMd(dir);
  assert.equal(second.written, false);
  assert.match(String(second.reason), /already exists/);
  assert.equal(fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8"), "hand written");
  assert.equal(writeAgentsMd(dir, { force: true }).written, true);
  assert.match(fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8"), /# AGENTS\.md/);
});

test("a string verify command is kept, and a corrupt .pi settings is called out", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "init-verify-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, ".pi"));
  fs.writeFileSync(path.join(dir, ".pi", "settings.json"), JSON.stringify({ subqHarness: { verify: "node --test" } }));
  assert.match(draftAgentsMd(dir).content, /`node --test`/);
  fs.writeFileSync(path.join(dir, ".pi", "settings.json"), "{ broken");
  const draft = draftAgentsMd(dir);
  assert.match(draft.content, /WARNING: \.pi\/settings\.json exists but is not valid JSON/);
});

test("a corrupt package.json is called out instead of looking absent", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "init-broken-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "package.json"), '{ "scripts": { "test": "x" ');
  const draft = draftAgentsMd(dir);
  assert.match(draft.content, /WARNING: package\.json exists but is not valid JSON/);
  assert.doesNotMatch(draft.content, /No test\/lint\/typecheck command was detected/);
});

test("an unwritable directory reports why instead of throwing", { skip: process.platform === "win32" ? "POSIX permissions" : process.getuid?.() === 0 ? "running as root" : false }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "init-ro-"));
  t.after(() => {
    fs.chmodSync(dir, 0o700);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.chmodSync(dir, 0o500);
  const r = writeAgentsMd(dir);
  assert.equal(r.written, false);
  assert.ok(r.reason);
});

test("an empty directory gets a minimal draft that admits there is no gate", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "init-empty-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const draft = draftAgentsMd(dir);
  assert.match(draft.content, /No test\/lint\/typecheck command was detected/);
  assert.doesNotMatch(draft.content, /## Where to look/);
});

test("a README with no prose adds nothing, and a huge line is capped", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "init-readme-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "README.md"), "# only a heading\n\n```\ncode\n```\n");
  assert.doesNotMatch(draftAgentsMd(dir).content, /only a heading|```/);
  fs.writeFileSync(path.join(dir, "README.md"), `# t\n\n${"x".repeat(300)}\n`);
  const capped = draftAgentsMd(dir).content;
  assert.match(capped, new RegExp(`${"x".repeat(197)}\\.\\.\\.`));
  assert.doesNotMatch(capped, new RegExp("x{201}"));
});

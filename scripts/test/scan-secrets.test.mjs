// node --test scripts/test/*.test.mjs
// The secret scanner is the pre-commit gate, so prove it reads the right content
// in every mode and catches the shapes it is meant to. Each test builds a
// throwaway git repo; nothing here touches the real one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const SCAN = path.resolve(here, "..", "scan-secrets.mjs");
// Built at runtime so this file never contains a key-shaped literal itself.
const ANTHROPIC_KEY = `sk-ant-${"A".repeat(24)}`;

function tempRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scan-secrets-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout;
  };
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "test");
  git("config", "commit.gpgsign", "false");
  return { dir, git };
}

function scan(dir, ...args) {
  const r = spawnSync(process.execPath, [SCAN, ...args], { cwd: dir, encoding: "utf8" });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

function write(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}

test("staged: a key in a new file is caught", (t) => {
  const { dir, git } = tempRepo(t);
  write(dir, "config.json", JSON.stringify({ api: ANTHROPIC_KEY }));
  git("add", "config.json");
  const r = scan(dir);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /Anthropic key/);
});

test("staged: ordinary changes pass", (t) => {
  const { dir, git } = tempRepo(t);
  write(dir, "readme.md", "# hello\n");
  git("add", "readme.md");
  const r = scan(dir);
  assert.equal(r.code, 0, r.out);
});

test("staged: a forbidden file name is caught even when its content is clean", (t) => {
  const { dir, git } = tempRepo(t);
  write(dir, "auth.json", "{}\n");
  git("add", "auth.json");
  const r = scan(dir);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /auth\.json: forbidden file/);
});

test("staged: a renamed file's new content is scanned", (t) => {
  const { dir, git } = tempRepo(t);
  // Big enough that git detects the rename (R) after a small edit.
  write(dir, "a.json", JSON.stringify({ note: "x".repeat(400) }));
  git("add", "a.json");
  git("commit", "-q", "-m", "add a");
  git("mv", "a.json", "b.json");
  fs.appendFileSync(path.join(dir, "b.json"), `\n${JSON.stringify({ api: ANTHROPIC_KEY })}\n`);
  git("add", "-A");
  const r = scan(dir);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /Anthropic key/);
});

test("--all: tracked content is scanned", (t) => {
  const { dir, git } = tempRepo(t);
  write(dir, "base.txt", "clean\n");
  git("add", "base.txt");
  git("commit", "-q", "-m", "base");
  write(dir, "leak.txt", ANTHROPIC_KEY);
  git("add", "leak.txt");
  git("commit", "-q", "-m", "leak");
  const r = scan(dir, "--all");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /leak\.txt/);
});

test("--history: a secret removed later is still found, and a clean history passes", (t) => {
  const { dir, git } = tempRepo(t);
  write(dir, "x.txt", ANTHROPIC_KEY);
  git("add", "x.txt");
  git("commit", "-q", "-m", "add");
  git("rm", "-q", "x.txt");
  git("commit", "-q", "-m", "remove");
  const r = scan(dir, "--history");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /Anthropic key/);

  const clean = tempRepo(t);
  write(clean.dir, "ok.txt", "nothing here\n");
  clean.git("add", "ok.txt");
  clean.git("commit", "-q", "-m", "ok");
  const c = scan(clean.dir, "--history");
  assert.equal(c.code, 0, c.out);
});

// A fixed random-looking token (upper + lower + digits, 5.00 bits/char): a
// random one occasionally falls under the 4.5 threshold and made this flaky.
const RANDOM_TOKEN = "Zx9Kq2Lm7Rt4Vw8Bp3Nc6Hd1Fg5Js0Tq7Uy1";

test("staged: a high-entropy token is caught by the entropy check", (t) => {
  const { dir, git } = tempRepo(t);
  write(dir, "cfg.ts", `export const blob = "${RANDOM_TOKEN}";\n`);
  git("add", "cfg.ts");
  const r = scan(dir);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /high-entropy string/);
});

test("entropy: markdown and plain hex hashes are not flagged", (t) => {
  const { dir, git } = tempRepo(t);
  write(dir, "notes.md", `See https://example.com/Some-Random-Path-1234567890abcDEF\n`);
  write(dir, "hashes.txt", `${"a1b2c3d4".repeat(5)}\n`);
  git("add", "notes.md", "hashes.txt");
  const r = scan(dir);
  assert.equal(r.code, 0, r.out);
});

test("--all: a staged new file is scanned, not just what is in HEAD", (t) => {
  const { dir, git } = tempRepo(t);
  write(dir, "clean.txt", "no secret here\n");
  git("add", "clean.txt");
  git("commit", "-q", "-m", "init");
  write(dir, "leak.txt", JSON.stringify({ api: ANTHROPIC_KEY }));
  git("add", "leak.txt");
  const r = scan(dir, "--all");
  assert.equal(r.code, 1, `a staged secret must fail --all: ${r.out}`);
  assert.match(r.out, /leak\.txt: Anthropic key/);
  assert.doesNotMatch(r.out, /fatal:/, "no git error leaks into the gate output");
});

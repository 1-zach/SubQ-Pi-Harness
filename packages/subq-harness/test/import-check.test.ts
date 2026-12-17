import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { importSpecifiers, packageName, unresolvedImports } from "../src/runtime/import-check.ts";

const exists = (set: string[]) => (p: string) => set.includes(p);

test("every import form is found, once", () => {
  const text = [
    'import a from "pkg-a";',
    'import { b } from "pkg-b/sub";',
    'import "side-effect";',
    'export { c } from "./c.ts";',
    'const d = await import("pkg-d");',
    'import e from "pkg-a";',
  ].join("\n");
  assert.deepEqual(importSpecifiers(text).sort(), ["./c.ts", "pkg-a", "pkg-b/sub", "pkg-d", "side-effect"]);
  assert.equal(importSpecifiers("const x = 1;").length, 0);
});

test("a bare module resolves by its package name; relative ones by file or index", () => {
  assert.equal(packageName("@scope/pkg/sub/path"), "@scope/pkg");
  assert.equal(packageName("left-pad/x"), "left-pad");
  // Platform paths: on Windows path.resolve("/repo") is "<drive>:\repo", and the
  // resolver works with what path.resolve gives, so the stubbed files must too.
  const repo = path.resolve("/repo");
  const file = path.join(repo, "src", "app.ts");
  const bad = unresolvedImports(file, 'import a from "left-pad"; import b from "ghost"; import c from "./sib.ts"; import d from "./nope"; import e from "node:fs";', {
    declared: new Set(["left-pad"]),
    exists: exists([path.join(repo, "src", "sib.ts")]),
  });
  assert.deepEqual(bad, ["ghost", "./nope"]);
});

test("the note is one line and names what does not resolve", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "imports-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { left: "1.0.0" } }));
  fs.mkdirSync(path.join(root, "node_modules", "left"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "sib.ts"), "");
  const good = 'import a from "left"; import b from "./sib.ts";';
  const bad = 'import a from "left"; import b from "./missing.ts";';
  assert.equal(importNoteFor(root, "src/app.ts", good), "");
  assert.match(importNoteFor(root, "src/app.ts", bad), /^UNRESOLVED IMPORTS: \.\/missing\.ts$/);
  fs.rmSync(path.join(root, "node_modules", "left"), { recursive: true, force: true });
  assert.match(importNoteFor(root, "src/app.ts", good), /DECLARED BUT NOT INSTALLED: left/);
});

// importNote is exercised through the path it takes in the harness.
import { importNote as importNoteFn } from "../src/runtime/import-check.ts";
const importNoteFor = (root: string, file: string, text: string) => importNoteFn(root, file, text);

test("with no manifest every bare import is suspect", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "imports-none-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.match(importNoteFn(root, "a.ts", 'import x from "anything";'), /UNRESOLVED IMPORTS: anything/);
});

test("relative imports resolve by extension, index file and absolute path", () => {
  const repo = path.resolve("/repo");
  const file = path.join(repo, "src", "app.ts");
  const present = [path.join(repo, "src", "plain.ts"), path.join(repo, "src", "dir", "index.ts"), path.join(repo, "src", "abs.js")];
  const options = { declared: new Set<string>(), exists: exists(present) };
  // An absolute specifier is written with forward slashes, as source code writes it.
  const absolute = path.join(repo, "src", "abs.js").split(path.sep).join("/");
  const text = `import a from "./plain"; import b from "./dir"; import c from "${absolute}"; import d from "./really-missing";`;
  assert.deepEqual(unresolvedImports(file, text, options), ["./really-missing"]);
});

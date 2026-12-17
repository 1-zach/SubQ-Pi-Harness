import assert from "node:assert/strict";
import { test } from "node:test";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { affectedTests, listTests, runImpact } from "../src/runtime/impact.ts";

const files = [
  { path: "test/a.test.ts", text: 'import { x } from "../src/a.ts";' },
  { path: "test/b.test.ts", text: 'import { y } from "../src/b";' },
  { path: "src/a.test.ts", text: "// colocated" },
  { path: "test/c.test.ts", text: 'import fs from "node:fs";' },
];

test("a test covers a file when it imports it, by extension or without", () => {
  assert.deepEqual(affectedTests("src/a.ts", files), ["src/a.test.ts", "test/a.test.ts"]);
  assert.deepEqual(affectedTests("src/b.ts", files), ["test/b.test.ts"]);
  assert.deepEqual(affectedTests("src/c.ts", files), []);
  assert.deepEqual(affectedTests("src/a.ts", files, { max: 1 }).length, 1);
});

test("runImpact runs only the affected tests and returns the tail", () => {
  const calls: string[] = [];
  const impact = runImpact({
    root: "/repo",
    edited: "src/b.ts",
    command: "node --test",
    tests: files,
    exec: (command) => {
      calls.push(command);
      return { status: 1, stdout: "not ok 1 - b", stderr: "" };
    },
  });
  assert.deepEqual(impact?.files, ["test/b.test.ts"]);
  assert.equal(calls[0], 'node --test "test/b.test.ts"');
  assert.equal(impact?.code, 1);
  assert.match(String(impact?.tail), /not ok 1 - b/);
  assert.equal(runImpact({ root: "/repo", edited: "src/c.ts", command: "node --test", tests: files, exec: () => ({ status: 0, stdout: "", stderr: "" }) }), undefined);
});

test("listTests finds test files under a tree and skips vendored dirs", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "impact-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "node_modules", "x"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "a.test.ts"), "import x from './a.ts';");
  fs.writeFileSync(path.join(root, "src", "a.ts"), "export default 1;");
  fs.writeFileSync(path.join(root, "node_modules", "x", "b.test.js"), "ignored");
  const tests = listTests(root);
  assert.deepEqual(tests.map((f) => f.path), ["src/a.test.ts"]);
  assert.deepEqual(affectedTests("src/a.ts", tests), ["src/a.test.ts"]);
  // No runner in this environment is reported, not silently dropped.
  const impact = runImpact({ root, edited: "src/a.ts", command: "node --test", tests });
  assert.equal(impact?.code, null);
  assert.match(String(impact?.tail), /no runner/);
});

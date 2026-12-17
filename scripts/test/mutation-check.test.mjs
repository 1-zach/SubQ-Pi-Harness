import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { layoutFor, run, sourceFiles, testCandidates } from "../mutation-check.mjs";

const ROOT = path.resolve(import.meta.dirname, "../..");

test("sourceFiles keeps mutable sources and drops tests, docs, declarations and unknown trees", () => {
  assert.deepEqual(
    sourceFiles([
      "packages/subq-harness/src/index.ts",
      "packages/subq-harness/test/index.test.ts",
      "scripts/mutate.mjs",
      "scripts/test/mutate.test.mjs",
      "docs/x.ts",
      "packages/subq-harness/src/types.d.ts",
      "README.md",
    ]),
    ["packages/subq-harness/src/index.ts", "scripts/mutate.mjs"],
  );
});

test("layoutFor maps each tree to its own test dir", () => {
  assert.equal(layoutFor("scripts/mutate.mjs")?.test, "scripts/test");
  assert.equal(layoutFor("bin/pi-rpc-worker.mjs")?.test, "bin/test");
  assert.equal(layoutFor("packages/subq-harness/src/ui/web-panel.ts")?.test, "packages/subq-harness/test");
  assert.equal(layoutFor("evals/lib/fixture.mjs")?.test, "evals/test");
  assert.equal(layoutFor("install/merge-config.mjs")?.test, "install/test");
  assert.equal(layoutFor("docs/x.ts"), undefined);
  assert.equal(layoutFor("scripts/test/mutate.test.mjs"), undefined);
});

test("testCandidates prefers the exact test and falls back to same-base siblings", () => {
  assert.deepEqual(testCandidates(ROOT, "packages/subq-harness/src/index.ts"), ["packages/subq-harness/test/index.test.ts"]);
  assert.deepEqual(testCandidates(ROOT, "scripts/mutate.mjs"), ["scripts/test/mutate.test.mjs"]);
  assert.deepEqual(testCandidates(ROOT, "packages/subq-harness/src/ui/web-panel.ts"), [
    "packages/subq-harness/test/web-panel-empty.test.ts",
    "packages/subq-harness/test/web-panel-live.test.ts",
    "packages/subq-harness/test/web-panel-mode.test.ts",
    "packages/subq-harness/test/web-panel-sse.test.ts",
  ]);
  assert.deepEqual(testCandidates(ROOT, "packages/subq-harness/src/no-such-module.ts"), []);
});

test("run mutates only the changed lines and reports survivors until they are killed", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mutation-check-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "src"));
  fs.mkdirSync(path.join(dir, "test"));
  const layout = [{ source: "src", test: "test" }];
  const math = path.join(dir, "src", "math.mjs");
  const mathTest = path.join(dir, "test", "math.test.mjs");
  fs.writeFileSync(math, "export const add = (a, b) => a + b;\n");
  fs.writeFileSync(mathTest, 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { add } from "../src/math.mjs";\ntest("add", () => { assert.equal(typeof add(1, 2), "number"); });\n');
  const g = (...args) => {
    const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  };
  g("init", "-q");
  g("config", "user.email", "t@t");
  g("config", "user.name", "t");
  g("add", ".");
  g("commit", "-qm", "base");

  // A new line the test never exercises: its `&& -> ||` mutant survives.
  fs.writeFileSync(math, "export const add = (a, b) => a + b;\nexport const both = (a, b) => a && b;\n");
  const first = run({ root: dir, since: "HEAD", layout });
  assert.equal(first.files.length, 1);
  assert.deepEqual(first.survivors.map((s) => [s.line, s.op, s.to]), [[2, "&&", "||"]]);

  // Kill it and the same diff is clean.
  fs.writeFileSync(mathTest, 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { add, both } from "../src/math.mjs";\ntest("math", () => { assert.equal(add(1, 2), 3); assert.equal(both(1, 0), 0); });\n');
  const second = run({ root: dir, since: "HEAD", layout });
  assert.deepEqual(second.survivors, []);
});

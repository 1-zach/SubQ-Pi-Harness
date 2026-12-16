import assert from "node:assert/strict";
import { test } from "node:test";

import { classify, failedTests, parseArgs } from "../flake-hunt.mjs";

test("classify separates a flake from an always-failing test", () => {
  const runs = [new Set(["always", "sometimes"]), new Set(["always"]), new Set(["always", "sometimes"])];
  const out = classify(runs);
  assert.deepEqual(out.always, ["always"]);
  assert.deepEqual(out.flaky, ["sometimes"]);
  assert.equal(out.counts.get("sometimes"), 2);
  assert.deepEqual(classify([new Set(), new Set()]), { runs: 2, always: [], flaky: [], counts: new Map() });
});

test("failedTests reads TAP and ignores todo/skip suffixes", () => {
  const tap = ["ok 1 - fine", "not ok 2 - broken thing # TODO later", "not ok 3 - really broken", "  # Subtest: nested", "not ok 4 - nested case"].join("\n");
  assert.deepEqual([...failedTests(tap)].sort(), ["broken thing", "nested case", "really broken"]);
});

test("parseArgs validates runs and needs a file", () => {
  assert.deepEqual(parseArgs(["--runs", "5", "a.test.ts"]), { runs: 5, files: ["a.test.ts"] });
  assert.deepEqual(parseArgs(["a", "b"]), { runs: 3, files: ["a", "b"] });
  assert.throws(() => parseArgs(["--runs", "0", "a"]), /--runs/);
  assert.throws(() => parseArgs(["--runs", "999", "a"]), /--runs/);
  assert.throws(() => parseArgs(["--bogus", "a"]), /unknown option/);
  assert.throws(() => parseArgs(["--runs", "2"]), /at least one/);
});

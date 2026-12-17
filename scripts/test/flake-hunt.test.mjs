import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { classify, failedTests, namePattern, orderDependent, parseArgs } from "../flake-hunt.mjs";

const HUNT = fileURLToPath(new URL("../flake-hunt.mjs", import.meta.url));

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
  assert.deepEqual(parseArgs(["--runs", "5", "a.test.ts"]), { runs: 5, files: ["a.test.ts"], json: false });
  assert.deepEqual(parseArgs(["a", "b"]), { runs: 3, files: ["a", "b"], json: false });
  assert.deepEqual(parseArgs(["--json", "a"]), { runs: 3, files: ["a"], json: true });
  assert.throws(() => parseArgs(["--runs", "0", "a"]), /--runs/);
  assert.throws(() => parseArgs(["--runs", "999", "a"]), /--runs/);
  assert.throws(() => parseArgs(["--bogus", "a"]), /unknown option/);
  assert.throws(() => parseArgs(["--runs", "2"]), /at least one/);
});

test("namePattern escapes regex characters", () => {
  assert.equal(namePattern("a test (with) 1 + 2 [x]"), "a test \\(with\\) 1 \\+ 2 \\[x\\]");
});

test("orderDependent: passes alone is OD, fails alone is NOD", () => {
  assert.equal(orderDependent([]), "unknown");
  assert.equal(orderDependent([false, false, false]), "OD");
  assert.equal(orderDependent([false, true, false]), "NOD");
});

test("an end-to-end hunt classifies an order-dependent and a standalone flake", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flake-hunt-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // A counter on disk makes each run alternate, so both tests are flaky but for
  // different reasons: the OD victim only fails after the poisoner ran, the NOD
  // victim fails on its own odd runs.
  const counter = (file) => `const f = new URL(${JSON.stringify(file)}, import.meta.url);
const bump = () => { const n = Number(require_fs.existsSync(f) ? require_fs.readFileSync(f, "utf8") : 0) + 1; require_fs.writeFileSync(f, String(n)); return n; };`;
  const prelude = `import assert from "node:assert/strict";
import { test } from "node:test";
import * as require_fs from "node:fs";
`;
  fs.writeFileSync(
    path.join(dir, "od.test.mjs"),
    `${prelude}${counter("od-count.txt")}
test("od poisoner sets shared state", () => { globalThis.__odPoison = bump() % 2 === 1; });
test("od victim needs clean state", () => { assert.ok(!globalThis.__odPoison); });
`,
  );
  fs.writeFileSync(
    path.join(dir, "nod.test.mjs"),
    `${prelude}${counter("nod-count.txt")}
test("nod victim fails on its own", () => { assert.equal(bump() % 2, 0); });
`,
  );
  const r = spawnSync(process.execPath, [HUNT, "--runs", "2", "--json", path.join(dir, "od.test.mjs"), path.join(dir, "nod.test.mjs")], { encoding: "utf8" });
  assert.equal(r.status, 1, `expected exit 1, got ${r.status}: ${r.stderr}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.runs, 2);
  assert.equal(out.exitCode, 1);
  const byName = new Map(out.flaky.map((f) => [f.name, f]));
  assert.equal(byName.get("od victim needs clean state")?.orderDependent, "OD");
  assert.equal(byName.get("nod victim fails on its own")?.orderDependent, "NOD");
  assert.equal(byName.get("od victim needs clean state")?.failed, 1);
});

test("a clean suite exits 0 and reports nothing", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flake-hunt-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "clean.test.mjs"), `import { test } from "node:test";\ntest("fine", () => {});\n`);
  const r = spawnSync(process.execPath, [HUNT, "--runs", "2", path.join(dir, "clean.test.mjs")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /2 runs: 0 flaky, 0 always failing/);
});

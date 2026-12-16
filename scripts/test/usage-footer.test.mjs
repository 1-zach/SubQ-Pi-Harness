// Unit tests for the pure helpers of the installed usage-footer extension.
// They live in the JS suite on purpose: the extension is a .ts file under
// config/extensions (no package.json), so the harness tsconfig's
// verbatimModuleSyntax would classify it as CommonJS and reject its exports.
// Node runs it through type stripping here.
import assert from "node:assert/strict";
import { test } from "node:test";

let helpers;
try {
  helpers = await import("../../config/extensions/usage-footer.ts");
} catch {
  helpers = undefined;
}
const skip = helpers ? false : "host packages not installed (npm install at the repo root)";
const { toU, fmtTok, fmtU, fmtDur, shortModel } = helpers ?? {};

test("toU normalizes both usage shapes and rejects empty ones", { skip }, () => {
  assert.deepEqual(toU({ input: 10, output: 5, cacheRead: 2, cacheWrite: 1, cost: { total: 0.25 } }), {
    input: 10,
    output: 5,
    cacheRead: 2,
    cacheWrite: 1,
    cost: 0.25,
  });
  assert.deepEqual(toU({ input: 1, cost: 0.5 }), { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.5 });
  assert.equal(toU({}), undefined);
  assert.equal(toU(undefined), undefined);
  assert.equal(toU({ cost: { total: 0 } }), undefined);
});

test("fmtTok abbreviates by magnitude", { skip }, () => {
  assert.equal(fmtTok(999), "999");
  assert.equal(fmtTok(1_500), "1.5k");
  assert.equal(fmtTok(10_000), "10k");
  assert.equal(fmtTok(1_500_000), "1.5M");
  assert.equal(fmtTok(12_000_000), "12M");
  // Near the boundary, rounding must not print "1000k".
  assert.equal(fmtTok(999_499), "999k");
  assert.equal(fmtTok(999_999), "1.0M");
});

test("fmtU shows cost, input and output, and cache only when asked", { skip }, () => {
  const u = { input: 1_500, output: 200, cacheRead: 100, cacheWrite: 50, cost: 0.5 };
  assert.equal(fmtU(u), "$0.500 ↑1.5k ↓200");
  assert.equal(fmtU(u, { cache: true }), "$0.500 ↑1.5k ↓200 R100 W50");
});

test("fmtDur formats minutes and hours", { skip }, () => {
  assert.equal(fmtDur(0), "0:00");
  assert.equal(fmtDur(65_000), "1:05");
  assert.equal(fmtDur(3_665_000), "1:01:05");
});

test("shortModel keeps the model id and handles a missing one", { skip }, () => {
  assert.equal(shortModel("anthropic/claude-sonnet-5-5"), "claude-sonnet-5-5");
  assert.equal(shortModel(undefined), "?");
});

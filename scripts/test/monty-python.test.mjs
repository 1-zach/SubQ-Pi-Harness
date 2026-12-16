// node --test scripts/test/*.test.mjs
// toPlain is the JSON-safe view of what Monty returns; it is pure, so it is
// tested without the sandbox (which is optional and not installed here).
import assert from "node:assert/strict";
import { test } from "node:test";

// The extension imports a host package (typebox), so a bare worktree without
// node_modules must skip rather than fail the gate.
let toPlain;
let skip = false;
try {
  ({ toPlain } = await import("../../config/extensions/monty-python.ts"));
} catch (error) {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  skip = "host packages not installed (npm install at the repo root)";
}

test("toPlain turns the Python-ish values JSON can hold into plain ones", { skip }, () => {
  assert.equal(toPlain(1), 1);
  assert.equal(toPlain("x"), "x");
  assert.equal(toPlain(true), true);
  assert.equal(toPlain(null), null);
  assert.equal(toPlain(undefined), null, "undefined is not JSON, so it becomes null");
  assert.equal(toPlain(10n), "10", "a BigInt is a string, not a lossy number");
  assert.deepEqual(toPlain(new Map([["a", 1n], [2, { b: 3n }]])), { a: "1", "2": { b: "3" } });
  assert.deepEqual(toPlain(new Set([1n, 2n])), ["1", "2"]);
  assert.deepEqual(toPlain([1n, undefined, new Set([2n])]), ["1", null, ["2"]]);
  assert.deepEqual(toPlain({ a: 1n, b: undefined }), { a: "1", b: null });
});

test("toPlain keeps binary as base64 and stops at the depth cap", { skip }, () => {
  assert.deepEqual(toPlain(Buffer.from("hi")), { bytes_base64: Buffer.from("hi").toString("base64") });
  let deep = 1;
  for (let i = 0; i < 60; i++) deep = { next: deep };
  let at = toPlain(deep);
  let levels = 0;
  while (at !== null && typeof at === "object" && "next" in at) { at = at.next; levels += 1; }
  // 50 levels are converted, then the marker replaces whatever is below.
  assert.ok(levels <= 51, `walked ${levels}`);
  assert.ok(JSON.stringify(toPlain(deep)).includes("too deep"));
  // A Map at depth counts the same way.
  let map = new Map([["x", 1n]]);
  for (let i = 0; i < 60; i++) map = new Map([["next", map]]);
  assert.ok(JSON.stringify(toPlain(map)).includes("too deep"));
});

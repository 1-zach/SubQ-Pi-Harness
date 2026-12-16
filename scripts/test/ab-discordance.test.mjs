import assert from "node:assert/strict";
import { test } from "node:test";

import { discordance, familyOf, signTestP } from "../ab-discordance.mjs";

const row = (caseId, trial, outcome, tags) => ({ caseId, trial, outcome, tags });

test("pairs trials and counts b/c per family", () => {
  const a = [row("x1", 0, "pass", ["compact"]), row("x1", 1, "fail", ["compact"]), row("x2", 0, "pass", ["latest"])];
  const b = [row("x1", 0, "fail", ["compact"]), row("x1", 1, "pass", ["compact"]), row("x2", 0, "pass", ["latest"]), row("x3", 0, "pass", ["latest"])];
  const out = discordance(a, b);
  const compact = out.families.find((f) => f.family === "compact");
  assert.deepEqual({ pairs: compact.pairs, b: compact.b, c: compact.c }, { pairs: 2, b: 1, c: 1 });
  assert.equal(out.families.find((f) => f.family === "latest").pairs, 1, "only paired trials count");
  assert.equal(out.pairs, 3);
  assert.equal(out.discordance, 2 / 3);
});

test("errors and skipped trials are not paired", () => {
  const out = discordance([row("a", 0, "error", ["compact"])], [row("a", 0, "pass", ["compact"])]);
  assert.equal(out.pairs, 0);
});

test("the sign test is exact and two-sided", () => {
  assert.equal(signTestP(0, 0), 1);
  assert.equal(signTestP(5, 5), 1);
  assert.ok(Math.abs(signTestP(0, 5) - 2 / 32) < 1e-12);
  assert.ok(Math.abs(signTestP(1, 9) - 22 / 1024) < 1e-12);
  assert.ok(Math.abs(signTestP(9, 1) - 22 / 1024) < 1e-12);
});

test("familyOf uses the longest known family tag", () => {
  assert.equal(familyOf({ tags: ["longctx-r2", "edits-rev"] }), "edits-rev");
  assert.equal(familyOf({ tags: ["longctx", "state"] }), "state");
  assert.equal(familyOf({ tags: [] }), "?");
});

import assert from "node:assert/strict";
import { test } from "node:test";

import { discordance, familyOf, pairsNeeded, signTestP } from "../ab-discordance.mjs";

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
  assert.deepEqual(out.flips.map((f) => `${f.caseId}#${f.trial}:${f.a}->${f.b}`).sort(), ["x1#0:pass->fail", "x1#1:fail->pass"]);
  assert.ok(out.flips.every((f) => "answerA" in f && "answerB" in f));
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

test("pairsNeeded matches the sizing rule (75% ~ 29, 67% ~ 64, 60% ~ 196)", () => {
  assert.ok(pairsNeeded(0.75) >= 27 && pairsNeeded(0.75) <= 31, String(pairsNeeded(0.75)));
  assert.ok(pairsNeeded(0.67) >= 60 && pairsNeeded(0.67) <= 70, String(pairsNeeded(0.67)));
  assert.ok(pairsNeeded(0.6) >= 180 && pairsNeeded(0.6) <= 205, String(pairsNeeded(0.6)));
  assert.ok(pairsNeeded(0.55) > pairsNeeded(0.6), "a smaller effect needs more pairs");
  assert.equal(pairsNeeded(0.5), pairsNeeded(0.51), "a coin flip is clamped, not infinite");
});

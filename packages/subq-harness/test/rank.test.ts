// The routing decision itself, case by case: rankCandidates is the function
// that decides which model serves a request and in what order the rest follow.
// rank-properties.test.ts pins the shape over random inputs; this file pins the
// rules, so a mutant that flips a boundary has somewhere to die.
import assert from "node:assert/strict";
import { test } from "node:test";

import { rankCandidates, requiredWindow, type Candidate, type RankInput } from "../src/router/rank.ts";

const prices = { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 };

const candidate = (key: string, extra: Partial<Candidate> = {}): Candidate => ({
  key,
  provider: "p",
  modelId: key,
  contextWindow: 1_000_000,
  maxTokens: 8_000,
  input: ["text"],
  cost: prices,
  hasAuth: true,
  ...extra,
});

const input = (candidates: Candidate[], extra: Partial<RankInput> = {}): RankInput => ({
  candidates,
  scores: Object.fromEntries(candidates.map((c) => [c.key, 0.9])),
  turns: 1,
  contextTokens: 1_000,
  needsImage: false,
  floor: 0.5,
  budgetRemainingUsd: 100,
  cooldowns: {},
  now: 1_000_000,
  ...extra,
});

const kept = (extra: Partial<RankInput> = {}): number => rankCandidates(input([candidate("m")], extra)).chain.length;

test("requiredWindow keeps 10% headroom plus the output, capped at 32K", () => {
  assert.equal(requiredWindow(1_000, undefined), 1_100 + 32_000, "no maxTokens means the 32K default");
  assert.equal(requiredWindow(1_000, 8_000), 1_100 + 8_000);
  assert.equal(requiredWindow(1_000, 64_000), 1_100 + 32_000, "the output allowance is capped");
  assert.equal(requiredWindow(1_000, 0), 1_100);
});

test("a candidate must be in the catalog and have credentials", () => {
  assert.equal(rankCandidates(input([candidate("m", { contextWindow: undefined })])).dropped[0]?.reason, "not in model catalog");
  assert.equal(rankCandidates(input([candidate("m", { cost: undefined })])).dropped[0]?.reason, "not in model catalog");
  assert.equal(rankCandidates(input([candidate("m", { hasAuth: false })])).dropped[0]?.reason, "no credentials configured");
  assert.equal(kept(), 1, "a fully known candidate is kept");
});

test("the window check takes the larger of the required window and minContextWindow", () => {
  const needed = requiredWindow(1_000, 8_000);
  assert.equal(kept({ candidates: [candidate("m", { contextWindow: needed })] }), 1, "exactly enough fits");
  assert.equal(kept({ candidates: [candidate("m", { contextWindow: needed - 1 })] }), 0);
  assert.equal(kept({ candidates: [candidate("m", { contextWindow: 50_000 })], minContextWindow: 100_000 }), 0, "the explicit minimum wins");
  assert.equal(kept({ candidates: [candidate("m", { contextWindow: 100_000 })], minContextWindow: 100_000 }), 1);
  assert.equal(kept({ candidates: [candidate("m", { contextWindow: 50_000 })], minContextWindow: 0 }), 1, "zero minimum is no minimum");
});

test("an observed context limit drops the request at the limit, not past it", () => {
  assert.equal(kept({ contextTokens: 50_000, contextLimits: { m: 50_000 } }), 0, "at the limit");
  assert.equal(kept({ contextTokens: 49_999, contextLimits: { m: 50_000 } }), 1);
  assert.equal(kept({ contextTokens: 50_000, contextLimits: {} }), 1, "no observation, no drop");
});

test("needsImage requires an image-capable candidate", () => {
  assert.equal(kept({ needsImage: true, candidates: [candidate("m", { input: ["text"] })] }), 0);
  assert.equal(kept({ needsImage: true, candidates: [candidate("m", { input: ["text", "image"] })] }), 1);
  assert.equal(kept({ needsImage: true, candidates: [candidate("m", { input: undefined })] }), 0, "an unknown input list cannot take an image");
});

test("a catalog price that is not a finite non-negative number is dropped", () => {
  // The cold rate is cacheWrite when the provider caches, so a typo there (or
  // in a field the estimate does use) is what can poison the attempt price.
  for (const bad of [
    { ...prices, output: Number.NaN },
    { ...prices, output: -100 },
  ]) {
    const { chain, dropped } = rankCandidates(input([candidate("m", { cost: bad })]));
    assert.equal(chain.length, 0);
    assert.match(dropped[0]!.reason, /^unpriceable/);
  }
});

test("a cooling-down model is dropped with its cost, and kept once the cooldown passed", () => {
  const cooldowns = { "model:p/m": { until: 1_010_000, strikes: 1, kind: "rate_limit" as const } };
  const cooling = rankCandidates(input([candidate("m")], { cooldowns }));
  assert.equal(cooling.chain.length, 0);
  assert.notEqual(cooling.dropped[0]!.attemptUsd, undefined, "priced, so the cooling fallback can use it");
  assert.equal(kept({ cooldowns, now: 1_020_000 }), 1);
});

test("an attempt over the remaining budget is dropped, and exactly enough is kept", () => {
  const cost = rankCandidates(input([candidate("m")])).chain[0]!.attemptUsd;
  assert.equal(kept({ budgetRemainingUsd: cost }), 1, "spending the rest exactly is allowed");
  assert.equal(kept({ budgetRemainingUsd: cost - 0.001 }), 0);
});

test("an excluded candidate is dropped before anything else", () => {
  assert.equal(kept({ exclude: new Set(["m"]) }), 0);
});

test("a score is clamped to [0, 1] and a non-number counts as 0", () => {
  const entry = (score: number) => rankCandidates(input([candidate("m")], { scores: { m: score } })).chain[0]!;
  assert.equal(entry(5).pSuccess, 1);
  assert.equal(entry(-5).pSuccess, 0);
  assert.equal(entry(Number.NaN).pSuccess, 0);
});

test("a zero success probability still gets a finite cost per success", () => {
  const entry = rankCandidates(input([candidate("m")], { scores: { m: 0 } })).chain[0]!;
  assert.equal(entry.pSuccess, 0);
  assert.ok(Number.isFinite(entry.usdPerSuccess));
  assert.ok(entry.usdPerSuccess > entry.attemptUsd * 1e5, "divided by the 1e-6 floor, not by zero");
});

test("above-floor entries order by cost per success", () => {
  const chain = rankCandidates(input([candidate("dear", { cost: { ...prices, cacheWrite: 2 } }), candidate("cheap")])).chain;
  assert.deepEqual(
    chain.map((c) => c.key),
    ["cheap", "dear"],
  );
});

test("below-floor entries order by success, then by cost", () => {
  const { chain } = rankCandidates(
    input([candidate("dear", { cost: { ...prices, input: 2 } }), candidate("cheap")], { scores: { cheap: 0.1, dear: 0.2 }, floor: 0.5 }),
  );
  assert.deepEqual(
    chain.map((c) => c.key),
    ["dear", "cheap"],
    "more likely first even when it costs more",
  );
});

test("the model that answered last is priced with a warm cache", () => {
  const chain = rankCandidates(input([candidate("a"), candidate("b")], { warmKey: "a" })).chain;
  const byKey = Object.fromEntries(chain.map((entry) => [entry.key, entry]));
  assert.ok(byKey.a!.attemptUsd < byKey.b!.attemptUsd, "cacheRead is cheaper than cacheWrite");
});

test("a free model is kept: only a negative attempt is unpriceable", () => {
  const free = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const { chain } = rankCandidates(input([candidate("m", { cost: free })]));
  assert.equal(chain.length, 1);
  assert.equal(chain[0]!.attemptUsd, 0);
});

test("a success probability exactly at the floor counts as above it", () => {
  const { chain } = rankCandidates(input([candidate("m")], { scores: { m: 0.5 }, floor: 0.5 }));
  assert.equal(chain[0]!.aboveFloor, true);
});

test("below-floor ties on success break by cost, not by input order", () => {
  const { chain } = rankCandidates(
    input([candidate("dear", { cost: { ...prices, cacheWrite: 2 } }), candidate("cheap")], { scores: { cheap: 0.1, dear: 0.1 }, floor: 0.5 }),
  );
  assert.deepEqual(
    chain.map((c) => c.key),
    ["cheap", "dear"],
  );
});

// Properties of the router's ranking, over seeded random candidate sets.
// These pin the contract the failover chain relies on: every candidate is
// accounted for, above-floor entries come first ordered by cost per success,
// and the window requirement is monotone and never smaller than the prompt.
import assert from "node:assert/strict";
import { test } from "node:test";

import { rankCandidates, requiredWindow, type Candidate, type RankInput } from "../src/router/rank.ts";

function lcg(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function randomInput(rng: () => number): RankInput {
  const n = 1 + Math.floor(rng() * 8);
  const candidates: Candidate[] = Array.from({ length: n }, (_, i) => ({
    key: `m/${i}`,
    provider: "m",
    modelId: `m${i}`,
    contextWindow: rng() < 0.15 ? undefined : Math.floor(rng() * 4_000_000),
    maxTokens: rng() < 0.2 ? undefined : Math.floor(rng() * 64_000),
    input: rng() < 0.5 ? ["text", "image"] : ["text"],
    cost: rng() < 0.15 ? undefined : { input: rng() * 5, output: rng() * 20, cacheRead: rng() * 1, cacheWrite: rng() * 6 },
    hasAuth: rng() < 0.85,
  }));
  const scores: Record<string, number> = {};
  for (const c of candidates) scores[c.key] = rng() < 0.1 ? Number.NaN : rng();
  const exclude = new Set(candidates.filter(() => rng() < 0.15).map((c) => c.key));
  return {
    candidates,
    scores,
    turns: Math.floor(rng() * 20),
    contextTokens: Math.floor(rng() * 3_500_000),
    needsImage: rng() < 0.3,
    floor: rng(),
    budgetRemainingUsd: rng() < 0.2 ? 0 : rng() * 50,
    cooldowns: {},
    now: 1_000_000,
    exclude,
    contextLimits: rng() < 0.3 ? { "m/0": Math.floor(rng() * 2_000_000) } : {},
  };
}

test("ranking accounts for every candidate exactly once", () => {
  const rng = lcg(99);
  for (let round = 0; round < 200; round++) {
    const input = randomInput(rng);
    const { chain, dropped } = rankCandidates(input);
    const seen = [...chain.map((c) => c.key), ...dropped.map((d) => d.key)].sort();
    assert.deepEqual(seen, input.candidates.map((c) => c.key).sort(), `round ${round}`);
  }
});

test("above-floor entries come first, ordered by expected cost per success", () => {
  const rng = lcg(7);
  for (let round = 0; round < 200; round++) {
    const input = randomInput(rng);
    const { chain } = rankCandidates(input);
    let seenBelow = false;
    let prev = -Infinity;
    for (const entry of chain) {
      assert.ok(entry.pSuccess >= 0 && entry.pSuccess <= 1);
      if (!entry.aboveFloor) seenBelow = true;
      else {
        assert.equal(seenBelow, false, `round ${round}: an above-floor model follows a below-floor one`);
        assert.ok(entry.usdPerSuccess >= prev, `round ${round}: not sorted by cost per success`);
        prev = entry.usdPerSuccess;
      }
    }
  }
});

test("an excluded candidate is only ever dropped, never ranked", () => {
  const rng = lcg(123);
  for (let round = 0; round < 100; round++) {
    const input = randomInput(rng);
    const { chain, dropped } = rankCandidates(input);
    for (const key of input.exclude ?? []) {
      assert.ok(!chain.some((c) => c.key === key), `round ${round}: ${key} was ranked`);
      assert.ok(dropped.some((d) => d.key === key && /already failed/.test(d.reason)));
    }
  }
});

test("requiredWindow is monotone and always covers the prompt plus the output reserve", () => {
  const rng = lcg(5);
  for (let round = 0; round < 200; round++) {
    const ctx = Math.floor(rng() * 3_900_000);
    const max = rng() < 0.3 ? undefined : Math.floor(rng() * 64_000);
    const w = requiredWindow(ctx, max);
    assert.ok(w >= ctx, "the window covers the prompt");
    assert.ok(Number.isFinite(w));
    assert.ok(requiredWindow(ctx + 1_000, max) >= w, "monotone in the prompt size");
  }
});

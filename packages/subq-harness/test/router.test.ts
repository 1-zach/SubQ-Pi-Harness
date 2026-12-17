import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { estimateAttemptUsd, pricesAt } from "../src/router/cost.ts";
import { applyCooldown, classifyFailure, coolingUntil, pruneCooldowns, retryAfterMs, setCooldownUntil, type CooldownMap } from "../src/router/failover.ts";
import { loadHealth, mergeHealth, saveHealth } from "../src/router/health-store.ts";
import { rankCandidates, requiredWindow, type Candidate } from "../src/router/rank.ts";
import { buildScoringQuestions, expectedTurns, scoreRoster } from "../src/router/scoring.ts";
import { decide, type EngineDeps, type EngineRequest } from "../src/router/engine.ts";
import type { RosterEntry } from "../src/router/roster.ts";

const HAIKU55 = { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, tiers: [{ inputTokensAbove: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 }] };
const SONNET = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
const OPUS = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
const SAVANT = { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.1 };

const cand = (key: string, cost: any, extra: Partial<Candidate> = {}): Candidate => ({
  key,
  provider: key === "savant" ? "subq" : "anthropic",
  modelId: key,
  contextWindow: 1_000_000,
  maxTokens: 128_000,
  input: ["text", "image"],
  cost,
  hasAuth: true,
  ...extra,
});

const ROSTER: RosterEntry[] = [
  { key: "savant", provider: "subq", modelId: "savant", description: "big context", prior: 0.55 },
  { key: "haiku55", provider: "anthropic", modelId: "haiku55", description: "small", prior: 0.65 },
  { key: "sonnet55", provider: "anthropic", modelId: "sonnet55", description: "mid", prior: 0.8 },
  { key: "opus55", provider: "anthropic", modelId: "opus55", description: "frontier", prior: 0.9 },
];
const CANDIDATES = [cand("savant", SAVANT, { contextWindow: 4_000_000 }), cand("haiku55", HAIKU55), cand("sonnet55", SONNET), cand("opus55", OPUS)];

// ---------------------------------------------------------------------------
// cost
// ---------------------------------------------------------------------------

test("pricesAt applies a tier only above its threshold", () => {
  assert.equal(pricesAt(HAIKU55, 100_000).input, 0.1, "exactly at the threshold still uses the base price");
  assert.equal(pricesAt(HAIKU55, 100_001).input, 0.5);
  assert.equal(pricesAt(HAIKU55, 50_000).cacheWrite, 0.125, "every price follows the tier, not just input");
  assert.equal(pricesAt(HAIKU55, 150_000).cacheWrite, 0.625);
});

test("a warm cache makes staying cheaper than switching", () => {
  const warm = estimateAttemptUsd(SONNET, { contextTokens: 200_000, turns: 1, warm: true });
  const cold = estimateAttemptUsd(SONNET, { contextTokens: 200_000, turns: 1, warm: false });
  assert.ok(cold > warm * 10, `cold ${cold} should dwarf warm ${warm}`);
});

test("attempt cost grows with turns", () => {
  const one = estimateAttemptUsd(OPUS, { contextTokens: 20_000, turns: 1, warm: false });
  const ten = estimateAttemptUsd(OPUS, { contextTokens: 20_000, turns: 10, warm: false });
  assert.ok(ten > one * 3);
});

// ---------------------------------------------------------------------------
// failover
// ---------------------------------------------------------------------------

test("classifyFailure maps provider errors", () => {
  assert.equal(classifyFailure("429 Rate limit exceeded"), "rate_limit");
  assert.equal(classifyFailure("529 overloaded_error"), "overloaded");
  assert.equal(classifyFailure("Connection error."), "network");
  assert.equal(classifyFailure("prompt is too long: 1200000 tokens > 1000000 maximum"), "overflow");
  assert.equal(classifyFailure("429 insufficient_quota: You exceeded your current quota"), "quota");
  assert.equal(classifyFailure("401 invalid x-api-key"), "auth");
  assert.equal(classifyFailure("400 temperature must be 1"), "bad_request");
  // The stall watchdog's wording wins over the "timed out" (network) and any seconds that look like a status.
  assert.equal(classifyFailure("Stream stalled on api.subq.ai: no data in 503 s (no response headers), timed out by the harness stall watchdog"), "stall");
  assert.equal(classifyFailure("Request timed out."), "network", "a plain timeout is still a network failure");
});

test("classifyFailure keeps the most specific cause first", () => {
  // A quota error arrives as a 429; it must not be read as a retryable rate limit.
  assert.equal(classifyFailure("429 Too Many Requests: insufficient_quota"), "quota");
  assert.equal(classifyFailure("maximum context length exceeded"), "overflow");
  assert.equal(classifyFailure("something odd happened"), "unknown");
  assert.equal(classifyFailure(undefined), "unknown");
});

test("retryAfterMs reads seconds, ms and HTTP dates, clamped to 1s..15min", () => {
  const now = Date.UTC(2026, 0, 1);
  assert.equal(retryAfterMs({ "Retry-After": "30" }, now), 30_000);
  assert.equal(retryAfterMs({ "retry-after-ms": "2500" }, now), 2_500, "ms header wins and is case-insensitive");
  assert.equal(retryAfterMs({ "Retry-After": new Date(now + 45_000).toUTCString() }, now), 45_000);
  assert.equal(retryAfterMs({ "Retry-After": "99999" }, now), 15 * 60_000, "clamped to 15 minutes");
  assert.equal(retryAfterMs({ "Retry-After": "0.1" }, now), 1_000, "clamped to 1 second");
  assert.equal(retryAfterMs({ "Retry-After": new Date(now - 1_000).toUTCString() }, now), undefined, "a past date is no wait");
  assert.equal(retryAfterMs(undefined, now), undefined);
});

test("pruneCooldowns keeps expired records long enough for strikes to accumulate", () => {
  const now = 1_000_000;
  const map = setCooldownUntil({}, "anthropic", "m", now + 10_000, "rate_limit");
  assert.equal(coolingUntil(map, "anthropic", "m", now), now + 10_000);
  assert.equal(coolingUntil(map, "anthropic", "m", now + 20_000), undefined);
  assert.equal(Object.keys(pruneCooldowns(map, now + 70_000)).length, 1, "expired 60s ago: kept");
  assert.equal(Object.keys(pruneCooldowns(map, now + 700_000)).length, 0, "long gone: dropped");
});

test("cooldowns escalate and network failures cool the whole provider", () => {
  let map = applyCooldown({}, "anthropic", "opus", "rate_limit", 0);
  const first = coolingUntil(map, "anthropic", "opus", 0)!;
  map = applyCooldown(map, "anthropic", "opus", "rate_limit", 1_000);
  const second = coolingUntil(map, "anthropic", "opus", 1_000)!;
  assert.ok(second - 1_000 > first, "second strike lasts longer");
  assert.equal(coolingUntil(map, "anthropic", "sonnet", 1_000), undefined, "rate limit is per model");
  const net = applyCooldown({}, "deepinfra", "kimi", "network", 0);
  assert.ok(coolingUntil(net, "deepinfra", "glm", 0), "network failure cools the provider");
});

test("a shorter failure kind never shortens an active cooldown", () => {
  let map = applyCooldown({}, "anthropic", "opus", "quota", 0);
  const quotaUntil = coolingUntil(map, "anthropic", "opus", 0)!;
  map = applyCooldown(map, "anthropic", "opus", "rate_limit", 1_000);
  assert.equal(coolingUntil(map, "anthropic", "opus", 1_000), quotaUntil, "the quota block is kept");
  assert.equal(map["model:anthropic/opus"]!.kind, "quota", "the stronger kind is kept");
});

// ---------------------------------------------------------------------------
// rank
// ---------------------------------------------------------------------------

const baseRank = {
  candidates: CANDIDATES,
  turns: 7,
  contextTokens: 30_000,
  needsImage: false,
  floor: 0.6,
  budgetRemainingUsd: Infinity,
  cooldowns: {},
  now: 0,
};

test("cheapest per success first among models above the floor; below-floor last", () => {
  const { chain } = rankCandidates({ ...baseRank, scores: { savant: 0.2, haiku55: 0.95, sonnet55: 0.97, opus55: 0.99 } });
  assert.deepEqual(chain.map((r) => r.key), ["haiku55", "sonnet55", "opus55", "savant"]);
  assert.equal(chain.at(-1)!.aboveFloor, false);
});

test("hard tasks put the capable expensive model first", () => {
  const { chain } = rankCandidates({ ...baseRank, scores: { savant: 0.15, haiku55: 0.05, sonnet55: 0.3, opus55: 0.8 } });
  assert.equal(chain[0]!.key, "opus55");
});

test("filters: credentials, context window, images, cooldown, budget", () => {
  const candidates = [
    cand("savant", SAVANT, { contextWindow: 4_000_000, input: ["text"] }),
    cand("haiku55", HAIKU55, { hasAuth: false }),
    cand("sonnet55", SONNET),
    cand("opus55", OPUS),
  ];
  const cooldowns = applyCooldown({}, "anthropic", "sonnet55", "rate_limit", 0);
  const res = rankCandidates({
    ...baseRank,
    candidates,
    needsImage: true,
    cooldowns,
    budgetRemainingUsd: 0.05,
    scores: { savant: 0.9, haiku55: 0.9, sonnet55: 0.9, opus55: 0.9 },
  });
  const reasons = Object.fromEntries(res.dropped.map((d) => [d.key, d.reason]));
  assert.match(reasons.savant ?? "", /image/);
  assert.match(reasons.haiku55 ?? "", /credentials/);
  assert.match(reasons.sonnet55 ?? "", /cooling/);
  assert.match(reasons.opus55 ?? "", /budget/);
  assert.equal(res.chain.length, 0);
});

test("requiredWindow keeps 10% headroom and caps the output reserve at 32K", () => {
  const base = requiredWindow(100_000, 8_000);
  assert.ok(base >= 118_000 && base <= 118_001, `10% headroom plus 8K output, got ${base}`);
  assert.equal(requiredWindow(100_000, 200_000) - base, 24_000, "a huge maxTokens still reserves only 32K of output");
  assert.equal(requiredWindow(0, 8_000), 8_000);
  assert.equal(requiredWindow(0, undefined), 32_000);
});

test("rank orders above-floor models by cost per success, below-floor by probability", () => {
  const pricey = { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 };
  const cheap = { input: 0.5, output: 0, cacheRead: 0, cacheWrite: 0 };
  const result = rankCandidates({
    candidates: [cand("pricey", pricey), cand("cheap", cheap), cand("risky-hi", pricey), cand("risky-lo", pricey)],
    scores: { pricey: 0.8, cheap: 0.7, "risky-hi": 0.5, "risky-lo": 0.2 },
    turns: 1,
    contextTokens: 1_000,
    needsImage: false,
    floor: 0.6,
    budgetRemainingUsd: Number.POSITIVE_INFINITY,
    cooldowns: {},
    now: 0,
  });
  assert.deepEqual(result.chain.map((r) => r.key), ["cheap", "pricey", "risky-hi", "risky-lo"]);
  assert.deepEqual(result.chain.map((r) => r.aboveFloor), [true, true, false, false]);
});

test("only the 4M model survives a 1.8M-token conversation", () => {
  const { chain, dropped } = rankCandidates({ ...baseRank, contextTokens: 1_800_000, scores: { savant: 0.8, haiku55: 0.9, sonnet55: 0.9, opus55: 0.9 } });
  assert.deepEqual(chain.map((r) => r.key), ["savant"]);
  assert.equal(dropped.length, 3);
});

// ---------------------------------------------------------------------------
// scoring
// ---------------------------------------------------------------------------

test("scoring asks one yes/no per model plus a turns score with array criteria", () => {
  const q = buildScoringQuestions(ROSTER);
  assert.deepEqual(Object.keys(q), ["can_savant", "can_haiku55", "can_sonnet55", "can_opus55", "turns"]);
  assert.equal(q.can_opus55?.type, "noul");
  assert.ok(Array.isArray((q.turns as any).criteria));
});

test("expectedTurns weights bucket midpoints and clamps a stray score", () => {
  assert.equal(expectedTurns({ probabilities: { "0": 1, "1": 0, "2": 0, "3": 0 } }), 2);
  assert.equal(expectedTurns({ probabilities: { "0": 0, "1": 0.5, "2": 0.5, "3": 0 } }), 12.5);
  assert.equal(expectedTurns(undefined), 7);
  assert.equal(expectedTurns({ score: 1.5 }), 12.5, "a fractional score interpolates between midpoints");
  assert.equal(expectedTurns({ score: -1 }), 2, "never negative");
  assert.equal(expectedTurns({ score: 9 }), 35, "never past the last bucket");
});

test("scoreRoster returns null when Snap fails", async () => {
  const failing = async () => {
    throw new Error("boom");
  };
  assert.equal(await scoreRoster(failing as any, ROSTER, { task: "x", contextTokens: 1, needsImage: false, failureNotes: [] }, {}), null);
});

// ---------------------------------------------------------------------------
// engine
// ---------------------------------------------------------------------------

function deps(scores: Record<string, number> | null, now = 1_000_000): EngineDeps & { calls: number } {
  const d = {
    calls: 0,
    roster: ROSTER,
    candidates: () => CANDIDATES.map((c) => ({ ...c, provider: ROSTER.find((r) => r.key === c.key)!.provider })),
    score: async () => {
      d.calls += 1;
      return scores ? { scores, turns: 5, costUsd: 0.00004, inputTokens: 1_000 } : null;
    },
    floor: 0.6,
    budgetRemainingUsd: () => Infinity,
    now: () => now,
  };
  return d;
}

const req = (over: Partial<EngineRequest>): EngineRequest => ({
  reason: "user",
  contextTokens: 20_000,
  needsImage: false,
  task: "rename a variable",
  pending: [],
  ...over,
});

test("an all-cooling fallback never exceeds the remaining budget", async () => {
  const d = deps({ savant: 0.7, haiku55: 0.9, sonnet55: 0.9, opus55: 0.9 });
  const first = await decide(req({}), d);
  let map = first.state!.cooldowns;
  for (const c of CANDIDATES) {
    const r = ROSTER.find((x) => x.key === c.key)!;
    map = setCooldownUntil(map, r.provider, r.modelId, d.now() + 60_000, "rate_limit");
  }
  const state = { ...first.state!, cooldowns: map };
  // Every model is cooling; with almost no budget the fallback must not pick one anyway.
  await assert.rejects(() => decide(req({ state }), { ...d, budgetRemainingUsd: () => 0.000001 }), /no usable model/);
  const open = await decide(req({ state }), d);
  assert.ok(open.key, "with budget it still tries the soonest cooling model");
});

test("user turn ranks with Snap and stores the chain", async () => {
  const d = deps({ savant: 0.7, haiku55: 0.99, sonnet55: 0.99, opus55: 0.99 });
  const out = await decide(req({}), d);
  assert.equal(out.key, "haiku55");
  assert.equal(out.state!.source, "snap");
  assert.deepEqual(out.state!.chain.slice(0, 2), ["haiku55", "savant"]);
  assert.equal(d.calls, 1);
});

test("continuation stays on the previous model without calling Snap", async () => {
  const d = deps({ savant: 0.7, haiku55: 0.99, sonnet55: 0.99, opus55: 0.99 });
  const out = await decide(req({ reason: "continuation", previous: { provider: "anthropic", modelId: "sonnet55" }, state: (await decide(req({}), d)).state }), d);
  assert.equal(out.key, "sonnet55");
  assert.equal(out.state, undefined, "no state write when nothing changed");
  assert.equal(d.calls, 1);
});

test("retry fails over along the stored chain and cools the failed model", async () => {
  const d = deps({ savant: 0.7, haiku55: 0.99, sonnet55: 0.99, opus55: 0.99 });
  const first = await decide(req({}), d);
  const retry = await decide(
    req({ reason: "retry", state: first.state, failed: { provider: "anthropic", modelId: "haiku55", errorMessage: "429 rate limit" } }),
    d,
  );
  assert.equal(retry.key, "savant");
  assert.ok(Object.keys(retry.state!.cooldowns).includes("model:anthropic/haiku55"));
  const again = await decide(
    req({ reason: "retry", state: retry.state, failed: { provider: "subq", modelId: "savant", errorMessage: "503 service unavailable" } }),
    d,
  );
  assert.equal(again.key, "sonnet55");
  assert.deepEqual(again.state!.tried, ["haiku55", "savant"]);
  assert.equal(d.calls, 1, "transient failover does not re-ask Snap");
});

const STALL = "Stream stalled on api.subq.ai: no data in 90 s (keepalives only), timed out by the harness stall watchdog";

test("a model's first stall retries that model at once: no cooldown, not marked tried, the note kept", async () => {
  const d = deps({ savant: 0.7, haiku55: 0.99, sonnet55: 0.99, opus55: 0.99 });
  const first = await decide(req({}), d);
  assert.equal(first.key, "haiku55");
  const retry = await decide(req({ reason: "retry", state: first.state, failed: { provider: "anthropic", modelId: "haiku55", errorMessage: STALL } }), d);
  assert.equal(retry.key, "haiku55", "the same model");
  assert.equal(retry.why, "retry: stall on haiku55, retrying the same model once");
  assert.deepEqual(retry.state!.cooldowns, first.state!.cooldowns, "no cooldown");
  assert.deepEqual(retry.state!.tried, [], "not marked tried");
  assert.equal(retry.state!.current, "haiku55");
  assert.equal(retry.state!.decisions, first.state!.decisions + 1);
  assert.deepEqual(retry.state!.failures.map((f) => [f.key, f.kind]), [["haiku55", "stall"]]);
  assert.equal(d.calls, 1, "no Snap call");

  // The second stall of that model: a model-scoped cooldown (60 s base) and a failover, as for any failure.
  const again = await decide(req({ reason: "retry", state: retry.state, failed: { provider: "anthropic", modelId: "haiku55", errorMessage: `Request timed out.: ${STALL}` } }), d);
  assert.equal(again.key, "savant");
  assert.equal(again.why, "retry: stall on haiku55, failing over");
  assert.deepEqual(again.state!.cooldowns["model:anthropic/haiku55"], { until: 1_000_000 + 60_000, strikes: 1, kind: "stall" });
  assert.equal(again.state!.cooldowns["provider:anthropic"], undefined, "only the model cools down");
  assert.deepEqual(again.state!.tried, ["haiku55"]);
});

test("a stall counts as a repeat only for the same model within ten minutes", async () => {
  const d = deps({ savant: 0.7, haiku55: 0.99, sonnet55: 0.99, opus55: 0.99 });
  const first = await decide(req({}), d);
  const savantStall = await decide(req({ reason: "retry", state: first.state, failed: { provider: "subq", modelId: "savant", errorMessage: STALL } }), d);
  assert.equal(savantStall.key, "savant");
  const haikuStall = await decide(req({ reason: "retry", state: savantStall.state, failed: { provider: "anthropic", modelId: "haiku55", errorMessage: STALL } }), d);
  assert.equal(haikuStall.key, "haiku55", "another model's stall is not this model's first");
  const later = { ...d, now: () => 1_000_000 + 10 * 60_000 };
  const afterWindow = await decide(req({ reason: "retry", state: haikuStall.state, failed: { provider: "anthropic", modelId: "haiku55", errorMessage: STALL } }), later);
  assert.equal(afterWindow.key, "haiku55", "ten minutes on, a stall is a first stall again");
  assert.deepEqual(afterWindow.state!.tried, []);
});

test("a stalled model the request may no longer use fails over at once", async () => {
  const d = deps({ savant: 0.7, haiku55: 0.99, sonnet55: 0.99, opus55: 0.99 });
  const first = await decide(req({}), d);
  const noHaiku = { ...d, candidates: () => d.candidates().map((c) => (c.key === "haiku55" ? { ...c, hasAuth: false } : c)) };
  const out = await decide(req({ reason: "retry", state: first.state, failed: { provider: "anthropic", modelId: "haiku55", errorMessage: STALL } }), noHaiku);
  assert.equal(out.key, "savant");
  assert.equal(out.why, "retry: stall on haiku55, failing over");
});

test("overflow retry only considers larger windows", async () => {
  const d = deps({ savant: 0.5, haiku55: 0.99, sonnet55: 0.99, opus55: 0.99 });
  const first = await decide(req({}), d);
  const out = await decide(
    req({ reason: "retry", state: first.state, failed: { provider: "anthropic", modelId: "haiku55", errorMessage: "prompt is too long", contextWindow: 1_000_000 } }),
    d,
  );
  assert.equal(out.key, "savant");
});

test("Snap outage falls back to priors", async () => {
  const out = await decide(req({}), deps(null));
  assert.equal(out.state!.source, "prior");
  assert.ok(out.key);
});

test("a capability failure halves the model's score at the next user turn", async () => {
  const d = deps({ savant: 0.1, haiku55: 0.1, sonnet55: 0.9, opus55: 0.95 });
  const out = await decide(
    req({ pending: [{ key: "sonnet55", provider: "anthropic", modelId: "sonnet55", kind: "capability", note: "sonnet55 failed", at: 1_000_000 }] }),
    d,
  );
  assert.equal(out.state!.scores!.sonnet55, 0.45);
  assert.equal(out.key, "opus55");
});

test("non-retried errors observed between turns cool the model down", async () => {
  const d = deps({ savant: 0.7, haiku55: 0.99, sonnet55: 0.99, opus55: 0.99 });
  const out = await decide(
    req({ pending: [{ key: "haiku55", provider: "anthropic", modelId: "haiku55", kind: "quota", note: "quota", at: 1_000_000 }] }),
    d,
  );
  assert.notEqual(out.key, "haiku55");
  assert.ok(out.rank!.dropped.some((x) => x.key === "haiku55" && /cooling/.test(x.reason)));
});

test("a pending failure observed before a direct request is not dropped", async () => {
  const d = deps(null);
  const note = { key: "sonnet55", provider: "anthropic", modelId: "sonnet55", kind: "quota" as const, note: "sonnet55: quota", at: 1_000_000 };
  const out = await decide(req({ reason: "direct", pending: [note] }), d);
  assert.ok(out.state, "the absorbed failure is persisted, not discarded");
  assert.ok(out.state!.cooldowns["model:anthropic/sonnet55"], "the cooldown survives");
});

test("nothing usable throws with the drop reasons", async () => {
  const d = deps({ savant: 0.5 });
  const none = { ...d, candidates: () => CANDIDATES.map((c) => ({ ...c, hasAuth: false })) };
  await assert.rejects(() => decide(req({}), none), /no usable model .*no credentials configured/);
});

test("an overflow is remembered, so the model is not ranked again at that size", async () => {
  const d = deps({ savant: 0.9, haiku55: 0.99, sonnet55: 0.99, opus55: 0.99 });
  const first = await decide(req({}), d);
  const firstKey = first.key!;
  const entry = ROSTER.find((r) => r.key === firstKey)!;
  const retry = await decide(
    req({ reason: "retry", state: first.state, failed: { provider: entry.provider, modelId: entry.modelId, errorMessage: "prompt is too long", contextWindow: 1_000_000 } }),
    d,
  );
  assert.equal(retry.state!.contextLimits![firstKey], 20_000, "the overflowing prompt size is recorded");

  const next = await decide(req({ state: retry.state }), d);
  assert.ok(next.rank!.dropped.some((x) => x.key === firstKey && /observed limit/.test(x.reason)), "dropped at that size");

  // Below the observed limit it is a normal candidate again.
  const small = await decide(req({ state: retry.state, contextTokens: 10_000 }), d);
  assert.ok(!small.rank!.dropped.some((x) => x.key === firstKey && /observed limit/.test(x.reason)));
});

test("shared router health merges without shortening, prunes and persists", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "health-store-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state", "router-health.json");
  const now = 1_000_000;
  assert.deepEqual(loadHealth(file, now), {}, "a missing file reads as empty");

  const merged = mergeHealth(
    { "model:a/b": { until: now + 5_000, strikes: 1, kind: "rate_limit" } },
    { "model:a/b": { until: now + 1_000, strikes: 2, kind: "network" }, "provider:c": { until: now + 9_000, strikes: 1, kind: "network" } },
  );
  assert.deepEqual(merged["model:a/b"], { until: now + 5_000, strikes: 1, kind: "rate_limit" }, "the later end wins");
  assert.equal(merged["provider:c"]!.until, now + 9_000, "new keys are added");

  saveHealth(file, { ...merged, "model:old/x": { until: now - 20 * 60_000, strikes: 1, kind: "rate_limit" } }, now);
  const loaded = loadHealth(file, now);
  assert.equal(loaded["provider:c"]!.until, now + 9_000);
  assert.equal(loaded["model:old/x"], undefined, "expired records are pruned");

  // Another process learned a cooldown after this one loaded: a stale save
  // must not erase it.
  saveHealth(file, {}, now);
  saveHealth(file, { "model:saved/x": { until: now + 60_000, strikes: 1, kind: "rate_limit" } }, now);
  saveHealth(file, {}, now);
  assert.equal(loadHealth(file, now)["model:saved/x"]?.until, now + 60_000, "a stale save never deletes a newer cooldown");

  fs.writeFileSync(file, "{not json");
  assert.deepEqual(loadHealth(file, now), {}, "a corrupt file reads as empty");

  fs.writeFileSync(
    file,
    JSON.stringify({ "model:ok/x": { until: now + 1_000, strikes: 1, kind: "rate_limit" }, "model:bad/x": null, "provider:bad": "nope" }),
  );
  assert.deepEqual(Object.keys(loadHealth(file, now)), ["model:ok/x"], "one malformed record does not throw away the good ones");
});

test("the decision log rotates at its size cap and keeps one backup", async () => {
  const { appendWithRotation } = await import("../src/router/log-file.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "log-file-"));
  try {
    const file = path.join(dir, "router.jsonl");
    let size = appendWithRotation(file, "first line\n", { maxBytes: 30 });
    assert.equal(size, 11);
    size = appendWithRotation(file, "second line\n", { maxBytes: 30, size });
    assert.equal(size, 23, "nothing rotated below the cap");
    size = appendWithRotation(file, "third line\n", { maxBytes: 30, size });
    assert.equal(fs.readFileSync(file, "utf8"), "third line\n", "the live file starts fresh");
    assert.equal(fs.readFileSync(`${file}.1`, "utf8"), "first line\nsecond line\n", "one backup kept");
    if (process.platform !== "win32") {
      const fresh = path.join(dir, "fresh.jsonl");
      appendWithRotation(fresh, "x\n");
      assert.equal(fs.statSync(fresh).mode & 0o777, 0o600, "a new log is private");
    }
    // Without a cached size it stats the file itself (11 + 12 > 20 rotates).
    appendWithRotation(file, "fourth line\n", { maxBytes: 20 });
    assert.equal(fs.readFileSync(`${file}.1`, "utf8"), "third line\n");
    // The cap is bytes, so a multibyte line counts as its UTF-8 length, not its
    // character count: two 4-byte lines do not fit a 5-byte cap.
    const wide = path.join(dir, "wide.jsonl");
    const wideSize = appendWithRotation(wide, "→\n", { maxBytes: 5 });
    assert.equal(wideSize, 4, "the cached size is bytes, like the stat it replaces");
    appendWithRotation(wide, "→\n", { maxBytes: 5, size: wideSize });
    assert.equal(fs.readFileSync(`${wide}.1`, "utf8"), "→\n", "the first line rotated out");
    assert.equal(fs.readFileSync(wide, "utf8"), "→\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ranking invariants hold for 200 random candidate sets (property-based)", () => {
  // Deterministic pseudo-random inputs, so a failure is reproducible.
  let a = 42;
  const rnd = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const NOW = 1_000_000;
  for (let iter = 0; iter < 200; iter++) {
    const n = 1 + Math.floor(rnd() * 6);
    const candidates: Candidate[] = Array.from({ length: n }, (_, i) => ({
      key: `m${i}`,
      provider: `p${i}`,
      modelId: `id${i}`,
      contextWindow: rnd() < 0.2 ? undefined : Math.floor(rnd() * 2_000_000),
      maxTokens: 32_000,
      input: rnd() < 0.5 ? ["text"] : ["text", "image"],
      cost: rnd() < 0.2 ? undefined : { input: rnd() * 5, output: rnd() * 20, cacheRead: rnd(), cacheWrite: rnd() },
      hasAuth: rnd() > 0.2,
    }));
    const scores = Object.fromEntries(candidates.map((c) => [c.key, rnd()]));
    const cooled = rnd() < 0.4;
    const cooldowns: CooldownMap = cooled ? { "model:p0/id0": { until: NOW + 1_000, strikes: 1, kind: "rate_limit" } } : {};
    const exclude = rnd() < 0.3 ? new Set([candidates[0]!.key]) : undefined;
    const budget = rnd() < 0.3 ? rnd() * 0.2 : Number.POSITIVE_INFINITY;
    const r = rankCandidates({
      candidates,
      scores,
      turns: 1 + Math.floor(rnd() * 10),
      contextTokens: Math.floor(rnd() * 1_000_000),
      needsImage: rnd() < 0.3,
      floor: 0.6,
      budgetRemainingUsd: budget,
      cooldowns,
      now: NOW,
      exclude,
    });
    const keys = [...r.chain, ...r.dropped].map((e) => e.key);
    assert.equal(keys.length, candidates.length, `iter ${iter}: every candidate is accounted for`);
    assert.equal(new Set(keys).size, keys.length, `iter ${iter}: no candidate appears twice`);
    const firstBelow = r.chain.findIndex((e) => !e.aboveFloor);
    const above = firstBelow < 0 ? r.chain : r.chain.slice(0, firstBelow);
    for (const e of r.chain.slice(above.length)) assert.equal(e.aboveFloor, false, `iter ${iter}: below-floor entries come last`);
    for (let i = 1; i < above.length; i++) {
      assert.ok(above[i - 1]!.usdPerSuccess <= above[i]!.usdPerSuccess, `iter ${iter}: above-floor entries are ordered by cost per success`);
    }
    for (const e of r.chain) {
      assert.ok(e.pSuccess >= 0 && e.pSuccess <= 1, `iter ${iter}: probability in [0,1]`);
      assert.ok(e.attemptUsd <= budget, `iter ${iter}: nothing over budget is ranked`);
    }
    if (cooled) assert.ok(!r.chain.some((e) => e.key === "m0"), `iter ${iter}: a cooled-down model is never ranked`);
    if (exclude) for (const e of r.chain) assert.ok(!exclude.has(e.key), `iter ${iter}: an excluded key is never ranked`);
  }
});

test("when every model is cooling down, the soonest one is tried instead of failing", async () => {
  const d = deps({ savant: 0.7, haiku55: 0.9, sonnet55: 0.9, opus55: 0.9 });
  const now = 1_000_000;
  const cooldowns = {
    "model:subq/savant": { until: now + 60_000, strikes: 1, kind: "rate_limit" as const },
    "model:anthropic/haiku55": { until: now + 5_000, strikes: 1, kind: "rate_limit" as const },
    "model:anthropic/sonnet55": { until: now + 9_000, strikes: 1, kind: "rate_limit" as const },
    "model:anthropic/opus55": { until: now + 7_000, strikes: 1, kind: "rate_limit" as const },
  };
  const out = await decide(
    req({ state: { v: 1, chain: [], tried: [], cooldowns, failures: [], snapUsd: 0, decisions: 0 } }),
    d,
  );
  assert.equal(out.key, "haiku55", "the model whose cooldown ends soonest");
  assert.match(out.why, /all models are cooling down; trying haiku55 \(cooldown ends in 5s\)/);
});

// ---------------------------------------------------------------------------
// rank: properties over random inputs (seeded, so a failure is reproducible)
// ---------------------------------------------------------------------------

test("rank invariants hold for 300 random inputs", () => {
  // A tiny LCG: deterministic, no dependency, same sequence every run.
  let seed = 0x2f6e2b1;
  const next = (): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const pick = <T,>(list: readonly T[]): T | undefined => list[Math.floor(next() * list.length)];
  const prices = [HAIKU55, SONNET, OPUS, SAVANT];
  for (let round = 0; round < 300; round++) {
    const count = Math.floor(next() * 6);
    const keys = ["a", "b", "c", "d", "e", "f"].slice(0, count);
    const candidates = keys.map((key) => {
      const cost = pick(prices);
      const extra: Partial<Candidate> = {};
      if (next() < 0.15) extra.hasAuth = false;
      if (next() < 0.15) extra.contextWindow = 1_000;
      if (next() < 0.15) extra.input = ["text"];
      return { ...cand(key, cost), ...extra } as Candidate;
    });
    const scores: Record<string, number> = {};
    for (const key of keys) scores[key] = next();
    const exclude = new Set(keys.filter(() => next() < 0.2));
    const cooldowns: CooldownMap = {};
    for (const key of keys) if (next() < 0.2) cooldowns[`model:anthropic/${key}`] = { until: 500, strikes: 1, kind: "rate_limit" };
    const floor = next();
    const { chain, dropped } = rankCandidates({
      candidates,
      scores,
      turns: 1 + Math.floor(next() * 30),
      contextTokens: Math.floor(next() * 200_000),
      needsImage: next() < 0.3,
      floor,
      budgetRemainingUsd: next() < 0.2 ? next() * 10 : Infinity,
      cooldowns,
      now: 0,
      exclude,
    });
    const chainKeys = chain.map((r) => r.key);
    assert.equal(new Set(chainKeys).size, chainKeys.length, `round ${round}: chain has a duplicate`);
    assert.equal(chainKeys.length + dropped.length, candidates.length, `round ${round}: every candidate is ranked or dropped once`);
    for (const key of chainKeys) {
      assert.ok(!exclude.has(key), `round ${round}: excluded ${key} was ranked`);
      assert.deepEqual(dropped.filter((d) => d.key === key), [], `round ${round}: ${key} is both ranked and dropped`);
    }
    const firstBelow = chain.findIndex((r) => !r.aboveFloor);
    if (firstBelow >= 0) {
      assert.ok(chain.slice(firstBelow).every((r) => !r.aboveFloor), `round ${round}: an above-floor entry follows a below-floor one`);
      assert.ok(chain.slice(0, firstBelow).every((r) => r.aboveFloor), `round ${round}: above-floor prefix is not all above floor`);
    }
    const above = chain.filter((r) => r.aboveFloor);
    for (let i = 1; i < above.length; i++) assert.ok((above[i - 1]!.usdPerSuccess) <= (above[i]!.usdPerSuccess), `round ${round}: above-floor is not cheapest-per-success first`);
    const below = chain.filter((r) => !r.aboveFloor);
    for (let i = 1; i < below.length; i++) assert.ok((below[i - 1]!.pSuccess) >= (below[i]!.pSuccess), `round ${round}: below-floor is not most-likely first`);
  }
});

// ---------------------------------------------------------------------------
// cost: properties over random inputs (seeded, so a failure is reproducible)
// ---------------------------------------------------------------------------

test("the attempt estimate is non-negative and never cheaper warm", () => {
  let seed = 0x51f15e;
  const next = (): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  for (let round = 0; round < 300; round++) {
    // A realistic price shape: a cache read is cheaper than fresh input, a
    // cache write is dearer (that is what makes warming worth it).
    const shape = (input: number, output: number) => ({ input, output, cacheRead: input * next(), cacheWrite: input * (1 + next()) });
    const base = shape(next() * 5, next() * 25);
    const thresholds = [100_000, 200_000].filter(() => next() < 0.5).sort((a, b) => a - b);
    const price = { ...base, tiers: thresholds.map((inputTokensAbove) => ({ inputTokensAbove, ...shape(next() * 8, next() * 30) })) };
    const attempt = { contextTokens: Math.floor(next() * 500_000), turns: 1 + Math.floor(next() * 40), warm: false };
    const cold = estimateAttemptUsd(price, attempt);
    assert.ok(Number.isFinite(cold) && cold >= 0, `round ${round}: ${cold}`);
    const warm = estimateAttemptUsd(price, { ...attempt, warm: true });
    assert.ok(warm <= cold + 1e-12, `round ${round}: warm ${warm} > cold ${cold}`);
    // A tier applies only above its threshold.
    for (const tier of price.tiers) {
      const prior = price.tiers.filter((t) => t.inputTokensAbove < tier.inputTokensAbove).at(-1);
      assert.equal(pricesAt(price, tier.inputTokensAbove).input, prior?.input ?? base.input, `round ${round}: a tier applied at its threshold`);
      assert.equal(pricesAt(price, tier.inputTokensAbove + 1).input, tier.input, `round ${round}: the tier did not apply above its threshold`);
    }
  }
});

test("a malformed catalog price is dropped, never ranked", () => {
  // A provider-config typo (a string price, a missing field) makes the estimate
  // NaN, infinite or negative; NaN compares false against the budget and breaks
  // the sort, so such a candidate must be dropped, not ordered.
  let seed = 0xbadc0de;
  const next = (): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const weird = (good: number): number => {
    const r = next();
    if (r < 0.08) return Number.NaN;
    if (r < 0.14) return Number.POSITIVE_INFINITY;
    if (r < 0.2) return -next() * 5;
    return good;
  };
  for (let round = 0; round < 100; round++) {
    const keys = ["a", "b", "c"].slice(0, 1 + Math.floor(next() * 3));
    const candidates = keys.map((key) =>
      cand(key, { input: weird(next() * 5), output: weird(next() * 20), cacheRead: weird(next()), cacheWrite: weird(next()) }),
    );
    const scores: Record<string, number> = {};
    for (const key of keys) scores[key] = next();
    const { chain, dropped } = rankCandidates({
      candidates,
      scores,
      turns: 1,
      contextTokens: 10_000,
      needsImage: false,
      floor: 0.5,
      budgetRemainingUsd: Infinity,
      cooldowns: {},
      now: 0,
    });
    assert.equal(chain.length + dropped.length, candidates.length, `round ${round}: a candidate vanished`);
    for (const entry of chain) {
      assert.ok(Number.isFinite(entry.attemptUsd) && entry.attemptUsd >= 0, `round ${round}: ranked ${entry.key} at ${entry.attemptUsd}`);
      assert.ok(Number.isFinite(entry.usdPerSuccess) && entry.usdPerSuccess >= 0, `round ${round}: ${entry.key} costs ${entry.usdPerSuccess} per success`);
    }
    for (const entry of dropped) assert.equal(typeof entry.reason, "string");
  }
});

test("cooldown keys are scoped: a model key is not a provider key", async () => {
  const { cooldownKey, cooldownScope } = await import("../src/router/failover.ts");
  assert.equal(cooldownKey("model", "subq", "savant"), "model:subq/savant");
  assert.equal(cooldownKey("provider", "subq", "savant"), "provider:subq");
  // A network failure takes the endpoint down; the rest are per model.
  assert.equal(cooldownScope("network"), "provider");
  const perModel = ["rate_limit", "overloaded", "quota", "auth", "bad_request", "unknown"] as const;
  for (const kind of perModel) assert.equal(cooldownScope(kind), "model", kind);
  assert.equal(cooldownScope("overflow"), "model", "an overflow is a property of the model's window");
});

test("rosterKeyFor finds exactly the roster entry", async () => {
  const { rosterKeyFor } = await import("../src/router/roster.ts");
  assert.equal(rosterKeyFor(ROSTER, "anthropic", "haiku55"), "haiku55");
  assert.equal(rosterKeyFor(ROSTER, "anthropic", "nope"), undefined);
  assert.equal(rosterKeyFor([], "subq", "savant"), undefined);
});

test("the scoring state carries only what was given, and priors cover the roster", async () => {
  const { buildScoringState, priorScores } = await import("../src/router/scoring.ts");
  assert.deepEqual(buildScoringState({ task: "t", contextTokens: 5, needsImage: false, failureNotes: [] }), { task: "t", contextTokensEstimate: 5 });
  assert.deepEqual(
    buildScoringState({ task: "t", contextTokens: 5, needsImage: true, failureNotes: ["a failed"], recentActivity: "user: hi" }),
    { task: "t", contextTokensEstimate: 5, recentActivity: "user: hi", attachments: "The task includes one or more images.", earlierFailures: ["a failed"] },
  );
  assert.deepEqual(priorScores(ROSTER), { savant: 0.55, haiku55: 0.65, sonnet55: 0.8, opus55: 0.9 });
  // A roster entry with no prior is not silently 0: the map has only real keys.
  assert.deepEqual(priorScores([{ ...ROSTER[0]!, key: "solo", prior: 0.4 }]), { solo: 0.4 });
});

// registerRouter is the router's entry point and had no test: it registers the
// virtual model and decides one request. The Snap call is not reached (no key),
// so the priors path is what runs.
test("the registered route answers from the roster, and a pin picks exactly one model", async () => {
  const { registerRouter } = await import("../src/router/register.ts");
  const { processState, resetProcessStateForTests } = await import("../src/runtime/process-state.ts");
  const fsMod = await import("node:fs");
  const osMod = await import("node:os");
  const pathMod = await import("node:path");
  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "register-"));
  const savedKey = process.env.SUBQ_API_KEY;
  delete process.env.SUBQ_API_KEY;
  resetProcessStateForTests();
  try {
    const ps = processState();
    ps.extraRoster = ROSTER;
    ps.capUsd = Number.POSITIVE_INFINITY;
    let def: any;
    const pi = { registerVirtualModel: (d: any) => (def = d) } as any;
    registerRouter(pi, {
      agentDir: dir,
      snapKey: () => undefined,
      logPath: pathMod.join(dir, "router.jsonl"),
      floor: 0.6,
      overheadTokens: 1_000,
    });
    const modelFor = (provider: string, modelId: string) => ({ provider, id: modelId, contextWindow: 1_000_000, maxTokens: 8_000, input: ["text"], cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 } });
    const ctx = {
      modelRegistry: {
        find: (provider: string, modelId: string) => ROSTER.find((e) => e.provider === provider && e.modelId === modelId) ? modelFor(provider, modelId) : undefined,
        hasConfiguredAuth: () => true,
      },
    } as any;
    const request = (extra: Record<string, unknown> = {}) => ({ reason: "user", messages: [{ role: "user", content: "fix the bug" }], thinkingLevel: "medium", ...extra }) as any;

    const first = await def.route(request(), ctx);
    assert.ok(ROSTER.some((e) => e.provider === first.model.provider && e.modelId === first.model.id), "a roster model was picked");
    assert.equal(first.thinkingLevel, "medium");
    // The prior path ran because Snap has no key (it cannot even be called).
    assert.equal(first.state?.source, "prior");

    // A pin bypasses ranking and failover entirely.
    processState().sessionMode = { name: "pin", pin: "anthropic/haiku55" };
    const pinned = await def.route(request(), ctx);
    assert.equal(pinned.model.provider, "anthropic");
    assert.equal(pinned.model.id, "haiku55");
    // A pin naming a model that is not in the catalog is refused, not guessed.
    processState().sessionMode = { name: "pin", pin: "anthropic/nope" };
    await assert.rejects(() => def.route(request(), ctx), /not in the catalog/);
  } finally {
    resetProcessStateForTests();
    if (savedKey !== undefined) process.env.SUBQ_API_KEY = savedKey;
    fsMod.rmSync(dir, { recursive: true, force: true });
  }
});

test("a non-positive log cap means no cap, not rotate-every-line", async () => {
  const { appendWithRotation } = await import("../src/router/log-file.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "log-zero-"));
  try {
    const file = path.join(dir, "router.jsonl");
    for (const cap of [0, -1]) {
      let size = 0;
      for (const line of ["first\n", "second\n", "third\n"]) size = appendWithRotation(file, line, { maxBytes: cap, size });
      assert.equal(fs.readFileSync(file, "utf8"), "first\nsecond\nthird\n", `maxBytes ${String(cap)} keeps every line`);
      assert.equal(fs.existsSync(`${file}.1`), false, "nothing is rotated away");
      fs.rmSync(file);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Retry-After is read from seconds, a date or retry-after-ms, and clamped", async () => {
  const { retryAfterMs } = await import("../src/router/failover.ts");
  const now = Date.parse("2026-12-14T00:00:00.000Z");
  assert.equal(retryAfterMs({ "retry-after": "30" }, now), 30_000, "seconds");
  assert.equal(retryAfterMs({ "Retry-After": "120" }, now), 120_000, "case-insensitive header");
  assert.equal(retryAfterMs({ "retry-after": new Date(now + 45_000).toUTCString() }, now), 45_000, "an HTTP date");
  assert.equal(retryAfterMs({ "retry-after-ms": "2500" }, now), 2_500, "the millisecond header wins");
  assert.equal(retryAfterMs({ "retry-after": "0.1" }, now), 1_000, "clamped up to one second");
  assert.equal(retryAfterMs({ "retry-after": "99999" }, now), 15 * 60_000, "clamped down to fifteen minutes");
  assert.equal(retryAfterMs({ "retry-after": "soon" }, now), undefined, "a bad value is no cooldown");
  assert.equal(retryAfterMs({}, now), undefined);
  assert.equal(retryAfterMs(undefined, now), undefined);
});



test("loadRoster refuses a file that is not a roster, and keeps a partial one's order", async () => {
  const { loadRoster, DEFAULT_ROSTER } = await import("../src/router/roster.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "roster-"));
  try {
    const file = path.join(dir, "roster.json");
    for (const text of ["{not json", "null", '"x"', '{"roster":"nope"}', "[]"]) {
      fs.writeFileSync(file, text);
      assert.deepEqual(loadRoster(file).map((e) => e.key), DEFAULT_ROSTER.map((e) => e.key), `fallback for ${text}`);
    }
    // A file with one valid and one invalid entry keeps the valid one, in file order.
    fs.writeFileSync(file, JSON.stringify([
      { key: "z", provider: "p", modelId: "m", description: "d", prior: 0.5 },
      { key: "bad", provider: "p" },
      { key: "a", provider: "p", modelId: "m2", description: "d2", prior: 0.1 },
    ]));
    assert.deepEqual(loadRoster(file).map((e) => e.key), ["z", "a"]);
    // No file argument is the default roster, as a copy (callers may sort it).
    const copy = loadRoster(undefined);
    copy.reverse();
    assert.notDeepEqual(copy.map((e) => e.key), DEFAULT_ROSTER.map((e) => e.key));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an expired quota record is kept long enough to escalate", () => {
  const t1 = 1_000_000;
  const expired: CooldownMap = { "model:p/m": { until: t1 - 11 * 60_000, strikes: 1, kind: "quota" } };
  assert.ok(pruneCooldowns(expired, t1)["model:p/m"], "11 minutes after a quota block expires it is still there");
  const next = applyCooldown(pruneCooldowns(expired, t1), "p", "m", "quota", t1);
  assert.equal(next["model:p/m"]!.strikes, 2, "the strike escalates the next block");
  assert.ok(next["model:p/m"]!.until > t1 + 60 * 60_000, "the second quota block is longer than the first");
  assert.equal(pruneCooldowns(expired, t1 + 50 * 60_000)["model:p/m"], undefined, "after a full base period it is pruned");
});

test("the no-model errors name the real blocker", async () => {
  const roster = [{ key: "x", provider: "subq", modelId: "x", description: "d", prior: 0.5 }];
  const small = { ...deps(null), roster, candidates: () => [{ ...cand("x", SAVANT, { contextWindow: 1_000 }) }] };
  await assert.rejects(() => decide(req({ reason: "direct", contextTokens: 5_000 }), small), /no model fits this request \(context 5000\).*window 1000 < \d+ needed/);
  const none = { ...deps(null), roster, candidates: () => [] };
  await assert.rejects(() => decide(req({}), none), /no model is configured for this request/);
});

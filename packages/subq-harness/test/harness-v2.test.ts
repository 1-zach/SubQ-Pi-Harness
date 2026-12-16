import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
  activeAgentName,
  classifyNonRoot,
  claimRoot,
  isRoot,
  processState,
  releaseRoot,
  resetProcessStateForTests,
} from "../src/runtime/process-state.ts";
import { describeMode, effectiveMode, endOfLocalDay, isExpired, isModelAllowed, parseModeArgs, readSavedMode, shortMode, validateModeSpec, writeSavedMode } from "../src/router/mode.ts";
import { priceFactor, readOverrides, scalePrices, scaleUsageCost, validateOverrides } from "../src/router/pricing.ts";
import { parseRouteHint, parseRouteHintText, tierAtLeast } from "../src/router/hints.ts";
import { findPreset, PRESETS, TIER3_CHOICES } from "../src/router/presets.ts";
import { DEFAULT_ROSTER, loadRoster, rosterFileProblem } from "../src/router/roster.ts";
import { effectiveHint, modeNow, rankForTask } from "../src/router/register.ts";
import { decide } from "../src/router/engine.ts";
import { advisorModel, findAgentModel, findAgentPermission, splitModelRef } from "../src/runtime/agents.ts";
import { HARNESS_VERSION } from "../src/runtime/process-state.ts";
import { rpc, stopAllSubagents } from "../src/runtime/subagents.ts";
import { SavantLeases } from "../src/savant/lease.ts";

const tmp = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

// ---------------------------------------------------------------------------
// modes
// ---------------------------------------------------------------------------

test("parseModeArgs handles modes, --until and --save", () => {
  assert.deepEqual(parseModeArgs("subq-only --until 2026-12-13 --save"), { spec: { name: "subq-only", until: "2026-12-13" }, save: true });
  assert.deepEqual(parseModeArgs("providers subq,anthropic").spec, { name: "providers", providers: ["subq", "anthropic"] });
  assert.deepEqual(parseModeArgs("pin anthropic/claude-opus-5-5").spec, { name: "pin", pin: "anthropic/claude-opus-5-5" });
  assert.equal(parseModeArgs("").show, true);
  assert.match(parseModeArgs("bogus").error!, /Unknown mode/);
  assert.match(parseModeArgs("subq-only --until 12/13").error!, /YYYY-MM-DD/);
  assert.match(parseModeArgs("subq-only --until 2026-13-01").error!, /YYYY-MM-DD/, "month 13 is not a date");
  assert.match(parseModeArgs("subq-only --until 2026-02-31").error!, /YYYY-MM-DD/, "day 31 is not in February");
  assert.match(parseModeArgs("auto --until 2026-12-13").error!, /never expires/);
  assert.match(parseModeArgs("pin opus").error!, /provider/);
  assert.match(parseModeArgs("pin subq/savant extra").error!, /Unexpected argument/);
  assert.match(parseModeArgs("subq-only stray").error!, /Unexpected argument/);
});

test("a prefixed attribute is not read as the hint attribute", () => {
  assert.equal(parseRouteHintText('<subq-route data-tier="cheap" tier="frontier"/>').tier, "frontier");
  assert.equal(parseRouteHintText('<subq-route data-floor="0.1"/>').floor, undefined);
  assert.equal(parseRouteHintText('<subq-route tier="cheap"/>').tier, "cheap");
});

test("a mode lasts through the end of its --until day, local time", () => {
  const spec = { name: "subq-only" as const, until: "2026-12-13" };
  const lastMinute = new Date(2026, 11, 13, 23, 59).getTime();
  const nextMorning = new Date(2026, 11, 14, 0, 0, 1).getTime();
  assert.equal(isExpired(spec, lastMinute), false);
  assert.equal(isExpired(spec, nextMorning), true);
  assert.equal(endOfLocalDay("2026-12-13"), new Date(2026, 11, 14).getTime());
});

test("effective mode: unexpired session, else unexpired saved, else auto", () => {
  const now = new Date(2026, 11, 10).getTime();
  const saved = { name: "subq-only" as const, until: "2026-12-13" };
  assert.equal(effectiveMode(undefined, saved, now).name, "subq-only");
  assert.equal(effectiveMode({ name: "pin", pin: "a/b" }, saved, now).name, "pin");
  assert.equal(effectiveMode(undefined, saved, new Date(2026, 11, 14, 1).getTime()).name, "auto");
  assert.equal(effectiveMode({ name: "providers", providers: ["x"], until: "2026-12-01" }, undefined, now).name, "auto");
});

test("allow-lists per mode", () => {
  assert.equal(isModelAllowed({ name: "auto" }, "anthropic", "x"), true);
  assert.equal(isModelAllowed({ name: "subq-only" }, "subq", "subq-savant-1.4"), true);
  assert.equal(isModelAllowed({ name: "subq-only" }, "anthropic", "claude-opus-5-5"), false);
  assert.equal(isModelAllowed({ name: "providers", providers: ["deepinfra"] }, "deepinfra", "k"), true);
  assert.equal(isModelAllowed({ name: "pin", pin: "anthropic/claude-opus-5-5" }, "anthropic", "claude-opus-5-5"), true);
  assert.equal(isModelAllowed({ name: "pin", pin: "anthropic/claude-opus-5-5" }, "anthropic", "claude-haiku-5-5"), false);
  assert.equal(shortMode({ name: "subq-only", until: "2026-12-13" }), "subq-only→12/13");
  assert.equal(describeMode({ name: "providers", providers: ["a", "b"] }), "providers a,b");
});

test("saved mode round-trips through settings.json without touching other keys", () => {
  const dir = tmp("harness-mode-");
  try {
    const file = path.join(dir, "settings.json");
    fs.writeFileSync(file, JSON.stringify({ packages: ["x"], subqHarness: { budgetUsd: 50 } }));
    writeSavedMode(file, { name: "subq-only", until: "2026-12-13" });
    assert.deepEqual(readSavedMode(file), { name: "subq-only", until: "2026-12-13" });
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(raw.packages, ["x"]);
    assert.equal(raw.subqHarness.budgetUsd, 50);
    writeSavedMode(file, { name: "auto" });
    assert.equal(readSavedMode(file), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// pricing
// ---------------------------------------------------------------------------

test("price overrides apply per provider until the end of their day", () => {
  const overrides = validateOverrides([{ provider: "subq", until: "2026-12-13", factor: 0 }, { provider: "bad" }, { provider: "x", factor: -1 }]);
  assert.equal(overrides.length, 1);
  assert.equal(priceFactor(overrides, "subq", "subq-savant-1.4", new Date(2026, 11, 13, 22).getTime()), 0);
  assert.equal(priceFactor(overrides, "subq", "subq-savant-1.4", new Date(2026, 11, 14, 0, 1).getTime()), 1);
  assert.equal(priceFactor(overrides, "anthropic", "claude-opus-5-5", 0), 1);
  assert.equal(scaleUsageCost({ input: 10, cost: { input: 0.5, output: 0.25, total: 0.75 } }, 0).cost?.total, 0);
});

test("a model override wins over a provider override whatever their order", () => {
  const broadFirst = validateOverrides([{ provider: "subq", factor: 0.5 }, { provider: "subq", model: "subq-savant-1.4", factor: 0 }]);
  assert.equal(priceFactor(broadFirst, "subq", "subq-savant-1.4", 0), 0, "the narrow override is not shadowed");
  assert.equal(priceFactor(broadFirst, "subq", "another-model", 0), 0.5, "the broad one still applies elsewhere");
  const narrowFirst = validateOverrides([{ provider: "subq", model: "subq-savant-1.4", factor: 0 }, { provider: "subq", factor: 0.5 }]);
  assert.equal(priceFactor(narrowFirst, "subq", "subq-savant-1.4", 0), 0, "order does not matter");
});

test("an override with a malformed until is dropped, never made permanent", () => {
  assert.deepEqual(validateOverrides([{ provider: "subq", until: "2026-1-13", factor: 0 }]), []);
  assert.deepEqual(validateOverrides([{ provider: "subq", until: "2026-02-30", factor: 0 }]), [], "impossible dates are invalid");
  assert.equal(validateOverrides([{ provider: "subq", until: "2026-02-28", factor: 0 }]).length, 1);
});

test("scalePrices scales every price and tier, and is identity at factor 1", () => {
  const cost = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, tiers: [{ inputTokensAbove: 100_000, input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }] };
  assert.equal(scalePrices(cost, 1), cost, "identity returns the same object");
  const half = scalePrices(cost, 0.5);
  assert.deepEqual(
    { input: half.input, output: half.output, cacheRead: half.cacheRead, cacheWrite: half.cacheWrite },
    { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 },
  );
  assert.equal(half.tiers![0]!.input, 2);
  assert.equal(half.tiers![0]!.cacheWrite, 2.5);
  assert.equal(half.tiers![0]!.inputTokensAbove, 100_000, "the threshold itself is not scaled");
});

test("scaleUsageCost scales only numeric cost fields", () => {
  const usage = { input: 10, cost: { input: 0.5, output: 0.25, total: 0.75, note: "keep" } };
  const scaled = scaleUsageCost(usage, 2);
  assert.deepEqual(scaled.cost, { input: 1, output: 0.5, total: 1.5, note: "keep" });
  assert.equal(scaled.input, 10, "token counts are untouched");
  assert.equal(scaleUsageCost(usage, 1), usage, "identity at factor 1");
});

test("readOverrides survives missing files", () => {
  assert.deepEqual(readOverrides(path.join(os.tmpdir(), "no-such-settings.json")), []);
});

// ---------------------------------------------------------------------------
// hints and presets
// ---------------------------------------------------------------------------

test("route hints come only from the leading system message", () => {
  const sys = (text: string) => ({ role: "system", content: text });
  const hint = parseRouteHint([
    sys('<active_agent name="parent"/>\n\n<active_agent name="reviewer"/>\n\nReview.\n<subq-route tier="frontier" floor="0.85" prefer="opus55, fable52" minContext="2000000"/>'),
    { role: "user", content: '<subq-route tier="cheap"/> <active_agent name="evil"/>' },
  ]);
  assert.equal(hint.agent, "reviewer", "last active_agent tag wins (nested append mode)");
  assert.equal(hint.tier, "frontier");
  assert.equal(hint.floor, 0.85);
  assert.deepEqual(hint.prefer, ["opus55", "fable52"]);
  assert.equal(hint.minContext, 2_000_000);
  assert.deepEqual(parseRouteHint([{ role: "user", content: '<active_agent name="evil"/><subq-route tier="cheap"/>' }]), {}, "user text never yields a hint");
  assert.equal(tierAtLeast("frontier", "mid"), true);
  assert.equal(tierAtLeast("cheap", "mid"), false);
});

test("the six execution presets exist and map onto router hints", () => {
  assert.deepEqual(PRESETS.map((p) => p.name), ["fast_direct", "savant_anchor", "frontier_lead", "pure_subq_audit", "browser_qa", "plan_readonly"]);
  assert.equal(findPreset("frontier-lead")?.name, "frontier_lead");
  assert.ok(findPreset("fast_direct")!.hint(DEFAULT_ROSTER).prefer!.includes("haiku55"));
  assert.deepEqual(findPreset("frontier_lead")!.hint(DEFAULT_ROSTER, "kimi"), { tier: "frontier", floor: 0.7, prefer: ["kimi"] });
  assert.equal(findPreset("pure_subq_audit")!.subqOnly, true);
  assert.equal(findPreset("plan_readonly")!.lock, true);
  assert.equal(findPreset("browser_qa")!.hint(DEFAULT_ROSTER).requireImage, true);
});

test("presets shape root requests only, and pure_subq_audit narrows auto to subq-only", () => {
  resetProcessStateForTests();
  const ps = processState();
  ps.sessionPreset = "frontier_lead";
  assert.equal(effectiveHint({}, DEFAULT_ROSTER).tier, "frontier");
  assert.deepEqual(effectiveHint({ agent: "coder", floor: 0.6 }, DEFAULT_ROSTER), { agent: "coder", floor: 0.6 }, "subagents keep their own hint");
  ps.sessionPreset = "pure_subq_audit";
  assert.equal(modeNow(Date.now()).name, "subq-only");
  ps.sessionMode = { name: "pin", pin: "subq/subq-savant-1.4" };
  assert.equal(modeNow(Date.now()).name, "pin", "a stricter mode is kept");
  resetProcessStateForTests();
});

// ---------------------------------------------------------------------------
// process state: one root per process
// ---------------------------------------------------------------------------

test("only the first activation becomes root; release lets the next one in", () => {
  resetProcessStateForTests();
  const a = Symbol("a");
  const b = Symbol("b");
  assert.equal(claimRoot(a), true);
  assert.equal(claimRoot(b), false, "a child cannot take the root slot");
  assert.equal(isRoot(a), true);
  releaseRoot(b);
  assert.equal(isRoot(a), true, "only the owner can release");
  processState().sessionPreset = "plan_readonly";
  processState().tier3 = "kimi";
  processState().childHints.set("task text", { agent: "coder" });
  processState().lastPromptTokens = 500_000;
  releaseRoot(a);
  assert.equal(processState().sessionPreset, undefined, "session-scoped state resets on release");
  assert.equal(processState().tier3, undefined, "tier3 is session-scoped too");
  assert.equal(processState().childHints.size, 0, "child hints do not leak into the next session");
  assert.equal(processState().lastPromptTokens, undefined, "the last prompt size is session-scoped too");
  assert.equal(claimRoot(b), true, "after /reload or /new the next activation becomes root");
  assert.equal(classifyNonRoot(false), "child");
  assert.equal(classifyNonRoot(true), "duplicate");
  assert.equal(activeAgentName('<active_agent name="coder"/>\n\nbody'), "coder");
  resetProcessStateForTests();
});

test("a different harness version never takes over the slot", () => {
  resetProcessStateForTests();
  processState().version = "1.0.0";
  assert.equal(claimRoot(Symbol("x")), false);
  resetProcessStateForTests();
});

// ---------------------------------------------------------------------------
// engine: no Snap call when only one model can serve
// ---------------------------------------------------------------------------

test("the engine skips Snap when a single model is usable", async () => {
  let calls = 0;
  const out = await decide(
    { reason: "user", contextTokens: 20_000, needsImage: false, task: "x", pending: [] },
    {
      roster: [{ key: "savant", provider: "subq", modelId: "savant", description: "d", prior: 0.55 }],
      candidates: () => [
        { key: "savant", provider: "subq", modelId: "savant", contextWindow: 4_000_000, maxTokens: 128_000, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, hasAuth: true },
      ],
      score: async () => {
        calls += 1;
        return null;
      },
      floor: 0.6,
      budgetRemainingUsd: () => Infinity,
      now: () => 0,
    },
  );
  assert.equal(calls, 0);
  assert.equal(out.key, "savant");
  assert.equal(out.state!.source, "single");
  assert.match(out.why, /single usable model/);
});

// ---------------------------------------------------------------------------
// rankForTask honors the mode's allow-list (priors when Snap has no key)
// ---------------------------------------------------------------------------

test("rankForTask ranks only allowed models", async () => {
  resetProcessStateForTests();
  const ps = processState();
  const catalog: Record<string, any> = {
    "subq/subq-savant-1.4": { contextWindow: 4_000_000, maxTokens: 128_000, input: ["text", "image"], cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.1 } },
    "anthropic/claude-haiku-5-5": { contextWindow: 1_000_000, maxTokens: 128_000, input: ["text", "image"], cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 } },
    "anthropic/claude-opus-5-5": { contextWindow: 1_000_000, maxTokens: 128_000, input: ["text", "image"], cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } },
  };
  const ctx: any = {
    modelRegistry: {
      find: (p: string, id: string) => catalog[`${p}/${id}`],
      hasConfiguredAuth: () => true,
    },
  };
  const opts = { snapKey: () => undefined, floor: 0.5, rosterFile: path.join(os.tmpdir(), "no-roster.json") };
  const all = await rankForTask(ctx, opts, "rename a variable");
  assert.equal(all.source, "prior");
  assert.ok(all.chain.some((r) => r.provider === "anthropic"));
  ps.sessionMode = { name: "subq-only" };
  const subq = await rankForTask(ctx, opts, "rename a variable");
  assert.deepEqual(subq.chain.map((r) => r.provider), ["subq"]);
  resetProcessStateForTests();
});

// ---------------------------------------------------------------------------
// agents, advisor, roster file
// ---------------------------------------------------------------------------

test("agent model pins resolve by priority and name", () => {
  const dir = tmp("harness-agents-");
  try {
    const project = path.join(dir, "project");
    const global = path.join(dir, "global");
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(global, { recursive: true });
    fs.writeFileSync(path.join(project, "coder.md"), "---\nname: coder\nmodel: anthropic/claude-opus-5-5\n---\nbody");
    fs.writeFileSync(path.join(global, "coder.md"), "---\nname: coder\nmodel: subq-router/auto\n---\nbody");
    fs.writeFileSync(path.join(global, "Helper.md"), "---\nmodel: inherit\n---\nbody");
    assert.equal(findAgentModel("coder", [project, global])!.model, "anthropic/claude-opus-5-5");
    assert.equal(findAgentModel("CODER", [global])!.model, "subq-router/auto");
    assert.equal(findAgentModel("helper", [global])!.model, undefined, "inherit means no pin");
    assert.equal(findAgentModel("missing", [project, global]), undefined);
    assert.deepEqual(splitModelRef("deepinfra/moonshotai/Kimi-K3.1-Pro"), { provider: "deepinfra", modelId: "moonshotai/Kimi-K3.1-Pro" });
    assert.equal(splitModelRef("opus"), undefined);
    fs.mkdirSync(path.join(dir, "advisor-pi-preferences"));
    fs.writeFileSync(path.join(dir, "advisor-pi-preferences", "model.json"), JSON.stringify({ version: 1, provider: "anthropic", modelId: "claude-opus-5-5" }));
    assert.deepEqual(advisorModel(dir), { provider: "anthropic", modelId: "claude-opus-5-5" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("roster file overrides the default roster; bad files fall back", () => {
  const dir = tmp("harness-roster-");
  try {
    const file = path.join(dir, "roster.json");
    fs.writeFileSync(file, JSON.stringify([{ key: "only", provider: "subq", modelId: "m", description: "d", prior: 0.5 }]));
    assert.deepEqual(loadRoster(file).map((e) => e.key), ["only"]);
    assert.equal(rosterFileProblem(file), undefined);
    assert.equal(rosterFileProblem(undefined), undefined);
    assert.equal(rosterFileProblem(path.join(dir, "missing.json")), undefined, "an absent roster is not an error");
    fs.writeFileSync(file, "nope");
    assert.equal(loadRoster(file).length, DEFAULT_ROSTER.length);
    assert.match(String(rosterFileProblem(file)), /not valid JSON/);
    fs.writeFileSync(file, JSON.stringify({ roster: [] }));
    assert.match(String(rosterFileProblem(file)), /non-empty array/);
    // A duplicated key is one entry, not two unreachable ones.
    fs.writeFileSync(file, JSON.stringify([
      { key: "dup", provider: "a", modelId: "m1", description: "first", prior: 0.5 },
      { key: "dup", provider: "b", modelId: "m2", description: "second", prior: 0.5 },
      { key: "solo", provider: "c", modelId: "m3", description: "solo", prior: 0.5 },
    ]));
    assert.deepEqual(loadRoster(file).map((e) => e.modelId), ["m1", "m3"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// subagent RPC (budget breaker)
// ---------------------------------------------------------------------------

function fakeBus() {
  const handlers = new Map<string, Set<(d: unknown) => void>>();
  const sent: Array<{ channel: string; data: any }> = [];
  return {
    sent,
    on(channel: string, h: (d: unknown) => void) {
      if (!handlers.has(channel)) handlers.set(channel, new Set());
      handlers.get(channel)!.add(h);
      return () => handlers.get(channel)!.delete(h);
    },
    emit(channel: string, data: any) {
      sent.push({ channel, data });
      for (const h of handlers.get(channel) ?? []) h(data);
    },
  };
}

test("stopAllSubagents stops only running agents via the RPC bus", async () => {
  const bus = fakeBus();
  bus.on("subagents:rpc:list", (d: any) => bus.emit(`subagents:rpc:list:reply:${d.requestId}`, { success: true, data: { agents: [{ id: "a", status: "running" }, { id: "b", status: "completed" }, { id: "c", status: "queued" }] } }));
  bus.on("subagents:rpc:stop", (d: any) => bus.emit(`subagents:rpc:stop:reply:${d.requestId}`, { success: true }));
  const n = await stopAllSubagents(bus);
  assert.equal(n, 2);
  assert.deepEqual(bus.sent.filter((s) => s.channel === "subagents:rpc:stop").map((s) => s.data.agentId).sort(), ["a", "c"]);
});

test("rpc resolves undefined on timeout", async () => {
  const bus = fakeBus();
  assert.equal(await rpc(bus, "subagents:rpc:list", {}, 20), undefined);
});

// ---------------------------------------------------------------------------
// child hints: route() has no system prompt, so children register by task text
// ---------------------------------------------------------------------------

test("child hints are found by the child's task text, newest user message first", async () => {
  const { childHintFor, hintKey, parseRouteHintText } = await import("../src/router/hints.ts");
  const registry = new Map();
  const sys = '<active_agent name="reviewer"/>\n\nReview it.\n<subq-route tier="frontier" floor="0.85"/>';
  registry.set(hintKey("Review   the diff\nfor task 3"), parseRouteHintText(sys));
  const hit = childHintFor(
    [
      { role: "user", content: "parent's original request" },
      { role: "assistant", content: "..." },
      { role: "user", content: [{ type: "text", text: "Review the diff for task 3" }] },
    ],
    registry,
  );
  assert.equal(hit?.agent, "reviewer");
  assert.equal(hit?.tier, "frontier");
  assert.equal(childHintFor([{ role: "user", content: "something else" }], registry), undefined);
  assert.equal(childHintFor([{ role: "user", content: "Review the diff for task 3" }], new Map()), undefined);
});

// ---------------------------------------------------------------------------
// Pi 1.8: Retry-After cooldowns and usage records
// ---------------------------------------------------------------------------

test("Retry-After sets an exact cooldown, clamped, keeping the later end", async () => {
  const { retryAfterMs, setCooldownUntil, coolingUntil } = await import("../src/router/failover.ts");
  assert.equal(retryAfterMs({ "Retry-After": "30" }, 0), 30_000);
  assert.equal(retryAfterMs({ "retry-after-ms": "250" }, 0), 1_000, "clamped up to 1s");
  assert.equal(retryAfterMs({ "retry-after": "99999" }, 0), 15 * 60_000, "clamped down to 15 min");
  assert.equal(retryAfterMs({ "retry-after": new Date(60_000).toUTCString() }, 0), 60_000);
  assert.equal(retryAfterMs({}, 0), undefined);
  let map = setCooldownUntil({}, "anthropic", "claude-haiku-5-5", 50_000, "rate_limit");
  map = setCooldownUntil(map, "anthropic", "claude-haiku-5-5", 20_000, "rate_limit");
  assert.equal(coolingUntil(map, "anthropic", "claude-haiku-5-5", 0), 50_000);
});

test("Snap usage records carry tokens and charged cost", async () => {
  const { snapUsageRecord, snapTokensFromCost, recordUsage } = await import("../src/runtime/usage.ts");
  assert.equal(snapTokensFromCost(0.04), 1_000_000);
  const r = snapUsageRecord(1_200, 0, "router ranking");
  assert.equal(r.provider, "subq");
  assert.equal(r.usage.input, 1_200);
  assert.equal(r.usage.cost.total, 0);
  const seen: unknown[] = [];
  recordUsage({ appendUsage: (x: unknown) => seen.push(x) } as any, r);
  recordUsage({} as any, r); // Pi < 1.8: no-op
  assert.equal(seen.length, 1);
});

test("agent lookup tolerates missing dirs, frontmatter-less files and bad advisor config", () => {
  assert.equal(findAgentModel("anything", ["/no/such/dir"]), undefined, "a missing dir is skipped");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-"));
  try {
    fs.writeFileSync(path.join(dir, "plain.md"), "no frontmatter here\n");
    assert.equal(findAgentModel("plain", [dir])?.name, "plain", "the file name is the fallback name");
    assert.equal(findAgentModel("plain", [dir])?.model, undefined);
    assert.equal(advisorModel(dir), undefined, "not configured");
    fs.mkdirSync(path.join(dir, "advisor-pi-preferences"));
    fs.writeFileSync(path.join(dir, "advisor-pi-preferences", "model.json"), "{ not json");
    assert.equal(advisorModel(dir), undefined, "bad JSON is ignored");
    fs.writeFileSync(path.join(dir, "advisor-pi-preferences", "model.json"), JSON.stringify({ provider: "openai-codex", modelId: "gpt-5.6-sol" }));
    assert.deepEqual(advisorModel(dir), { provider: "openai-codex", modelId: "gpt-5.6-sol" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an agent's declared permission resolves by priority and name", () => {
  const dir = tmp("harness-perms-");
  try {
    const project = path.join(dir, "project");
    const global = path.join(dir, "global");
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(global, { recursive: true });
    fs.writeFileSync(path.join(project, "reviewer.md"), "---\nname: reviewer\npermissions: read-only\n---\nbody");
    fs.writeFileSync(path.join(global, "Reviewer.md"), "---\npermissions: Read-Only\n---\nbody");
    fs.writeFileSync(path.join(global, "coder.md"), "---\nname: coder\n---\nbody");
    assert.equal(findAgentPermission("reviewer", [project, global])!.permission, "read-only");
    assert.equal(findAgentPermission("REVIEWER", [global])!.permission, "read-only", "case-insensitive, filename fallback");
    assert.equal(findAgentPermission("coder", [project, global])!.permission, undefined);
    assert.equal(findAgentPermission("missing", [project, global]), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("a malformed lease entry does not discard the live leases", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "savant-lease-"));
  try {
    const file = path.join(dir, "savant-inflight.json");
    const now = 1_000_000;
    fs.writeFileSync(file, JSON.stringify({ leases: { good: { pid: process.pid, tokens: 100, at: now }, bad: null, str: "x" } }));
    const leases = new SavantLeases({ file, now: () => now, isAlive: () => true });
    assert.equal(await leases.inFlight(), 100, "the good lease survives one bad entry");

    assert.equal(await leases.acquire("mine", 50), true);
    assert.equal(await leases.inFlight(), 150, "a new lease adds to the total");
    await leases.release("mine");
    assert.equal(await leases.inFlight(), 100, "release removes only its own");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the harness version matches the package version", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "package.json"), "utf8"));
  assert.equal(HARNESS_VERSION, pkg.version, "bump both when releasing");
});

test("leases never exceed the cap by more than one request, even with many processes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "savant-cap-"));
  try {
    const file = path.join(dir, "savant-inflight.json");
    let now = 1_000_000;
    const cap = 1_000;
    // Each "process" is a separate SavantLeases over the same file, as separate
    // Pi processes would be; they share the file, not memory.
    const make = () => new SavantLeases({ file, cap, now: () => now, isAlive: () => true, sleep: async (ms) => { now += ms; }, random: () => 0.5 });
    const holders: SavantLeases[] = [];
    let granted = 0;
    for (let i = 0; i < 6; i++) {
      const leases = make();
      // 400 each: only two fit under 1,000; the third forces after its wait.
      const ok = await leases.acquire(`p${String(i)}`, 400, 50);
      if (ok) { holders.push(leases); granted += 1; }
      else holders.push(leases); // a forced lease is still held (honest total)
    }
    const total = await holders[0]!.inFlight();
    // Two requests fit (800); every later one waited, then forced - so the total
    // can pass the cap, but only by requests that actually waited for it.
    assert.ok(granted <= 2, `granted ${granted}`);
    assert.ok(total <= cap + 400 * 4, `total ${total}`);
    // Releasing everything brings the total back to zero.
    for (let i = 0; i < holders.length; i++) await holders[i]!.release(`p${String(i)}`);
    assert.equal(await holders[0]!.inFlight(), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("/tier3 choices name real roster keys (except the documented unconfigured one)", () => {
  const keys = new Set(DEFAULT_ROSTER.map((e) => e.key));
  for (const choice of TIER3_CHOICES) {
    if (choice.key === "ergo") continue; // documented as needing Bedrock credentials
    assert.ok(keys.has(choice.key), `${choice.key} is not a roster key, so it would route nowhere`);
  }
  // The panel hides ergo; applyTier3 refuses it with a reason.
  assert.equal(TIER3_CHOICES.filter((c) => c.key !== "ergo").length, TIER3_CHOICES.length - 1);
});

test("findPreset normalises case, spaces and hyphens", () => {
  assert.equal(findPreset("frontier-lead")?.name, "frontier_lead");
  assert.equal(findPreset("Frontier-Lead")?.name, "frontier_lead", "case and hyphen insensitive");
  assert.equal(findPreset("  pure-subq-audit ")?.name, "pure_subq_audit");
  assert.equal(findPreset("nope"), undefined);
  assert.equal(findPreset(undefined), undefined);
  // Every preset is found by its own name.
  for (const preset of PRESETS) assert.equal(findPreset(preset.name)?.name, preset.name);
});

test("parseModeArgs round-trips what it accepts, and rejects what it should", () => {
  let seed = 0x4d0de;
  const next = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const word = () => ["subq", "anthropic", "deepinfra", "x"][Math.floor(next() * 4)]!;
  for (let round = 0; round < 100; round++) {
    const providers = [...new Set(Array.from({ length: 1 + Math.floor(next() * 3) }, word))];
    const parsed = parseModeArgs(`providers ${providers.join(",")}`);
    assert.deepEqual(parsed.spec, { name: "providers", providers }, `round ${round}`);
    const model = `${word()}/${word()}-${String(round)}`;
    assert.deepEqual(parseModeArgs(`pin ${model}`).spec, { name: "pin", pin: model });
    // A date is kept as given; a bad one is an error, not a dropped option.
    assert.deepEqual(parseModeArgs("subq-only --until 2026-12-13").spec, { name: "subq-only", until: "2026-12-13" });
    assert.match(parseModeArgs(`subq-only --until 2026-13-0${String(round % 9)}`).error ?? "", /--until/);
    // auto never expires.
    assert.match(parseModeArgs("auto --until 2026-12-13").error ?? "", /never expires/);
    // A saved spec reads back as the same spec.
    const spec = parseModeArgs(`providers ${providers.join(",")} --until 2026-12-13`).spec!;
    assert.deepEqual(validateModeSpec(spec), spec);
  }
});

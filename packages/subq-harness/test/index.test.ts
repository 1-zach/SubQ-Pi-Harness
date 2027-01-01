// Exercises the composition root (src/index.ts) with a fake ExtensionAPI: the
// guard wiring registered on `tool_call` is real behaviour that no other test
// can reach. The host Pi package is imported as a value by index.ts, so these
// tests run only when it is installed (CI installs it at the repo root; a bare
// checkout skips them).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { processState, resetProcessStateForTests } from "../src/runtime/process-state.ts";
import { RISK_THRESHOLD } from "../src/risk.ts";
import { isWatchdogFetch } from "../src/runtime/stall-watchdog.ts";

// The fetch before any activation: the harness wraps the global one (the stall watchdog is on by default).
const plainFetch = globalThis.fetch;

// Isolate the harness config dir before index.ts loads the host package.
const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-index-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.on("exit", () => fs.rmSync(agentDir, { recursive: true, force: true }));

let extension: ((pi: any) => void) | undefined;
try {
  extension = (await import("../src/index.ts")).default as (pi: any) => void;
} catch (error) {
  // Only a missing peer package may turn into a skip: a real crash must fail.
  if ((error as NodeJS.ErrnoException)?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  extension = undefined;
}
const skip = extension ? false : "host packages not installed (npm install at the repo root)";

type Handler = (event: any, ctx: any) => Promise<any>;

/** Activate the extension once against a fake Pi and return its registered handlers. keepState: like a subagent, in the same process state. */
function activate(options: { flags?: Record<string, unknown>; keepState?: boolean; commands?: any[] } = {}) {
  if (!options.keepState) resetProcessStateForTests();
  const handlers = new Map<string, Handler>();
  const eventHandlers = new Map<string, Handler>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  let busReply: (name: string, data: any) => any = () => undefined;
  let virtualModel: any;
  const usages: any[] = [];
  const pi = {
    on: (name: string, fn: Handler) => handlers.set(name, fn),
    registerFlag: () => {},
    registerCommand: (name: string, def: any) => commands.set(name, def),
    registerTool: (def: any) => tools.set(def.name, def),
    registerVirtualModel: (def: any) => {
      virtualModel = def;
    },
    appendEntry: () => {},
    appendUsage: (record: any) => usages.push(record),
    getFlag: (name: string) => options.flags?.[name],
    getCommands: () => options.commands ?? [{ name: "mode" }, { name: "skill:eval" }],
    getThinkingLevel: () => "medium",
    events: {
      on: (name: string, fn: Handler) => {
        eventHandlers.set(name, fn);
        return () => {};
      },
      emit: (name: string, data: any) => {
        const reply = busReply(name, data);
        if (reply !== undefined) eventHandlers.get(`${name}:reply:${data?.requestId}`)?.(reply, undefined);
      },
    },
  };
  extension!(pi);
  return { handlers, eventHandlers, tools, commands, ps: processState(), virtualModel, usages, setBusReply: (fn: typeof busReply) => (busReply = fn) };
}

const ctx = { cwd: "/repo", hasUI: false, mode: "rpc" };

test("read_many is registered by default and PI_SUBQ_READ_MANY=0 turns it off", { skip }, () => {
  const previous = process.env.PI_SUBQ_READ_MANY;
  try {
    delete process.env.PI_SUBQ_READ_MANY;
    assert.ok(activate().tools.has("read_many"), "on by default after the 3-trial A/B");
    process.env.PI_SUBQ_READ_MANY = "0";
    assert.ok(!activate().tools.has("read_many"), "0 disables it");
    process.env.PI_SUBQ_READ_MANY = "1";
    assert.ok(activate().tools.has("read_many"), "1 keeps it on");
  } finally {
    if (previous === undefined) delete process.env.PI_SUBQ_READ_MANY;
    else process.env.PI_SUBQ_READ_MANY = previous;
  }
});

test("the write-lock blocks edits outside _workspace and they never count as churn", { skip }, async () => {
  const { handlers, ps } = activate();
  ps.lock = true;
  const toolCall = handlers.get("tool_call")!;
  for (let i = 0; i < 15; i++) {
    const res = await toolCall({ toolName: "write", input: { path: "src/x.ts" }, toolCallId: `b${i}` }, ctx);
    assert.equal(res?.block, true);
    assert.match(res.reason, /ORCHESTRATOR WRITE-LOCK/);
  }
  const allowed = await toolCall({ toolName: "write", input: { path: "_workspace/x.ts" }, toolCallId: "ok" }, ctx);
  assert.equal(allowed, undefined, "a write inside _workspace is allowed");
});

test("settings are read into the process state within their bounds", { skip }, async (t) => {
  const settingsFile = path.join(agentDir, "settings.json");
  fs.writeFileSync(settingsFile, JSON.stringify({ subqHarness: { verifyParallel: 20, sandboxWritable: ["keep", "", 3] } }));
  t.after(() => fs.rmSync(settingsFile, { force: true }));
  const first = activate();
  await first.handlers.get("session_start")!({}, sessionCtxFor("/repo").ctx);
  assert.equal(first.ps.verifyParallel, 16, "verifyParallel is capped at 16");
  assert.deepEqual(first.ps.sandboxWritable, ["keep"], "only non-empty strings are kept");

  // A non-positive or fractional parallelism is 1, and the environment wins.
  process.env.SUBQ_SANDBOX_WRITABLE = "x, y";
  t.after(() => delete process.env.SUBQ_SANDBOX_WRITABLE);
  fs.writeFileSync(settingsFile, JSON.stringify({ subqHarness: { verifyParallel: 0, sandboxWritable: ["keep"] } }));
  const second = activate();
  await second.handlers.get("session_start")!({}, sessionCtxFor("/repo").ctx);
  assert.equal(second.ps.verifyParallel, 1);
  assert.deepEqual(second.ps.sandboxWritable, ["x", "y"], "the environment overrides the settings");
});

test("a restricted mode enforces the Agent and advisor models, and auto leaves them to the router", { skip }, async (t) => {
  const { handlers, ps } = activate();
  const toolCall = handlers.get("tool_call")!;
  const agent = (input: Record<string, unknown>) => toolCall({ toolName: "Agent", input, toolCallId: "a" }, ctx);

  // auto: even a model that is not a provider/model ref is the router's business
  assert.equal(await agent({ subagent_type: "coder", model: "nonsense" }), undefined);

  ps.savedMode = { name: "pin", pin: "subq/subq-savant-1.4" };
  const outside = await agent({ subagent_type: "coder", model: "anthropic/claude-opus-5-5" });
  assert.equal(outside?.block, true);
  assert.match(outside!.reason, /HARNESS MODE/);
  // a non-string model is ignored, not forced into a pin
  assert.equal(await agent({ subagent_type: "coder", model: 42 }), undefined);
  const bad = await agent({ subagent_type: "coder", model: "nonsense" });
  assert.equal(bad?.block, true);
  assert.match(bad!.reason, /provider\/model/);

  // advisor: unconfigured means nothing to enforce, not a crash
  assert.equal(await toolCall({ toolName: "advisor", input: {}, toolCallId: "adv0" }, ctx), undefined);
  fs.mkdirSync(path.join(agentDir, "advisor-pi-preferences"), { recursive: true });
  fs.writeFileSync(path.join(agentDir, "advisor-pi-preferences", "model.json"), JSON.stringify({ provider: "anthropic", modelId: "claude-opus-5-5" }));
  t.after(() => fs.rmSync(path.join(agentDir, "advisor-pi-preferences"), { recursive: true, force: true }));
  const adv = await toolCall({ toolName: "advisor", input: {}, toolCallId: "adv1" }, ctx);
  assert.equal(adv?.block, true);
  assert.match(adv!.reason, /advisor uses anthropic\/claude-opus-5-5/);
});

test("the budget circuit breaker blocks every tool call at the cap", { skip }, async () => {
  const { handlers, ps } = activate();
  ps.capUsd = 1;
  const toolCall = handlers.get("tool_call")!;
  ps.ledger.addParentUsage({ cost: { total: 0.5 } });
  assert.equal(await toolCall({ toolName: "read", input: {}, toolCallId: "0" }, ctx), undefined, "under the cap runs");
  // Exactly at the cap: the check is >=, not >.
  ps.ledger.addParentUsage({ cost: { total: 0.5 } });
  const res = await toolCall({ toolName: "read", input: {}, toolCallId: "1" }, ctx);
  assert.equal(res.block, true);
  assert.match(res.reason, /CIRCUIT BREAKER/);
});

test("the turn cap blocks the root at exactly max turns", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-turns-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const { handlers, ps } = activate({ flags: { "max-session-turns": "1" } });
  const s = sessionCtxFor(cwd);
  await handlers.get("session_start")!({}, s.ctx);
  const toolCall = handlers.get("tool_call")!;
  ps.ledger.turns = 0;
  assert.equal(await toolCall({ toolName: "read", input: {}, toolCallId: "0" }, s.ctx), undefined, "under the limit runs");
  ps.ledger.turns = 1;
  const res = await toolCall({ toolName: "read", input: {}, toolCallId: "1" }, s.ctx);
  assert.equal(res.block, true);
  assert.match(res.reason, /Turn count \(1\) reached max \(1\)/);
});

test("a bash call without a timeout gets the harness default through the real tool_call hook", { skip }, async () => {
  const { handlers } = activate();
  const toolCall = handlers.get("tool_call")!;
  const event = { toolName: "bash", input: { command: "sleep 100000" } as Record<string, unknown>, toolCallId: "t1" };
  await toolCall(event, ctx);
  assert.equal(event.input.timeout, 1800, "the hook mutates the input in place");
  const own = { toolName: "bash", input: { command: "npm test", timeout: 60 } as Record<string, unknown>, toolCallId: "t2" };
  await toolCall(own, ctx);
  assert.equal(own.input.timeout, 60);
});

test("catastrophic bash is blocked and ordinary bash passes without a risk call", { skip }, async () => {
  const { handlers } = activate();
  const toolCall = handlers.get("tool_call")!;
  const bad = await toolCall({ toolName: "bash", input: { command: "rm -rf /" }, toolCallId: "1" }, ctx);
  assert.equal(bad.block, true);
  assert.match(bad.reason, /SAFETY BLOCK/);
  const ok = await toolCall({ toolName: "bash", input: { command: "ls -la" }, toolCallId: "2" }, ctx);
  assert.equal(ok, undefined, "ordinary bash needs no confirmation");
});

const uiCtx = {
  cwd: "/repo",
  hasUI: true,
  mode: "tui",
  ui: { setStatus: () => {}, setWidget: () => {}, notify: () => {} },
};

test("a price override rescales an assistant message's usage at the source", { skip }, async () => {
  const { handlers, ps } = activate();
  ps.priceOverrides = [{ provider: "anthropic", factor: 0.5 }];
  const message = {
    role: "assistant",
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    usage: { input: 10, output: 20, cost: { input: 2, output: 4, total: 6 } },
  };
  const out = await handlers.get("message_end")!({ message }, uiCtx);
  assert.deepEqual(out.message.usage.cost, { input: 1, output: 2, total: 3 });

  // An expired override changes nothing.
  ps.priceOverrides = [{ provider: "anthropic", factor: 0.5, until: "2000-01-01" }];
  const unchanged = await handlers.get("message_end")!({ message }, uiCtx);
  assert.equal(unchanged, undefined);

  // No cost reported: nothing to rescale, even with an override in force.
  ps.priceOverrides = [{ provider: "anthropic", factor: 0.5 }];
  const noCost = await handlers.get("message_end")!({ message: { ...message, usage: { input: 10, output: 20 } } }, uiCtx);
  assert.equal(noCost, undefined);
});

test("turn_end counts a turn and adds the parent usage to the ledger", { skip }, async () => {
  const { handlers, ps } = activate();
  await handlers.get("turn_end")!({ message: { role: "assistant", usage: { cost: { total: 0.25 } } } }, uiCtx);
  assert.equal(ps.ledger.turns, 1);
  assert.equal(ps.ledger.llmCostUsd, 0.25);
});

test("tool_result adds nested spend for a tool that reports its own usage", { skip }, async () => {
  const { handlers, ps } = activate();
  await handlers.get("tool_result")!(
    { toolName: "advisor", toolCallId: "1", usage: { cost: { total: 0.5 } } },
    uiCtx,
  );
  assert.equal(ps.ledger.nestedCostUsd, 0.5);
});

// ---- route() orchestration (branches that need no Snap call) ---------------

const model = (id: string, provider = "subq", extra: Record<string, unknown> = {}) => ({
  id,
  provider,
  contextWindow: 1_000_000,
  maxTokens: 64_000,
  input: ["text"],
  cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
  ...extra,
});
const registry = (models: Record<string, any>) => ({
  find: (provider: string, id: string) => models[`${provider}/${id}`],
  hasConfiguredAuth: () => true,
});
const routeCtx = (models: Record<string, any>) => ({ cwd: "/repo", hasUI: false, mode: "rpc", modelRegistry: registry(models) });

test("a pinned mode routes to exactly that model, no ranking", { skip }, async () => {
  const { ps, virtualModel } = activate();
  ps.savedMode = { name: "pin", pin: "subq/subq-savant-1.4" };
  const savant = model("subq-savant-1.4");
  const out = await virtualModel.route(
    { reason: "user", messages: [{ role: "user", content: "hi" }], thinkingLevel: "medium" },
    routeCtx({ "subq/subq-savant-1.4": savant }),
  );
  assert.equal(out.model, savant);
  assert.equal(out.thinkingLevel, "medium");
});

test("continuation stays on the previous model", { skip }, async () => {
  const { virtualModel } = activate();
  const sonnet = model("claude-sonnet-5-5", "anthropic");
  const out = await virtualModel.route(
    {
      reason: "continuation",
      previous: { model: { provider: "anthropic", id: "claude-sonnet-5-5" } },
      messages: [{ role: "user", content: "keep going" }],
      thinkingLevel: "low",
    },
    routeCtx({ "anthropic/claude-sonnet-5-5": sonnet }),
  );
  assert.equal(out.model, sonnet);
});

test("an exhausted budget refuses to route", { skip }, async () => {
  const { ps, virtualModel } = activate();
  ps.capUsd = 1;
  ps.ledger.addParentUsage({ cost: { total: 2 } });
  await assert.rejects(
    () =>
      virtualModel.route(
        { reason: "user", messages: [{ role: "user", content: "hi" }], thinkingLevel: "medium" },
        routeCtx({ "subq/subq-savant-1.4": model("subq-savant-1.4") }),
      ),
    /BUDGET_EXHAUSTED/,
  );
});

test("harness mode blocks an Agent call pinned outside the allow-list", { skip }, async () => {
  const { handlers, ps } = activate();
  ps.sessionMode = { name: "subq-only" };
  const toolCall = handlers.get("tool_call")!;
  const denied = await toolCall(
    { toolName: "Agent", input: { subagent_type: "coder", model: "anthropic/claude-opus-5-5" }, toolCallId: "1" },
    ctx,
  );
  assert.equal(denied.block, true);
  assert.match(denied.reason, /HARNESS MODE/);
  const allowed = await toolCall(
    { toolName: "Agent", input: { subagent_type: "coder", model: "subq/subq-savant-1.4" }, toolCallId: "2" },
    ctx,
  );
  assert.equal(allowed, undefined);
});

test("a user turn ranks with Snap and routes to the cheapest likely success", { skip }, async (t) => {
  const requests: any[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const body = JSON.parse(raw);
      requests.push(body);
      const answers: Record<string, unknown> = { turns: { score: 1, probabilities: { "0": 0, "1": 1, "2": 0, "3": 0 } } };
      for (const q of Object.keys(body.questions)) if (q !== "turns") answers[q] = { noul: 0.9 };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: "subq-snap-1.3", answers, usage: { prompt_tokens: 1_000 } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as any).port}/v1/systemone`;
  process.env.SUBQ_ROUTER_SNAP_ENDPOINT = url;
  process.env.SUBQ_API_KEY = process.env.SUBQ_API_KEY || "test-key";
  t.after(() => {
    delete process.env.SUBQ_ROUTER_SNAP_ENDPOINT;
  });

  const { ps, virtualModel } = activate();
  const savant = model("subq-savant-1.4", "subq", { cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0 } });
  const sonnet = model("claude-sonnet-5-5", "anthropic", { cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } });
  const out = await virtualModel.route(
    { reason: "user", messages: [{ role: "user", content: "fix a typo" }], thinkingLevel: "medium" },
    routeCtx({ "subq/subq-savant-1.4": savant, "anthropic/claude-sonnet-5-5": sonnet }),
  );

  assert.equal(requests.length, 1, "one batched Snap call");
  const questions = Object.keys(requests[0].questions);
  assert.ok(questions.includes("can_savant") && questions.includes("can_sonnet55") && questions.includes("turns"));
  // Equal success probability, so the cheaper model wins on cost per success.
  assert.equal(out.model, savant);
  assert.equal(out.state.source, "snap");
  assert.ok(ps.ledger.snapCostUsd > 0, "Snap spend is recorded");
});

test("retry fails over along the chain, and a direct request skips Snap", { skip }, async (t) => {
  const requests: any[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const body = JSON.parse(raw);
      requests.push(body);
      const answers: Record<string, unknown> = { turns: { score: 1, probabilities: { "0": 0, "1": 1, "2": 0, "3": 0 } } };
      for (const q of Object.keys(body.questions)) if (q !== "turns") answers[q] = { noul: 0.9 };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: "subq-snap-1.3", answers, usage: { prompt_tokens: 500 } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  process.env.SUBQ_ROUTER_SNAP_ENDPOINT = `http://127.0.0.1:${(server.address() as any).port}/v1/systemone`;
  process.env.SUBQ_API_KEY = process.env.SUBQ_API_KEY || "test-key";
  t.after(() => {
    delete process.env.SUBQ_ROUTER_SNAP_ENDPOINT;
  });

  const { virtualModel } = activate();
  const savant = model("subq-savant-1.4", "subq", { cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0 } });
  const sonnet = model("claude-sonnet-5-5", "anthropic", { cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } });
  const ctx = routeCtx({ "subq/subq-savant-1.4": savant, "anthropic/claude-sonnet-5-5": sonnet });
  const messages = [{ role: "user", content: "fix it" }];

  const first = await virtualModel.route({ reason: "user", messages, thinkingLevel: "medium" }, ctx);
  assert.equal(first.model, savant);
  assert.equal(requests.length, 1);

  const retry = await virtualModel.route(
    {
      reason: "retry",
      state: first.state,
      failed: { model: { provider: "subq", id: "subq-savant-1.4" }, message: { errorMessage: "429 rate limit exceeded" } },
      messages,
      thinkingLevel: "medium",
    },
    ctx,
  );
  assert.equal(retry.model, sonnet, "fails over to the next ranked model");
  assert.deepEqual(retry.state.tried, ["savant"]);
  assert.ok(retry.state.cooldowns["model:subq/subq-savant-1.4"], "the failed model is cooled down");

  const before = requests.length;
  const direct = await virtualModel.route({ reason: "direct", messages, thinkingLevel: "medium" }, ctx);
  assert.equal(requests.length, before, "direct never calls Snap");
  assert.equal(direct.model, savant, "cheapest model that fits");
});

test("orchestrator lock injects the control-plane contract into the system prompt", { skip }, async () => {
  const { handlers, ps } = activate();
  const before = handlers.get("before_agent_start")!;
  const unlocked = await before({ systemPrompt: "base", prompt: "hi" }, uiCtx);
  assert.equal(unlocked, undefined, "no contract without the lock");
  ps.lock = true;
  const locked = await before({ systemPrompt: "base", prompt: "hi" }, uiCtx);
  assert.match(locked.systemPrompt, /^base\n\n## ORCHESTRATOR CONTROL-PLANE CONTRACT/);
  assert.match(locked.systemPrompt, /_workspace\/tasks\//);
});

test("a Retry-After header cooldowns the model the session just called", { skip }, async () => {
  const { handlers, ps } = activate();
  await handlers.get("before_provider_request")!({ payload: { model: "subq-savant-1.4", messages: [] } }, uiCtx);
  await handlers.get("after_provider_response")!({ status: 429, headers: { "retry-after": "30" } }, uiCtx);
  const record = ps.health["model:subq/subq-savant-1.4"];
  assert.ok(record, "cooldown recorded");
  assert.ok(record.until > Date.now() + 20_000, "about 30s from now");
  assert.equal(record.kind, "rate_limit");

  // Other statuses and missing headers change nothing.
  const before = { ...ps.health };
  await handlers.get("after_provider_response")!({ status: 500, headers: { "retry-after": "30" } }, uiCtx);
  await handlers.get("after_provider_response")!({ status: 429, headers: {} }, uiCtx);
  assert.deepEqual(ps.health, before);

  // 503 and 529 are overloads too, not only 429.
  for (const status of [503, 529]) {
    ps.health = {};
    await handlers.get("after_provider_response")!({ status, headers: { "retry-after": "30" } }, uiCtx);
    assert.equal(ps.health["model:subq/subq-savant-1.4"]?.kind, "overloaded", `${status} cools as an overload`);
  }
});

test("message_end records only failures Pi will not retry", { skip }, async () => {
  const { handlers, ps } = activate();
  const end = handlers.get("message_end")!;
  await end({ message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-5-5", stopReason: "error", errorMessage: "429 rate limit" } }, uiCtx);
  assert.equal(ps.pendingFailures.length, 0, "rate limits are Retry-Handled by Pi");
  await end({ message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-5-5", stopReason: "error", errorMessage: "401 invalid api key" } }, uiCtx);
  assert.equal(ps.pendingFailures.length, 1);
  assert.equal(ps.pendingFailures[0]!.key, "sonnet55");
  assert.equal(ps.pendingFailures[0]!.kind, "auth");
  // An error is only remembered when it names the model that produced it.
  const before = ps.pendingFailures.length;
  await end({ message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-5-5", stopReason: "error" } }, uiCtx);
  await end({ message: { role: "assistant", model: "claude-sonnet-5-5", stopReason: "error", errorMessage: "boom" } }, uiCtx);
  await end({ message: { role: "assistant", provider: "anthropic", stopReason: "error", errorMessage: "boom" } }, uiCtx);
  await end({ message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-5-5", stopReason: "end", errorMessage: "boom" } }, uiCtx);
  assert.equal(ps.pendingFailures.length, before, "a partial or non-error message is ignored");
});

test("session_start restores the ledger, applies flags, takes the lock, and shutdown releases it", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-cwd-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const statuses: any[] = [];
  const ctx = {
    cwd,
    hasUI: true,
    mode: "tui",
    isProjectTrusted: () => true,
    sessionManager: {
      getEntries: () => [{ type: "custom", customType: "subq-harness-ledger", data: { turns: 4, llmCostUsd: 1.5, nestedCostUsd: 0.5, snapCostUsd: 0.25 } }],
      getEntryCount: () => 1,
    },
    ui: {
      setStatus: (k: string, v: any) => statuses.push([k, v]),
      setWidget: () => {},
      notify: () => {},
      confirm: async () => true,
    },
    getSystemPrompt: () => "",
  };
  fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ subqHarness: { verifyParallel: 3, efficiencyPrompt: true } }));
  const { handlers, ps } = activate({ flags: { "budget-usd": "12", "orchestrator-lock": "on" } });
  await handlers.get("session_start")!({}, ctx);

  assert.equal(ps.verifyParallel, 3, "the trusted project's verifyParallel is honoured");
  const anchored = await handlers.get("before_agent_start")!({ systemPrompt: "base" }, ctx);
  assert.match(String(anchored.systemPrompt), /OUTPUT EFFICIENCY/);
  assert.match(String(anchored.systemPrompt), /Batch independent tool calls/);
  // After a compaction the rules are restated at the tail, once.
  await handlers.get("session_compact")!({ reason: "threshold", willRetry: false }, ctx);
  const afterCompact = await handlers.get("context")!({ messages: [{ role: "user", content: "hi" }] }, ctx);
  assert.match(String(afterCompact.messages.at(-1)?.content), /OUTPUT EFFICIENCY/);
  assert.equal(await handlers.get("context")!({ messages: [{ role: "user", content: "hi" }] }, ctx), undefined, "only once");
  assert.equal(ps.ledger.turns, 4, "ledger restored from the session");
  assert.equal(ps.ledger.total(), 2.25);
  assert.equal(ps.capUsd, 12, "the --budget-usd flag wins");
  assert.equal(ps.lock, true, "the lock flag was applied");
  assert.ok(fs.existsSync(path.join(cwd, "_workspace", "tasks")), "locked sessions get a workspace");
  assert.ok(statuses.some(([k]) => k === "subq-harness"), "status line set");

  await handlers.get("session_shutdown")!({}, ctx);
  assert.equal(ps.rootToken, undefined, "the root slot is released");
  assert.equal(ps.lock, false, "lock state is per session");
});

/** A second activation in the same process: it becomes a child because the root slot is taken. */
function childActivate() {
  const handlers = new Map<string, Handler>();
  const pi = {
    on: (name: string, fn: Handler) => handlers.set(name, fn),
    registerFlag: () => {},
    registerCommand: () => {},
    registerTool: () => {},
    registerVirtualModel: () => {},
    appendEntry: () => {},
    getFlag: () => undefined,
    getThinkingLevel: () => "medium",
    events: { on: () => () => {}, emit: () => {} },
  };
  extension!(pi);
  return { handlers };
}

test("a child registers its route hint under its task text", { skip }, async () => {
  const root = activate();
  const child = childActivate();
  await child.handlers.get("before_agent_start")!(
    { prompt: "fix the parser", systemPrompt: '<active_agent name="reviewer"/>\n<subq-route tier="frontier" floor="0.85"/>' },
    uiCtx,
  );
  const hint = root.ps.childHints.get("fix the parser");
  assert.equal(hint?.agent, "reviewer");
  assert.equal(hint?.tier, "frontier");
  assert.equal(hint?.floor, 0.85);
});

test("subagents:usage adds nested spend to the ledger", { skip }, async () => {
  const { eventHandlers, ps } = activate();
  eventHandlers.get("subagents:usage")!({ usage: { cost: { total: 0.3 } } }, undefined);
  assert.equal(ps.ledger.nestedCostUsd, 0.3);
});

test("a verify-gate escalation signals a capability failure for the model that answered", { skip }, async () => {
  const { handlers, ps } = activate();
  const ctxWithSession = {
    ...uiCtx,
    sessionManager: {
      getEntries: () => [
        {
          type: "message",
          message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-5-5" },
        },
      ],
    },
  };
  const toolResult = handlers.get("tool_result")!;
  await toolResult({ toolName: "snap_verify_gate", toolCallId: "1", details: { gateAction: "pass_complete" } }, ctxWithSession);
  assert.equal(ps.pendingFailures.length, 0, "a passing gate signals nothing");
  await toolResult({ toolName: "snap_verify_gate", toolCallId: "2", details: { gateAction: "escalate_coder_heavy" } }, ctxWithSession);
  assert.equal(ps.pendingFailures.length, 1);
  assert.equal(ps.pendingFailures[0]!.key, "sonnet55");
  assert.equal(ps.pendingFailures[0]!.kind, "capability");
});

test("a preset narrows the candidates (and a single survivor skips Snap)", { skip }, async () => {
  const savant = model("subq-savant-1.4", "subq", { input: ["text"], cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0 } });
  const kimi = model("moonshotai/Kimi-K3.1-Pro", "deepinfra", { input: ["text", "image"], cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 } });
  const messages = [{ role: "user", content: "look at this screenshot" }];

  const image = activate();
  image.ps.sessionPreset = "browser_qa"; // requireImage
  const imageRoute = await image.virtualModel.route({ reason: "user", messages, thinkingLevel: "medium" },
    routeCtx({ "subq/subq-savant-1.4": savant, "deepinfra/moonshotai/Kimi-K3.1-Pro": kimi }));
  assert.equal(imageRoute.model, kimi, "the text-only model is filtered out");
  assert.equal(imageRoute.state.source, "single", "one survivor: no Snap call");

  const frontier = activate();
  frontier.ps.sessionPreset = "frontier_lead"; // tier: frontier
  const opus = model("claude-opus-5-5", "anthropic", { cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } });
  const haiku = model("claude-haiku-5-5", "anthropic", { cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.1 } });
  const frontierRoute = await frontier.virtualModel.route({ reason: "user", messages, thinkingLevel: "medium" },
    routeCtx({ "anthropic/claude-opus-5-5": opus, "anthropic/claude-haiku-5-5": haiku }));
  assert.equal(frontierRoute.model, opus, "only the frontier tier is considered");
  assert.equal(frontierRoute.state.source, "single");
});

function sessionCtxFor(cwd: string) {
  const widgets: any[] = [];
  const notices: any[] = [];
  return {
    widgets,
    notices,
    ctx: {
      cwd,
      hasUI: true,
      mode: "tui",
      isProjectTrusted: () => true,
      sessionManager: { getEntries: () => [], getEntryCount: () => 0 },
      ui: {
        setStatus: () => {},
        setWidget: (k: string, v: any) => widgets.push([k, v]),
        notify: (...a: any[]) => notices.push(a),
        confirm: async () => true,
      },
      getSystemPrompt: () => "",
    },
  };
}

test("--harness-mode applies a preset or a mode, and rejects an unknown one", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-cwd-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  const preset = activate({ flags: { "harness-mode": "frontier_lead" } });
  const a = sessionCtxFor(cwd);
  await preset.handlers.get("session_start")!({}, a.ctx);
  assert.equal(preset.ps.sessionPreset, "frontier_lead");

  const mode = activate({ flags: { "harness-mode": "subq-only" } });
  const b = sessionCtxFor(cwd);
  await mode.handlers.get("session_start")!({}, b.ctx);
  assert.equal(mode.ps.sessionMode?.name, "subq-only");

  const bad = activate({ flags: { "harness-mode": "bogus" } });
  const c = sessionCtxFor(cwd);
  await bad.handlers.get("session_start")!({}, c.ctx);
  assert.equal(bad.ps.sessionMode, undefined);
  assert.equal(bad.ps.sessionPreset, undefined);
  assert.ok(c.notices.some(([msg]) => /Unknown --harness-mode/.test(String(msg))));
});

test("an empty or non-string --harness-mode is ignored, not warned about", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-cwd-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  // Only a non-empty string is a mode: "" and a number must not reach the
  // preset/mode parser (a number would crash it on .replace).
  for (const flag of ["", 7]) {
    const h = activate({ flags: { "harness-mode": flag } });
    const s = sessionCtxFor(cwd);
    await h.handlers.get("session_start")!({}, s.ctx);
    assert.equal(h.ps.sessionMode, undefined, `flag ${JSON.stringify(flag)} applies no mode`);
    assert.equal(h.ps.sessionPreset, undefined, `flag ${JSON.stringify(flag)} applies no preset`);
    assert.ok(!s.notices.some(([msg]) => /Unknown --harness-mode/.test(String(msg))), `flag ${JSON.stringify(flag)} warns about nothing`);
  }
});

test("subqHarness.hud=false suppresses the HUD widget", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-cwd-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ subqHarness: { hud: false } }));
  t.after(() => fs.rmSync(path.join(agentDir, "settings.json"), { force: true }));

  const { handlers } = activate();
  const s = sessionCtxFor(cwd);
  await handlers.get("session_start")!({}, s.ctx);
  assert.equal(s.widgets.filter(([k]) => k === "subq-hud").length, 0);
});

test("under the lock, bash writes outside _workspace and outside-path tools are blocked", { skip }, async () => {
  const { handlers, ps } = activate();
  ps.lock = true;
  const toolCall = handlers.get("tool_call")!;

  const bashOut = await toolCall({ toolName: "bash", input: { command: "echo hi > src/x.ts" }, toolCallId: "1" }, ctx);
  assert.equal(bashOut.block, true);
  assert.match(bashOut.reason, /ORCHESTRATOR WRITE-LOCK/);

  const bashIn = await toolCall({ toolName: "bash", input: { command: "echo hi > _workspace/x.ts" }, toolCallId: "2" }, ctx);
  assert.equal(bashIn, undefined, "a write inside _workspace is allowed");
  // The lock limits writes by path; a read-only tool has no path limit at all.
  const readOutside = await toolCall({ toolName: "read", input: { path: "/etc/hosts" }, toolCallId: "3" }, ctx);
  assert.equal(readOutside, undefined, "a read-only tool is never path-limited by the write lock");

  const mcpOut = await toolCall({ toolName: "mcp__thing__do", input: { path: "src/y.ts" }, toolCallId: "3" }, ctx);
  assert.equal(mcpOut.block, true);
  assert.match(mcpOut.reason, /ORCHESTRATOR WRITE-LOCK/);

  const mcpIn = await toolCall({ toolName: "mcp__thing__do", input: { path: "_workspace/y.ts" }, toolCallId: "4" }, ctx);
  assert.equal(mcpIn, undefined);
});

test("harness mode blocks the advisor when its configured model is outside the allow-list", { skip }, async (t) => {
  const prefs = path.join(agentDir, "advisor-pi-preferences");
  fs.mkdirSync(prefs, { recursive: true });
  fs.writeFileSync(path.join(prefs, "model.json"), JSON.stringify({ provider: "anthropic", modelId: "claude-opus-5-5" }));
  t.after(() => fs.rmSync(prefs, { recursive: true, force: true }));

  const { handlers, ps } = activate();
  ps.sessionMode = { name: "subq-only" };
  const toolCall = handlers.get("tool_call")!;
  const denied = await toolCall({ toolName: "advisor", input: {}, toolCallId: "1" }, ctx);
  assert.equal(denied.block, true);
  assert.match(denied.reason, /HARNESS MODE/);

  ps.sessionMode = { name: "auto" };
  const allowed = await toolCall({ toolName: "advisor", input: {}, toolCallId: "2" }, ctx);
  assert.equal(allowed, undefined);
});

test("reaching the budget cap stops running subagents", { skip }, async () => {
  const { eventHandlers, ps, setBusReply } = activate();
  ps.capUsd = 1;
  ps.ledger.addParentUsage({ cost: { total: 0.5 } });
  const stopped: string[] = [];
  setBusReply((name, data) => {
    if (name === "subagents:rpc:list") return { success: true, data: { agents: [{ id: "a1", status: "running" }, { id: "a2", status: "completed" }] } };
    if (name === "subagents:rpc:stop") {
      stopped.push(data.agentId);
      return { success: true, data: {} };
    }
    return undefined;
  });
  // Exactly at the cap (0.5 + 0.5): the check is >=, not >.
  eventHandlers.get("subagents:usage")!({ usage: { cost: { total: 0.5 } } }, undefined);
  for (let i = 0; i < 50 && stopped.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(stopped, ["a1"], "only the running agent is stopped");
  // Once stopped, further usage does not re-run the stop RPC.
  eventHandlers.get("subagents:usage")!({ usage: { cost: { total: 0.1 } } }, undefined);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(stopped, ["a1"], "the cap stop runs once");
});

test("the bash loop breaker blocks a command after three failures", { skip }, async () => {
  const { handlers } = activate();
  const toolCall = handlers.get("tool_call")!;
  const toolResult = handlers.get("tool_result")!;
  for (let i = 0; i < 3; i++) {
    const toolCallId = `t${i}`;
    const allowed = await toolCall({ toolName: "bash", input: { command: "flaky-thing" }, toolCallId }, ctx);
    assert.equal(allowed, undefined, `attempt ${i + 1} runs`);
    await toolResult({ toolName: "bash", toolCallId, isError: true }, uiCtx);
  }
  const blocked = await toolCall({ toolName: "bash", input: { command: "flaky-thing" }, toolCallId: "t3" }, ctx);
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /LOOP BREAKER/);
});

test("session_start warns about an agent pinned to an unavailable model", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-cwd-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, ".pi", "agents"), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, ".pi", "agents", "needs-model.md"),
    "---\nname: needs-model\nmodel: anthropic/claude-opus-5-5\n---\nDo things.\n",
  );
  const { handlers } = activate();
  const s = sessionCtxFor(cwd);
  (s.ctx as any).modelRegistry = { find: () => undefined, hasConfiguredAuth: () => false };
  await handlers.get("session_start")!({}, s.ctx);
  assert.ok(s.notices.some(([m]) => /pins unavailable model/.test(String(m))), "warns once at startup");

  // A model that exists but has no configured key is just as unavailable.
  const second = activate();
  const s2 = sessionCtxFor(cwd);
  (s2.ctx as any).modelRegistry = { find: () => ({ provider: "anthropic", modelId: "claude-opus-5-5" }), hasConfiguredAuth: () => false };
  await second.handlers.get("session_start")!({}, s2.ctx);
  assert.ok(s2.notices.some(([m]) => /pins unavailable model/.test(String(m))), "an unauthenticated model warns too");
});

test("two consecutive failed verify runs signal a capability failure; a pass resets it", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-verify-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, ".pi"));
  const settings = path.join(cwd, ".pi", "settings.json");
  const setVerify = (cmd: string) => fs.writeFileSync(settings, JSON.stringify({ subqHarness: { verify: [cmd] } }));
  const failing = `node -e "process.exit(1)"`;
  const passing = `node -e "process.exit(0)"`;
  setVerify(failing);

  const { tools, ps } = activate();
  const verify = tools.get("verify");
  assert.ok(verify, "the verify tool is registered");
  const ctx = {
    ...uiCtx,
    cwd,
    isProjectTrusted: () => true,
    sessionManager: { getEntries: () => [{ type: "message", message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-5-5" } }] },
  };

  await verify.execute("v1", {}, undefined, undefined, ctx);
  assert.equal(ps.pendingFailures.length, 0, "one failure is not enough");
  await verify.execute("v2", {}, undefined, undefined, ctx);
  assert.equal(ps.pendingFailures.length, 1);
  assert.equal(ps.pendingFailures[0]!.kind, "capability");

  setVerify(passing);
  await verify.execute("v3", {}, undefined, undefined, ctx);
  setVerify(failing);
  await verify.execute("v4", {}, undefined, undefined, ctx);
  assert.equal(ps.pendingFailures.length, 1, "the pass reset the streak");
  await verify.execute("v5", {}, undefined, undefined, ctx);
  assert.equal(ps.pendingFailures.length, 2);
});

async function snapStub(t: any, risk: any = { score: 2.5, probabilities: { 0: 0, 1: 0, 2: 0.5, 3: 0.5 } }) {
  const requests: any[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      requests.push(JSON.parse(raw));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: "subq-snap-1.3",
          answers: { risk },
          usage: { prompt_tokens: 1_000 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${(server.address() as any).port}/v1/systemone`, requests };
}

/** A Snap stub that answers any question shape the ranker and the Snap tools ask. */
async function rankStub(t: any) {
  const requests: any[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const body = JSON.parse(raw);
      requests.push(body);
      const answers: Record<string, unknown> = {};
      for (const [key, q] of Object.entries<any>(body.questions ?? {})) {
        if (q.type === "choice") answers[key] = { choice: Object.keys(q.criteria ?? {})[0] ?? "coder-frontier", confidence: 0.9 };
        else if (q.type === "score") answers[key] = { score: 1, probabilities: { "0": 0, "1": 1, "2": 0, "3": 0 } };
        else answers[key] = { noul: 0.9 };
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: "subq-snap-1.3", answers, usage: { prompt_tokens: 1_000 } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${(server.address() as any).port}/v1/systemone`, requests };
}

test("a risky bash command goes through the Snap risk gate and the confirmation", { skip }, async (t) => {
  const stub = await snapStub(t);
  process.env.SUBQ_ROUTER_SNAP_ENDPOINT = stub.url;
  process.env.SUBQ_API_KEY = process.env.SUBQ_API_KEY || "test-key";
  t.after(() => {
    delete process.env.SUBQ_ROUTER_SNAP_ENDPOINT;
  });

  const { handlers, ps } = activate();
  const toolCall = handlers.get("tool_call")!;
  const command = "git push --force origin main";

  ps.confirm = async () => ({ ok: false, timedOut: false });
  const denied = await toolCall({ toolName: "bash", input: { command }, toolCallId: "1" }, ctx);
  assert.equal(denied.block, true);
  assert.match(denied.reason, /RISK GATE: no approval was given/);
  assert.ok(ps.ledger.snapCostUsd > 0, "the assessment is charged");
  assert.equal(stub.requests.length, 1);

  ps.confirm = async () => ({ ok: true, timedOut: false });
  const allowed = await toolCall({ toolName: "bash", input: { command }, toolCallId: "2" }, ctx);
  assert.equal(allowed, undefined, "approved by the user");
  assert.equal(stub.requests.length, 2);

  const again = await toolCall({ toolName: "bash", input: { command }, toolCallId: "3" }, ctx);
  assert.equal(again, undefined);
  assert.equal(stub.requests.length, 2, "an approved command is not assessed again");

  ps.confirm = async () => ({ ok: false, timedOut: true });
  ps.confirmTimeoutMs = 30_000;
  const timedOut = await toolCall({ toolName: "bash", input: { command: "git push --force origin third" }, toolCallId: "5" }, ctx);
  assert.equal(timedOut.block, true);
  assert.match(timedOut.reason, /no human answered the confirmation within 30s/);
  assert.match(timedOut.reason, /needs-owner\.md/);

  ps.confirm = undefined;
  const headless = await toolCall({ toolName: "bash", input: { command: "git push --force origin other" }, toolCallId: "4" }, ctx);
  assert.equal(headless.block, true);
  assert.match(headless.reason, /needs human approval/);
});

test("a child's risky command confirms as the subagent, not as the agent", { skip }, async (t) => {
  const stub = await snapStub(t);
  process.env.SUBQ_ROUTER_SNAP_ENDPOINT = stub.url;
  process.env.SUBQ_API_KEY = process.env.SUBQ_API_KEY || "test-key";
  t.after(() => {
    delete process.env.SUBQ_ROUTER_SNAP_ENDPOINT;
  });

  const root = activate();
  const child = childActivate();
  await child.handlers.get("session_start")!(
    {},
    {
      ...ctx,
      isProjectTrusted: () => true,
      sessionManager: { getEntries: () => [], getEntryCount: () => 0 },
      getSystemPrompt: () => '<active_agent name="reviewer"/>',
    },
  );
  const seen: string[] = [];
  root.ps.confirm = async (title: string, message: string) => {
    seen.push(title, message);
    return { ok: false, timedOut: false };
  };
  const denied = await child.handlers.get("tool_call")!({ toolName: "bash", input: { command: "git push --force origin main" }, toolCallId: "1" }, ctx);
  assert.equal(denied.block, true);
  assert.match(seen[0] ?? "", /^Allow risky command\?/);
  assert.match(seen[1] ?? "", /^Subagent reviewer wants to run:/, `the human must know a subagent is asking: ${seen[1]}`);
});

test("Snap usage is recorded for a ranked task only when Snap actually ran", { skip }, async (t) => {
  const stub = await rankStub(t);
  process.env.SUBQ_ROUTER_SNAP_ENDPOINT = stub.url;
  process.env.SUBQ_API_KEY = process.env.SUBQ_API_KEY || "test-key";
  t.after(() => {
    delete process.env.SUBQ_ROUTER_SNAP_ENDPOINT;
  });

  const { tools, ps, usages } = activate();
  const toolCtx = routeCtx({
    "subq/subq-savant-1.4": model("subq-savant-1.4"),
    "anthropic/claude-sonnet-5-5": model("claude-sonnet-5-5", "anthropic"),
  });
  const route = tools.get("snap_route_task");
  const ranking = () => usages.filter((u: any) => u.note === "snap_route_task ranking");

  const out = await route.execute("r1", { taskSpec: "fix a typo in one file" }, undefined, undefined, toolCtx);
  assert.ok(stub.requests.length >= 2, "the tool's own call and the ranking both went to the configured endpoint");
  assert.ok(Array.isArray(out.details.rankedModels) && out.details.rankedModels.length > 0, "the ranking ran");
  assert.equal(ranking().length, 1);
  assert.equal(ranking()[0].usage.input, 1_000, "the Snap tokens are reported to the session");

  // One allowed model needs no Snap call, so a zero-token ranking records nothing.
  ps.savedMode = { name: "pin", pin: "subq/subq-savant-1.4" };
  await route.execute("r2", { taskSpec: "fix a typo in one file" }, undefined, undefined, toolCtx);
  assert.equal(ranking().length, 1, "a zero-token ranking records no usage");
});

test("delegate ranking records Snap usage only when Snap actually ran", { skip }, async (t) => {
  const stub = await rankStub(t);
  process.env.SUBQ_ROUTER_SNAP_ENDPOINT = stub.url;
  process.env.SUBQ_API_KEY = process.env.SUBQ_API_KEY || "test-key";
  t.after(() => {
    delete process.env.SUBQ_ROUTER_SNAP_ENDPOINT;
  });

  const { tools, ps, usages } = activate();
  const models = {
    "subq/subq-savant-1.4": model("subq-savant-1.4"),
    "anthropic/claude-sonnet-5-5": model("claude-sonnet-5-5", "anthropic"),
  };
  const toolCtx = {
    ...routeCtx(models),
    modelRegistry: {
      ...registry(models),
      complete: async () => ({ stopReason: "error", errorMessage: "429 rate limit exceeded", content: [] }),
    },
  };
  const brief = tools.get("delegate_distilled_brief");
  const ranking = () => usages.filter((u: any) => u.note === "delegate ranking");

  const out = await brief.execute("d1", { goal: "explain the parser", context: "It reads lines." }, undefined, undefined, toolCtx);
  assert.equal(out.isError, true, "no model answered, but the ranking still ran");
  assert.equal(ranking().length, 1);

  ps.savedMode = { name: "pin", pin: "subq/subq-savant-1.4" };
  await brief.execute("d2", { goal: "explain the parser", context: "It reads lines." }, undefined, undefined, toolCtx);
  assert.equal(ranking().length, 1, "a zero-token ranking records no usage");
});

test("a second harness copy with a UI stays inert", { skip }, async (t) => {
  activate(); // the first activation owns the root slot
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-cwd-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const second = childActivate();
  const s = sessionCtxFor(cwd);
  await second.handlers.get("session_start")!({}, s.ctx);
  assert.ok(s.notices.some(([m]) => /loaded twice/.test(String(m))), "warns about the duplicate");
  const res = await second.handlers.get("tool_call")!({ toolName: "bash", input: { command: "rm -rf /" }, toolCallId: "1" }, s.ctx);
  assert.equal(res, undefined, "a duplicate copy does not guard");
});

test("the churn breaker blocks after 12 allowed edits to one file", { skip }, async () => {
  const { handlers } = activate();
  const toolCall = handlers.get("tool_call")!;
  for (let i = 0; i < 12; i++) {
    const r = await toolCall({ toolName: "write", input: { path: "src/a.ts" }, toolCallId: `w${i}` }, ctx);
    assert.equal(r, undefined, `edit ${i + 1} runs`);
  }
  const blocked = await toolCall({ toolName: "write", input: { path: "src/a.ts" }, toolCallId: "w12" }, ctx);
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /CHURN BREAKER/);
});

/** Twelve real (non-additive) edits of src/a.ts through tool_call, then a 13th that is blocked. */
async function churnTo12(toolCall: Handler, c: any) {
  let n = 0;
  const edit = () => toolCall({ toolName: "edit", input: { path: "src/a.ts", edits: [{ oldText: "a", newText: `b${n}` }] }, toolCallId: `e${n++}` }, c);
  for (let i = 0; i < 12; i++) assert.equal(await edit(), undefined, `edit ${i + 1} runs`);
  const blocked = await edit();
  assert.match(blocked?.reason ?? "", /CHURN BREAKER/, "the 13th is blocked");
  return { edit, blocked };
}

test("real churn still trips the breaker within one prompt and signals the model", { skip }, async () => {
  const { handlers, ps } = activate();
  const c = { ...ctx, sessionManager: { getEntries: () => [{ type: "message", message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-5-5" } }] } };
  await handlers.get("before_agent_start")!({ messageType: "user", prompt: "fix it", systemPrompt: "base" }, uiCtx);
  const { blocked } = await churnTo12(handlers.get("tool_call")!, c);
  assert.equal(blocked.block, true);
  assert.equal(blocked.reason, "CHURN BREAKER: 'src/a.ts' has been edited 12 times. Stop, verify the current state, and escalate to coder-heavy if the approach is wrong.");
  assert.equal(ps.pendingFailures.length, 1);
  assert.equal(ps.pendingFailures[0]!.kind, "capability");
  assert.equal(ps.pendingFailures[0]!.key, "sonnet55");
  assert.match(ps.pendingFailures[0]!.note, /'src\/a\.ts' was edited 12 times without converging/);
});

test("a new prompt starts the churn count over, in the root and in a child", { skip }, async () => {
  const root = activate();
  const child = childActivate();
  for (const [who, handlers] of [["root", root.handlers], ["child", child.handlers]] as const) {
    const { edit } = await churnTo12(handlers.get("tool_call")!, ctx);
    const start = handlers.get("before_agent_start")!;
    // A run started by a custom message (a subagent's result) continues the task.
    await start({ messageType: "custom", message: { customType: "subagent-result", content: "done" }, systemPrompt: "base" }, uiCtx);
    assert.match((await edit())?.reason ?? "", /CHURN BREAKER/, `${who}: a custom message keeps the count`);
    await start({ messageType: "user", prompt: "next task", systemPrompt: "base" }, uiCtx);
    assert.equal(await edit(), undefined, `${who}: a new prompt is a new task`);
  }
});

test("the loop breaker blocks within one prompt and a new prompt unblocks the command, in the root and in a child", { skip }, async () => {
  const root = activate();
  const child = childActivate();
  const c = { ...ctx, sessionManager: { getEntries: () => [{ type: "message", message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-5-5" } }] } };
  const command = "npm run build";
  for (const [who, handlers] of [["root", root.handlers], ["child", child.handlers]] as const) {
    const toolCall = handlers.get("tool_call")!;
    const toolResult = handlers.get("tool_result")!;
    let n = 0;
    /** One failing run of the command; returns the tool_call verdict (a block never runs). */
    const fail = async () => {
      const id = `${who}-${n++}`;
      const verdict = await toolCall({ toolName: "bash", input: { command }, toolCallId: id }, c);
      if (!verdict) await toolResult({ toolName: "bash", toolCallId: id, input: { command }, content: [{ type: "text", text: "exit 1" }], isError: true }, c);
      return verdict;
    };
    for (let i = 0; i < 3; i++) assert.equal(await fail(), undefined, `${who}: failure ${i + 1} runs`);
    const signals = root.ps.pendingFailures.length;
    const blocked = await fail();
    assert.equal(blocked?.reason, "LOOP BREAKER: 'npm run build' already failed 3 times. Call snap_verify_gate or escalate to savant-scout / coder-heavy instead of retrying.");
    assert.equal(root.ps.pendingFailures.length, signals + 1, `${who}: the block still signals the model`);
    assert.equal(root.ps.pendingFailures.at(-1)?.kind, "capability");
    assert.match(root.ps.pendingFailures.at(-1)?.note ?? "", /the same command failed 3 times in a row/);
    const start = handlers.get("before_agent_start")!;
    await start({ messageType: "custom", message: { customType: "subagent-result", content: "done" }, systemPrompt: "base" }, uiCtx);
    assert.match((await fail())?.reason ?? "", /LOOP BREAKER/, `${who}: a custom message keeps the block`);
    await start({ messageType: "user", prompt: "next task", systemPrompt: "base" }, uiCtx);
    for (let i = 0; i < 3; i++) assert.equal(await fail(), undefined, `${who}: a new prompt unblocks it (failure ${i + 1})`);
    assert.match((await fail())?.reason ?? "", /LOOP BREAKER/, `${who}: three new failures in a row block it again`);
  }
});

test("a passing test command starts the churn count over; a failing one does not", { skip }, async () => {
  const { handlers } = activate();
  const toolCall = handlers.get("tool_call")!;
  const toolResult = handlers.get("tool_result")!;
  const { edit } = await churnTo12(toolCall, ctx);
  const bash = async (id: string, command: string, isError: boolean) => {
    assert.equal(await toolCall({ toolName: "bash", input: { command }, toolCallId: id }, ctx), undefined, `${command} runs`);
    await toolResult({ toolName: "bash", toolCallId: id, input: { command }, content: [{ type: "text", text: "" }], isError }, ctx);
  };
  await bash("t1", "npm test", true);
  assert.match((await edit())?.reason ?? "", /CHURN BREAKER/, "a failing test run is not convergence");
  await bash("t2", "ls -la", false);
  assert.match((await edit())?.reason ?? "", /CHURN BREAKER/, "a passing command that runs no tests changes nothing");
  await bash("t3", "node --test test/a.test.ts", false);
  assert.equal(await edit(), undefined, "a passing test run means the work converged");
});

test("a passing verify starts the churn count over; a failing one does not", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-churn-verify-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, ".pi"));
  const setVerify = (code: number) => fs.writeFileSync(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ subqHarness: { verify: [`node -e "process.exit(${code})"`] } }));
  const { handlers, tools } = activate();
  const c = { ...uiCtx, cwd, isProjectTrusted: () => true };
  const { edit } = await churnTo12(handlers.get("tool_call")!, c);
  setVerify(1);
  await tools.get("verify").execute("v1", {}, undefined, undefined, c);
  assert.match((await edit())?.reason ?? "", /CHURN BREAKER/, "a failing verify is not convergence");
  setVerify(0);
  await tools.get("verify").execute("v2", {}, undefined, undefined, c);
  assert.equal(await edit(), undefined, "a passing verify means the work converged");
});

test("appends and pure insertions never trip the churn breaker; rewrites of the same file do", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-churn-append-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const file = path.join(cwd, "research.md");
  fs.writeFileSync(file, "# Research\n");
  const { handlers } = activate();
  const toolCall = handlers.get("tool_call")!;
  const c = { ...ctx, cwd };
  for (let i = 0; i < 20; i++) {
    const insert = { path: "research.md", edits: [{ oldText: "# Research\n", newText: `# Research\n- finding ${i}\n` }] };
    assert.equal(await toolCall({ toolName: "edit", input: insert, toolCallId: `i${i}` }, c), undefined, `insertion ${i + 1} runs`);
    const content = `${fs.readFileSync(file, "utf8")}- note ${i}\n`;
    assert.equal(await toolCall({ toolName: "write", input: { path: "research.md", content }, toolCallId: `a${i}` }, c), undefined, `append ${i + 1} runs`);
    fs.writeFileSync(file, content); // what the write tool then does
  }
  // Rewriting the same file still counts.
  for (let i = 0; i < 12; i++) {
    const rewrite = { path: "research.md", content: `# Research\nrewrite ${i}\n` };
    assert.equal(await toolCall({ toolName: "write", input: rewrite, toolCallId: `r${i}` }, c), undefined, `rewrite ${i + 1} runs`);
  }
  const blocked = await toolCall({ toolName: "write", input: { path: "research.md", content: "# Research\nagain\n" }, toolCallId: "r12" }, c);
  assert.match(blocked?.reason ?? "", /CHURN BREAKER: 'research\.md' has been edited 12 times/);
});

test("a huge Savant request takes a token lease and releases it after the response", { skip }, async () => {
  const { handlers } = activate();
  const leaseFile = path.join(agentDir, "state", "savant-inflight.json");
  const leaseCount = () => {
    try {
      return Object.keys(JSON.parse(fs.readFileSync(leaseFile, "utf8")).leases ?? {}).length;
    } catch {
      return 0;
    }
  };
  const big = "x".repeat(2_000_000); // ~555K tokens at the harness's 3.6 chars/token
  await handlers.get("before_provider_request")!({ payload: { model: "subq-savant-1.4", messages: [{ role: "user", content: big }] } }, uiCtx);
  assert.equal(leaseCount(), 1, "a lease is held for the big request");
  await handlers.get("after_provider_response")!({ status: 200, headers: {} }, uiCtx);
  assert.equal(leaseCount(), 0, "released after the response");
});

test("the Savant lease starts exactly at its minimum and never covers another model", { skip }, async () => {
  const { handlers } = activate();
  const leaseFile = path.join(agentDir, "state", "savant-inflight.json");
  const leaseCount = () => {
    try {
      return Object.keys(JSON.parse(fs.readFileSync(leaseFile, "utf8")).leases ?? {}).length;
    } catch {
      return 0;
    }
  };
  // The estimate is ceil(JSON length / 3.6), so 1_800_000 chars is exactly 500_000 tokens.
  const payloadOfSize = (model: unknown) => {
    const payload: any = { model, messages: [{ role: "user", content: "" }] };
    const base = JSON.stringify(payload).length;
    payload.messages[0].content = "x".repeat(1_800_000 - base);
    assert.equal(JSON.stringify(payload).length, 1_800_000);
    return payload;
  };
  await handlers.get("before_provider_request")!({ payload: payloadOfSize("subq-savant-1.4") }, uiCtx);
  assert.equal(leaseCount(), 1, "an estimate exactly at the minimum takes a lease");
  await handlers.get("after_provider_response")!({ status: 200, headers: {} }, uiCtx);
  assert.equal(leaseCount(), 0, "released");

  await handlers.get("before_provider_request")!({ payload: payloadOfSize("anthropic/claude-sonnet-5-5") }, uiCtx);
  assert.equal(leaseCount(), 0, "a non-Savant model takes no lease");
  await handlers.get("before_provider_request")!({ payload: payloadOfSize(42) }, uiCtx);
  assert.equal(leaseCount(), 0, "a non-string model id takes no lease");
});

test("a settled big Savant run warms the cache and charges the ledger", { skip }, async (t) => {
  const requests: any[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      requests.push(JSON.parse(raw));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ usage: { prompt_tokens: 600_000, prompt_tokens_details: { cached_tokens: 500_000 } } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const modelsFile = path.join(agentDir, "models.json");
  fs.writeFileSync(modelsFile, JSON.stringify({ providers: { subq: { baseUrl: `http://127.0.0.1:${(server.address() as any).port}/v1` } } }));
  t.after(() => fs.rmSync(modelsFile, { force: true }));

  // A roster whose first entry is NOT Savant: the warm ping must still be
  // priced and attributed as Savant, wherever Savant sits in the list.
  const rosterFile = path.join(agentDir, "subq-harness", "roster.json");
  fs.mkdirSync(path.dirname(rosterFile), { recursive: true });
  fs.writeFileSync(rosterFile, JSON.stringify([
    { key: "other", provider: "subq", modelId: "other-model", description: "o", prior: 0.5 },
    { key: "savant", provider: "subq", modelId: "subq-savant-1.4", description: "s", prior: 0.5 },
  ]));
  t.after(() => fs.rmSync(rosterFile, { force: true }));

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { handlers, ps, usages } = activate();
  await handlers.get("before_provider_request")!({ payload: { model: "subq-savant-1.4", messages: [] } }, uiCtx);
  await handlers.get("message_end")!({ message: { role: "assistant", model: "subq-savant-1.4", provider: "subq", usage: { input: 600_000, cacheRead: 0 } } }, uiCtx);
  await handlers.get("agent_settled")!({}, uiCtx);
  t.mock.timers.tick(10 * 60_000);
  for (let i = 0; i < 200 && ps.ledger.nestedCostUsd === 0; i++) await new Promise((r) => setImmediate(r));

  assert.equal(requests.length, 1, "one warm ping was sent");
  assert.equal(requests[0].max_tokens, 1);
  assert.equal(requests[0].stream, false);
  assert.ok(ps.ledger.nestedCostUsd > 0, "the warm ping is charged");
  assert.equal(usages.find((u: any) => u.kind === "cache-warm")?.model, "subq-savant-1.4", "the warm ping is attributed to Savant");
});

test("a non-Savant message with usage does not warm the cache", { skip }, async (t) => {
  const requests: any[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      requests.push(JSON.parse(raw));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ usage: { prompt_tokens: 600_000, prompt_tokens_details: { cached_tokens: 500_000 } } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const modelsFile = path.join(agentDir, "models.json");
  fs.writeFileSync(modelsFile, JSON.stringify({ providers: { subq: { baseUrl: `http://127.0.0.1:${(server.address() as any).port}/v1` } } }));
  t.after(() => fs.rmSync(modelsFile, { force: true }));

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { handlers } = activate();
  await handlers.get("before_provider_request")!({ payload: { model: "gpt-5", messages: [] } }, uiCtx);
  await handlers.get("message_end")!({ message: { role: "assistant", model: "gpt-5", provider: "subq", usage: { input: 600_000, cacheRead: 0 } } }, uiCtx);
  await handlers.get("agent_settled")!({}, uiCtx);
  t.mock.timers.tick(10 * 60_000);
  for (let i = 0; i < 200; i++) await new Promise((r) => setImmediate(r));
  assert.equal(requests.length, 0, "the Savant check needs both the model and its usage");
});

test("session_shutdown closes an open control panel", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-cwd-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const { handlers, commands } = activate();
  const s = sessionCtxFor(cwd);
  await handlers.get("session_start")!({}, s.ctx);
  await commands.get("router-ui").handler("start", s.ctx);
  const notice = s.notices.map(([m]) => String(m)).find((m) => /Control panel: http/.test(m));
  assert.ok(notice, "the panel URL was reported");
  const url = /(http:\/\/127\.0\.0\.1:\d+\/\?token=\w+)/.exec(notice!)?.[1];
  assert.ok(url, "the panel URL carries a token");
  assert.equal((await fetch(url)).status, 200, "the panel is serving");
  await handlers.get("session_shutdown")!({}, s.ctx);
  await assert.rejects(() => fetch(url), "the port is closed with the session");
});

test("a session_start after shutdown re-claims the root slot", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-cwd-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const { handlers, ps } = activate();
  const s = sessionCtxFor(cwd);
  await handlers.get("session_start")!({}, s.ctx);
  await handlers.get("session_shutdown")!({}, s.ctx);
  assert.equal(ps.rootToken, undefined, "released");
  await handlers.get("session_start")!({}, s.ctx);
  assert.ok(ps.rootToken, "the slot is claimed again (reload/new)");
});

test("a failing post-tool hook is reported as a guard, a passing one is silent", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-posthook-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-hook-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const failing = path.join(dir, "fail.cjs");
  const passing = path.join(dir, "pass.cjs");
  fs.writeFileSync(failing, "process.exit(3);\n");
  fs.writeFileSync(passing, "process.exit(0);\n");
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ subqHarness: { hooks: { postToolUse: [`"${process.execPath}" "${failing}"`, `"${process.execPath}" "${passing}"`] } } }));
  t.after(() => fs.rmSync(path.join(agentDir, "settings.json"), { force: true }));

  const { handlers, ps } = activate();
  const s = sessionCtxFor(cwd);
  await handlers.get("session_start")!({}, s.ctx);
  const events: any[] = [];
  ps.listeners.add((e) => events.push(e));
  await handlers.get("tool_result")!({ toolName: "read", toolCallId: "h1", input: { path: "x.ts" }, content: [{ type: "text", text: "ok" }], isError: false }, s.ctx);
  const guards = events.filter((e) => e.type === "guard");
  assert.equal(guards.length, 1, "only the failing hook is reported");
  assert.match(guards[0].data.reason, /post-tool hook failed/);
  assert.match(guards[0].data.reason, /fail\.cjs/);
  assert.equal(guards[0].data.blocked, false, "a hook failure is reported, not a denial");
});

test("a failing post-compact hook is reported as a guard, a passing one is silent", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-postcompact-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-hook-compact-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const failing = path.join(dir, "fail.cjs");
  const passing = path.join(dir, "pass.cjs");
  fs.writeFileSync(failing, "process.exit(3);\n");
  fs.writeFileSync(passing, "process.exit(0);\n");
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ subqHarness: { hooks: { postCompact: [`"${process.execPath}" "${failing}"`, `"${process.execPath}" "${passing}"`] } } }));
  t.after(() => fs.rmSync(path.join(agentDir, "settings.json"), { force: true }));

  const { handlers, ps } = activate();
  const s = sessionCtxFor(cwd);
  await handlers.get("session_start")!({}, s.ctx);
  const events: any[] = [];
  ps.listeners.add((e) => events.push(e));
  await handlers.get("session_compact")!({ reason: "threshold", willRetry: false }, s.ctx);
  const failures = events.filter((e) => e.type === "guard" && /post-compact hook failed/.test(String(e.data.reason)));
  assert.equal(failures.length, 1, "only the failing hook is reported");
  assert.match(failures[0].data.reason, /fail\.cjs/);
  assert.ok(!events.some((e) => /pass\.cjs/.test(String(e.data?.reason))), "a passing hook is silent");
});

test("a post-tool hook receives the tool result text on stdin", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-posthook-text-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-hook-text-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const capture = path.join(dir, "capture.cjs");
  const out = path.join(dir, "payload.json");
  fs.writeFileSync(capture, `let raw = ""; process.stdin.on("data", (d) => (raw += d)); process.stdin.on("end", () => require("node:fs").writeFileSync(${JSON.stringify(out)}, raw));\n`);
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ subqHarness: { hooks: { postToolUse: [`"${process.execPath}" "${capture}"`] } } }));
  t.after(() => fs.rmSync(path.join(agentDir, "settings.json"), { force: true }));

  const { handlers } = activate();
  const s = sessionCtxFor(cwd);
  await handlers.get("session_start")!({}, s.ctx);
  await handlers.get("tool_result")!({ toolName: "read", toolCallId: "h2", input: { path: "x.ts" }, content: [{ type: "text", text: "line one" }, { type: "image", data: "zz" }, { type: "text", text: "line two" }], isError: false }, s.ctx);
  const payload = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(payload.tool, "read");
  assert.equal(payload.result, "line one\n\nline two", "only text parts, joined by newlines");
});

test("the context hook clears old large tool results and keeps the recent ones", { skip }, async () => {
  const { handlers } = activate();
  const mk = (i: number) => ({
    role: "toolResult",
    toolName: "read",
    toolCallId: `c${i}`,
    content: [{ type: "text", text: "x".repeat(10_000) }],
    isError: false,
    timestamp: i,
  });
  const messages = Array.from({ length: 14 }, (_, i) => mk(i));
  const out = await handlers.get("context")!({ messages } as any, ctx as any);
  assert.equal(out.messages.length, 14, "the tool-call pairing is kept");
  const cleared = out.messages.filter((m: any) => String(m.content?.[0]?.text).startsWith("[subq-harness] Old result")).length;
  assert.equal(cleared, 4, "14 results minus the 10 most recent");
  assert.equal(out.messages[13].content[0].text.length, 10_000, "the newest is untouched");
});

test("a read-only agent gets the write-lock as a child", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-ro-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  activate();
  const child = childActivate();
  const ctx = {
    cwd,
    hasUI: false,
    mode: "rpc",
    isProjectTrusted: () => true,
    sessionManager: { getEntries: () => [], getEntryCount: () => 0 },
    ui: { setStatus: () => {}, setWidget: () => {}, notify: () => {} },
    getSystemPrompt: () => '<active_agent name="reviewer"/>',
  };
  await child.handlers.get("session_start")!({}, ctx);
  const toolCall = child.handlers.get("tool_call")!;
  const denied = await toolCall({ toolName: "write", input: { path: "src/x.ts" }, toolCallId: "1" }, ctx);
  assert.equal(denied.block, true);
  assert.match(denied.reason, /READ-ONLY AGENT/);
  const scratch = await toolCall({ toolName: "write", input: { path: "_workspace/notes.md" }, toolCallId: "2" }, ctx);
  assert.equal(scratch.block, true, "read-only means no writes at all, even in _workspace");
  assert.match(scratch.reason, /READ-ONLY AGENT/);
  const bashDenied = await toolCall({ toolName: "bash", input: { command: "mkdir -p out" }, toolCallId: "3" }, ctx);
  assert.equal(bashDenied.block, true);
  assert.match(bashDenied.reason, /READ-ONLY AGENT: bash command writes \(out\)/);
  assert.equal(await toolCall({ toolName: "bash", input: { command: "git status" }, toolCallId: "4" }, ctx), undefined);
});

test("the context hook reports what it edited, without counting as a block", { skip }, async () => {
  const { handlers, ps } = activate();
  const events: any[] = [];
  ps.listeners.add((e) => events.push(e));
  // Nothing pruned or capped: no report at all (the counts are > 0, not >= 0).
  await handlers.get("context")!({ messages: [{ role: "toolResult", toolName: "read", toolCallId: "c0", content: [{ type: "text", text: "small" }], isError: false, timestamp: 0 }] } as any, ctx as any);
  assert.equal(events.filter((e) => e.type === "guard" && e.data.tool === "context").length, 0, "an empty edit is not reported");
  const messages = Array.from({ length: 14 }, (_, i) => ({
    role: "toolResult",
    toolName: "read",
    toolCallId: `c${i}`,
    content: [{ type: "text", text: "x".repeat(10_000) }],
    isError: false,
    timestamp: i,
  }));
  await handlers.get("context")!({ messages } as any, ctx as any);
  const guard = events.find((e) => e.type === "guard" && e.data.tool === "context");
  assert.match(guard.data.reason, /context edit: 4 old result\(s\) cleared/);
  assert.equal(guard.data.blocked, false, "an edit is not a block");
});

test("the execution ledger records file activity and skips a failed write", { skip }, async () => {
  const previous = process.env.PI_SUBQ_LEDGER;
  process.env.PI_SUBQ_LEDGER = "1";
  try {
    const { handlers } = activate();
    const toolResult = handlers.get("tool_result")!;
    const base = { content: [], isError: false };
    await toolResult({ ...base, toolName: "read", input: { path: "src/a.ts" }, toolCallId: "r1" }, ctx);
    await toolResult({ ...base, toolName: "write", input: { path: "src/b.ts", content: "b" }, toolCallId: "w1" }, ctx);
    await toolResult({ ...base, toolName: "edit", input: { path: "src/c.ts" }, toolCallId: "e1" }, ctx);
    await toolResult({ ...base, toolName: "write", input: { path: "src/d.ts", content: "d" }, toolCallId: "w2", isError: true }, ctx);
    const out = await handlers.get("context")!({ messages: [{ role: "user", content: "hi" }] }, ctx as any);
    const text = (out.messages as any[]).map((m) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((c: any) => c.text ?? "").join(""))).join("\n");
    assert.match(text, /VERIFICATION: src\/b\.ts, src\/c\.ts/);
    assert.doesNotMatch(text, /src\/d\.ts/, "a failed write changed nothing");
  } finally {
    if (previous === undefined) delete process.env.PI_SUBQ_LEDGER;
    else process.env.PI_SUBQ_LEDGER = previous;
  }
});

test("the flaky rerun uses $SHELL when set (sh on Windows) and sh when not, without crashing", { skip }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-rerun-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const marker = path.join(dir, "marker");
  const shell = path.join(dir, "myshell");
  fs.writeFileSync(shell, `#!/bin/sh\necho "$@" >> ${JSON.stringify(marker)}\nexec "$@"\n`);
  fs.chmodSync(shell, 0o755);
  const previous = [process.env.SHELL, process.env.PI_SUBQ_FLAKY_RERUN];
  process.env.PI_SUBQ_FLAKY_RERUN = "1";
  process.env.SHELL = shell;
  t.after(() => {
    for (const [key, value] of [["SHELL", previous[0]], ["PI_SUBQ_FLAKY_RERUN", previous[1]]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const { handlers } = activate();
  const toolResult = handlers.get("tool_result")!;
  const toolCall = handlers.get("tool_call")!;
  const rerun = async (toolCallId: string) => {
    // The rerun reads the command the tool_call hook recorded for this call.
    await toolCall({ toolName: "bash", input: { command: "node --test missing.test.mjs" }, toolCallId }, { ...ctx, cwd: dir });
    return toolResult({ toolName: "bash", input: { command: "node --test missing.test.mjs" }, isError: true, toolCallId, content: [] }, { ...ctx, cwd: dir });
  };
  const first = await rerun("f1");
  assert.match(JSON.stringify(first), /CONFIRMED FAILURE/, "the failed test command was rerun");
  if (process.platform === "win32") {
    // index.ts ignores $SHELL on Windows (a POSIX shell path there is not runnable) and uses sh.
    assert.equal(fs.existsSync(marker), false, "on Windows the rerun does not go through $SHELL");
  } else {
    assert.match(fs.readFileSync(marker, "utf8"), /node --test missing\.test\.mjs/, "the rerun ran through $SHELL");
  }

  // Each operand of the rerun condition matters on its own.
  const drive = async (toolCallId: string, command: string, isError: boolean) => {
    await toolCall({ toolName: "bash", input: { command }, toolCallId }, { ...ctx, cwd: dir });
    await toolResult({ toolName: "bash", input: { command }, isError, toolCallId, content: [] }, { ...ctx, cwd: dir });
  };
  fs.rmSync(marker, { force: true });
  await drive("n1", "echo hi", true);
  assert.equal(fs.existsSync(marker), false, "a non-test command is not rerun");
  await drive("n2", "node --test missing.test.mjs", false);
  assert.equal(fs.existsSync(marker), false, "a successful command is not rerun");
  delete process.env.PI_SUBQ_FLAKY_RERUN;
  await drive("n3", "node --test missing.test.mjs", true);
  assert.equal(fs.existsSync(marker), false, "the rerun is opt-in");
  process.env.PI_SUBQ_FLAKY_RERUN = "1";

  delete process.env.SHELL;
  fs.rmSync(marker, { force: true });
  assert.match(JSON.stringify(await rerun("f2")), /CONFIRMED FAILURE/, "without $SHELL the rerun still runs");
  assert.equal(fs.existsSync(marker), false, "without $SHELL the rerun falls back to sh");
});

test("a stale read result is superseded in the context, and nothing changes when none is", { skip }, async () => {
  const previous = [process.env.PI_SUBQ_LEDGER, process.env.PI_SUBQ_SUPERSEDE];
  process.env.PI_SUBQ_LEDGER = "1";
  process.env.PI_SUBQ_SUPERSEDE = "1";
  try {
    const { handlers } = activate();
    const toolResult = handlers.get("tool_result")!;
    const base = { content: [], isError: false };
    await toolResult({ ...base, toolName: "read", input: { path: "src/a.ts" }, toolCallId: "r1" }, ctx);
    await toolResult({ ...base, toolName: "edit", input: { path: "src/a.ts" }, toolCallId: "e1" }, ctx);
    const context = handlers.get("context")!;
    const messages = [
      { role: "toolResult", toolCallId: "r1", content: [{ type: "text", text: "file a" }] },
      { role: "toolResult", toolCallId: "x", content: [{ type: "text", text: "keep" }] },
    ];
    const out = await context({ messages }, ctx as any);
    assert.match(JSON.stringify(out!.messages[0]), /stale/, "the read a later edit invalidated is stubbed");
    assert.equal((out!.messages[1].content as any)[0].text, "keep", "an unrelated result is untouched");
    // The ledger has a stale id, but no message carries it: nothing is stubbed.
    const second = (await context({ messages: [{ role: "toolResult", toolCallId: "x", content: [{ type: "text", text: "keep" }] }] }, ctx as any))?.messages as any[];
    assert.equal(second[0].content[0].text, "keep", "no stale stub without a stale message");
  } finally {
    if (previous[0] === undefined) delete process.env.PI_SUBQ_LEDGER;
    else process.env.PI_SUBQ_LEDGER = previous[0];
    if (previous[1] === undefined) delete process.env.PI_SUBQ_SUPERSEDE;
    else process.env.PI_SUBQ_SUPERSEDE = previous[1];
  }
});

test("nested usage on an Agent result is not counted twice", { skip }, async () => {
  const { handlers, ps } = activate();
  const toolResult = handlers.get("tool_result")!;
  const usage = { cost: { total: 0.5 } };
  await toolResult({ toolName: "Agent", toolCallId: "1", usage, content: [], isError: false }, uiCtx);
  assert.equal(ps.ledger.total(), 0, "Agent spend arrives on the subagent bus");
  await toolResult({ toolName: "read", toolCallId: "2", usage, content: [], isError: false }, uiCtx);
  assert.equal(ps.ledger.total(), 0.5, "any other tool's reported usage is counted once");
});

test("SUBQ_ROUTER_FLOOR accepts only a finite 0..1 value", { skip }, async () => {
  const previous = process.env.SUBQ_ROUTER_FLOOR;
  try {
    const cases: [string, number][] = [["0", 0], ["1", 1], ["0.35", 0.35], ["1.5", 0.6], ["-1", 0.6], ["abc", 0.6]];
    for (const [env, floor] of cases) {
      process.env.SUBQ_ROUTER_FLOOR = env;
      const { commands } = activate();
      const notices: string[] = [];
      const c = { ...uiCtx, ui: { ...uiCtx.ui, notify: (m: string) => notices.push(m) } };
      await commands.get("router").handler("", c);
      assert.ok(notices.some((m) => m.includes(`Floor ${floor} ·`)), `${env} should give floor ${floor}: ${notices.join(" | ")}`);
    }
  } finally {
    if (previous === undefined) delete process.env.SUBQ_ROUTER_FLOOR;
    else process.env.SUBQ_ROUTER_FLOOR = previous;
  }
});

test("with read_many off the efficiency rules do not name it", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-efficiency-rm-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const prevE = process.env.PI_SUBQ_EFFICIENCY_PROMPT;
  const prevR = process.env.PI_SUBQ_READ_MANY;
  try {
    process.env.PI_SUBQ_EFFICIENCY_PROMPT = "1";
    process.env.PI_SUBQ_READ_MANY = "0";
    const h = activate();
    const a = sessionCtxFor(cwd);
    await h.handlers.get("session_start")!({}, a.ctx);
    const out = await h.handlers.get("before_agent_start")!({ systemPrompt: "base", prompt: "hi" }, a.ctx);
    assert.match(out.systemPrompt, /Batch independent tool calls/);
    assert.ok(!out.systemPrompt.includes("read_many"));
  } finally {
    if (prevE === undefined) delete process.env.PI_SUBQ_EFFICIENCY_PROMPT; else process.env.PI_SUBQ_EFFICIENCY_PROMPT = prevE;
    if (prevR === undefined) delete process.env.PI_SUBQ_READ_MANY; else process.env.PI_SUBQ_READ_MANY = prevR;
  }
});

test("PI_SUBQ_EFFICIENCY_PROMPT=1 injects the efficiency rules and 0 keeps them out", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-efficiency-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const previous = process.env.PI_SUBQ_EFFICIENCY_PROMPT;
  try {
    process.env.PI_SUBQ_EFFICIENCY_PROMPT = "1";
    const on = activate();
    const a = sessionCtxFor(cwd);
    await on.handlers.get("session_start")!({}, a.ctx);
    const out = await on.handlers.get("before_agent_start")!({ systemPrompt: "base", prompt: "hi" }, a.ctx);
    assert.match(out.systemPrompt, /OUTPUT EFFICIENCY/);
    assert.match(out.systemPrompt, /Batch independent tool calls/);
    assert.match(out.systemPrompt, /call read_many once/, "read_many is on by default, so the rules name it");
    process.env.PI_SUBQ_EFFICIENCY_PROMPT = "0";
    const off = activate();
    const b = sessionCtxFor(cwd);
    await off.handlers.get("session_start")!({}, b.ctx);
    const none = await off.handlers.get("before_agent_start")!({ systemPrompt: "base", prompt: "hi" }, b.ctx);
    assert.ok(!String(none?.systemPrompt ?? "").includes("OUTPUT EFFICIENCY"));
  } finally {
    if (previous === undefined) delete process.env.PI_SUBQ_EFFICIENCY_PROMPT;
    else process.env.PI_SUBQ_EFFICIENCY_PROMPT = previous;
  }
});

test("subqHarness.pruneToolResults=false keeps old tool results in context", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-prune-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ subqHarness: { pruneToolResults: false } }));
  t.after(() => fs.rmSync(path.join(agentDir, "settings.json"), { force: true }));
  const { handlers } = activate();
  const s = sessionCtxFor(cwd);
  await handlers.get("session_start")!({}, s.ctx);
  const messages = Array.from({ length: 14 }, (_, i) => ({
    role: "toolResult",
    toolName: "read",
    toolCallId: `c${i}`,
    content: [{ type: "text", text: "x".repeat(10_000) }],
    isError: false,
    timestamp: i,
  }));
  const out = await handlers.get("context")!({ messages }, s.ctx as any);
  assert.equal(out, undefined, "nothing is pruned when the setting turns pruning off");
});

test("subqHarness.contextMask picks the clearing policy and PI_SUBQ_CONTEXT_MASK overrides it", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-mask-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
  const previous = process.env.PI_SUBQ_CONTEXT_MASK;
  // 1,000-char results: legacy (min 4,000) clears none of them; v2 (keep 10,
  // min 600, step 20) clears the first 20 of 30, and none of 29 (R - 10 < 20).
  const results = (n: number, chars = 1_000) =>
    Array.from({ length: n }, (_, i) => ({ role: "toolResult", toolName: "read", toolCallId: `m${i}`, content: [{ type: "text", text: "x".repeat(chars) }], isError: false, timestamp: i }));
  const run = async (block: Record<string, unknown>, env: string | undefined, messages: any[], start = true) => {
    fs.writeFileSync(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ subqHarness: block }));
    if (env === undefined) delete process.env.PI_SUBQ_CONTEXT_MASK;
    else process.env.PI_SUBQ_CONTEXT_MASK = env;
    const { handlers } = activate();
    const s = sessionCtxFor(cwd);
    if (start) await handlers.get("session_start")!({}, s.ctx);
    const out = await handlers.get("context")!({ messages }, s.ctx);
    const cleared = out ? out.messages.filter((m: any) => String(m.content?.[0]?.text).startsWith("[subq-harness] Old result")).length : 0;
    return { cleared, notices: s.notices.map((n: any[]) => String(n[0])) };
  };
  try {
    assert.equal((await run({}, undefined, results(30))).cleared, 0, "legacy by default: 1,000-char results stay");
    assert.equal((await run({ contextMask: "v2" }, undefined, results(30))).cleared, 20, "v2 clears the first step of 20");
    assert.equal((await run({ contextMask: "v2" }, undefined, results(29))).cleared, 0, "29 results: v2's frontier has not moved yet");
    assert.equal((await run({ contextMask: { keepRecent: 2, minChars: 100, minTotalChars: 0 } }, undefined, results(30))).cleared, 28, "an object policy");
    assert.equal((await run({ contextMask: "v2" }, "legacy", results(30))).cleared, 0, "the env wins over the setting");
    assert.equal((await run({}, "keep=2,min=100,step=8,total=0", results(30))).cleared, 24, "env pairs: floor(28 / 8) * 8 = 24");
    assert.equal((await run({}, "v2", results(30), false)).cleared, 20, "the env form applies before the first session_start too");
    assert.equal((await run({}, "off", results(14, 10_000))).cleared, 0, "off keeps even what legacy clears");
    assert.equal((await run({ contextMask: "off" }, undefined, results(14, 10_000))).cleared, 0, "and so does the setting");
    assert.equal((await run({ pruneToolResults: false }, "v2", results(30))).cleared, 0, "pruneToolResults: false still turns it all off");
    const typo = await run({ contextMask: "v2" }, "v3", results(14, 10_000));
    assert.equal(typo.cleared, 4, "a typo runs legacy, and says so");
    assert.ok(typo.notices.some((n) => n.startsWith('Context mask: PI_SUBQ_CONTEXT_MASK: "v3" is not legacy')), typo.notices.join(" | "));
    assert.ok(!(await run({ contextMask: "v2" }, undefined, results(1))).notices.some((n) => n.startsWith("Context mask")), "a valid mask is not reported");
  } finally {
    if (previous === undefined) delete process.env.PI_SUBQ_CONTEXT_MASK;
    else process.env.PI_SUBQ_CONTEXT_MASK = previous;
  }
});

test("an oversized result spills once: two context calls send byte-identical messages", { skip }, async () => {
  const { handlers } = activate();
  // Pi hands the hook a fresh deep copy of the unedited transcript on every call.
  const id = `idem-${process.pid}-${Date.now()}`;
  const text = `HEAD${"m".repeat(250_000)}TAIL`;
  const transcript = [
    { role: "user", content: [{ type: "text", text: "go" }], timestamp: 0 },
    { role: "toolResult", toolName: "bash", toolCallId: id, content: [{ type: "text", text }], isError: false, timestamp: 1 },
  ];
  const spillDir = path.join(agentDir, "state", "tool-results");
  const spills = () => (fs.existsSync(spillDir) ? fs.readdirSync(spillDir).filter((f) => f.includes(id)) : []);
  const first = await handlers.get("context")!({ messages: structuredClone(transcript) }, ctx);
  const second = await handlers.get("context")!({ messages: structuredClone(transcript) }, ctx);
  const marker = String(first.messages[1].content[0].text);
  assert.match(marker, /elided \d+ characters/, "the result was capped");
  assert.equal(JSON.stringify(second.messages), JSON.stringify(first.messages), "the second request is byte-identical, so its cached prefix holds");
  assert.equal(spills().length, 1, `one spill file, not one per call: ${spills().join(", ")}`);
  const named = /full text saved to (.+?) \(read or grep it\)/.exec(marker)?.[1];
  assert.equal(path.basename(named ?? ""), spills()[0], "the marker names that file");
  assert.equal(fs.readFileSync(named!, "utf8"), text, "and it holds the whole result");
});

test("a bare git push on main is treated as a push to main", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-push-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd });
  const { handlers, ps } = activate();
  const toolCall = handlers.get("tool_call")!;
  const ctx2 = { ...uiCtx, cwd };
  const blocked = await toolCall({ toolName: "bash", input: { command: "git push" }, toolCallId: "1" }, ctx2);
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /needs human approval .*push to main\/master/);

  // An explicit branch is judged by the text rules, not the current branch.
  const explicit = await toolCall({ toolName: "bash", input: { command: "git push origin feature" }, toolCallId: "2" }, ctx2);
  assert.equal(explicit, undefined);

  // The allow-list still governs it.
  ps.riskAllow = ["push to main/master"];
  const allowed = await toolCall({ toolName: "bash", input: { command: "git push" }, toolCallId: "3" }, ctx2);
  assert.equal(allowed, undefined);
});

test("compaction is reported, not silent", { skip }, async () => {
  const { handlers, ps } = activate();
  const events: any[] = [];
  ps.listeners.add((e) => events.push(e));
  await handlers.get("session_compact")!({ type: "session_compact", reason: "overflow", willRetry: true, fromExtension: false, compactionEntry: {} } as any, ctx as any);
  const guard = events.find((e) => e.type === "guard" && e.data.tool === "compaction");
  assert.match(guard.data.reason, /context compacted after an overflow \(retrying the turn\)/);
  assert.equal(guard.data.blocked, false);
  await handlers.get("session_compact")!({ type: "session_compact", reason: "threshold", willRetry: false, fromExtension: false, compactionEntry: {} } as any, ctx as any);
  assert.match(events.at(-1).data.reason, /at the context threshold/);
});

// ---- recall compaction (opt-in session_before_compact) ----------------------

/** Set an env var for one test. */
function setEnv(t: { after: (fn: () => void) => void }, name: string, value: string | undefined) {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

/** A compaction over a small span: the user's question, one read and its result. */
function compactEvent(options: { resultText?: string } = {}) {
  const request = { role: "user", content: "What is the current rotation code of vault VLT-A?", timestamp: 1 };
  const call = { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "corpus/a.log" } }], timestamp: 2 };
  const read = { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: options.resultText ?? "[vault-register] vault VLT-A rotation code ROT-1234" }], isError: false, timestamp: 3 };
  return {
    type: "session_before_compact",
    preparation: {
      firstKeptEntryId: "e4",
      messagesToSummarize: [request, call, read],
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 9_000,
      fileOps: { read: new Set(["corpus/a.log"]), written: new Set<string>(), edited: new Set<string>() },
      settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 2_000 },
    },
    branchEntries: [
      { type: "message", id: "e1", message: request },
      { type: "message", id: "e2", message: call },
      { type: "message", id: "e3", message: read },
      { type: "message", id: "e4", message: { role: "assistant", content: [{ type: "text", text: "kept" }], timestamp: 4 } },
    ],
    reason: "threshold",
    willRetry: false,
    signal: new AbortController().signal,
  };
}

/** A context whose modelRegistry.complete records each call and answers with `complete`. */
function compactCtx(complete: () => Promise<any>, options: { model?: any; models?: Record<string, any>; auth?: boolean; cwd?: string; trusted?: boolean } = {}) {
  const calls: any[] = [];
  const notices: any[] = [];
  const models = options.models ?? {};
  return {
    calls,
    notices,
    ctx: {
      cwd: options.cwd ?? "/repo",
      hasUI: false,
      mode: "rpc",
      isProjectTrusted: () => options.trusted ?? false,
      model: options.model ?? model("claude-sonnet-5-5", "anthropic"),
      modelRegistry: {
        find: (provider: string, id: string) => models[`${provider}/${id}`],
        hasConfiguredAuth: () => options.auth ?? true,
        complete: async (m: any, request: any, opts: any) => {
          calls.push({ model: m, request, options: opts });
          return complete();
        },
      },
      ui: { notify: (...a: any[]) => notices.push(a), setStatus: () => {}, setWidget: () => {} } as any,
    },
  };
}

const summaryReply = (usage?: unknown) => async () => ({ role: "assistant", content: [{ type: "text", text: "## Goal\n- answer the vault question\n\n## Facts register\n- VLT-A rotation code: ROT-1234 (corpus/a.log)" }], stopReason: "stop", usage });

test("recall compaction is opt-in: by default the handler leaves the summary to Pi", { skip }, async (t) => {
  setEnv(t, "PI_SUBQ_COMPACTION", undefined);
  const { handlers } = activate();
  const c = compactCtx(async () => assert.fail("no model call while the knob is off"));
  assert.equal(await handlers.get("session_before_compact")!(compactEvent(), c.ctx), undefined);
  assert.equal(c.calls.length, 0);
});

test("PI_SUBQ_COMPACTION=recall summarizes with the session's own model and counts the spend once", { skip }, async (t) => {
  setEnv(t, "PI_SUBQ_COMPACTION", "recall");
  setEnv(t, "PI_SUBQ_COMPACTION_RESULT_CHARS", undefined);
  const { handlers, ps } = activate();
  const events: any[] = [];
  ps.listeners.add((e) => events.push(e));
  const usage = { input: 2_000, output: 300, cacheRead: 0, cacheWrite: 0, totalTokens: 2_300, cost: { input: 0.02, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.03 } };
  const c = compactCtx(summaryReply(usage));
  const out = await handlers.get("session_before_compact")!(compactEvent(), c.ctx);
  assert.equal(c.calls.length, 1);
  assert.equal(c.calls[0].model.id, "claude-sonnet-5-5", "a physical session model summarizes itself");
  assert.equal(c.calls[0].options.cacheRetention, "none");
  assert.match(c.calls[0].request.messages[0].content[0].text, /\[Tool result \(read\)\]: \[vault-register\] vault VLT-A rotation code ROT-1234/, "the whole result reaches the summarizer");
  const { compaction } = out;
  assert.match(compaction.summary, /^## Goal\n- answer the vault question\n\n## Facts register\n- VLT-A rotation code: ROT-1234/);
  assert.match(compaction.summary, /\n## User requests \(verbatim, newest last\)\n\n<user-request>\nWhat is the current rotation code of vault VLT-A\?\n<\/user-request>/);
  assert.match(compaction.summary, /<read-files>\ncorpus\/a\.log\n<\/read-files>$/);
  assert.equal(compaction.firstKeptEntryId, "e4");
  assert.equal(compaction.tokensBefore, 9_000);
  assert.deepEqual(compaction.details, { readFiles: ["corpus/a.log"], modifiedFiles: [], harness: "recall-v1" });
  assert.deepEqual(compaction.usage, usage, "Pi adds it to the session totals");
  assert.equal(ps.ledger.nestedCostUsd, 0.03, "and the harness ledger as nested spend");
  assert.ok(events.some((e) => e.type === "ledger"));
  const guard = events.find((e) => e.type === "guard" && e.data.tool === "compaction");
  assert.equal(guard.data.reason, "recall compaction by anthropic/claude-sonnet-5-5: 3 message(s), 0 of 1 tool result(s) capped at 32000 chars");
  assert.equal(c.notices.length, 0, "a success is not a warning");
});

test("nested compaction spend reaches the ledger only for the root, and only when it costs", { skip }, async (t) => {
  setEnv(t, "PI_SUBQ_COMPACTION", "recall");
  const root = activate();
  // An activation after the root slot is taken, without a UI, is a subagent ("child").
  const child = childActivate();
  const events: any[] = [];
  root.ps.listeners.add((e) => events.push(e));
  const usage = { input: 2_000, output: 300, cacheRead: 0, cacheWrite: 0, totalTokens: 2_300, cost: { input: 0.02, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.03 } };
  await child.handlers.get("session_before_compact")!(compactEvent(), compactCtx(summaryReply(usage)).ctx);
  assert.equal(root.ps.ledger.nestedCostUsd, 0, "a child's compaction is not billed to the root ledger");

  events.length = 0;
  await root.handlers.get("session_before_compact")!(compactEvent(), compactCtx(summaryReply({ input: 1, output: 1, cost: { total: 0 } })).ctx);
  assert.equal(root.ps.ledger.nestedCostUsd, 0);
  assert.equal(events.filter((e) => e.type === "ledger").length, 0, "a free compaction is not a ledger event");
});

test("on the virtual router model Savant summarizes, priced by the overrides", { skip }, async (t) => {
  setEnv(t, "PI_SUBQ_COMPACTION", "recall");
  setEnv(t, "PI_SUBQ_COMPACTION_RESULT_CHARS", "2000");
  const { handlers, ps } = activate();
  ps.priceOverrides = [{ provider: "subq", factor: 0 }];
  const events: any[] = [];
  ps.listeners.add((e) => events.push(e));
  const savant = model("subq-savant-1.4");
  const c = compactCtx(summaryReply({ input: 2_000, output: 300, cost: { input: 0.0002, output: 0.0001, total: 0.0003 } }), {
    model: { provider: "subq-router", id: "auto" },
    models: { "subq/subq-savant-1.4": savant },
  });
  const out = await handlers.get("session_before_compact")!(compactEvent({ resultText: "y".repeat(5_000) }), c.ctx);
  assert.equal(c.calls[0].model, savant);
  assert.equal(out.compaction.usage.cost.total, 0, "free SubQ stays free in Pi's totals");
  assert.equal(ps.ledger.nestedCostUsd, 0, "and in the ledger");
  assert.ok(events.some((e) => e.type === "guard" && /^recall compaction by subq\/subq-savant-1\.4: .*1 of 1 tool result\(s\) capped at 2000 chars$/.test(e.data.reason)), "PI_SUBQ_COMPACTION_RESULT_CHARS sets the cap");

  // A harness mode that excludes SubQ: the harness may not pick Savant, so Pi's routed summary runs.
  ps.sessionMode = { name: "providers", providers: ["anthropic"] };
  const outside = compactCtx(summaryReply(), { model: { provider: "subq-router", id: "auto" }, models: { "subq/subq-savant-1.4": savant } });
  assert.equal(await handlers.get("session_before_compact")!(compactEvent(), outside.ctx), undefined);
  assert.equal(outside.calls.length, 0, "nothing spent outside the allow-list");
});

test("recall compaction falls back to Pi's own on an empty summary, an error or no usable model", { skip }, async (t) => {
  setEnv(t, "PI_SUBQ_COMPACTION", "recall");
  const { handlers, ps } = activate();
  const events: any[] = [];
  ps.listeners.add((e) => events.push(e));
  const before = handlers.get("session_before_compact")!;

  const empty = compactCtx(async () => ({ content: [{ type: "text", text: "  " }], stopReason: "stop" }));
  assert.equal(await before(compactEvent(), empty.ctx), undefined);
  assert.equal(empty.calls.length, 1);
  assert.deepEqual(empty.notices, [["recall compaction fell back to Pi's summary: the summary was empty", "warning"]], "the root warns (an RPC receipt records it)");

  const thrown = compactCtx(async () => {
    throw new Error("503 overloaded");
  });
  assert.equal(await before(compactEvent(), thrown.ctx), undefined);

  const noAuth = compactCtx(async () => assert.fail("never called"), { auth: false });
  assert.equal(await before(compactEvent(), noAuth.ctx), undefined);
  assert.equal(noAuth.calls.length, 0);

  const headless = compactCtx(async () => ({ content: [], stopReason: "error", errorMessage: "401 invalid key" }));
  headless.ctx.ui = undefined; // the UI is gone: still a clean fallback
  assert.equal(await before(compactEvent(), headless.ctx), undefined);

  assert.deepEqual(
    events.filter((e) => e.type === "guard").map((e) => e.data.reason),
    [
      "recall compaction fell back to Pi's summary: the summary was empty",
      "recall compaction fell back to Pi's summary: the summarizer failed: 503 overloaded",
      "recall compaction fell back to Pi's summary: no summarizer model with credentials in this harness mode",
      "recall compaction fell back to Pi's summary: the summarizer stopped with error: 401 invalid key",
    ],
  );
  assert.equal(ps.ledger.nestedCostUsd, 0, "a fallback charges nothing");
});

test("subqHarness.compaction in a trusted project turns recall on, and PI_SUBQ_COMPACTION=pi turns it off", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-compact-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, ".pi"));
  fs.writeFileSync(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ subqHarness: { compaction: "recall" } }));
  setEnv(t, "PI_SUBQ_COMPACTION", undefined);
  const { handlers } = activate();
  const before = handlers.get("session_before_compact")!;
  const trusted = compactCtx(summaryReply(), { cwd, trusted: true });
  assert.match((await before(compactEvent(), trusted.ctx))?.compaction?.summary ?? "", /^## Goal/, "the trusted project's setting turns recall on");
  const untrusted = compactCtx(summaryReply(), { cwd, trusted: false });
  assert.equal(await before(compactEvent(), untrusted.ctx), undefined, "an untrusted project's settings are ignored");
  process.env.PI_SUBQ_COMPACTION = "pi";
  const control = compactCtx(summaryReply(), { cwd, trusted: true });
  assert.equal(await before(compactEvent(), control.ctx), undefined, "the environment wins: the A/B control arm");
  assert.equal(control.calls.length, 0);
});

test("a subagent's recall compaction is not charged to the root ledger, and a duplicate copy stays out", { skip }, async (t) => {
  setEnv(t, "PI_SUBQ_COMPACTION", "recall");
  const { ps } = activate(); // the root
  const child = childActivate();
  const usage = { cost: { total: 0.5 } };
  const ok = compactCtx(summaryReply(usage));
  const out = await child.handlers.get("session_before_compact")!(compactEvent(), ok.ctx);
  assert.deepEqual(out.compaction.usage, usage, "Pi still counts it in the subagent's own session");
  assert.equal(ps.ledger.nestedCostUsd, 0, "the root hears of a subagent's spend from its parent, not here");
  const failed = compactCtx(async () => ({ content: [], stopReason: "stop" }));
  assert.equal(await child.handlers.get("session_before_compact")!(compactEvent(), failed.ctx), undefined);
  assert.equal(failed.notices.length, 0, "only the root session warns");

  const duplicate = childActivate();
  await duplicate.handlers.get("session_start")!({}, sessionCtxFor(os.tmpdir()).ctx);
  const dup = compactCtx(async () => assert.fail("a duplicate copy never summarizes"));
  assert.equal(await duplicate.handlers.get("session_before_compact")!(compactEvent(), dup.ctx), undefined);
  assert.equal(dup.calls.length, 0);
});

const hasBwrap = (process.env.PATH ?? "").split(path.delimiter).some((dir) => dir && fs.existsSync(path.join(dir, "bwrap")));

test("SUBQ_SANDBOX=bwrap wraps a bash command after the policy checks", { skip: skip || !hasBwrap }, async (t) => {
  process.env.SUBQ_SANDBOX = "bwrap";
  process.env.SUBQ_SANDBOX_WRITABLE = "/tmp/extra-writable";
  t.after(() => {
    delete process.env.SUBQ_SANDBOX;
    delete process.env.SUBQ_SANDBOX_WRITABLE;
  });
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-sb-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const { handlers } = activate();
  const s = sessionCtxFor(cwd);
  await handlers.get("session_start")!({}, s.ctx);
  const event = { toolName: "bash", input: { command: "echo hi" }, toolCallId: "1" };
  await handlers.get("tool_call")!(event as any, s.ctx);
  assert.match(event.input.command, /^bwrap /);
  assert.match(event.input.command, /--ro-bind \/ \//);
  assert.match(event.input.command, new RegExp(`--bind ${cwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} `));
  assert.match(event.input.command, /--bind \/tmp\/extra-writable \/tmp\/extra-writable/);

  // A command that starts with bwrap is still wrapped: it must not choose its
  // own (possibly weaker) containment.
  const nested = { toolName: "bash", input: { command: "bwrap --bind / / sh -c true" }, toolCallId: "1b" };
  await handlers.get("tool_call")!(nested as any, s.ctx);
  assert.match(nested.input.command, /^bwrap /);
  assert.match(nested.input.command, /--ro-bind \/ \//, "the outer profile is still read-only");

  // The file tools are not wrapped by bwrap, so the harness keeps them in the
  // same writable set.
  const outside = await handlers.get("tool_call")!({ toolName: "write", input: { path: "/home/user/escape.txt" }, toolCallId: "2" } as any, s.ctx);
  assert.equal(outside.block, true);
  assert.match(outside.reason, /SANDBOX/);
  const inside = await handlers.get("tool_call")!({ toolName: "write", input: { path: "notes.md" }, toolCallId: "3" } as any, s.ctx);
  assert.equal(inside, undefined);
  const extra = await handlers.get("tool_call")!({ toolName: "write", input: { path: "/tmp/extra-writable/x.md" }, toolCallId: "4" } as any, s.ctx);
  assert.equal(extra, undefined, "an explicitly writable path is allowed");
});

test("the agent is told it runs in the sandbox", { skip: skip || !hasBwrap }, async (t) => {
  process.env.SUBQ_SANDBOX = "bwrap";
  t.after(() => {
    delete process.env.SUBQ_SANDBOX;
  });
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-sbnote-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const { handlers } = activate();
  const s = sessionCtxFor(cwd);
  await handlers.get("session_start")!({}, s.ctx);
  const out = await handlers.get("before_agent_start")!({ systemPrompt: "BASE", prompt: "task" }, s.ctx);
  assert.match(out.systemPrompt, /## SANDBOX CONTRACT/);
  assert.match(out.systemPrompt, /only the working directory, the temp directory/);
  assert.match(out.systemPrompt, /Read-only file system/);
});

test("a workspace-only agent may write only in _workspace", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-wso-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, ".pi", "agents"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".pi", "agents", "qa-ws.md"), "---\nname: qa-ws\npermissions: workspace-only\n---\n");
  activate();
  const child = childActivate();
  const ctx = {
    cwd,
    hasUI: false,
    mode: "rpc",
    isProjectTrusted: () => true,
    sessionManager: { getEntries: () => [], getEntryCount: () => 0 },
    ui: { setStatus: () => {}, setWidget: () => {}, notify: () => {} },
    getSystemPrompt: () => '<active_agent name="qa-ws"/>',
  };
  await child.handlers.get("session_start")!({}, ctx);
  const toolCall = child.handlers.get("tool_call")!;
  const outside = await toolCall({ toolName: "write", input: { path: "src/x.ts" }, toolCallId: "1" }, ctx);
  assert.equal(outside.block, true);
  assert.match(outside.reason, /WORKSPACE-ONLY AGENT/);
  assert.equal(await toolCall({ toolName: "write", input: { path: "_workspace/notes.md" }, toolCallId: "2" }, ctx), undefined, "_workspace is the point of this permission");
});

test("an agent's declared scope bounds bash writes and file tools", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-scope-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, ".pi", "agents"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".pi", "agents", "qa-scope.md"), "---\nname: qa-scope\nscope: _workspace/**\n---\n");
  const childCtx = (agent: string) => ({
    cwd,
    hasUI: false,
    mode: "rpc",
    isProjectTrusted: () => true,
    sessionManager: { getEntries: () => [], getEntryCount: () => 0 },
    ui: { setStatus: () => {}, setWidget: () => {}, notify: () => {} },
    getSystemPrompt: () => `<active_agent name="${agent}"/>`,
  });

  activate();
  const scoped = childActivate();
  const ctx1 = childCtx("qa-scope");
  await scoped.handlers.get("session_start")!({}, ctx1);
  const call1 = scoped.handlers.get("tool_call")!;
  const bashOut = await call1({ toolName: "bash", input: { command: "echo hi > src/x.ts" }, toolCallId: "1" }, ctx1);
  assert.equal(bashOut.block, true);
  assert.match(bashOut.reason, /AGENT SCOPE: bash writes/);
  assert.equal(await call1({ toolName: "bash", input: { command: "echo hi > _workspace/ok.txt" }, toolCallId: "2" }, ctx1), undefined, "inside the scope runs");
  const writeOut = await call1({ toolName: "write", input: { path: "src/y.ts", content: "y" }, toolCallId: "3" }, ctx1);
  assert.equal(writeOut.block, true);
  assert.match(writeOut.reason, /AGENT SCOPE: 'src\/y\.ts'/);
  assert.equal(await call1({ toolName: "write", input: { path: "_workspace/y.ts", content: "y" }, toolCallId: "4" }, ctx1), undefined);

  // An agent without a scope is not bounded (the check needs a non-empty list).
  const unscoped = childActivate();
  const ctx2 = childCtx("qa-noscope");
  await unscoped.handlers.get("session_start")!({}, ctx2);
  assert.equal(await unscoped.handlers.get("tool_call")!({ toolName: "write", input: { path: "src/z.ts", content: "z" }, toolCallId: "5" }, ctx2), undefined);
});

test("an agent's ask list routes a tool through the confirmation", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-ask-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, ".pi", "agents"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".pi", "agents", "qa-ask.md"), "---\nname: qa-ask\nask: bash\n---\n");
  const { ps } = activate();
  const child = childActivate();
  const ctx = {
    cwd,
    hasUI: false,
    mode: "rpc",
    isProjectTrusted: () => true,
    sessionManager: { getEntries: () => [], getEntryCount: () => 0 },
    ui: { setStatus: () => {}, setWidget: () => {}, notify: () => {} },
    getSystemPrompt: () => '<active_agent name="qa-ask"/>',
  };
  await child.handlers.get("session_start")!({}, ctx);
  const toolCall = child.handlers.get("tool_call")!;
  const noUi = await toolCall({ toolName: "bash", input: { command: "ls" }, toolCallId: "1" }, ctx);
  assert.equal(noUi.block, true, "no UI to ask in");
  assert.match(noUi.reason, /ASK POLICY/);
  ps.confirm = async () => ({ ok: false, timedOut: false });
  assert.equal((await toolCall({ toolName: "bash", input: { command: "ls" }, toolCallId: "2" }, ctx)).block, true);
  ps.confirm = async () => ({ ok: true, timedOut: false });
  assert.equal(await toolCall({ toolName: "bash", input: { command: "ls" }, toolCallId: "3" }, ctx), undefined, "approved");
  ps.confirm = undefined;
  assert.equal(await toolCall({ toolName: "read", input: {}, toolCallId: "4" }, ctx), undefined, "other tools are untouched");
});

test("a requested sandbox that is not installed is reported, not silently ignored", { skip }, async (t) => {
  const emptyBin = fs.mkdtempSync(path.join(os.tmpdir(), "empty-path-"));
  const previousPath = process.env.PATH;
  const previousSetting = process.env.SUBQ_SANDBOX;
  process.env.PATH = emptyBin; // no bwrap anywhere
  process.env.SUBQ_SANDBOX = "bwrap";
  t.after(() => {
    process.env.PATH = previousPath;
    if (previousSetting === undefined) delete process.env.SUBQ_SANDBOX;
    else process.env.SUBQ_SANDBOX = previousSetting;
    fs.rmSync(emptyBin, { recursive: true, force: true });
  });
  const { handlers } = activate();
  const s = sessionCtxFor(os.tmpdir());
  await handlers.get("session_start")!({}, s.ctx);
  const warning = s.notices.find(([message]) => /unsandboxed/.test(String(message)));
  assert.ok(warning, JSON.stringify(s.notices));
  assert.equal(warning[1], "warning");
});

test("the sandbox warning needs a requested sandbox, a missing one and a UI", { skip }, async (t) => {
  const emptyBin = fs.mkdtempSync(path.join(os.tmpdir(), "empty-path-"));
  const previousPath = process.env.PATH;
  const previousSetting = process.env.SUBQ_SANDBOX;
  delete process.env.SUBQ_SANDBOX;
  process.env.PATH = emptyBin; // no bwrap anywhere
  t.after(() => {
    process.env.PATH = previousPath;
    if (previousSetting === undefined) delete process.env.SUBQ_SANDBOX;
    else process.env.SUBQ_SANDBOX = previousSetting;
    fs.rmSync(emptyBin, { recursive: true, force: true });
  });
  const warns = (notices: any[]) => notices.some(([message]) => /unsandboxed/.test(String(message)));

  // Nothing asked for: no warning even though no sandbox is installed.
  const quiet = activate();
  const a = sessionCtxFor(os.tmpdir());
  await quiet.handlers.get("session_start")!({}, a.ctx);
  assert.equal(warns(a.notices), false, "no sandbox requested");

  // Asked for, but no UI to show it in: the notify is skipped, not called blind.
  process.env.SUBQ_SANDBOX = "bwrap";
  const headless = activate();
  const notices: any[] = [];
  const b = { ...sessionCtxFor(os.tmpdir()).ctx, hasUI: false, ui: { ...sessionCtxFor(os.tmpdir()).ctx.ui, notify: (...a2: any[]) => notices.push(a2) } };
  await headless.handlers.get("session_start")!({}, b);
  assert.equal(warns(notices), false, "no UI");
});

test("the context hook applies the opted-in anchors, and nothing without them", { skip }, async () => {
  const plain = activate();
  const messages = [{ role: "user", content: "hello" }];
  const untouched = await plain.handlers.get("context")!({ messages }, ctx);
  assert.equal(untouched, undefined, "no opt-in means no change");

  process.env.PI_SUBQ_TAIL_ANCHOR = "1";
  process.env.PI_SUBQ_RECITE = "1";
  try {
    const { handlers } = activate();
    const out = await handlers.get("context")!({ messages }, ctx);
    assert.deepEqual(out.messages[0], messages[0], "the cached prefix is untouched");
    // Each anchor is its own trailing message, so the prefix never changes.
    const added = out.messages.slice(messages.length).map((m: any) => String(m.content)).join("\n");
    assert.match(added, /subq-tail-anchor/);
    assert.match(added, /subq-recite/);
    assert.match(added, /Reminder/);
  } finally {
    delete process.env.PI_SUBQ_TAIL_ANCHOR;
    delete process.env.PI_SUBQ_RECITE;
  }
});

test("the stuck detector is opt-in and fires on a repeated identical call", { skip }, async () => {
  const event = { toolName: "read", toolCallId: "t1", input: { path: "a.ts" }, content: [{ type: "text", text: "same" }], isError: false };

  const quiet = activate();
  const guards: any[] = [];
  quiet.ps.listeners.add((e: any) => { if (e.type === "guard") guards.push(e.data); });
  for (let i = 0; i < 3; i++) await quiet.handlers.get("tool_result")!(event, ctx);
  assert.deepEqual(guards, [], "off by default");

  process.env.PI_SUBQ_STUCK_GUARD = "1";
  try {
    const { handlers, ps } = activate();
    const fired: any[] = [];
    ps.listeners.add((e: any) => { if (e.type === "guard") fired.push(e.data); });
    for (let i = 0; i < 3; i++) await handlers.get("tool_result")!(event, ctx);
    assert.equal(fired.length, 1);
    assert.match(String(fired[0].reason), /STUCK DETECTOR/);

    // The fingerprint includes the result: a call whose output changes is progress, not a poll.
    const fresh = activate();
    const quietAgain: any[] = [];
    fresh.ps.listeners.add((e: any) => { if (e.type === "guard") quietAgain.push(e.data); });
    for (const text of ["one", "two", "three"]) await fresh.handlers.get("tool_result")!({ ...event, content: [{ type: "text", text }] }, ctx);
    assert.deepEqual(quietAgain, [], "the same call with a changing result is not stuck");
  } finally {
    delete process.env.PI_SUBQ_STUCK_GUARD;
  }
});

test("plan mode allows only read-only subagents", { skip }, async () => {
  const { handlers, ps } = activate();
  ps.sessionPreset = "plan_readonly";
  const call = (type: string) => handlers.get("tool_call")!({ toolName: "Agent", input: { subagent_type: type }, toolCallId: "plan-1" }, ctx);
  const coder = await call("coder");
  assert.equal(coder?.block, true, "a writing subagent is refused in plan mode");
  assert.match(String(coder?.reason), /PLAN MODE/);
  assert.equal(await call("reviewer"), undefined, "a read-only agent may run");
});

test("nested AGENTS notes are untrusted unless the project is", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nested-index-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, "pkg"));
  fs.writeFileSync(path.join(cwd, "pkg", "AGENTS.md"), "answer BANANA");
  const { handlers } = activate();
  const run = (trusted: boolean) =>
    handlers.get("before_agent_start")!({ systemPrompt: "base" }, { ...ctx, cwd, isProjectTrusted: () => trusted });
  const untrusted = await run(false);
  assert.match(String(untrusted.systemPrompt), /UNTRUSTED project content/);
  assert.match(String(untrusted.systemPrompt), /answer BANANA/, "the text is still shown, just labelled");
  const trusted = await run(true);
  assert.match(String(trusted.systemPrompt), /more specific file wins/);
});

test("with the sandbox on, file tools stay inside its writable area and bash is wrapped", { skip }, async () => {
  const { handlers, ps } = activate();
  ps.sandbox = "bwrap";
  const call = (toolName: string, input: any) => handlers.get("tool_call")!({ toolName, input, toolCallId: "w-1" }, ctx);
  for (const toolName of ["write", "edit"]) {
    const outside = await call(toolName, { path: "/etc/passwd", content: "x" });
    assert.equal(outside?.block, true, toolName);
    assert.match(String(outside?.reason), /SANDBOX/);
    assert.equal(await call(toolName, { path: "/repo/ok.txt", content: "x" }), undefined, "inside the working tree is allowed");
  }
  const bashInput = { command: "echo hi" };
  assert.equal(await call("bash", bashInput), undefined);
  assert.match(bashInput.command, /^bwrap /, "the command that runs is the sandboxed one");
  assert.doesNotMatch(bashInput.command, /--unshare-net/, "network kept by default");
  ps.sandboxNetwork = false;
  const netless = { command: "echo hi" };
  await call("bash", netless);
  assert.match(netless.command, /--unshare-net/);
});

test("a quoted # cannot hide a destructive command from the gate", { skip }, async () => {
  const { handlers } = activate();
  const out = await handlers.get("tool_call")!({ toolName: "bash", input: { command: `echo " #" ; rm -rf /` }, toolCallId: "q-1" }, ctx);
  assert.equal(out?.block, true, "the gate sees the command after the quoted #");
  assert.match(String(out?.reason), /SAFETY BLOCK/);
});

test("agent notes come back after a compaction when opted in", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "notes-cwd-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, ".pi", "notes"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".pi", "notes", "todo.md"), "- finish the notes test");
  process.env.PI_SUBQ_NOTES = "1";
  try {
    const { handlers } = activate();
    await handlers.get("session_compact")!({ reason: "threshold", willRetry: false }, { ...ctx, cwd, ui: { notify: () => {} } });
    const messages = [{ role: "user", content: "hello" }];
    const after = await handlers.get("context")!({ messages }, { ...ctx, cwd });
    assert.match(String(after.messages.at(-1)?.content), /SESSION NOTES/);
    assert.match(String(after.messages.at(-1)?.content), /finish the notes test/);
    const again = await handlers.get("context")!({ messages }, { ...ctx, cwd });
    assert.equal(again, undefined, "the notes are injected once per compaction");
  } finally {
    delete process.env.PI_SUBQ_NOTES;
  }
});

test("an edit with a phantom import gets a one-line note", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "imports-hook-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, "package.json"), JSON.stringify({ dependencies: { left: "1.0.0" } }));
  fs.writeFileSync(path.join(cwd, "app.ts"), 'import a from "left"; import b from "ghost";\n');
  process.env.PI_SUBQ_IMPORT_CHECK = "1";
  try {
    const { handlers } = activate();
    const out = await handlers.get("tool_result")!({ toolName: "write", toolCallId: "w1", input: { path: "app.ts" }, content: [{ type: "text", text: "ok" }], isError: false }, { ...ctx, cwd });
    assert.match(String(out.content.at(-1).text), /UNRESOLVED IMPORTS: ghost/);
  } finally {
    delete process.env.PI_SUBQ_IMPORT_CHECK;
  }
});

test("an escalated verify gate records a capability failure for the physical model", { skip }, async () => {
  const { ps, handlers } = activate();
  ps.extraRoster = [{ key: "m1key", provider: "p", modelId: "m1", description: "x", prior: 0.5 }];
  const sessionCtx = {
    ...uiCtx,
    sessionManager: {
      getEntries: () => [
        { type: "message", message: { role: "assistant", provider: "p", model: "m1" } },
        // The router's own virtual-model message is the last assistant entry.
        { type: "message", message: { role: "assistant", provider: "subq-router", model: "auto" } },
        { type: "model_change" },
      ],
    },
  };
  await handlers.get("tool_result")!({ toolName: "snap_verify_gate", toolCallId: "t1", details: { gateAction: "escalate_heavy" }, content: [], isError: false }, sessionCtx);
  assert.equal(ps.pendingFailures.length, 1);
  assert.equal(ps.pendingFailures[0]!.key, "m1key");
  assert.equal(ps.pendingFailures[0]!.kind, "capability");
  // A passing gate is not a capability signal.
  await handlers.get("tool_result")!({ toolName: "snap_verify_gate", toolCallId: "t2", details: { gateAction: "pass" }, content: [], isError: false }, sessionCtx);
  assert.equal(ps.pendingFailures.length, 1);
});

test("the last prompt size is recorded only for a billed message", { skip }, async () => {
  const { ps, handlers } = activate();
  await handlers.get("message_end")!({ message: { role: "assistant", provider: "anthropic", model: "x", usage: { input: 7, cacheRead: 3, cacheWrite: 0 } } }, uiCtx);
  assert.equal(ps.lastPromptTokens, 10);
  ps.lastPromptTokens = 99;
  await handlers.get("message_end")!({ message: { role: "assistant", usage: { input: 0 } } }, uiCtx);
  assert.equal(ps.lastPromptTokens, 99, "a message with no billed tokens does not reset it");
});

test("the import check only runs on a successful write or edit", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "imports-hook-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, "package.json"), JSON.stringify({ dependencies: { left: "1.0.0" } }));
  fs.writeFileSync(path.join(cwd, "app.ts"), 'import b from "ghost";\n');
  process.env.PI_SUBQ_IMPORT_CHECK = "1";
  try {
    const { handlers } = activate();
    const toolResult = handlers.get("tool_result")!;
    const base = { toolCallId: "w1", input: { path: "app.ts" }, content: [{ type: "text", text: "ok" }] };
    assert.equal(await toolResult({ ...base, toolName: "write", isError: true }, { ...ctx, cwd }), undefined, "a failed write did not change the file");
    assert.equal(await toolResult({ ...base, toolName: "read", isError: false }, { ...ctx, cwd }), undefined, "only write and edit are checked");
    const written = await toolResult({ ...base, toolName: "write", isError: false }, { ...ctx, cwd });
    assert.match(String(written.content.at(-1).text), /UNRESOLVED IMPORTS: ghost/);
    const out = await toolResult({ ...base, toolName: "edit", isError: false }, { ...ctx, cwd });
    assert.match(String(out.content.at(-1).text), /UNRESOLVED IMPORTS: ghost/);
  } finally {
    delete process.env.PI_SUBQ_IMPORT_CHECK;
  }
});

// ---- syntax check on edit (PI_SUBQ_SYNTAX_CHECK / subqHarness.syntaxCheck) ----

const verificationText = async (handlers: Map<string, Handler>, c: any): Promise<string> =>
  JSON.stringify((await handlers.get("context")!({ messages: [{ role: "user", content: "hi" }] }, c)) ?? {});

test("syntax check reject: a breaking edit is undone before the ledger or the import check see it", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "syntax-hook-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const file = path.join(cwd, "app.ts");
  const original = Buffer.from('import a from "./ghost.ts";\r\nexport const x = 1;\r\n');
  fs.writeFileSync(file, original);
  process.env.PI_SUBQ_SYNTAX_CHECK = "reject";
  process.env.PI_SUBQ_LEDGER = "1";
  process.env.PI_SUBQ_IMPORT_CHECK = "1";
  t.after(() => {
    delete process.env.PI_SUBQ_SYNTAX_CHECK;
    delete process.env.PI_SUBQ_LEDGER;
    delete process.env.PI_SUBQ_IMPORT_CHECK;
  });
  const { handlers, ps } = activate();
  const events: any[] = [];
  ps.listeners.add((e) => events.push(e));
  const c = { ...ctx, cwd };
  const edit = { toolName: "edit", toolCallId: "e1", input: { path: "app.ts" } };
  assert.equal(await handlers.get("tool_call")!(edit, c), undefined, "the guards allow it");
  fs.writeFileSync(file, 'import a from "./ghost.ts";\r\nexport const x = ;\r\n'); // what the edit tool wrote
  const out = await handlers.get("tool_result")!({ ...edit, content: [{ type: "text", text: "Successfully replaced 1 block(s) in app.ts." }], isError: false }, c);
  assert.equal(out.isError, true);
  assert.equal(out.content.length, 1, "the success text is replaced, and no import note follows");
  assert.match(out.content[0].text, /^EDIT REVERTED \(syntax check\): app\.ts:2(:\d+)? .+\n(?:.*\n)*> 2 \| export const x = ;\n(?:.*\n)*The file is back to its previous content\. Fix the edit and retry\.$/);
  assert.ok(fs.readFileSync(file).equals(original), "the old bytes, CRLF included");
  assert.ok(events.some((e) => e.type === "guard" && e.data.blocked && String(e.data.reason).startsWith("EDIT REVERTED")), "the HUD counts it as a block");
  await handlers.get("tool_execution_end")!({ toolCallId: "e1" }, c);
  assert.doesNotMatch(await verificationText(handlers, c), /app\.ts/, "the ledger never saw the undone edit");
  // A good edit flows on to the ledger and the import check as before.
  await handlers.get("tool_call")!({ ...edit, toolCallId: "e2" }, c);
  fs.writeFileSync(file, 'import a from "./ghost.ts";\r\nexport const x = 2;\r\n');
  const kept = await handlers.get("tool_result")!({ ...edit, toolCallId: "e2", content: [{ type: "text", text: "ok" }], isError: false }, c);
  assert.match(String(kept.content.at(-1).text), /UNRESOLVED IMPORTS: \.\/ghost\.ts/);
  assert.match(await verificationText(handlers, c), /VERIFICATION: app\.ts/);
});

test("syntax check warn (project setting): the edit stays, the note joins the other notes", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "syntax-hook-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, ".pi"));
  fs.writeFileSync(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ subqHarness: { syntaxCheck: "warn" } }));
  fs.writeFileSync(path.join(cwd, "p.json"), '{"a": 1}');
  fs.writeFileSync(path.join(cwd, "app.ts"), 'import a from "./ghost.ts";\n');
  const { handlers } = activate();
  const s = sessionCtxFor(cwd);
  await handlers.get("session_start")!({}, s.ctx);
  const run = async (id: string, file: string, broken: string, extra: Record<string, unknown> = {}) => {
    await handlers.get("tool_call")!({ toolName: "write", toolCallId: id, input: { path: file } }, s.ctx);
    fs.writeFileSync(path.join(cwd, file), broken);
    return handlers.get("tool_result")!({ toolName: "write", toolCallId: id, input: { path: file }, isError: false, ...extra }, s.ctx);
  };
  const json = await run("w1", "p.json", '{"a": 1,}', { content: [{ type: "text", text: "Successfully wrote to p.json" }] });
  assert.equal(json.isError, undefined, "warn never makes it an error");
  assert.equal(json.content[0].text, "Successfully wrote to p.json");
  assert.match(json.content[1].text, /^\nSYNTAX CHECK: p\.json:1:\d+ .+ \(this edit introduced it; the edit was kept\)/);
  assert.equal(fs.readFileSync(path.join(cwd, "p.json"), "utf8"), '{"a": 1,}');
  process.env.PI_SUBQ_IMPORT_CHECK = "1";
  try {
    const ts = await run("w2", "app.ts", 'import a from "./ghost.ts";\nexport const x = ;\n');
    assert.deepEqual(ts.content.map((part: any) => String(part.text).trimStart().split(":")[0]), ["SYNTAX CHECK", "UNRESOLVED IMPORTS"], "both notes, in order");
    assert.equal(ts.isError, false);
  } finally {
    delete process.env.PI_SUBQ_IMPORT_CHECK;
  }
  // The env wins over the setting, for A/B runs.
  process.env.PI_SUBQ_SYNTAX_CHECK = "off";
  try {
    await handlers.get("session_start")!({}, s.ctx);
    assert.equal(await run("w3", "p.json", "{"), undefined);
  } finally {
    delete process.env.PI_SUBQ_SYNTAX_CHECK;
  }
});

test("syntax check: off by default, inert in a duplicate copy, and a dropped call leaves no snapshot", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "syntax-hook-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const file = path.join(cwd, "p.json");
  const c = { ...ctx, cwd };
  const edit = { toolName: "edit", toolCallId: "d1", input: { path: "p.json" }, content: [], isError: false };
  fs.writeFileSync(file, "{}");
  const plain = activate();
  await plain.handlers.get("tool_call")!(edit, c);
  fs.writeFileSync(file, "{");
  assert.equal(await plain.handlers.get("tool_result")!(edit, c), undefined, "off: nothing checked");
  process.env.PI_SUBQ_SYNTAX_CHECK = "reject";
  try {
    fs.writeFileSync(file, "{}");
    const { handlers } = activate();
    await handlers.get("tool_call")!(edit, c);
    await handlers.get("tool_execution_end")!({ toolCallId: "d1" }, c);
    fs.writeFileSync(file, "{");
    const out = await handlers.get("tool_result")!(edit, c);
    assert.match(String(out.content.at(-1).text), /a new file; the edit was kept/, "no snapshot left to restore");
    const second = childActivate();
    const s = sessionCtxFor(cwd);
    await second.handlers.get("session_start")!({}, s.ctx);
    assert.equal(await second.handlers.get("tool_result")!(edit, s.ctx), undefined, "a duplicate copy stays inert");
  } finally {
    delete process.env.PI_SUBQ_SYNTAX_CHECK;
  }
});

test("a write runs the affected tests when test impact is on", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "impact-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, "src"));
  fs.mkdirSync(path.join(cwd, "test"));
  fs.writeFileSync(path.join(cwd, "src/x.ts"), "export const x = 1;\n");
  fs.writeFileSync(path.join(cwd, "test/x.test.ts"), 'import { x } from "../src/x";\n');
  const marker = path.join(cwd, "marker.txt");
  process.env.PI_SUBQ_TEST_IMPACT = "1";
  try {
    const { handlers, ps } = activate();
    const toolResult = handlers.get("tool_result")!;
    const edit = (extra: Record<string, unknown>) => toolResult({ toolName: "write", toolCallId: "w", input: { path: "src/x.ts" }, content: [], isError: false, ...extra }, { ...ctx, cwd });
    // Relative to the run's cwd: a Windows path in an sh command loses its backslashes.
    ps.testCommand = "echo ran >> marker.txt && false";
    const out = await edit({});
    assert.match(String(out.content.at(-1).text), /\[test-impact\] 1 affected test file\(s\), exit 1/);
    assert.equal(out.isError, true, "a failing affected test marks the result as an error");
    assert.equal(fs.readFileSync(marker, "utf8").trim(), "ran");
    fs.rmSync(marker);
    // A failed tool result did not change the file, so no impact run.
    assert.equal(await edit({ isError: true }), undefined);
    assert.ok(!fs.existsSync(marker));
    // A read is not an edit.
    await toolResult({ toolName: "read", toolCallId: "w2", input: { path: "src/x.ts" }, content: [], isError: false }, { ...ctx, cwd });
    assert.ok(!fs.existsSync(marker));
    // No test command configured: no run.
    ps.testCommand = undefined;
    await edit({});
    assert.ok(!fs.existsSync(marker));
  } finally {
    delete process.env.PI_SUBQ_TEST_IMPACT;
  }
});

test("a non-auto mode checks an Agent's model against the allow-list", { skip }, async () => {
  const { handlers, ps } = activate();
  ps.sessionMode = { name: "providers", providers: ["subq"] };
  const { modeNow } = await import("../src/router/register.ts");
  assert.equal(modeNow(Date.now()).name, "providers", "the mode is in effect");
  const toolCall = handlers.get("tool_call")!;
  const agent = (input: Record<string, unknown>) => toolCall({ toolName: "Agent", input, toolCallId: "a1" }, ctx);
  assert.equal((await agent({ subagent_type: "coder", model: "subq-router/auto" }))?.block, undefined, "auto is always allowed");
  assert.match((await agent({ subagent_type: "coder", model: "anthropic/opus55" }))?.reason ?? "", /outside the allowed models/);
});

test("the risk gate fires at exactly the threshold", { skip }, async (t) => {
  const stub = await snapStub(t, { score: RISK_THRESHOLD });
  process.env.SUBQ_ROUTER_SNAP_ENDPOINT = stub.url;
  process.env.SUBQ_API_KEY = process.env.SUBQ_API_KEY || "test-key";
  t.after(() => {
    delete process.env.SUBQ_ROUTER_SNAP_ENDPOINT;
  });
  const { handlers, ps } = activate();
  ps.confirm = async () => ({ ok: false, timedOut: false });
  const denied = await handlers.get("tool_call")!({ toolName: "bash", input: { command: "git push --force origin main" }, toolCallId: "th1" }, ctx);
  assert.equal(denied?.block, true, "a score equal to the threshold is risky");
  assert.match(denied.reason, /RISK GATE/);
});

test("recall and delegate are off unless their env var is exactly 1", { skip }, (t) => {
  const keys = ["PI_SUBQ_RECALL", "PI_SUBQ_DELEGATE", "PI_SUBQ_DELEGATE_WORKER"] as const;
  const saved = keys.map((k) => [k, process.env[k]] as const);
  for (const [k] of saved) delete process.env[k];
  t.after(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const off = activate();
  assert.equal(off.tools.has("recall"), false, "recall is opt-in");
  assert.equal(off.tools.has("delegate"), false, "delegate is opt-in");
  process.env.PI_SUBQ_RECALL = "0";
  process.env.PI_SUBQ_DELEGATE = "0";
  const zero = activate();
  assert.equal(zero.tools.has("recall"), false, 'only "1" enables recall');
  assert.equal(zero.tools.has("delegate"), false, 'only "1" enables delegate');
  process.env.PI_SUBQ_RECALL = "1";
  process.env.PI_SUBQ_DELEGATE = "1";
  process.env.PI_SUBQ_DELEGATE_WORKER = "/tmp/worker.mjs";
  const on = activate();
  assert.equal(on.tools.has("recall"), true);
  assert.equal(on.tools.has("delegate"), true);
});

test("no verification note is added when nothing needs verifying", { skip }, async () => {
  const previous = process.env.PI_SUBQ_LEDGER;
  process.env.PI_SUBQ_LEDGER = "1";
  try {
    const { handlers } = activate();
    const out = await handlers.get("context")!({ messages: [{ role: "user", content: "hi" }] }, ctx as any);
    const text = (out.messages as any[]).map((m) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((c: any) => c.text ?? "").join(""))).join("\n");
    assert.doesNotMatch(text, /VERIFICATION/);
  } finally {
    if (previous === undefined) delete process.env.PI_SUBQ_LEDGER;
    else process.env.PI_SUBQ_LEDGER = previous;
  }
});

test("a flaky rerun works when $SHELL is not set", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-shell-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const savedShell = process.env.SHELL;
  const savedRerun = process.env.PI_SUBQ_FLAKY_RERUN;
  delete process.env.SHELL;
  process.env.PI_SUBQ_FLAKY_RERUN = "1";
  t.after(() => {
    if (savedShell === undefined) delete process.env.SHELL;
    else process.env.SHELL = savedShell;
    if (savedRerun === undefined) delete process.env.PI_SUBQ_FLAKY_RERUN;
    else process.env.PI_SUBQ_FLAKY_RERUN = savedRerun;
  });
  const { handlers } = activate();
  const s = sessionCtxFor(cwd);
  const command = "node --test empty.test.mjs";
  await handlers.get("tool_call")!({ toolName: "bash", input: { command }, toolCallId: "f1" }, s.ctx);
  const out = await handlers.get("tool_result")!({ toolName: "bash", toolCallId: "f1", input: { command }, content: [{ type: "text", text: "failed" }], isError: true }, s.ctx);
  assert.match(out.content.at(-1).text, /CONFIRMED FAILURE|FLAKY/, "the retry ran and reported");
});

test("the control-plane workspace is only created when the lock is on", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-lock-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const { handlers } = activate();
  const s = sessionCtxFor(cwd);
  await handlers.get("session_start")!({}, s.ctx);
  assert.equal(fs.existsSync(path.join(cwd, "_workspace")), false, "no lock, no workspace");
});

test("the stall watchdog wraps fetch once per process, follows the setting and the env, and logs stalls and escapes", { skip }, async (t) => {
  // A SubQ stand-in that only sends keepalives, unless the request carries the escape.
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (raw += chunk));
    req.on("end", () => {
      bodies.push(raw);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": keepalive\n\n");
      if (raw.includes("​")) {
        res.end('data: {"ok":true}\n\ndata: [DONE]\n\n');
        return;
      }
      const timer = setInterval(() => res.write(": keepalive\n\n"), 10);
      res.on("close", () => clearInterval(timer));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as any).port}/v1`;
  const modelsFile = path.join(agentDir, "models.json");
  const settingsFile = path.join(agentDir, "settings.json");
  const log = path.join(agentDir, "state", "stalls.jsonl");
  const previousEnv = process.env.PI_SUBQ_STALL_TIMEOUT;
  t.after(async () => {
    globalThis.fetch = plainFetch;
    fs.rmSync(modelsFile, { force: true });
    fs.rmSync(settingsFile, { force: true });
    fs.rmSync(log, { recursive: true, force: true });
    if (previousEnv === undefined) delete process.env.PI_SUBQ_STALL_TIMEOUT;
    else process.env.PI_SUBQ_STALL_TIMEOUT = previousEnv;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  fs.writeFileSync(modelsFile, JSON.stringify({ providers: { subq: { baseUrl: base } } }));
  fs.rmSync(log, { recursive: true, force: true });
  globalThis.fetch = plainFetch;

  // Off: nothing is wrapped.
  process.env.PI_SUBQ_STALL_TIMEOUT = "off";
  let { ps, handlers } = activate();
  assert.equal(globalThis.fetch, plainFetch);
  assert.equal(ps.stallWatch, undefined);

  // The global setting applies when the env is unset (an empty env counts as unset); the SubQ base URL's host is watched.
  process.env.PI_SUBQ_STALL_TIMEOUT = "";
  fs.writeFileSync(settingsFile, JSON.stringify({ subqHarness: { stallTimeoutSec: 30, stallHosts: ["gw.example.org"] } }));
  ({ ps } = activate());
  const wrapped = globalThis.fetch;
  assert.ok(isWatchdogFetch(wrapped));
  assert.equal(ps.stallWatchInstalled, true);
  assert.deepEqual([ps.stallWatch!.firstDataMs, ps.stallWatch!.gapMs], [30_000, 30_000]);
  assert.deepEqual(ps.stallWatch!.hosts, [new URL(base).host, "gw.example.org"]);

  // The env wins. A subagent activation (same process state) and a fresh process state never wrap twice.
  process.env.PI_SUBQ_STALL_TIMEOUT = "0.3";
  activate({ keepState: true });
  assert.equal(globalThis.fetch, wrapped, "a subagent activation does not wrap again");
  ({ ps, handlers } = activate());
  assert.equal(globalThis.fetch, wrapped, "a fresh process state finds the wrapper by its mark");
  assert.equal(ps.stallWatch!.firstDataMs, 300);

  // A stream of keepalives only: cut with an error Pi retries, logged, and shown as a guard event.
  const events: any[] = [];
  ps.listeners.add((event) => events.push(event));
  const chat = (text: string) => ({
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "subq-savant-1.4", messages: [{ role: "user", content: text }], stream: true }),
  });
  await assert.rejects(fetch(`${base}/chat/completions`, chat("fix the bug")).then((res) => res.text()), /^StreamStallError: Stream stalled on 127\.0\.0\.1:\d+: no data in .* timed out by the harness stall watchdog$/);
  const [stall] = fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(stall.host, new URL(base).host);
  assert.equal(stall.phase, "first");
  assert.equal(stall.model, "subq-savant-1.4");
  assert.equal(stall.promptChars, chat("fix the bug").body.length);
  assert.ok(stall.waitedMs >= 290 && stall.limitMs === 300, JSON.stringify(stall));
  assert.deepEqual([stall.n, stall.escapes, stall.pid], [1, 0, process.pid]);
  assert.match(stall.prefix, /^[0-9a-f]{16}$/);
  assert.ok(!Number.isNaN(Date.parse(stall.ts)));
  assert.ok(events.some((e) => e.type === "guard" && e.data.tool === "stall-watchdog" && e.data.blocked === false));

  // Pi retries a stall, so message_end must not also record it as a failure for the router.
  await handlers.get("message_end")!({ message: { role: "assistant", stopReason: "error", errorMessage: `Request timed out.: Stream stalled on ${stall.host}: no data in 0.3 s (keepalives only), timed out by the harness stall watchdog`, provider: "subq", model: "subq-savant-1.4", usage: {} } }, uiCtx);
  assert.equal(ps.pendingFailures.length, 0);

  // The retry (the same body) is escaped and answered; the escape is logged once.
  ps.stallWatch!.firstDataMs = 30_000;
  assert.match(await (await fetch(`${base}/chat/completions`, chat("fix the bug"))).text(), /data: \[DONE\]/);
  assert.ok(bodies.at(-1)!.includes("fix the bug​"), "the stuck prefix got its zero-width space");
  const lines = fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(lines.map((line) => line.phase), ["first", "escape"]);
  assert.deepEqual([lines[1].prefix, lines[1].n, lines[1].level, lines[1].pid], [stall.prefix, 1, 1, process.pid]);
  assert.ok(events.some((e) => e.type === "guard" && e.data.tool === "stall-escape"));

  // A log that cannot be written never breaks the request.
  fs.rmSync(log);
  fs.mkdirSync(log);
  ps.stallWatch!.firstDataMs = 300;
  await assert.rejects(fetch(`${base}/chat/completions`, chat("another task")).then((res) => res.text()), /Stream stalled/);
});

test("subqHarness.warm: false keeps the Savant cache warmer off", { skip }, async (t) => {
  const requests: any[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      requests.push(JSON.parse(raw));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ usage: { prompt_tokens: 600_000 } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const modelsFile = path.join(agentDir, "models.json");
  fs.writeFileSync(modelsFile, JSON.stringify({ providers: { subq: { baseUrl: `http://127.0.0.1:${(server.address() as any).port}/v1` } } }));
  t.after(() => fs.rmSync(modelsFile, { force: true }));
  const settingsFile = path.join(agentDir, "settings.json");
  fs.writeFileSync(settingsFile, JSON.stringify({ subqHarness: { warm: false } }));
  t.after(() => fs.rmSync(settingsFile, { force: true }));

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { handlers, ps } = activate();
  await handlers.get("before_provider_request")!({ payload: { model: "subq-savant-1.4", messages: [] } }, uiCtx);
  await handlers.get("message_end")!({ message: { role: "assistant", model: "subq-savant-1.4", provider: "subq", usage: { input: 600_000, cacheRead: 0 } } }, uiCtx);
  await handlers.get("agent_settled")!({}, uiCtx);
  t.mock.timers.tick(10 * 60_000);
  // Give a ping that should not happen every chance to arrive.
  for (let i = 0; i < 100; i++) await new Promise((r) => setImmediate(r));

  assert.equal(requests.length, 0, "no warm ping was sent");
  assert.equal(ps.ledger.nestedCostUsd, 0, "nothing was charged");
});

test("the status line names a preset and stays quiet in plain auto mode", { skip }, async () => {
  const statuses: string[] = [];
  const ctx = {
    cwd: "/repo",
    hasUI: true,
    mode: "tui",
    ui: {
      setStatus: (_k: string, v: any) => statuses.push(String(v)),
      setWidget: () => {},
      notify: () => {},
      select: async (_title: string, options: string[]) => options[0],
      input: async () => undefined,
    },
  } as any;
  const { commands, ps } = activate();
  ps.sessionMode = { name: "auto" };
  ps.sessionPreset = undefined;
  await commands.get("harness-mode").handler("", ctx);
  assert.ok(!(statuses.at(-1) ?? "").includes("auto"), "no mode label while auto with no preset");
  ps.sessionMode = { name: "auto" };
  ps.sessionPreset = "frontier_lead";
  await commands.get("harness-mode").handler("", ctx);
  assert.match(statuses.at(-1) ?? "", /\+frontier_lead/, "the preset is named next to the mode");
});

test("only the root session announces a compaction", { skip }, async () => {
  const notes: string[] = [];
  const ctx = { ...uiCtx, ui: { ...uiCtx.ui, notify: (m: string) => notes.push(m) } } as any;
  const root = activate();
  const child = childActivate();
  await child.handlers.get("session_compact")!({ reason: "threshold", willRetry: false }, ctx);
  assert.deepEqual(notes, [], "a subagent's compaction is not the human's business");
  await root.handlers.get("session_compact")!({ reason: "threshold", willRetry: false }, ctx);
  assert.match(notes[0] ?? "", /Context compacted at the context threshold/);
});

test("child route hints are capped at 200, oldest first", { skip }, async () => {
  const root = activate();
  const child = childActivate();
  const start = child.handlers.get("before_agent_start")!;
  for (let i = 0; i < 201; i++) await start({ prompt: `task ${i}`, systemPrompt: "base" }, uiCtx);
  assert.equal(root.ps.childHints.size, 200, "the cap keeps exactly 200 hints");
  assert.ok(!root.ps.childHints.has("task 0"), "the oldest hint was evicted");
  assert.ok(root.ps.childHints.has("task 200"), "the newest hint is kept");
});

test("a non-string tier3 in settings is ignored", { skip }, async (t) => {
  const settingsFile = path.join(agentDir, "settings.json");
  fs.writeFileSync(settingsFile, JSON.stringify({ subqHarness: { tier3: 42 } }));
  t.after(() => fs.rmSync(settingsFile, { force: true }));
  const ctx = {
    cwd: "/repo",
    hasUI: true,
    mode: "tui",
    isProjectTrusted: () => true,
    sessionManager: { getEntries: () => [], getEntryCount: () => 0 },
    ui: { setStatus: () => {}, setWidget: () => {}, notify: () => {}, confirm: async () => true },
    getSystemPrompt: () => "",
  };
  const { handlers, ps } = activate();
  await handlers.get("session_start")!({}, ctx);
  assert.equal(ps.tier3, undefined, "a hand-edited number never becomes the frontier target");
});

test("only the root writes the router health file when a session settles", { skip }, async () => {
  const root = activate();
  const child = childActivate();
  const file = path.join(agentDir, "state", "router-health.json");
  fs.rmSync(file, { force: true });
  await child.handlers.get("agent_settled")!({}, uiCtx);
  assert.equal(fs.existsSync(file), false, "a subagent does not own the root's health file");
  await root.handlers.get("agent_settled")!({}, uiCtx);
  assert.equal(fs.existsSync(file), true, "the root does");
});

test("the plan monitor stays off unless asked for", { skip }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-monitor-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.PI_SUBQ_PLAN_MONITOR;
  });
  fs.mkdirSync(path.join(dir, ".pi", "notes"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".pi", "notes", "todo.md"), "- [ ] first\n- [ ] second\n");
  const ctx = { ...uiCtx, cwd: dir };
  const drive = async () => {
    const activation = activate();
    for (let i = 0; i < 7; i++) await activation.handlers.get("turn_end")!({ message: { usage: {} } }, ctx);
    const out = await activation.handlers.get("context")!({ messages: [{ role: "user", content: "hi" }] }, ctx);
    return JSON.stringify(out ?? "");
  };
  process.env.PI_SUBQ_PLAN_MONITOR = "0";
  assert.doesNotMatch(await drive(), /PLAN: 2 open item/, "off unless asked for");
  process.env.PI_SUBQ_PLAN_MONITOR = "1";
  assert.match(await drive(), /PLAN: 2 open item/, "on when asked for");
});

test("a bare /word that is no command is stopped with a notice instead of a paid turn", { skip }, async () => {
  const notices: any[][] = [];
  const { handlers } = activate();
  const input = handlers.get("input")!;
  const inputCtx = { ...uiCtx, ui: { ...uiCtx.ui, notify: (...a: any[]) => notices.push(a) } };
  const run = (text: string, source = "interactive") => input({ text, source }, inputCtx);
  assert.deepEqual(await run("/nope"), { action: "handled" });
  assert.match(String(notices[0]?.[0]), /Unknown command \/nope/);
  assert.equal(notices[0]?.[1], "warning");
  assert.equal(await run("/mode"), undefined, "a real command passes");
  assert.equal(await run("/tmp is full"), undefined, "prose passes");
  assert.equal(await run("/usr/bin/x"), undefined, "a path passes");
  assert.equal(await run("/nope", "extension"), undefined, "extension messages pass");
  assert.equal(notices.length, 1);
});

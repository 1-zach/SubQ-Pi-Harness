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

/** Activate the extension once against a fake Pi and return its registered handlers. */
function activate(options: { flags?: Record<string, unknown> } = {}) {
  resetProcessStateForTests();
  const handlers = new Map<string, Handler>();
  const eventHandlers = new Map<string, Handler>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  let busReply: (name: string, data: any) => any = () => undefined;
  let virtualModel: any;
  const pi = {
    on: (name: string, fn: Handler) => handlers.set(name, fn),
    registerFlag: () => {},
    registerCommand: (name: string, def: any) => commands.set(name, def),
    registerTool: (def: any) => tools.set(def.name, def),
    registerVirtualModel: (def: any) => {
      virtualModel = def;
    },
    appendEntry: () => {},
    getFlag: (name: string) => options.flags?.[name],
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
  return { handlers, eventHandlers, tools, commands, ps: processState(), virtualModel, setBusReply: (fn: typeof busReply) => (busReply = fn) };
}

const ctx = { cwd: "/repo", hasUI: false, mode: "rpc" };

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

test("the budget circuit breaker blocks every tool call", { skip }, async () => {
  const { handlers, ps } = activate();
  ps.capUsd = 1;
  ps.ledger.addParentUsage({ cost: { total: 2 } });
  const res = await handlers.get("tool_call")!({ toolName: "read", input: {}, toolCallId: "1" }, ctx);
  assert.equal(res.block, true);
  assert.match(res.reason, /CIRCUIT BREAKER/);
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
  fs.writeFileSync(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ subqHarness: { verifyParallel: 3 } }));
  const { handlers, ps } = activate({ flags: { "budget-usd": "12", "orchestrator-lock": "on" } });
  await handlers.get("session_start")!({}, ctx);

  assert.equal(ps.verifyParallel, 3, "the trusted project's verifyParallel is honoured");
  const anchored = await handlers.get("before_agent_start")!({ systemPrompt: "base" }, ctx);
  assert.match(String(anchored.systemPrompt), /OUTPUT EFFICIENCY/);
  assert.match(String(anchored.systemPrompt), /Batch independent tool calls/);
  // After a compaction the rules are restated at the tail, once.
  await handlers.get("session_compact")!({ reason: "threshold", willRetry: false }, ctx);
  const afterCompact = await handlers.get("context")!({ messages: [{ role: "user", content: "hi" }] }, ctx);
  assert.match(String(afterCompact.messages[0].content), /OUTPUT EFFICIENCY/);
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
  ps.ledger.addParentUsage({ cost: { total: 2 } });
  const stopped: string[] = [];
  setBusReply((name, data) => {
    if (name === "subagents:rpc:list") return { success: true, data: { agents: [{ id: "a1", status: "running" }, { id: "a2", status: "completed" }] } };
    if (name === "subagents:rpc:stop") {
      stopped.push(data.agentId);
      return { success: true, data: {} };
    }
    return undefined;
  });
  eventHandlers.get("subagents:usage")!({ usage: { cost: { total: 0.5 } } }, undefined);
  for (let i = 0; i < 50 && stopped.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(stopped, ["a1"], "only the running agent is stopped");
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

async function snapStub(t: any) {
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
          answers: { risk: { score: 2.5, probabilities: { 0: 0, 1: 0, 2: 0.5, 3: 0.5 } } },
          usage: { prompt_tokens: 1_000 },
        }),
      );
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

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { handlers, ps } = activate();
  await handlers.get("before_provider_request")!({ payload: { model: "subq-savant-1.4", messages: [] } }, uiCtx);
  await handlers.get("message_end")!({ message: { role: "assistant", model: "subq-savant-1.4", provider: "subq", usage: { input: 600_000, cacheRead: 0 } } }, uiCtx);
  await handlers.get("agent_settled")!({}, uiCtx);
  t.mock.timers.tick(10 * 60_000);
  for (let i = 0; i < 200 && ps.ledger.nestedCostUsd === 0; i++) await new Promise((r) => setImmediate(r));

  assert.equal(requests.length, 1, "one warm ping was sent");
  assert.equal(requests[0].max_tokens, 1);
  assert.equal(requests[0].stream, false);
  assert.ok(ps.ledger.nestedCostUsd > 0, "the warm ping is charged");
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
    const text = String(out.messages[0].content);
    assert.match(text, /subq-tail-anchor/);
    assert.match(text, /subq-recite/);
    assert.match(text, /^hello/);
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
    assert.match(String(after.messages[0].content), /SESSION NOTES/);
    assert.match(String(after.messages[0].content), /finish the notes test/);
    const again = await handlers.get("context")!({ messages }, { ...ctx, cwd });
    assert.equal(again, undefined, "the notes are injected once per compaction");
  } finally {
    delete process.env.PI_SUBQ_NOTES;
  }
});

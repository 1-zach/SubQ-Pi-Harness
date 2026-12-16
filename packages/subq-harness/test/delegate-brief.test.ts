// delegate_distilled_brief's failover loop with fake deps: no network, no
// real model. It imports the host packages through typebox, so it skips on a
// bare checkout (CI installs them at the repo root).
import assert from "node:assert/strict";
import { test } from "node:test";

type Mod = typeof import("../src/tools/delegate-brief.ts");
let mod: Mod | undefined;
try {
  mod = await import("../src/tools/delegate-brief.ts");
} catch (error) {
  // Only a missing peer package may turn into a skip: a real crash must fail.
  if ((error as NodeJS.ErrnoException)?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  mod = undefined;
}
const skip = mod ? false : "host packages not installed (npm install at the repo root)";

interface Setup {
  chain: Array<{ provider: string; modelId: string; key: string }>;
  /** Per "provider/modelId": what complete() does. */
  complete: Record<string, () => any>;
  spend?: Array<{ model: string; usage: any }>;
}

function register(setup: Setup) {
  let tool: any;
  const spend = setup.spend ?? [];
  mod!.registerDelegateBrief(
    { registerTool: (def: any) => (tool = def) } as any,
    {
      rank: async () => setup.chain,
      addSpend: (usage: any, provider: string, modelId: string) => {
        spend.push({ model: `${provider}/${modelId}`, usage });
        return usage;
      },
    },
  );
  const ctx = {
    modelRegistry: {
      find: (provider: string, modelId: string) =>
        setup.complete[`${provider}/${modelId}`] ? { provider, id: modelId } : undefined,
      complete: async (model: any) => setup.complete[`${model.provider}/${model.id}`]!(),
    },
  };
  const run = (signal?: AbortSignal) =>
    tool.execute("call-1", { goal: "why is it slow?", context: "a stack trace" }, signal, undefined, ctx);
  return { run, spend };
}

const ok = (text: string, cost = 0.01) => () => ({
  stopReason: "stop",
  content: [{ type: "text", text }],
  usage: { input: 100, output: 10, cacheRead: 0, cost: { total: cost } },
});
const fail = (errorMessage: string) => () => ({ stopReason: "error", errorMessage });

test("the brief's token estimate covers the whole text, never undercounting", { skip }, () => {
  const goal = "g".repeat(3_600);
  const context = "c".repeat(36_000);
  const tokens = mod!.briefContextTokens(goal, context, "");
  assert.equal(tokens, 11_064, "39,600 chars / 3.6, rounded up, plus the fixed allowance");
  assert.ok(mod!.briefContextTokens(goal, context) > tokens, "the system prompt is counted too");
  // A single extra character can never lower the estimate.
  assert.ok(mod!.briefContextTokens(goal, context + "x", "") >= tokens);
});

test("the first model that answers wins and its spend is recorded", { skip }, async () => {
  const { run, spend } = register({
    chain: [
      { provider: "anthropic", modelId: "claude-sonnet-5-5", key: "sonnet55" },
      { provider: "subq", modelId: "subq-savant-1.4", key: "savant" },
    ],
    complete: { "anthropic/claude-sonnet-5-5": ok("the answer") },
  });
  const out = await run();
  assert.equal(out.content[0].text, "the answer");
  assert.equal(out.details.model, "anthropic/claude-sonnet-5-5");
  assert.deepEqual(out.details.attempts, [{ model: "anthropic/claude-sonnet-5-5", outcome: "answered" }]);
  assert.deepEqual(spend.map((s) => s.model), ["anthropic/claude-sonnet-5-5"]);
  assert.equal(out.usage.cost.total, 0.01);
});

test("a failing model fails over to the next, keeping the attempt trail", { skip }, async () => {
  const { run, spend } = register({
    chain: [
      { provider: "anthropic", modelId: "claude-sonnet-5-5", key: "sonnet55" },
      { provider: "subq", modelId: "subq-savant-1.4", key: "savant" },
    ],
    complete: {
      "anthropic/claude-sonnet-5-5": fail("429 rate limit exceeded"),
      "subq/subq-savant-1.4": ok("from savant"),
    },
  });
  const out = await run();
  assert.equal(out.content[0].text, "from savant");
  assert.equal(out.details.attempts.length, 2);
  assert.match(out.details.attempts[0].outcome, /^rate_limit: 429/);
  assert.equal(out.details.attempts[1].outcome, "answered");
  assert.deepEqual(spend.map((s) => s.model), ["subq/subq-savant-1.4"], "only the answering model is charged");
});

test("an empty or unusable chain is an error result", { skip }, async () => {
  const { run } = register({ chain: [{ provider: "x", modelId: "not-in-registry", key: "x" }], complete: {} });
  const out = await run();
  assert.equal(out.isError, true);
  assert.match(out.content[0].text, /No model could answer/);
  assert.equal(out.details.model, null);
});

test("an aborted model stops the loop", { skip }, async () => {
  const { run } = register({
    chain: [
      { provider: "a", modelId: "one", key: "one" },
      { provider: "b", modelId: "two", key: "two" },
    ],
    complete: { "a/one": () => ({ stopReason: "aborted" }), "b/two": ok("should not run") },
  });
  const controller = new AbortController();
  controller.abort();
  const out = await run(controller.signal);
  assert.equal(out.isError, true);
  assert.equal(out.details.attempts.length, 1, "the aborted attempt ends the loop");
});

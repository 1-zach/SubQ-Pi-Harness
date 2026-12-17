// registerRouter's route(): the budget edge, hints that narrow or must not,
// the context floor, and what a decision writes to the log and transcript.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { rankForTask, registerRouter } from "../src/router/register.ts";
import type { RosterEntry } from "../src/router/roster.ts";
import { processState, resetProcessStateForTests } from "../src/runtime/process-state.ts";

const ROSTER: RosterEntry[] = [
  { key: "alpha", provider: "p", modelId: "alpha", description: "frontier", prior: 0.9 },
  { key: "beta", provider: "p", modelId: "beta", description: "small", prior: 0.1 },
  { key: "gamma", provider: "p", modelId: "gamma", description: "windowless", prior: 0.05, tier: "frontier" },
  { key: "subq-model", provider: "subq", modelId: "subq-model", description: "savant", prior: 0.01 },
];

const model = (provider: string, id: string, extra: Record<string, unknown> = {}) => ({
  provider,
  id,
  contextWindow: 1_000_000,
  maxTokens: 8_000,
  input: ["text"],
  cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
  ...extra,
});

type Find = (provider: string, modelId: string) => unknown;

async function withRouter(
  run: (def: any, ctx: any, request: (extra?: Record<string, unknown>) => any, appended: unknown[][], logPath: string) => Promise<void>,
  opts: { find?: Find } = {},
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "register-"));
  const logPath = path.join(dir, "router.jsonl");
  resetProcessStateForTests();
  try {
    const ps = processState();
    ps.extraRoster = ROSTER;
    ps.capUsd = Number.POSITIVE_INFINITY;
    let def: any;
    const appended: unknown[][] = [];
    const pi = {
      registerVirtualModel: (d: unknown) => (def = d),
      appendEntry: (name: string, entry: unknown) => appended.push([name, entry]),
    } as any;
    registerRouter(pi, { agentDir: dir, snapKey: () => undefined, logPath, floor: 0.6, overheadTokens: 1_000 });
    const find = opts.find ?? ((provider: string, modelId: string) => model(provider, modelId));
    const ctx = { modelRegistry: { find, hasConfiguredAuth: () => true } } as any;
    const request = (extra: Record<string, unknown> = {}) =>
      ({ reason: "user", messages: [{ role: "user", content: "fix the bug" }], thinkingLevel: "medium", ...extra }) as any;
    await run(def, ctx, request, appended, logPath);
  } finally {
    resetProcessStateForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const logLines = (logPath: string): any[] =>
  fs.readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));

test("a request at exactly the spend cap is refused", async () => {
  await withRouter(async (def, ctx, request) => {
    processState().capUsd = 0;
    await assert.rejects(() => def.route(request(), ctx), /BUDGET_EXHAUSTED/);
  });
});

test("an image in the first user message still asks for image input", async () => {
  await withRouter(async (def, ctx, request) => {
    const messages = [{ role: "user", content: [{ type: "image", data: "AAAA" }] }];
    await assert.rejects(() => def.route(request({ messages }), ctx), /no image input/);
  });
});

test("minContext raises the routed context above the prompt estimate", async () => {
  await withRouter(
    async (def, ctx, request) => {
      const messages = [
        { role: "system", content: '<subq-route minContext="2000000"/>' },
        { role: "user", content: "fix the bug" },
      ];
      await assert.rejects(() => def.route(request({ messages }), ctx), /context window \d+ < needed \d+/);
    },
    { find: (provider, id) => model(provider, id, { contextWindow: 10_000 }) },
  );
});

test("maxUsdPerAttempt caps the attempt budget", async () => {
  await withRouter(async (def, ctx, request) => {
    const messages = [
      { role: "system", content: '<subq-route maxUsdPerAttempt="0.000001"/>' },
      { role: "user", content: "fix the bug" },
    ];
    await assert.rejects(() => def.route(request({ messages }), ctx), /exceeds remaining budget/);
  });
});

test("a prefer hint narrows to the preferred model", async () => {
  await withRouter(async (def, ctx, request) => {
    const messages = [
      { role: "system", content: '<subq-route prefer="beta"/>' },
      { role: "user", content: "fix the bug" },
    ];
    const decision = await def.route(request({ messages }), ctx);
    assert.equal(decision.model.id, "beta", "the preferred model wins even with a lower prior");
  });
});

test("a hint that leaves only a windowless model falls back to the allow-list", async () => {
  await withRouter(
    async (def, ctx, request) => {
      processState().sessionMode = { name: "providers", providers: ["p"] };
      const messages = [
        { role: "system", content: '<subq-route tier="frontier"/>' },
        { role: "user", content: "fix the bug" },
      ];
      const decision = await def.route(request({ messages }), ctx);
      assert.equal(decision.model.id, "alpha", "gamma has no catalog entry, so it cannot be the only choice");
    },
    { find: (provider, id) => (id === "gamma" ? model(provider, id, { contextWindow: undefined }) : model(provider, id)) },
  );
});

test("a subq-only preset restricts auto mode", async () => {
  await withRouter(async (def, ctx, request) => {
    processState().sessionPreset = "pure_subq_audit";
    const decision = await def.route(request(), ctx);
    assert.equal(decision.model.provider, "subq");
  });
});

test("a pin picks exactly the pinned model", async () => {
  await withRouter(async (def, ctx, request) => {
    processState().sessionMode = { name: "pin", pin: "p/beta" };
    const decision = await def.route(request(), ctx);
    assert.equal(decision.model.id, "beta");
  });
});

test("a pin naming a model outside the catalog is refused", async () => {
  await withRouter(
    async (def, ctx, request) => {
      processState().sessionMode = { name: "pin", pin: "p/ghost" };
      await assert.rejects(() => def.route(request(), ctx), /pinned model p\/ghost is not in the catalog/);
    },
    { find: (provider, id) => (id === "ghost" ? undefined : model(provider, id)) },
  );
});

test("the decision log records turns only for a root user turn", async () => {
  await withRouter(async (def, ctx, request, _appended, logPath) => {
    await def.route(request(), ctx);
    await def.route(request({ reason: "retry", failed: { model: { provider: "p", id: "alpha", contextWindow: 1_000_000 }, message: { errorMessage: "529 overloaded" } } }), ctx);
    const [userLine, retryLine] = logLines(logPath);
    assert.equal(typeof userLine.turns, "number");
    assert.equal(retryLine.turns, undefined, "a retry has no ranking turns to record");
  });
});

test("the decision log records no turns for a tool turn after a user turn", async () => {
  await withRouter(async (def, ctx, request, _appended, logPath) => {
    await def.route(request(), ctx);
    await def.route(request({ reason: "tool" }), ctx);
    const [, toolLine] = logLines(logPath);
    assert.equal(toolLine.turns, undefined, "only a root user turn records ranking turns");
  });
});

test("only a root user turn is written to the transcript", async () => {
  await withRouter(async (def, ctx, request, appended) => {
    await def.route(request(), ctx);
    assert.equal(appended.length, 1);
    await def.route(request({ reason: "tool" }), ctx);
    assert.equal(appended.length, 1, "a non-user reason is not a transcript record");
  });
});

test("ranking several models under the cap keeps a chain", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "register-rank-"));
  resetProcessStateForTests();
  try {
    processState().extraRoster = [];
    processState().capUsd = Number.POSITIVE_INFINITY;
    const rosterFile = path.join(dir, "roster.json");
    fs.writeFileSync(rosterFile, JSON.stringify([
      { key: "first", provider: "p", modelId: "first", description: "a", prior: 0.9 },
      { key: "second", provider: "p", modelId: "second", description: "b", prior: 0.5 },
    ]));
    const ctx = { modelRegistry: { find: (provider: string, id: string) => model(provider, id), hasConfiguredAuth: () => true } } as any;
    const result = await rankForTask(ctx, { rosterFile, snapKey: () => undefined, floor: 0.6 }, "fix the bug");
    assert.equal(result.source, "prior");
    assert.ok(result.chain.length > 0, "a positive remaining budget must not drop every attempt");
    assert.equal(result.chain[0]?.key, "first", "the higher prior ranks first");
  } finally {
    resetProcessStateForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ranking a single model never asks for a Snap key", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "register-rank-"));
  resetProcessStateForTests();
  try {
    processState().extraRoster = [];
    const rosterFile = path.join(dir, "roster.json");
    fs.writeFileSync(rosterFile, JSON.stringify([{ key: "solo", provider: "p", modelId: "solo", description: "only", prior: 0.5 }]));
    const ctx = { modelRegistry: { find: (provider: string, id: string) => model(provider, id), hasConfiguredAuth: () => true } } as any;
    const snapKey = () => {
      throw new Error("Snap must not be called when one model can serve");
    };
    const result = await rankForTask(ctx, { rosterFile, snapKey, floor: 0.6 }, "fix the bug");
    assert.equal(result.source, "prior");
  } finally {
    resetProcessStateForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

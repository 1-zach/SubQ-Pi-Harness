// The Snap control-plane tools with a fake Pi API. Only the paths that never
// reach the network are exercised; the Snap endpoint points at a closed port so
// an unexpected call fails loudly instead of hanging.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

type Tools = typeof import("../src/tools/snap-tools.ts");
let mod: Tools | undefined;
try {
  mod = await import("../src/tools/snap-tools.ts");
} catch (error) {
  // Only a missing peer package may turn into a skip: a real crash must fail.
  if ((error as NodeJS.ErrnoException)?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  mod = undefined;
}
const skip = mod ? false : "host packages not installed (npm install at the repo root)";

function register(endpoint = "http://127.0.0.1:9/never", extraDeps: Record<string, unknown> = {}) {
  const tools = new Map<string, any>();
  const costs: number[] = [];
  mod!.registerSnapTools(
    { registerTool: (def: any) => tools.set(def.name, def) } as any,
    {
      addSnapCost: (usd: number) => costs.push(usd),
      snapOptions: () => ({ apiKey: "test-key", endpoint, maxRetries: 0, timeoutMs: 2_000 }),
      ...extraDeps,
    },
  );
  return { tools, costs };
}

test("snap_curate_files with no candidates returns empty without calling Snap", { skip }, async () => {
  const { tools, costs } = register();
  const result = await tools.get("snap_curate_files").execute("call-1", { taskSpec: "x", candidates: [] }, undefined, undefined, { cwd: "/repo" });
  assert.deepEqual(result.details.selectedPaths, []);
  assert.equal(result.details.keptCount, 0);
  assert.equal(result.details.droppedCount, 0);
  assert.deepEqual(costs, [], "no Snap spend");
});

/** A local Snap endpoint: answerFor(questions) returns the answers object. */
async function snapStub(t: any, answerFor: (questions: any) => any) {
  const requests: any[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const body = JSON.parse(raw);
      requests.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: "subq-snap-1.3", answers: answerFor(body.questions), usage: { prompt_tokens: 1_000 } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${(server.address() as any).port}/v1/systemone`, requests };
}

test("snap_curate_files keeps files at or above minProbability and charges the call", { skip }, async (t) => {
  const stub = await snapStub(t, () => ({ file_0: { noul: 0.9 }, file_1: { noul: 0.2 } }));
  const { tools, costs } = register(stub.url);
  const out = await tools
    .get("snap_curate_files")
    .execute("c1", { taskSpec: "fix it", candidates: [{ path: "a.ts", preview: "x" }, { path: "b.ts", preview: "y" }] }, undefined, undefined, { cwd: "/repo" });
  assert.deepEqual(out.details.selectedPaths, ["a.ts"]);
  assert.equal(out.details.droppedCount, 1);
  assert.deepEqual(out.details.scores.map((s: any) => s.path), ["a.ts", "b.ts"]);
  assert.equal(costs.length, 1);
  assert.ok(costs[0]! > 0);
  assert.deepEqual(Object.keys(stub.requests[0].questions), ["file_0", "file_1"]);
});

test("a NaN minProbability falls back to the default instead of dropping every file", { skip }, async (t) => {
  const stub = await snapStub(t, () => ({ file_0: { noul: 0.6 } }));
  const { tools } = register(stub.url);
  const out = await tools
    .get("snap_curate_files")
    .execute("c-nan", { taskSpec: "x", candidates: [{ path: "a.ts", preview: "x" }], minProbability: Number.NaN }, undefined, undefined, { cwd: "/repo" });
  // 0.6 >= NaN is false, so before the clamp this file was silently dropped.
  assert.deepEqual(out.details.selectedPaths, ["a.ts"]);
});

test("snap_verify_gate forwards screenshots and reports the gate action", { skip }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const stub = await snapStub(t, () => ({
    requirements_met: { noul: 0.95 },
    gate_action: { choice: "pass_complete", confidence: 0.9, probabilities: { pass_complete: 0.9 } },
  }));
  const { tools, costs } = register(stub.url);
  const out = await tools
    .get("snap_verify_gate")
    .execute("v1", { taskSpec: "works", gitDiffSummary: "+1", testOrCiLogs: "ok", attemptNumber: 1, screenshotPaths: ["shot.png"] }, undefined, undefined, { cwd: dir });
  assert.equal(out.details.gateAction, "pass_complete");
  assert.equal(out.details.requirementsMetProbability, 0.95);
  assert.equal(stub.requests[0].images.length, 1, "the screenshot is sent as an image");
  assert.equal(costs.length, 1);
});

test("snap_verify_gate refuses a screenshot that does not exist", { skip }, async (t) => {
  const stub = await snapStub(t, () => ({}));
  const { tools } = register(stub.url);
  await assert.rejects(
    () => tools.get("snap_verify_gate").execute("v2", { taskSpec: "x", gitDiffSummary: "", testOrCiLogs: "", attemptNumber: 1, screenshotPaths: ["missing.png"] }, undefined, undefined, { cwd: "/repo" }),
    /Screenshot not found/,
  );
  assert.equal(stub.requests.length, 0, "no Snap call for a bad input");
});

test("a screenshot path that is a directory is a clean error, not EISDIR", { skip }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "snap-shot-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "shot.png"));
  const stub = await snapStub(t, () => ({}));
  const { tools } = register(stub.url);
  await assert.rejects(
    () => tools.get("snap_verify_gate").execute("v3", { taskSpec: "x", gitDiffSummary: "", testOrCiLogs: "", attemptNumber: 1, screenshotPaths: ["shot.png"] }, undefined, undefined, { cwd: dir }),
    /not a regular file/,
  );
  assert.equal(stub.requests.length, 0, "no Snap call for a bad input");
});

test("a screenshot symlink cannot point the gate at a file outside the tree", { skip }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "snap-link-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  // The node binary is a real file outside both the repo and the temp dir.
  const secret = process.execPath;
  try {
    fs.symlinkSync(secret, path.join(repo, "shot.png"));
  } catch {
    return t.skip("symlinks need privileges here");
  }
  const stub = await snapStub(t, () => ({}));
  const { tools } = register(stub.url);
  await assert.rejects(
    () => tools.get("snap_verify_gate").execute("v4", { taskSpec: "x", gitDiffSummary: "", testOrCiLogs: "", attemptNumber: 1, screenshotPaths: ["shot.png"] }, undefined, undefined, { cwd: repo }),
    /outside the working tree/,
  );
  assert.equal(stub.requests.length, 0);
});

test("snap_route_task returns the ranked models from the router", { skip }, async (t) => {
  const stub = await snapStub(t, () => ({
    recommended_agent: { choice: "coder-frontier", confidence: 0.9, probabilities: { "coder-frontier": 0.9 } },
    needs_deep_context: { noul: 0.1 },
  }));
  const ranked = [{ model: "subq/subq-savant-1.4", pSuccess: 0.9, attemptUsd: 0.001, aboveFloor: true }];
  const { tools } = register(stub.url, { rankModels: async () => ranked });
  const out = await tools.get("snap_route_task").execute("r1", { taskSpec: "a task" }, undefined, undefined, { cwd: "/repo" });
  assert.equal(out.details.selectedAgent, "coder-frontier");
  assert.equal(out.details.needsDeepContextProbability, 0.1);
  assert.deepEqual(out.details.rankedModels, ranked);
});

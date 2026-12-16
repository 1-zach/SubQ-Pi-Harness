// Performance budgets for the hot paths on every request. The numbers are
// generous (about 10x the measured baseline on a normal box) so a slow CI runner
// does not flake, but an accidental O(n^2) or a per-token regex still fails.
//
// Baselines recorded 2026-12-12: rankCandidates with 200 candidates 0.154 ms,
// promptTokens over 500 KB 0.067 ms.
// Recorded 2026-12-14 (this box): estimateAttemptUsd 0.00071 ms per call,
// pruneToolResults over 2,000 messages 1.49 ms, bashWriteTargets over 400
// write commands 0.56 ms.
import assert from "node:assert/strict";
import { test } from "node:test";

import { promptTokens } from "../src/router/messages.ts";
import { estimateAttemptUsd } from "../src/router/cost.ts";
import { pruneToolResults } from "../src/context-edit.ts";
import { rankCandidates, type Candidate } from "../src/router/rank.ts";
import * as bashGuards from "../src/guards.ts";

const NOW = 1_000_000;

function candidates(n: number): Candidate[] {
  return Array.from({ length: n }, (_, i) => ({
    key: `m${i}`,
    provider: `p${i % 5}`,
    modelId: `id${i}`,
    contextWindow: 4_000_000,
    maxTokens: 32_000,
    input: ["text"],
    cost: { input: 0.1 + i / 1000, output: 0.5, cacheRead: 0.01, cacheWrite: 0.1 },
    hasAuth: true,
  }));
}

test("perf budget: ranking 200 candidates stays far under a millisecond-scale budget", () => {
  const list = candidates(200);
  const scores = Object.fromEntries(list.map((c, i) => [c.key, 0.5 + (i % 50) / 100]));
  const runs = 200;
  const started = performance.now();
  for (let i = 0; i < runs; i += 1) {
    rankCandidates({ candidates: list, scores, turns: 5, contextTokens: 100_000, needsImage: false, floor: 0.6, budgetRemainingUsd: Number.POSITIVE_INFINITY, cooldowns: {}, now: NOW });
  }
  const average = (performance.now() - started) / runs;
  assert.ok(average < 3, `ranking averaged ${average.toFixed(3)} ms (budget 3 ms, baseline 0.154 ms)`);
});

test("perf budget: estimating a 500 KB prompt stays fast", () => {
  const messages = Array.from({ length: 500 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content: [{ type: "text", text: "x".repeat(1000) }],
  }));
  // The best of N, not the average: a GC pause or a busy box must not fail a
  // budget that is meant to catch a slow algorithm.
  const runs = 20;
  const times: number[] = [];
  for (let i = 0; i < runs; i += 1) {
    const started = performance.now();
    promptTokens(messages as never, 16_000);
    times.push(performance.now() - started);
  }
  const best = Math.min(...times);
  assert.ok(best < 2, `promptTokens best ${best.toFixed(3)} ms (budget 2 ms, baseline 0.067 ms)`);
});

test("perf budget: scanning a long command line for writes stays linear", () => {
  const { bashWriteTargets } = bashGuards;
  // 400 write commands on one line: the scan walks every one of them.
  const command = Array.from({ length: 400 }, (_, i) => `rm _workspace/f${String(i)}.txt`).join(" && ");
  const runs = 50;
  const started = performance.now();
  for (let i = 0; i < runs; i += 1) bashWriteTargets(command);
  const average = (performance.now() - started) / runs;
  assert.ok(average < 20, `scanning averaged ${average.toFixed(3)} ms (budget 20 ms)`);
  assert.equal(bashWriteTargets(command).length, 400, "every write is a target");
});

test("perf budget: pricing one attempt stays cheap (it runs per candidate)", () => {
  const price = { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.2, tiers: [{ inputTokensAbove: 200_000, input: 2, output: 4, cacheRead: 0.2, cacheWrite: 2.4 }] };
  const estimate = { contextTokens: 150_000, turns: 12, warm: false };
  const runs = 10_000;
  const started = performance.now();
  for (let i = 0; i < runs; i += 1) estimateAttemptUsd(price, estimate);
  const average = (performance.now() - started) / runs;
  assert.ok(average < 0.05, `pricing averaged ${average.toFixed(4)} ms per call (budget 0.05 ms)`);
});

test("perf budget: pruning a long conversation stays fast (it runs per model call)", () => {
  const messages = Array.from({ length: 2_000 }, (_, i) => ({
    role: i % 3 === 0 ? "toolResult" : i % 3 === 1 ? "assistant" : "user",
    toolName: "bash",
    content: [{ type: "text", text: "x".repeat(i % 3 === 0 ? 10_000 : 500) }],
  }));
  const runs = 10;
  const started = performance.now();
  let pruned = 0;
  for (let i = 0; i < runs; i += 1) pruned = pruneToolResults(messages as any[], { keepRecent: 10, minChars: 4_000, minTotalChars: 0 }).pruned;
  const average = (performance.now() - started) / runs;
  assert.ok(pruned > 0, "something was pruned");
  assert.ok(average < 50, `pruning averaged ${average.toFixed(2)} ms (budget 50 ms)`);
});

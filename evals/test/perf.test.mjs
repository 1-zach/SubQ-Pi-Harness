// Performance budgets for the eval machinery. The numbers are generous (about
// 10x the measured baseline) so a slow box does not flake, but an accidental
// O(n^2) over the results still fails.
import assert from "node:assert/strict";
import { test } from "node:test";
import { deliveryCurve, summarize } from "../lib/report.mjs";

function results(n) {
  return Array.from({ length: n }, (_, i) => ({
    model: i % 3 === 0 ? "m/a" : "m/b",
    caseId: `case-${String(i % 200)}`,
    trial: i % 3,
    outcome: i % 5 === 0 ? "fail" : i % 7 === 0 ? "error" : "pass",
    tags: i % 2 === 0 ? ["coding"] : ["longctx", "ctx-64K", "inline"],
    contextTokens: 1_000 * (i % 64),
    usage: { input: 100, output: 10, cost: { total: 0.001 } },
    durationMs: 100,
  }));
}

test("perf budget: summarising 10,000 trial rows stays fast", () => {
  const rows = results(10_000);
  const runs = 3;
  const started = performance.now();
  for (let i = 0; i < runs; i += 1) summarize(rows, { suite: "perf", runId: "r" });
  const average = (performance.now() - started) / runs;
  assert.ok(average < 500, `summarize averaged ${average.toFixed(1)} ms (budget 500 ms)`);
});

test("perf budget: the delivery curve of 10,000 rows stays fast", () => {
  const rows = results(10_000);
  const runs = 3;
  const started = performance.now();
  for (let i = 0; i < runs; i += 1) deliveryCurve(rows);
  const average = (performance.now() - started) / runs;
  assert.ok(average < 100, `deliveryCurve averaged ${average.toFixed(1)} ms (budget 100 ms)`);
});

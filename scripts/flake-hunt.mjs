#!/usr/bin/env node
// Hunt flaky tests: run `node --test` on the given files N times and classify
// each failing test by how often it failed.
//
//   node scripts/flake-hunt.mjs --runs 5 packages/subq-harness/test/*.test.ts
//
// Exit 1 when anything is flaky (failed in some runs but not all) or always
// failing; 0 only when every run is clean. This is the tool for the class of
// failure that a single green run hides.
//
// A flaky test is then probed alone: all probes passing means it is
// order-dependent (it needs its neighbours - shared state), any probe failing
// means it is not (time, randomness, I/O). --json emits the whole result.

import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_RUNS = 50;
const PROBE_RUNS = 3;

/**
 * runs: one Set of failed test names per run. Returns which failed always and
 * which failed only sometimes (a flake), sorted.
 */
export function classify(runs) {
  const counts = new Map();
  for (const failed of runs) for (const name of failed) counts.set(name, (counts.get(name) ?? 0) + 1);
  const always = [];
  const flaky = [];
  for (const [name, count] of counts) (count === runs.length ? always : flaky).push(name);
  return { runs: runs.length, always: always.sort(), flaky: flaky.sort(), counts };
}

/** Failed test names from a TAP stream (`not ok N - name # TODO`). */
export function failedTests(tapText) {
  const names = new Set();
  for (const raw of String(tapText).split("\n")) {
    const m = /^not ok \d+ - (.+)$/.exec(raw.trim());
    if (m) names.add((m[1] ?? "").replace(/\s+#.*$/, "").trim());
  }
  return names;
}

/** Escape a test name so --test-name-pattern matches it literally. */
export function namePattern(name) {
  return name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Classify a flake from its isolated probes: every probe passed means the test
 * needs its neighbours (order-dependent); any failure means it flakes alone.
 */
export function orderDependent(probeFailures) {
  if (probeFailures.length === 0) return "unknown";
  return probeFailures.some(Boolean) ? "NOD" : "OD";
}

export function parseArgs(argv) {
  let runs = 3;
  let json = false;
  const files = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--runs") {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 1 || n > MAX_RUNS) throw new Error(`--runs must be an integer from 1 to ${MAX_RUNS}`);
      runs = n;
    } else if (a === "--json") json = true;
    else if (a.startsWith("--")) throw new Error(`unknown option ${a}`);
    else files.push(a);
  }
  if (files.length === 0) throw new Error("give at least one test file or directory");
  return { runs, files, json };
}

function tap(files, pattern) {
  const args = ["--test", "--test-reporter=tap"];
  if (pattern) args.push("--test-name-pattern", pattern);
  // Strip the parent runner's context: a nested `node --test` that inherits
  // NODE_TEST_CONTEXT emits no TAP and exits 0, which looks like a clean run.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, [...args, ...files], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env });
  const failed = failedTests(`${r.stdout ?? ""}\n${r.stderr ?? ""}`);
  // A run that died without TAP output is still a failed run: count it as one.
  if (r.status !== 0 && failed.size === 0) failed.add(`<the whole run exited ${r.status}>`);
  return failed;
}

function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`flake-hunt: ${error.message}\n`);
    return 2;
  }
  const runs = [];
  for (let i = 0; i < opts.runs; i++) {
    const failed = tap(opts.files);
    runs.push(failed);
    process.stderr.write(`run ${i + 1}/${opts.runs}: ${failed.size} failing\n`);
  }
  const { always, flaky, counts } = classify(runs);
  // A flake that passes every time alone is order-dependent: it needs its
  // neighbours. One that fails alone too is a non-deterministic flake.
  const probes = new Map();
  for (const name of flaky) {
    const failures = [];
    for (let i = 0; i < Math.min(PROBE_RUNS, opts.runs); i++) failures.push(tap(opts.files, namePattern(name)).size > 0);
    probes.set(name, orderDependent(failures));
  }
  const exitCode = always.length || flaky.length ? 1 : 0;
  if (opts.json) {
    const result = {
      runs: opts.runs,
      always,
      flaky: flaky.map((name) => ({ name, failed: counts.get(name) ?? 0, runs: opts.runs, orderDependent: probes.get(name) ?? "unknown" })),
      exitCode,
    };
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return exitCode;
  }
  process.stdout.write(`${opts.runs} runs: ${flaky.length} flaky, ${always.length} always failing\n`);
  for (const name of always) process.stdout.write(`  ALWAYS  ${name}\n`);
  for (const name of flaky) {
    const kind = probes.get(name);
    const why = kind === "OD" ? `passes alone: order-dependent` : kind === "NOD" ? `fails alone too: not order-dependent` : `not probed`;
    process.stdout.write(`  FLAKY   ${name} (${counts.get(name)}/${opts.runs}) ${why}\n`);
  }
  return exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.exit(main(process.argv.slice(2)));
}

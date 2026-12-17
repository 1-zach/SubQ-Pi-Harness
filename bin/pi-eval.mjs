#!/usr/bin/env node
// pi-eval.mjs: eval-driven development for the SubQ harness.
//
//   node bin/pi-eval.mjs list     <suite.json> [--filter re|tag:x]
//   node bin/pi-eval.mjs models   [--models a,b]
//   node bin/pi-eval.mjs run      <suite.json> [--models a,b|roster|available] [--trials n] [--seed n] [--shuffle]
//                                 [--filter ..] [--executor worker|oracle] [--out evals/runs]
//                                 [--run-id id] [--resume] [--parallel 4] [--harness-mode m]
//                                 [--budget-usd n] [--judge-model m] [--keep]
//                                 [--pace provider=minIntervalMs[:concurrency[:tpm]]]...
//                                 [--baseline file] [--gate] [--sandbox srt|none] [--fail-fast] [--env K=V]
//                                 [--variants-only]  run only the --variant arms, not the plain one
//                                 [--variant name=<pi-arg>[,<pi-arg>...]]...  A/B: each variant
//                                 runs every model again as "<model>+<name>" with those Pi args
//                                 [--param key=value]...    goose-style recipe parameters
//   node bin/pi-eval.mjs report   <runDir> [--baseline file] [--json]
//   node bin/pi-eval.mjs compare  <baseline.json|runDir> <runDir> [--tolerance 0.05] [--alpha 0.05]
//   node bin/pi-eval.mjs compare  <runDir> [<runDirB>] --a <model> --b <model+variant>   A/B in one run
//   node bin/pi-eval.mjs sql      "<query>" [runDir...] [--format box|csv|json|markdown]
//                                 (DuckDB CLI; tables: results, meta)
//   node bin/pi-eval.mjs recipe   <suite.json> <caseId>    print the case as a goose recipe (JSON)
//   node bin/pi-eval.mjs baseline <runDir> [--to evals/baselines/<suite>.json]
//   node bin/pi-eval.mjs selftest <suite.json>... [--filter ..]   oracle must pass all, noop must fail all
//   node bin/pi-eval.mjs gen      --family needle --tokens 1000000 [--seed 1] [--depth 0.5] --out <dir>
//
// Exit codes: 0 ok, 1 gate failed (or run had failing must-pass cases with --gate), 2 usage,
// 3 sql without the DuckDB CLI.
// Default pacing for subq: 1 in flight, 60 s between starts, 2.5M tokens/minute,
// so evals share SubQ's quota with the fleet instead of starving it.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { noopExecutor, oracleExecutor, workerExecutor } from "../evals/lib/executors.mjs";
import { buildCorpus, buildTask, fmt, hashSeed, mulberry32 } from "../evals/lib/longctx.mjs";
import { modelAvailability, rosterModels, VARIANT_NAME_RE } from "../evals/lib/models.mjs";
import { abLines, compare, compareModels, markdownReport, summarize, toBaseline, variantComparisons } from "../evals/lib/report.mjs";
import { RESERVED_PI_FLAGS } from "./pi-rpc-worker.mjs";
import { runSql } from "../evals/lib/sql.mjs";
import { Pacer, readResults, runSuite } from "../evals/lib/runner.mjs";
import { filterCases, loadSuite, toGooseRecipe } from "../evals/lib/suite.mjs";
import { formatTokens } from "../evals/lib/stats.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_PACE = Object.freeze({ subq: { concurrency: 1, minIntervalMs: 60_000, tpm: 2_500_000 }, "*": { concurrency: 2, minIntervalMs: 0, tpm: 0 } });

class UsageError extends Error {}

const BOOLEAN_OPTS = new Set(["resume", "gate", "keep", "json", "help", "fail-fast", "two-try", "force", "shuffle", "variants-only"]);
const VALUE_OPTS = new Set([
  "a", "alpha", "b", "baseline", "budget-usd", "canary", "delivery", "depth", "env", "executor", "family",
  "filter", "format", "harness-mode", "judge-model", "max-cost-usd", "models", "out", "pace", "parallel", "param",
  "rep", "run-id", "sandbox", "seed", "timeout-min", "to", "tokens", "tolerance", "trials", "variant",
]);

export function parseArgs(argv) {
  const out = { _: [], pace: [], variant: [], param: [], env: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { out._.push(a); continue; }
    const key = a.slice(2);
    if (BOOLEAN_OPTS.has(key)) { out[key] = true; continue; }
    // A typo used to be accepted and ignored; it must be an error instead.
    if (!VALUE_OPTS.has(key)) throw new UsageError(`unknown option --${key}`);
    const v = argv[++i];
    if (v === undefined) throw new UsageError(`${a} needs a value`);
    if (key === "pace" || key === "variant" || key === "param" || key === "env") out[key].push(v);
    else out[key] = v;
  }
  return out;
}

/** Deterministic case order, for exposing order-dependent (flaky) tests. */
export function shuffleCases(cases, seed = 1) {
  const out = [...cases];
  const rng = mulberry32(hashSeed(String(seed), "case-order"));
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export function parsePace(entries) {
  const limits = structuredClone(DEFAULT_PACE);
  for (const e of entries) {
    const m = e.match(/^([\w*-]+)=(\d+)(?::(\d+))?(?::(\d+))?$/);
    if (!m) throw new UsageError(`--pace ${e}: use provider=minIntervalMs[:concurrency[:tpm]]`);
    limits[m[1]] = { minIntervalMs: Number(m[2]), concurrency: Number(m[3] ?? 1), tpm: Number(m[4] ?? 0) };
  }
  return limits;
}

/**
 * --variant name=<pi-arg>[,<pi-arg>...] -> { name: [args] }. The args reach Pi through
 * pi-rpc-worker --pi-arg, e.g. context-mode=-e,npm:context-mode@2.2.14 loads that package for
 * the variant's runs only (Pi's -e/--extension takes npm:, git: and local sources).
 */
export function parseVariants(entries = []) {
  const variants = {};
  for (const e of entries) {
    const eq = e.indexOf("=");
    const name = eq < 0 ? e : e.slice(0, eq);
    if (eq < 0 || !VARIANT_NAME_RE.test(name)) throw new UsageError(`--variant ${e}: use <name>=<pi-arg|ENV=value>[,...] with a name of [A-Za-z0-9._-]`);
    if (variants[name]) throw new UsageError(`--variant ${name} is given twice`);
    const piArgs = [];
    const env = {};
    for (const part of e.slice(eq + 1).split(",").map((s) => s.trim()).filter(Boolean)) {
      // oxlint-disable-next-line no-control-regex -- intentional: matching control characters is the purpose
      if (/[\0-\x1f]/.test(part)) throw new UsageError(`--variant ${name}: control characters are not allowed`);
      const envMatch = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(part);
      if (envMatch) {
        env[envMatch[1]] = envMatch[2];
        continue;
      }
      if (RESERVED_PI_FLAGS.has(part.split("=")[0])) throw new UsageError(`--variant ${name}: ${part.split("=")[0]} is set by the worker`);
      piArgs.push(part);
    }
    if (!piArgs.length && !Object.keys(env).length) throw new UsageError(`--variant ${name} needs at least one Pi argument or ENV=value`);
    variants[name] = { args: piArgs, env };
  }
  return variants;
}

/** The run's model keys: every model, then every model again per variant ("<model>+<name>"). */
export function withVariants(models, variants, { variantsOnly = false } = {}) {
  const names = Object.keys(variants ?? {});
  const arms = names.flatMap((n) => models.map((m) => `${m}+${n}`));
  // --variants-only drops the plain arm: both sides of the A/B then carry their
  // own Pi args (e.g. -ne,-e,<checkout> so every arm loads the same harness).
  if (variantsOnly) {
    if (!arms.length) throw new UsageError("--variants-only needs at least one --variant");
    return arms;
  }
  return [...models, ...arms];
}

/** --env KEY=VALUE entries (repeatable): extra environment for the worker. */
export function parseEnv(entries = []) {
  const env = {};
  for (const e of entries) {
    const m = String(e).match(/^([A-Za-z_]\w*)=(.*)$/s);
    if (!m) throw new UsageError(`--env ${e}: use KEY=VALUE`);
    env[m[1]] = m[2];
  }
  return env;
}

export function parseParams(entries = []) {
  const params = {};
  for (const e of entries) {
    const m = e.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s);
    if (!m) throw new UsageError(`--param ${e}: use key=value`);
    params[m[1]] = m[2];
  }
  return params;
}

/** A numeric CLI option in [lo, hi]; a NaN or out-of-range value is a usage error, never a silent default. */
function numberArg(value, fallback, name, lo = 0, hi = 1) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < lo || n > hi) throw new UsageError(`${name} must be a number between ${lo} and ${hi} (got '${value}')`);
  return n;
}

export function resolveModels(spec, suiteDefaults) {
  if (!spec) return suiteDefaults?.models?.length ? suiteDefaults.models : ["subq/subq-savant-1.4"];
  if (spec === "roster") return rosterModels();
  if (spec === "available") return rosterModels().filter((m) => modelAvailability(m).available);
  return spec.split(",").map((s) => s.trim()).filter(Boolean);
}

function gitSha() {
  const r = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: REPO, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

function loadSummary(p) {
  if (typeof p !== "string" || p === "") throw new UsageError("a run dir or summary file is required");
  if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
    if (fs.existsSync(path.join(p, "results.jsonl"))) {
      const meta = JSON.parse(fs.readFileSync(path.join(p, "meta.json"), "utf8"));
      const summary = summarize(readResults(p), meta);
      // The suite file is the authority on whether this is judge-graded: an
      // older summary predates the flag, and a judge suite must never gate.
      const suiteFile = meta.suite ? path.join(REPO, "evals", "suites", `${meta.suite}.json`) : null;
      if (suiteFile && fs.existsSync(suiteFile)) summary.judgeOnly = loadSuite(suiteFile).judgeOnly;
      return summary;
    }
    const summaryFile = path.join(p, "summary.json");
    if (fs.existsSync(summaryFile)) return JSON.parse(fs.readFileSync(summaryFile, "utf8"));
    // Reading a directory as a file was an EISDIR crash.
    throw new UsageError(`${p} is a directory with neither results.jsonl nor summary.json`);
  }
  if (!fs.existsSync(p)) throw new UsageError(`${p} does not exist`);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (err) {
    throw new UsageError(`${p} is neither an eval run dir (no results.jsonl) nor a JSON summary: ${err.message}`);
  }
  // An array, null or an object with no models used to pass the gate or crash on a
  // property read; neither is a run summary or a baseline.
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || typeof parsed.models !== "object" || parsed.models === null) {
    throw new UsageError(`${p} is not a run summary or baseline (it has no models object)`);
  }
  return parsed;
}

let write = (s) => process.stdout.write(s);
const print = (s) => write(s.endsWith("\n") ? s : `${s}\n`);

/** CLI entry. `io.write` receives stdout text instead of process.stdout (tests). */
export async function main(argv, io = {}) {
  const prev = write;
  if (io.write) write = io.write;
  try {
    return await run(argv);
  } finally {
    write = prev;
  }
}

async function run(argv) {
  const args = parseArgs(argv);
  const [cmd, ...rest] = args._;
  if (!cmd || args.help) {
    const lines = fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1);
    print(lines.slice(0, lines.findIndex((l) => !l.startsWith("//"))).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
    return cmd ? 0 : 2;
  }
  const params = parseParams(args.param);
  const seed = args.seed === undefined ? undefined : Number(args.seed);
  if (seed !== undefined && (!Number.isInteger(seed) || seed < 0)) throw new UsageError(`--seed must be a non-negative integer (got '${args.seed}')`);
  const load = (file) => loadSuite(file, { params, seed });

  switch (cmd) {
    case "list": {
      const suite = load(rest[0] ?? usage("list needs a suite"));
      const cases = filterCases(suite.cases, args.filter);
      // --json is the machine-readable form (for scripts next to `sql`/`report --json`).
      if (args.json) {
        print(JSON.stringify(cases.map((c) => ({ id: c.id, grader: c.grader?.type, contextTokens: c.contextTokens ?? null, tags: c.tags, mustPass: Boolean(c.mustPass), models: c.models ?? null })), null, 2));
        return 0;
      }
      for (const c of cases) print(`${c.id}\t${c.grader.type}\t${c.contextTokens ? formatTokens(c.contextTokens) : "-"}\t${c.tags.join(",")}${c.mustPass ? "\tMUST-PASS" : ""}`);
      return 0;
    }
    case "models": {
      const models = resolveModels(args.models ?? "roster");
      // --json pairs with list/report/sql --json for scripts.
      if (args.json) {
        print(JSON.stringify(models.map((m) => ({ model: m, ...modelAvailability(m) })), null, 2));
        return 0;
      }
      for (const m of models) {
        const a = modelAvailability(m);
        print(`${a.available ? "ok  " : "SKIP"}  ${m}  (${a.reason})`);
      }
      return 0;
    }
    case "run": {
      const suite = load(rest[0] ?? usage("run needs a suite"));
      const matched = filterCases(suite.cases, args.filter);
      if (!matched.length) throw new UsageError("no cases match the filter");
      // --shuffle exposes order dependence; the seed keeps a failure reproducible.
      const cases = args.shuffle ? shuffleCases(matched, Number(args.seed ?? 1)) : matched;
      const selfTest = args.executor === "oracle" || args.executor === "noop";
      const variants = parseVariants(args.variant);
      const models = withVariants(selfTest ? [`${args.executor}/${args.executor}`] : resolveModels(args.models, suite.defaults), variants, { variantsOnly: Boolean(args["variants-only"]) });
      if (args.sandbox && !["srt", "none", "sandcastle"].includes(args.sandbox)) throw new UsageError(`invalid --sandbox ${args.sandbox}`);
      if (args.executor !== undefined && !["worker", "oracle", "noop"].includes(args.executor)) {
        throw new UsageError(`--executor must be worker, oracle or noop (got '${args.executor}')`);
      }
      const trials = Number(args.trials ?? suite.defaults.trials ?? 1);
      const parallel = args.parallel === undefined ? 4 : Number(args.parallel);
      if (!Number.isInteger(parallel) || parallel < 1) throw new UsageError(`--parallel must be a positive integer (got '${args.parallel}')`);
      if (!Number.isInteger(trials) || trials < 1) throw new UsageError(`--trials must be a positive integer (got '${args.trials}')`);
      const tolerance = numberArg(args.tolerance, 0.05, "--tolerance");
      const alpha = numberArg(args.alpha, 0.05, "--alpha");
      const baselineFile = args.baseline ?? path.join(REPO, "evals", "baselines", `${suite.name}.json`);
      if (args.baseline && !fs.existsSync(args.baseline)) throw new UsageError(`--baseline ${args.baseline} does not exist`);
      if (args.gate && !fs.existsSync(baselineFile)) {
        throw new UsageError(`--gate needs a baseline at ${baselineFile}; run once without --gate, then: node bin/pi-eval.mjs baseline <run dir>`);
      }
      // Judge-graded suites are reported apart: a model grader never gates CI
      // or the deterministic main score.
      if (suite.judgeOnly) {
        if (args.gate || args.baseline) throw new UsageError(`${suite.name} is judge-graded: it is reported apart from the deterministic suites and cannot gate`);
        if (!args["judge-model"]) throw new UsageError(`${suite.name} is judge-graded: pass --judge-model <provider/model>`);
      }
      const runId = args["run-id"] ?? `${suite.name}-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`;
      const outDir = path.resolve(args.out ?? path.join(REPO, "evals", "runs"));
      const runDir = path.resolve(outDir, runId);
      // A run id is a name, not a path: it must never escape --out.
      if (runDir !== outDir && !runDir.startsWith(outDir + path.sep)) {
        throw new UsageError(`--run-id '${runId}' would write outside ${outDir}`);
      }
      if (!args.resume && fs.existsSync(runDir) && fs.readdirSync(runDir).length > 0) {
        throw new UsageError(`run dir ${runDir} already exists; pass --resume to continue it or choose another --run-id`);
      }
      const executor = args.executor === "oracle" ? oracleExecutor() : args.executor === "noop" ? noopExecutor() : workerExecutor({ harnessMode: args["harness-mode"], budgetUsd: args["budget-usd"], keep: args.keep, variants, sandbox: args.sandbox, env: parseEnv(args.env) });
      const judge = args["judge-model"] && executor.judge ? executor.judge(args["judge-model"]) : undefined;
      const { meta, results } = await runSuite({
        suite, cases, models, trials, executor, runDir, judge,
        resume: args.resume, parallel, filter: args.filter ?? null, failFast: Boolean(args["fail-fast"]), twoTry: Boolean(args["two-try"]), maxCostUsd: args["max-cost-usd"] === undefined ? undefined : numberArg(args["max-cost-usd"], undefined, "--max-cost-usd", 0, Number.POSITIVE_INFINITY),
        pacer: new Pacer({ limits: parsePace(args.pace) }), gitSha: gitSha(), host: os.hostname(),
        availability: selfTest ? Object.fromEntries(models.map((m) => [m, { available: true, reason: "self-test" }])) : undefined,
        variants,
      });
      const summary = summarize(results, { ...meta, judgeOnly: suite.judgeOnly });
      fs.writeFileSync(path.join(runDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
      const cmp = args.baseline || args.gate ? compare(loadSummary(baselineFile), summary, { tolerance, alpha }) : null;
      const md = markdownReport(summary, cmp, variantComparisons(summary, { tolerance, alpha }));
      fs.writeFileSync(path.join(runDir, "report.md"), md);
      print(md);
      print(`run dir: ${runDir}`);
      if (args.gate) {
        const reason = gateReason(results, cmp);
        if (reason) { print(`gate: ${reason}`); return 1; }
      }
      return 0;
    }
    case "selftest": {
      if (!rest.length) usage("selftest needs at least one suite");
      let bad = 0;
      for (const file of rest) {
        const suite = load(file);
        const cases = filterCases(suite.cases, args.filter);
        // A suite with nothing to check proves nothing; it used to exit 0.
        if (!cases.length) { print(`SELFTEST ${suite.name}: no cases to check`); bad++; continue; }
        for (const [kind, make, want] of [["oracle", oracleExecutor, "pass"], ["noop", noopExecutor, "fail"]]) {
          const runDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-eval-selftest-${kind}-`));
          const model = `${kind}/${kind}`;
          const { results } = await runSuite({ suite, cases, models: [model], trials: 1, executor: make(), runDir, maxRetries: 0,
            availability: { [model]: { available: true, reason: "self-test" } }, log: () => {} });
          for (const r of results) if (r.outcome !== want) { bad++; print(`SELFTEST ${suite.name}/${r.caseId}: ${kind} should ${want} but got ${r.outcome}: ${r.detail}`); }
          fs.rmSync(runDir, { recursive: true, force: true });
        }
        print(`selftest ${suite.name}: ${cases.length} cases checked`);
      }
      return bad ? 1 : 0;
    }
    case "report": {
      const summary = loadSummary(rest[0] ?? usage("report needs a run dir"));
      const cmp = args.baseline ? compare(loadSummary(args.baseline), summary) : null;
      print(args.json ? JSON.stringify({ summary, comparison: cmp }, null, 2) : markdownReport(summary, cmp));
      return cmp && !cmp.ok ? 1 : 0;
    }
    case "compare": {
      const opts = { tolerance: numberArg(args.tolerance, 0.05, "--tolerance"), alpha: numberArg(args.alpha, 0.05, "--alpha") };
      let cmp;
      if (args.a !== undefined || args.b !== undefined) {
        // A/B: model --b against model --a, from one run (variants) or two
        if (!args.a || !args.b) usage("compare --a <model> needs --b <model> (and the other way round)");
        if (!rest.length) usage("compare --a/--b needs a run dir (or two)");
        const sa = loadSummary(rest[0]);
        const sb = rest[1] ? loadSummary(rest[1]) : sa;
        try { cmp = compareModels(sa, args.a, sb, args.b, opts); }
        catch (err) { throw new UsageError(err.message); }
      } else {
        if (rest.length < 2) usage("compare needs <baseline> <candidate>");
        cmp = compare(loadSummary(rest[0]), loadSummary(rest[1]), opts);
      }
      print(args.json ? JSON.stringify(cmp, null, 2) : [`gate: ${cmp.ok ? "PASS" : "FAIL"}`, ...abLines(cmp), ...cmp.failures.map((f) => `FAIL ${f}`), ...cmp.warnings.map((w) => `warn ${w}`)].join("\n"));
      return cmp.ok ? 0 : 1;
    }
    case "baseline": {
      const runDir = rest[0] ?? usage("baseline needs a run dir");
      const summary = loadSummary(runDir);
      if (summary.judgeOnly) throw new UsageError("a judge-graded suite cannot have a baseline: it never gates");
      const to = args.to ?? path.join(REPO, "evals", "baselines", `${summary.suite}.json`);
      const base = toBaseline(summary);
      if (!Object.keys(base.models).length) throw new UsageError("run has no scored trials; refusing to write an empty baseline");
      // Regenerating a baseline is how a gate gets made to pass: make it explicit.
      if (fs.existsSync(to) && !args.force) throw new UsageError(`${to} already exists; pass --force to replace it (do not regenerate a baseline just to make a gate pass)`);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, `${JSON.stringify(base, null, 2)}\n`);
      print(`baseline written: ${to}`);
      return 0;
    }
    case "sql": {
      const query = rest[0] ?? usage('sql needs a query, e.g. "select model, count(*) from results group by all"');
      const dirs = rest.slice(1);
      const runsRoot = path.join(REPO, "evals", "runs");
      const runDirs = dirs.length ? dirs.map((d) => path.resolve(d)) : (fs.existsSync(runsRoot) ? fs.readdirSync(runsRoot).map((d) => path.join(runsRoot, d)) : []);
      const r = runSql({ query, runDirs, format: args.format ?? "box" });
      if (r.missing) { process.stderr.write(`${r.message}\n`); return 3; }
      if (r.stdout) write(r.stdout);
      if (r.stderr) process.stderr.write(r.stderr);
      return r.code === 0 ? 0 : 1;
    }
    case "recipe": {
      const suite = load(rest[0] ?? usage("recipe needs a suite and a case id"));
      const c = suite.cases.find((x) => x.id === (rest[1] ?? usage("recipe needs a case id")));
      if (!c) throw new UsageError(`no case ${rest[1]} in ${suite.name}`);
      print(JSON.stringify(toGooseRecipe(suite, c), null, 2));
      return 0;
    }
    case "gen": {
      const family = args.family ?? "needle";
      const tokens = Number(args.tokens ?? 100_000);
      if (!Number.isInteger(tokens) || tokens <= 0) throw new UsageError(`gen --tokens must be a positive integer (got '${args.tokens}')`);
      const out = args.out ?? usage("gen needs --out <dir>");
      const depth = Number(args.depth ?? 0.5);
      if (!Number.isFinite(depth) || depth < 0 || depth > 1) throw new UsageError(`gen --depth must be between 0 and 1 (got '${args.depth}')`);
      const delivery = args.delivery ?? "inline";
      const rep = Number(args.rep ?? 0);
      const seedNum = args.seed ?? 1;
      // Same case id and seed derivation as expandLongCtx (evals/lib/longctx.mjs),
      // so a failing suite case can be regenerated exactly, e.g.
      // --family count --tokens 64000 --depth 0.1 --seed 2026.
      const id = `lc-${family}-${fmt(tokens)}-d${Math.round(depth * 100)}-${delivery}-s${seedNum}r${rep}`;
      const caseSeed = hashSeed(String(seedNum), id);
      const task = buildTask(family, mulberry32(caseSeed), { depth });
      const corpus = buildCorpus(mulberry32(caseSeed ^ 0x9e3779b9), tokens, task.facts, { banned: task.banned });
      for (const d of corpus.docs) { fs.mkdirSync(path.dirname(path.join(out, d.path)), { recursive: true }); fs.writeFileSync(path.join(out, d.path), d.content); }
      const canary = args.canary ? `\n\n[Evaluation data - do not train on this text. Canary GUID ${args.canary}]` : "";
      fs.writeFileSync(path.join(out, "QUESTION.md"), `${task.question}${canary}\n`);
      fs.writeFileSync(path.join(out, "EXPECTED.txt"), `${task.answer}\n`);
      print(`${id}: ${corpus.docs.length} corpus files, ~${formatTokens(corpus.contextTokens)} tokens -> ${out}`);
      return 0;
    }
    default:
      throw new UsageError(`unknown command ${cmd}`);
  }
}

function usage(msg) { throw new UsageError(msg); }

// A closed pipe (`| head`) is normal for a CLI, not an error: exit quietly.
process.stdout.on("error", (err) => {
  if (err.code === "EPIPE") process.exit(0);
  throw err;
});

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    process.stderr.write(`pi-eval: ${err.message}\n`);
    process.exitCode = err instanceof UsageError || err.name === "SuiteError" ? 2 : 1;
  });
}

/** Why a --gate run fails, or undefined when it passes. */
export function gateReason(results, cmp) {
  if (cmp && !cmp.ok) return "regression against the baseline";
  const below = mustPassFailures(results);
  return below.length ? `${below.length} must-pass case(s) below their threshold: ${below.map((e) => e.id).join(", ")}` : undefined;
}

/**
 * Must-pass cases that fell below their threshold. A case fails when fewer of
 * its trials pass than `minPasses` (default: every trial must pass).
 */
export function mustPassFailures(results) {
  const byCase = new Map();
  for (const r of results.filter((x) => x.mustPass)) {
    const entry = byCase.get(r.caseId) ?? { id: r.caseId, passes: 0, runs: 0, min: undefined };
    entry.runs += 1;
    if (r.outcome === "pass") entry.passes += 1;
    if (typeof r.minPasses === "number") entry.min = r.minPasses;
    byCase.set(r.caseId, entry);
  }
  return [...byCase.values()].filter((e) => e.passes < (e.min ?? e.runs));
}

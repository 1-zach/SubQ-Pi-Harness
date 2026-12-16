// runner.mjs: run cases x models x trials, pace each provider, retry infra
// errors, grade, and append every trial to <runDir>/results.jsonl as it lands
// (so a run killed halfway keeps its results and --resume picks up the rest).

import fs from "node:fs";
import path from "node:path";
import { grade } from "./graders.mjs";
import { modelAvailability, splitModel, splitVariant } from "./models.mjs";

// JSON keeps the parts apart: a caseId or model containing the old "::" separator
// made two different trials share one key (resume and aggregation read it).
export const trialKey = (caseId, model, trial) => JSON.stringify([caseId, model, trial]);

/**
 * Per-provider pacing: at most `concurrency` trials in flight, at least
 * `minIntervalMs` between starts, and an optional tokens-per-minute budget so a
 * 2M-token sweep does not blow through the same SubQ quota the fleet is using.
 */
export class Pacer {
  constructor({ now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), limits = {} } = {}) {
    this.now = now;
    this.sleep = sleep;
    this.limits = limits; // provider -> { concurrency, minIntervalMs, tpm }
    this.state = new Map();
  }
  limitFor(provider) {
    return { concurrency: 1, minIntervalMs: 0, tpm: 0, ...this.limits["*"], ...this.limits[provider] };
  }
  st(provider) {
    if (!this.state.has(provider)) this.state.set(provider, { inFlight: 0, lastStart: -Infinity, window: [], waiters: [] });
    return this.state.get(provider);
  }
  async acquire(provider, estTokens = 0) {
    const lim = this.limitFor(provider);
    const s = this.st(provider);
    for (;;) {
      const t = this.now();
      s.window = s.window.filter((w) => t - w.at < 60_000);
      const used = s.window.reduce((a, w) => a + w.tokens, 0);
      let wait = 0;
      if (s.inFlight >= lim.concurrency) wait = Math.max(wait, 250);
      if (t - s.lastStart < lim.minIntervalMs) wait = Math.max(wait, lim.minIntervalMs - (t - s.lastStart));
      // a single request bigger than the budget still runs, alone, once the window is empty
      if (lim.tpm && used > 0 && used + estTokens > lim.tpm) wait = Math.max(wait, 60_000 - (t - s.window[0].at) + 1);
      if (!wait) break;
      await this.sleep(wait);
    }
    s.inFlight++;
    s.lastStart = this.now();
    s.window.push({ at: s.lastStart, tokens: estTokens });
  }
  release(provider) {
    this.st(provider).inFlight--;
  }
}

export function readResults(runDir) {
  const file = path.join(runDir, "results.jsonl");
  if (!fs.existsSync(file)) return [];
  const rows = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
  // a resumed run appends a retry after an errored row: the last row per trial wins
  const last = new Map();
  for (const r of rows) last.set(trialKey(r.caseId, r.model, r.trial), r);
  return [...last.values()];
}

/**
 * @param {object} o
 * @param {object} o.suite        normalized suite (suite.mjs)
 * @param {object[]} o.cases      cases to run (already filtered)
 * @param {string[]} o.models
 * @param {number} o.trials
 * @param {object} o.executor     oracle or worker executor
 * @param {string} o.runDir
 * @param {Pacer} [o.pacer]
 * @param {number} [o.maxRetries]     infra-error retries per trial (default 3)
 * @param {number} [o.retryBaseMs]    backoff base (default 30s; 429s need real waiting)
 * @param {boolean} [o.resume]
 * @param {(msg:string)=>void} [o.log]
 * @param {Function} [o.judge]
 * @param {object} [o.availability]   injectable for tests
 * @param {object} [o.variants]       A/B variants, name -> extra Pi args (recorded in meta.json)
 */
export async function runSuite(o) {
  const log = o.log ?? ((m) => process.stderr.write(`[pi-eval] ${m}\n`));
  const pacer = o.pacer ?? new Pacer();
  const sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  /** Sum two usage objects field by field (a retried trial has two model calls). */
  const sumUsage = (a, b) => {
    const out = { ...a, ...b };
    for (const key of ["input", "output", "cacheRead", "cacheWrite", "costUsd"]) out[key] = Number(a?.[key] ?? 0) + Number(b?.[key] ?? 0);
    return out;
  };
  const maxRetries = o.maxRetries ?? 3;
  const retryBaseMs = o.retryBaseMs ?? 30_000;
  fs.mkdirSync(o.runDir, { recursive: true });
  const resultsFile = path.join(o.runDir, "results.jsonl");
  const priorResults = o.resume ? readResults(o.runDir) : [];
  const done = new Set(priorResults.filter((r) => r.outcome !== "error").map((r) => trialKey(r.caseId, r.model, r.trial)));
  if (!o.resume) fs.writeFileSync(resultsFile, "");
  const meta = {
    suite: o.suite.name, runId: path.basename(o.runDir), startedAt: new Date().toISOString(),
    models: o.models, trials: o.trials, executor: o.executor.name, cases: o.cases.length,
    filter: o.filter ?? null, gitSha: o.gitSha ?? null, host: o.host ?? null,
    ...(o.variants && Object.keys(o.variants).length ? { variants: o.variants } : {}),
  };
  fs.writeFileSync(path.join(o.runDir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);

  const availability = Object.fromEntries(o.models.map((m) => [m, o.availability?.[m] ?? modelAvailability(m)]));
  for (const [m, a] of Object.entries(availability)) if (!a.available) log(`skip ${m}: ${a.reason}`);

  const jobs = [];
  for (const caseDef of o.cases)
    for (const model of caseDef.models?.length ? o.models.filter((m) => caseDef.models.includes(m) || caseDef.models.includes(splitVariant(m).model)) : o.models)
      for (let trial = 0; trial < o.trials; trial++)
        if (!done.has(trialKey(caseDef.id, model, trial))) jobs.push({ caseDef, model, trial });
  log(`${jobs.length} trials to run (${done.size} already done) -> ${o.runDir}`);

  const append = (rec) => fs.appendFileSync(resultsFile, `${JSON.stringify(rec)}\n`);
  let stopEarly = false;
  // A resumed run counts what earlier invocations already spent against the cap.
  let spentUsd = priorResults.reduce((n, r) => n + Number(r.usage?.costUsd ?? 0), 0);
  const results = [];
  let finished = 0;

  async function runOne({ caseDef, model, trial }) {
    const base = { caseId: caseDef.id, model, trial, tags: caseDef.tags, mustPass: caseDef.mustPass, ...(caseDef.minPasses !== undefined ? { minPasses: caseDef.minPasses } : {}), ...(caseDef.reduce !== undefined ? { reduce: caseDef.reduce } : {}), contextTokens: caseDef.contextTokens ?? null };
    const av = availability[model];
    if (!av.available) {
      const rec = { ...base, outcome: "skipped", detail: av.reason, at: new Date().toISOString() };
      append(rec); results.push(rec);
      return;
    }
    const provider = splitModel(model).provider ?? "*";
    let attempt = 0;
    let modelTry = 0;
    let firstFailure;
    let retryUsage;
    let retryDurationMs = 0;
    let activeCase = caseDef;
    for (;;) {
      await pacer.acquire(provider, caseDef.contextTokens ?? 0);
      let r;
      try {
        r = await o.executor.execute({ caseDef: activeCase, model, trial, runId: meta.runId, timeoutMin: caseDef.timeoutMin ?? o.suite.defaults.timeoutMin, thinking: caseDef.thinking ?? o.suite.defaults.thinking });
      } catch (err) {
        r = { status: "error", error: err.message, answer: "", usage: {} };
      } finally {
        pacer.release(provider);
      }
      if (r.status === "error" && attempt < maxRetries) {
        const wait = retryBaseMs * 2 ** attempt;
        attempt++;
        log(`infra error on ${caseDef.id} / ${model} (retry ${attempt}/${maxRetries} in ${Math.round(wait / 1000)}s): ${String(r.error).slice(0, 160)}`);
        await sleep(wait);
        continue;
      }
      let g = { pass: false, score: 0, detail: r.error ?? "" };
      let outcome = "error";
      if (r.status !== "error") {
        try {
          g = await grade(caseDef.grader, { answer: r.answer, workdir: r.workdir, filesChanged: r.filesChanged, trajectory: r.trajectory ?? [], judge: o.judge, prompt: activeCase.prompt ?? null });
        } catch (err) {
          g = { pass: false, score: 0, detail: `grader error: ${err.message}` };
        }
        outcome = g.pass ? "pass" : "fail";
      }
      // Two-try metric: retry a failed trial once, giving it the failure as
      // feedback, and record both outcomes on the single result.
      if (o.twoTry && outcome === "fail" && modelTry === 0) {
        // The first attempt was paid for: keep it, or the cap is overshot.
        retryUsage = r.usage ?? {};
        retryDurationMs = r.durationMs ?? 0;
        firstFailure = String(g.detail ?? "").slice(0, 2000);
        modelTry = 1;
        attempt = 0;
        activeCase = {
          ...caseDef,
          build: () => {
            const b = caseDef.build();
            return { ...b, prompt: `${b.prompt}\n\nYour previous attempt failed:\n${firstFailure}\nFix the cause; do not repeat it.` };
          },
        };
        continue;
      }
      // A case may cap what a pass is allowed to cost or take (promptfoo-style
      // cost/latency assertions): exceeding a cap turns the pass into a fail.
      let detail = g.detail;
      const costUsd = Number(r.usage?.costUsd ?? 0);
      if (outcome === "pass" && caseDef.maxCostUsd !== undefined && costUsd > caseDef.maxCostUsd) {
        outcome = "fail";
        detail = `cost $${costUsd.toFixed(4)} > max $${caseDef.maxCostUsd}: ${detail}`;
      }
      if (outcome === "pass" && caseDef.maxDurationMs !== undefined && (r.durationMs ?? 0) > caseDef.maxDurationMs) {
        outcome = "fail";
        detail = `took ${r.durationMs}ms > max ${caseDef.maxDurationMs}ms: ${detail}`;
      }
      const rec = {
        ...base,
        contextTokens: r.contextTokens ?? base.contextTokens,
        outcome, score: g.score, detail,
        answerTail: String(r.answer ?? "").slice(-400),
        usage: sumUsage(retryUsage, r.usage), durationMs: (r.durationMs ?? 0) + retryDurationMs, attempts: attempt + 1 + (retryUsage ? 1 : 0),
        receiptStatus: r.receiptStatus ?? null, error: r.error ?? null,
        turns: r.turns ?? null, toolCalls: r.toolCalls ?? null, trajectory: r.trajectory ?? [],
        routed: (r.routerDecisions ?? []).map((d) => d.chosen ?? d.model ?? d.key).filter(Boolean).slice(0, 8),
        ...(firstFailure !== undefined ? { twoTry: { firstOutcome: "fail", secondOutcome: outcome } } : {}),
        at: new Date().toISOString(),
      };
      append(rec);
      results.push(rec);
      try { o.executor.cleanup?.(r); } catch {}
      finished++;
      log(`${finished}/${jobs.length} ${outcome.toUpperCase()} ${caseDef.id} / ${model}${trial ? ` #${trial}` : ""}: ${String(g.detail).slice(0, 120)}`);
      spentUsd += Number(rec.usage?.costUsd ?? 0);
      if (o.maxCostUsd !== undefined && spentUsd >= o.maxCostUsd) {
        stopEarly = true;
        log(`cost cap: $${spentUsd.toFixed(4)} reached the $${o.maxCostUsd} limit, not starting new trials`);
      }
      if (o.failFast && caseDef.mustPass && outcome === "fail") {
        stopEarly = true;
        log("fail-fast: a must-pass case failed, not starting new trials");
      }
      return;
    }
  }

  // providers pace themselves; overall parallelism is the sum of their limits
  const parallel = Math.max(1, o.parallel ?? 4);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(parallel, jobs.length) }, async () => {
    while (next < jobs.length && !stopEarly) await runOne(jobs[next++]);
  }));
  meta.finishedAt = new Date().toISOString();
  // An early stop must be visible in the report, not only in the console log.
  meta.stoppedEarly = stopEarly;
  if (o.maxCostUsd !== undefined) meta.maxCostUsd = o.maxCostUsd;
  fs.writeFileSync(path.join(o.runDir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
  return { meta, results: o.resume ? readResults(o.runDir) : results };
}

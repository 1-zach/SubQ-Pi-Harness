// report.mjs: summaries, committed baselines, the regression gate, and markdown.
//
// The eval-driven loop: write or extend a suite -> run it on main -> `baseline`
// commits evals/baselines/<suite>.json -> change the harness -> run again ->
// `compare --gate` fails the change if it made things measurably worse.

import { aggregate, contextCurve, formatTokens, pairedBootstrap, signTest } from "./stats.mjs";

export function summarize(results, meta = {}, { k = [1, 3], threshold = 0.8 } = {}) {
  return {
    suite: meta.suite ?? null,
    // Judge-graded suites are reported apart; the flag keeps that visible in
    // the saved summary and the markdown report.
    judgeOnly: meta.judgeOnly ?? false,
    runId: meta.runId ?? null,
    stoppedEarly: meta.stoppedEarly ?? false,
    maxCostUsd: meta.maxCostUsd ?? null,
    gitSha: meta.gitSha ?? null,
    createdAt: new Date().toISOString(),
    models: aggregate(results, { k }),
    contextCurves: contextCurve(results, { threshold }),
    familyCurves: familyCurve(results),
    depthCurves: depthCurve(results),
    deliveryCurves: deliveryCurve(results),
  };
}

/**
 * Pass rate per model x needle depth x context size, from `depth-<n>` and
 * `ctx-<size>` tags. The NIAH lesson: retrieval degrades with depth as well as
 * length, so one curve per length hides which half of the haystack is weak.
 */
export function depthCurve(results) {
  const groups = {};
  for (const r of results) {
    const tags = r.tags ?? [];
    const size = tags.find((t) => t.startsWith("ctx-"))?.slice(4);
    const depth = tags.find((t) => t.startsWith("depth-"))?.slice(6);
    if (!size || !depth || (r.outcome !== "pass" && r.outcome !== "fail")) continue;
    const model = String(r.model ?? "?");
    const cell = (((groups[model] ??= {})[depth] ??= {})[size] ??= { scored: 0, passed: 0 });
    cell.scored += 1;
    if (r.outcome === "pass") cell.passed += 1;
    cell.passRate = cell.passed / cell.scored;
  }
  return groups;
}

/**
 * Pass rate per model x delivery mode x context size (inline / repo / command).
 * The delivery mode is what decided most long-context failures, so it belongs
 * in the report next to family and depth.
 */
export function deliveryCurve(results) {
  const groups = {};
  for (const r of results) {
    const tags = r.tags ?? [];
    const size = tags.find((t) => t.startsWith("ctx-"))?.slice(4);
    const delivery = tags.find((t) => t === "inline" || t === "repo" || t === "command");
    if (!size || !delivery || (r.outcome !== "pass" && r.outcome !== "fail")) continue;
    const model = String(r.model ?? "?");
    const cell = (((groups[model] ??= {})[delivery] ??= {})[size] ??= { scored: 0, passed: 0 });
    cell.scored += 1;
    if (r.outcome === "pass") cell.passed += 1;
    cell.passRate = cell.passed / cell.scored;
  }
  return groups;
}

/** Nominal size of a `ctx-<n>K|M` tag, for ordering only. */
export function sizeRank(label) {
  const m = /^([\d.]+)([KM])?$/.exec(String(label));
  if (!m) return Number.POSITIVE_INFINITY;
  return Number(m[1]) * (m[2] === "M" ? 1_000_000 : m[2] === "K" ? 1_000 : 1);
}

/**
 * Pass rate per model x task family x context size, from the tags every
 * long-context result already carries (`longctx`, family, delivery, `ctx-<size>`).
 * RULER-style: an aggregate hides that one family fails everywhere while
 * another only collapses at the top size. Results without a ctx tag are ignored.
 */
export function familyCurve(results) {
  const groups = {};
  for (const r of results) {
    const tags = r.tags ?? [];
    const sizeTag = tags.find((t) => t.startsWith("ctx-"));
    if (!sizeTag) continue;
    if (r.outcome !== "pass" && r.outcome !== "fail") continue;
    const family = tags.find((t) => t !== "longctx" && t !== "inline" && t !== "repo" && !t.startsWith("ctx-")) ?? "other";
    const model = String(r.model ?? "?");
    const size = sizeTag.slice(4);
    const cell = (((groups[model] ??= {})[family] ??= {})[size] ??= { scored: 0, passed: 0 });
    cell.scored += 1;
    if (r.outcome === "pass") cell.passed += 1;
    cell.passRate = cell.passed / cell.scored;
  }
  return groups;
}

/** A baseline keeps only what the gate needs; small enough to commit. */
export function toBaseline(summary) {
  const models = {};
  for (const [m, s] of Object.entries(summary.models)) {
    if (!s.scored) continue;
    models[m] = {
      passRate: s.passRate, scored: s.scored, passed: s.passed, flaky: s.flaky || undefined, costUsd: s.costUsd, costPerPass: s.costPerPass,
      cases: Object.fromEntries(Object.entries(s.cases).filter(([, c]) => c.n).map(([id, c]) => [id, { n: c.n, passRate: c.passRate, mustPass: c.mustPass || undefined }])),
      effectiveContextTokens: summary.contextCurves?.[m]?.effectiveContextTokens ?? undefined,
    };
  }
  return { suite: summary.suite, runId: summary.runId, gitSha: summary.gitSha, createdAt: summary.createdAt, models };
}

/**
 * Compare a candidate summary against a baseline (either may be a full summary
 * or a baseline file). Fails on:
 *   - a mustPass case that passed in the baseline and does not now
 *   - an overall pass-rate drop above `tolerance` that the paired sign test says
 *     is not noise (p < alpha)
 *   - a lower effective context length (the long-context number this harness exists for)
 * Warns on: unsignificant drops, cost-per-pass growth above `costTolerance`,
 * models or cases present in only one side.
 */
export function compare(baseline, candidate, { tolerance = 0.05, alpha = 0.05, costTolerance = 0.25 } = {}) {
  const failures = [], warnings = [], rows = [];
  const bm = baseline.models ?? {}, cm = candidate.models ?? {};
  // An empty candidate must never read as "no regressions".
  if (!Object.values(cm).some((c) => Number(c?.scored) > 0)) failures.push("candidate has no scored trials");
  // A capped or fail-fast run covers only part of the suite: never read it as a comparison.
  if (candidate.stoppedEarly) {
    warnings.push(`the run stopped early${candidate.maxCostUsd != null ? ` at the $${candidate.maxCostUsd} cost cap` : " (fail-fast)"} - the comparison covers only the trials that ran`);
  }
  for (const model of Object.keys(bm)) {
    const ns = Object.values(bm[model]?.cases ?? {}).map((c) => c.n ?? 0);
    if (ns.length && Math.min(...ns) < 3) {
      warnings.push(`${model}: fewer than 3 trials per case, so the sign test cannot reach significance - rerun with --trials 3`);
    }
    if (cm[model]?.scored || cm[model]?.cases) continue;
    const must = Object.values(bm[model]?.cases ?? {}).filter((c) => c.mustPass).length;
    if (must) failures.push(`${model}: ${must} must-pass case(s) missing from the candidate`);
    else warnings.push(`${model}: in the baseline but not scored in this run`);
  }
  for (const [model, c] of Object.entries(cm)) {
    const b = bm[model];
    if (!b) { if (c.scored) warnings.push(`${model}: no baseline yet`); continue; }
    let worse = 0, better = 0;
    const diffs = [];
    const costDiffs = [];
    const flips = [];
    for (const [id, bc] of Object.entries(b.cases ?? {})) {
      const cc = c.cases?.[id];
      if (!cc && bc.mustPass) { failures.push(`${model}: must-pass case ${id} missing from the candidate`); continue; }
      if (!cc || !cc.n || bc.passRate == null || cc.passRate == null) continue;
      diffs.push(cc.passRate - bc.passRate);
      if (Number.isFinite(bc.costUsd) && Number.isFinite(cc.costUsd)) costDiffs.push(cc.costUsd - bc.costUsd);
      if (cc.passRate < bc.passRate) { worse++; flips.push(`-${id}`); }
      else if (cc.passRate > bc.passRate) { better++; flips.push(`+${id}`); }
      if ((bc.mustPass || cc.mustPass) && bc.passRate === 1 && cc.passRate < 1) failures.push(`${model}: must-pass case ${id} regressed (${bc.passRate} -> ${cc.passRate})`);
    }
    const p = signTest(worse, better);
    // The sign test only counts directions; the paired bootstrap keeps the size
    // of each per-case difference and puts an interval on it (Miller 2024).
    const paired = pairedBootstrap(diffs);
    const pairedCost = pairedBootstrap(costDiffs);
    const delta = (c.passRate ?? 0) - (b.passRate ?? 0);
    const pairedNote = paired ? `, paired Δ ${pts(paired.meanDelta)} pts [${pts(paired.ci95.low)}, ${pts(paired.ci95.high)}] bootstrap p=${paired.p.toFixed(3)} over ${paired.n} cases` : "";
    if (delta < -tolerance && worse > better) {
      if (p < alpha) failures.push(`${model}: pass rate ${pct(b.passRate)} -> ${pct(c.passRate)} (${worse} worse / ${better} better, sign test p=${p.toFixed(3)}${pairedNote})`);
      else warnings.push(`${model}: pass rate ${pct(b.passRate)} -> ${pct(c.passRate)}, not significant (sign test p=${p.toFixed(3)}${pairedNote}); add trials or cases`);
    }
    const bEff = b.effectiveContextTokens ?? baseline.contextCurves?.[model]?.effectiveContextTokens;
    const cEff = c.effectiveContextTokens ?? candidate.contextCurves?.[model]?.effectiveContextTokens;
    if (bEff && cEff != null && cEff < bEff) failures.push(`${model}: effective context fell ${formatTokens(bEff)} -> ${formatTokens(cEff)}`);
    if (b.costPerPass && c.costPerPass && c.costPerPass > b.costPerPass * (1 + costTolerance)) warnings.push(`${model}: cost per pass $${b.costPerPass.toFixed(4)} -> $${c.costPerPass.toFixed(4)}`);
    if ((c.flaky ?? 0) > (b.flaky ?? 0)) warnings.push(`${model}: flaky trials ${b.flaky ?? 0} -> ${c.flaky} - a retry is masking a failure`);
    rows.push({ model, base: b.passRate, cand: c.passRate, delta, worse, better, p, paired, pairedCost, flips, baseEff: bEff ?? null, candEff: cEff ?? null });
  }
  return { ok: failures.length === 0, failures, warnings, rows };
}

/**
 * One model of a summary or baseline, renamed to `as`, so two models (e.g. a control and
 * its A/B variant from the same run) can go through compare() as baseline and candidate.
 */
export function selectModel(summary, model, as = model) {
  const m = summary.models?.[model];
  if (!m) throw new Error(`model "${model}" is not in ${summary.runId ?? summary.suite ?? "this summary"} (has: ${Object.keys(summary.models ?? {}).join(", ") || "none"})`);
  const curve = summary.contextCurves?.[model];
  return { ...summary, models: { [as]: m }, contextCurves: curve ? { [as]: curve } : {} };
}

/** Compare model `b` against model `a` (both keys may be variants), from one summary or two. */
export function compareModels(summaryA, a, summaryB, b, opts) {
  const label = `${b} vs ${a}`;
  const cmp = compare(selectModel(summaryA, a, label), selectModel(summaryB, b, label), opts);
  const ma = summaryA.models[a], mb = summaryB.models[b];
  cmp.ab = {
    a: { model: a, passRate: ma.passRate ?? null, scored: ma.scored ?? null, costUsd: ma.costUsd ?? null, costPerPass: ma.costPerPass ?? null },
    b: { model: b, passRate: mb.passRate ?? null, scored: mb.scored ?? null, costUsd: mb.costUsd ?? null, costPerPass: mb.costPerPass ?? null },
  };
  return cmp;
}

/** Every "<model>+<variant>" in a summary compared against its control "<model>", when present. */
export function variantComparisons(summary, opts) {
  const out = [];
  for (const key of Object.keys(summary.models ?? {})) {
    const i = key.indexOf("+");
    if (i < 0) continue;
    const control = key.slice(0, i);
    if (summary.models[control]?.scored && summary.models[key]?.scored) out.push(compareModels(summary, control, summary, key, opts));
  }
  return out;
}

/** Plain-text lines for an A/B comparison (pi-eval compare --a/--b, run --variant). */
export function abLines(cmp) {
  const lines = [];
  if (cmp.ab) {
    const side = (s) => `${s.model}: ${pct(s.passRate)} of ${s.scored ?? 0} scored, ${usd(s.costUsd)}${s.costPerPass != null ? ` (${usd(s.costPerPass)}/pass)` : ""}`;
    lines.push(`A ${side(cmp.ab.a)}`, `B ${side(cmp.ab.b)}`);
  }
  for (const r of cmp.rows) {
    const paired = r.paired ? `, paired Δ ${pts(r.paired.meanDelta)} pts [${pts(r.paired.ci95.low)}, ${pts(r.paired.ci95.high)}] bootstrap p=${r.paired.p.toFixed(3)}` : "";
    const cost = r.pairedCost ? `, paired cost Δ ${signedUsd(r.pairedCost.meanDelta)} [${signedUsd(r.pairedCost.ci95.low)}, ${signedUsd(r.pairedCost.ci95.high)}] bootstrap p=${r.pairedCost.p.toFixed(3)}` : "";
    lines.push(`${r.model}: ${pct(r.base)} -> ${pct(r.cand)} (${(r.delta * 100).toFixed(1)} pts, ${r.worse} worse / ${r.better} better, sign test p=${r.p.toFixed(3)}${paired}${cost})${r.flips.length ? ` flips: ${r.flips.slice(0, 12).join(" ")}` : ""}`);
  }
  return lines;
}

const pct = (x) => (x == null ? "-" : `${(x * 100).toFixed(1)}%`);
const pts = (x) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}`;
const signedUsd = (x) => `${x >= 0 ? "+" : "-"}$${Math.abs(x).toFixed(4)}`;
const usd = (x) => (x ? `$${x.toFixed(x < 1 ? 4 : 2)}` : "$0");

export function markdownReport(summary, comparison, variants = []) {
  const out = [];
  out.push(`# Eval report: ${summary.suite ?? "?"}`, "");
  const when = summary.createdAt ? `, ${summary.createdAt}` : "";
  out.push(`Run \`${summary.runId ?? "?"}\`${summary.gitSha ? ` at \`${summary.gitSha}\`` : ""}${when}.`, "");
  if (summary.judgeOnly) out.push("**Judge-graded suite**: the scores come from a model grader and are reported apart from the deterministic pass/fail suites - CI and the main score never read them.", "");
  // A capped or fail-fast run is not a full run: say so above the numbers.
  if (summary.stoppedEarly) {
    out.push(`**Stopped early**${summary.maxCostUsd != null ? ` at the $${summary.maxCostUsd} cost cap` : " (fail-fast)"} - the numbers below cover only the trials that ran.`, "");
  }
  out.push("| Model | Pass rate | 95% CI | pass@3 | pass^3 | Scored | Errors | Skipped | Flaky | Cost | Cost/pass | Cache hit | Effective ctx |", "|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const [m, s] of Object.entries(summary.models)) {
    const eff = summary.contextCurves?.[m]?.effectiveContextTokens;
    out.push(`| ${m} | ${pct(s.passRate)} | ${s.scored && s.ci95 ? `${pct(s.ci95.low)}–${pct(s.ci95.high)}` : "-"} | ${pct(s.passAtK?.[3])} | ${pct(s.passHatK?.[3])} | ${s.scored} | ${s.errors} | ${s.skipped} | ${s.flaky ?? 0} | ${usd(s.costUsd)} | ${s.costPerPass != null ? usd(s.costPerPass) : "-"} | ${s.cache?.hitRate != null ? pct(s.cache.hitRate) : "-"} | ${eff != null ? formatTokens(eff) : "-"} |`);
  }
  const curves = Object.entries(summary.contextCurves ?? {});
  if (curves.length) {
    out.push("", "## Accuracy by context size", "");
    const sizes = [...new Set(curves.flatMap(([, c]) => c.points.map((p) => p.tokens)))].sort((a, b) => a - b);
    out.push(`| Model | ${sizes.map(formatTokens).join(" | ")} |`, `|---|${sizes.map(() => "---").join("|")}|`);
    for (const [m, c] of curves) {
      const by = Object.fromEntries(c.points.map((p) => [p.tokens, p]));
      out.push(`| ${m} | ${sizes.map((s) => (by[s] ? `${pct(by[s].accuracy)} (${by[s].passed}/${by[s].n})` : "-")).join(" | ")} |`);
    }
  }
  const families = Object.entries(summary.familyCurves ?? {});
  if (families.length) {
    out.push("", "## Accuracy by family and context size", "");
    const sizes = [...new Set(families.flatMap(([, fams]) => Object.values(fams).flatMap((cells) => Object.keys(cells))))].sort((a, b) => sizeRank(a) - sizeRank(b));
    out.push(`| Model | Family | ${sizes.join(" | ")} |`, `|---|---|${sizes.map(() => "---").join("|")}|`);
    for (const [model, fams] of families) {
      for (const [family, cells] of Object.entries(fams)) {
        out.push(`| ${model} | ${family} | ${sizes.map((size) => (cells[size] ? `${pct(cells[size].passRate)} (${cells[size].passed}/${cells[size].scored})` : "-")).join(" | ")} |`);
      }
    }
  }
  const depths = Object.entries(summary.depthCurves ?? {});
  if (depths.length) {
    out.push("", "## Accuracy by needle depth and context size", "");
    const sizes = [...new Set(depths.flatMap(([, rows]) => Object.values(rows).flatMap((cells) => Object.keys(cells))))].sort((a, b) => sizeRank(a) - sizeRank(b));
    out.push(`| Model | Depth | ${sizes.join(" | ")} |`, `|---|---|${sizes.map(() => "---").join("|")}|`);
    for (const [model, rows] of depths) {
      for (const depth of Object.keys(rows).sort((a, b) => Number(a) - Number(b))) {
        out.push(`| ${model} | ${depth}% | ${sizes.map((size) => (rows[depth][size] ? `${pct(rows[depth][size].passRate)} (${rows[depth][size].passed}/${rows[depth][size].scored})` : "-")).join(" | ")} |`);
      }
    }
  }
  const deliveries = Object.entries(summary.deliveryCurves ?? {});
  if (deliveries.length) {
    out.push("", "## Accuracy by delivery and context size", "");
    const sizes = [...new Set(deliveries.flatMap(([, rows]) => Object.values(rows).flatMap((cells) => Object.keys(cells))))].sort((a, b) => sizeRank(a) - sizeRank(b));
    out.push(`| Model | Delivery | ${sizes.join(" | ")} |`, `|---|---|${sizes.map(() => "---").join("|")}|`);
    for (const [model, rows] of deliveries) {
      for (const delivery of ["inline", "repo", "command"]) {
        if (!rows[delivery]) continue;
        out.push(`| ${model} | ${delivery} | ${sizes.map((size) => (rows[delivery][size] ? `${pct(rows[delivery][size].passRate)} (${rows[delivery][size].passed}/${rows[delivery][size].scored})` : "-")).join(" | ")} |`);
      }
    }
  }
  const failing = [];
  for (const [m, s] of Object.entries(summary.models)) for (const [id, c] of Object.entries(s.cases)) if (c.n && c.passRate < 1) failing.push(`- ${m} · \`${id}\` ${c.passed}/${c.n}${c.mustPass ? " **must-pass**" : ""}`);
  if (failing.length) out.push("", `## Failing cases (${failing.length})`, "", ...failing.slice(0, 200));
  if (variants.length) {
    out.push("", "## A/B variants vs control", "", "| Variant | Control | Variant | Δ | Worse | Better | p | Cost/pass A → B | Verdict |", "|---|---|---|---|---|---|---|---|---|");
    for (const v of variants) {
      const r = v.rows[0];
      if (!r) continue;
      const cpp = (s) => (s.costPerPass != null ? usd(s.costPerPass) : "-");
      out.push(`| ${v.ab.b.model} | ${pct(r.base)} | ${pct(r.cand)} | ${(r.delta * 100).toFixed(1)} pts${r.paired ? ` [${pts(r.paired.ci95.low)}, ${pts(r.paired.ci95.high)}]` : ""} | ${r.worse} | ${r.better} | ${r.p.toFixed(3)} | ${cpp(v.ab.a)} → ${cpp(v.ab.b)} | ${v.ok ? "no regression" : `REGRESSION: ${v.failures.join("; ")}`} |`);
    }
  }
  if (comparison) {
    out.push("", `## Gate vs baseline: ${comparison.ok ? "PASS" : "FAIL"}`, "");
    for (const f of comparison.failures) out.push(`- ❌ ${f}`);
    for (const w of comparison.warnings) out.push(`- ⚠️ ${w}`);
    if (comparison.rows.length) {
      out.push("", "| Model | Baseline | Now | Δ | Worse | Better | p |", "|---|---|---|---|---|---|---|");
      for (const r of comparison.rows) out.push(`| ${r.model} | ${pct(r.base)} | ${pct(r.cand)} | ${(r.delta * 100).toFixed(1)} pts | ${r.worse} | ${r.better} | ${r.p.toFixed(3)} |`);
    }
  }
  return `${out.join("\n")}\n`;
}

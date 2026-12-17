// stats.mjs: the numbers an eval-driven loop needs, with no dependencies.
//
//   passAtK      unbiased pass@k estimator (Chen et al. 2021): 1 - C(n-c,k)/C(n,k)
//   wilson       Wilson score interval for a pass rate (honest at small n)
//   signTest     exact two-sided binomial sign test over paired case flips
//   pairedBootstrap  seeded percentile CI and p for the mean paired difference
//   aggregate    per-case and overall pass rates, cost and token totals
//   contextCurve accuracy per context-size bucket and the effective context length

/** Clamp a (trials, successes) pair so a probability formula never sees c > n or negatives. */
function clampCounts(n, c) {
  const total = Math.floor(Number(n));
  if (!Number.isFinite(total) || total <= 0) return null;
  const hits = Math.max(0, Math.min(total, Math.floor(Number(c) || 0)));
  return { n: total, c: hits };
}

export function passAtK(n, c, k) {
  if (!Number.isInteger(n) || !Number.isInteger(c) || !Number.isInteger(k)) throw new TypeError("passAtK needs integers");
  const counts = clampCounts(n, c);
  if (!counts || k <= 0) return 0;
  ({ n, c } = counts);
  if (k > n) k = n;
  if (n - c < k) return 1;
  // product form avoids huge binomials: C(n-c,k)/C(n,k) = prod_{i=n-c+1..n} (1 - k/i)
  let ratio = 1;
  for (let i = n - c + 1; i <= n; i++) ratio *= 1 - k / i;
  return 1 - ratio;
}

/** pass^k (tau-bench): probability that k independent tries ALL succeed = C(c,k)/C(n,k). Reliability, not luck. */
export function passHatK(n, c, k) {
  const counts = clampCounts(n, c);
  if (!counts || k <= 0) return 0;
  ({ n, c } = counts);
  if (k > n) k = n;
  if (c < k) return 0;
  let p = 1;
  for (let i = 0; i < k; i++) p *= (c - i) / (n - i);
  return p;
}

export function wilson(successes, total, z = 1.96) {
  const counts = clampCounts(total, successes);
  if (!counts) return { low: 0, high: 1, center: 0 };
  total = counts.n;
  successes = counts.c;
  const p = successes / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denom;
  return { low: Math.max(0, center - half), high: Math.min(1, center + half), center };
}

function logChoose(n, k) {
  let s = 0;
  for (let i = 1; i <= k; i++) s += Math.log(n - k + i) - Math.log(i);
  return s;
}

/** Exact two-sided sign test: `worse` cases flipped pass->fail, `better` fail->pass. */
export function signTest(worse, better) {
  const w = Number(worse);
  const b = Number(better);
  if (!Number.isFinite(w) || !Number.isFinite(b) || w < 0 || b < 0) throw new TypeError("signTest needs two non-negative counts");
  worse = Math.round(w);
  better = Math.round(b);
  const n = worse + better;
  if (n === 0) return 1;
  const k = Math.min(worse, better);
  let tail = 0;
  for (let i = 0; i <= k; i++) tail += Math.exp(logChoose(n, i) - n * Math.LN2);
  return Math.min(1, 2 * tail);
}

/** Deterministic PRNG (mulberry32) so a bootstrap can be replayed from its seed. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Paired bootstrap over the independent units (cases): `diffs` is one number
 * per matched case (candidate minus baseline pass rate or cost). Resamples case
 * indices with replacement, keeps both arms of a pair together, and reports the
 * mean difference with a percentile 95% interval and a two-sided bootstrap
 * p-value. Non-finite entries are dropped, never scored as 0. The p-value is
 * the achieved significance level with the Phipson & Smyth +1 correction, so a
 * finite number of resamples never reports p = 0. Deterministic for a seed.
 */
export function pairedBootstrap(diffs, { iterations = 2000, seed = 1 } = {}) {
  const d = [...diffs].filter((x) => Number.isFinite(x));
  if (!d.length) return null;
  const n = d.length;
  const meanDelta = d.reduce((a, b) => a + b, 0) / n;
  const random = mulberry32(seed);
  const means = [];
  for (let it = 0; it < iterations; it++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += d[Math.floor(random() * n)];
    means.push(sum / n);
  }
  means.sort((a, b) => a - b);
  const quantile = (q) => means[Math.min(iterations - 1, Math.max(0, Math.floor(q * (iterations - 1))))];
  const atMost = means.filter((x) => x <= 0).length;
  const atLeast = means.filter((x) => x >= 0).length;
  const p = Math.min(1, 2 * Math.min((atMost + 1) / (iterations + 1), (atLeast + 1) / (iterations + 1)));
  return { n, meanDelta, ci95: { low: quantile(0.025), high: quantile(0.975) }, p, iterations, seed };
}

const SCORED = new Set(["pass", "fail"]);

/**
 * Group trial results by model and case. Infra errors (rate limits, timeouts the
 * runner could not retry, missing credentials) are counted but never scored as
 * failures: an eval must measure the model, not the provider's quota.
 */
export function aggregate(results, { k = [1] } = {}) {
  // Only meaningful k values: k=0 or a non-integer would produce a bogus 0 entry.
  k = (Array.isArray(k) ? k : [k]).filter((kk) => Number.isInteger(kk) && kk > 0);
  const byModel = new Map();
  for (const r of results) {
    if (!byModel.has(r.model)) byModel.set(r.model, new Map());
    const cases = byModel.get(r.model);
    if (!cases.has(r.caseId)) cases.set(r.caseId, []);
    cases.get(r.caseId).push(r);
  }
  const models = {};
  for (const [model, cases] of byModel) {
    const perCase = {};
    let scored = 0, passed = 0, errors = 0, skipped = 0, flaky = 0, costUsd = 0, input = 0, output = 0, cacheRead = 0, cacheWrite = 0, durationMs = 0;
    // pass@k / pass^k are only defined for cases with at least k scored trials
    const passAt = Object.fromEntries(k.map((kk) => [kk, 0]));
    const passHat = Object.fromEntries(k.map((kk) => [kk, 0]));
    const withK = Object.fromEntries(k.map((kk) => [kk, 0]));
    for (const [caseId, trials] of cases) {
      const s = trials.filter((t) => SCORED.has(t.outcome));
      const c = s.filter((t) => t.outcome === "pass").length;
      const e = trials.filter((t) => t.outcome === "error").length;
      const sk = trials.filter((t) => t.outcome === "skipped").length;
      for (const t of trials) {
        // A retried case whose outcome changed was flaky, not fixed: count it.
        if (t.twoTry && t.twoTry.firstOutcome !== t.twoTry.secondOutcome) flaky += 1;
        costUsd += t.usage?.costUsd ?? 0;
        input += t.usage?.input ?? 0;
        output += t.usage?.output ?? 0;
        cacheRead += t.usage?.cacheRead ?? 0;
        cacheWrite += t.usage?.cacheWrite ?? 0;
        durationMs += t.durationMs ?? 0;
      }
      scored += s.length; passed += c; errors += e; skipped += sk;
      const meanScore = s.length ? s.reduce((a, t) => a + (t.score ?? (t.outcome === "pass" ? 1 : 0)), 0) / s.length : null;
      perCase[caseId] = {
        n: s.length, passed: c, errors: e, skipped: sk,
        passRate: s.length ? c / s.length : null,
        // The spend of this case's trials: the unit of a paired cost comparison.
        costUsd: trials.reduce((a, t) => a + (t.usage?.costUsd ?? 0), 0),
        meanScore,
        tags: trials[0]?.tags ?? [],
        contextTokens: trials[0]?.contextTokens ?? null,
        mustPass: Boolean(trials[0]?.mustPass),
      };
      // A case may collapse its trials into one reported value (epochs -> a
      // reducer): any (pass@k), all (pass^k), majority, or the mean score.
      const reduce = trials.map((t) => t.reduce).find((x) => x !== undefined);
      if (reduce && s.length) {
        perCase[caseId].reduced =
          reduce === "any" ? (c > 0 ? 1 : 0)
          : reduce === "all" ? (c === s.length ? 1 : 0)
          : reduce === "majority" ? (c * 2 > s.length ? 1 : 0)
          : (meanScore ?? 0);
      }
      if (s.length) {
        for (const kk of k) {
          if (s.length < kk) continue;
          withK[kk]++;
          passAt[kk] += passAtK(s.length, c, kk);
          passHat[kk] += passHatK(s.length, c, kk);
        }
      }
    }
    for (const kk of k) {
      passAt[kk] = withK[kk] ? passAt[kk] / withK[kk] : null;
      passHat[kk] = withK[kk] ? passHat[kk] / withK[kk] : null;
    }
    models[model] = {
      cases: perCase,
      scored, passed, errors, skipped, flaky,
      passRate: scored ? passed / scored : null,
      ci95: wilson(passed, scored),
      passAtK: passAt,
      passHatK: passHat,
      costUsd, tokens: { input, output }, durationMs,
      // How much of the prompt came from the provider cache: the number the
      // prefix-stability work and the compaction-threshold A/B are judged on.
      cache: { read: cacheRead, write: cacheWrite, hitRate: input + cacheRead + cacheWrite > 0 ? cacheRead / (input + cacheRead + cacheWrite) : null },
      costPerPass: passed ? costUsd / passed : null,
    };
  }
  // One number per model for the cases that have a reducer.
  for (const entry of Object.values(models)) {
    const reduced = Object.values(entry.cases).map((c) => c.reduced).filter((x) => x !== undefined);
    if (reduced.length) entry.reducedPassRate = reduced.reduce((a, b) => a + b, 0) / reduced.length;
  }

  return models;
}

/**
 * Accuracy by context size. Buckets are powers of two in tokens (e.g. 64K, 128K,
 * ..., 4M). The effective context length is the largest bucket at or below which
 * every bucket meets `threshold` - the number that says how far a long-context
 * model can actually be trusted, not what its spec sheet claims.
 */
export function contextCurve(results, { threshold = 0.8 } = {}) {
  const out = {};
  for (const r of results) {
    if (!SCORED.has(r.outcome) || !r.contextTokens) continue;
    const bucket = 2 ** Math.ceil(Math.log2(Math.max(1024, r.contextTokens)));
    out[r.model] ??= {};
    const b = (out[r.model][bucket] ??= { n: 0, passed: 0 });
    b.n++;
    if (r.outcome === "pass") b.passed++;
  }
  const curves = {};
  for (const [model, buckets] of Object.entries(out)) {
    const sizes = Object.keys(buckets).map(Number).sort((a, b) => a - b);
    // null, not 0, when even the smallest size misses the threshold: 0 reads as
    // "measured zero context" instead of "no size qualifies".
    let effective = null;
    const points = sizes.map((size) => {
      const { n, passed } = buckets[size];
      return { tokens: size, n, passed, accuracy: passed / n, ci95: wilson(passed, n) };
    });
    for (const p of points) {
      if (p.accuracy >= threshold) effective = p.tokens;
      else break;
    }
    curves[model] = { points, effectiveContextTokens: effective, threshold };
  }
  return curves;
}

/**
 * Cohen's kappa for two label sequences (inter-rater agreement beyond chance).
 * Use it to validate a grader against hand labels before trusting its score.
 * null when there is nothing to compare; 1 for perfect agreement.
 */
export function cohensKappa(a, b) {
  const n = Math.min(a.length, b.length);
  if (n === 0) return null;
  const labels = [...new Set([...a.slice(0, n), ...b.slice(0, n)])];
  const countA = new Map();
  const countB = new Map();
  let agree = 0;
  for (let i = 0; i < n; i++) {
    if (a[i] === b[i]) agree++;
    countA.set(a[i], (countA.get(a[i]) ?? 0) + 1);
    countB.set(b[i], (countB.get(b[i]) ?? 0) + 1);
  }
  const observed = agree / n;
  const expected = labels.reduce((sum, l) => sum + ((countA.get(l) ?? 0) / n) * ((countB.get(l) ?? 0) / n), 0);
  if (expected === 1) return observed === 1 ? 1 : 0;
  return (observed - expected) / (1 - expected);
}

export function formatTokens(n) {
  if (n == null) return "-";
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1000) return `${+(n / 1000).toFixed(1)}K`;
  return String(n);
}

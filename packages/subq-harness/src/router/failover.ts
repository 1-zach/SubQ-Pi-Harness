// ---------------------------------------------------------------------------
// Failure classification and cooldowns.
//
// Pi retries (and so calls route() with reason "retry") only for transient
// provider errors. Quota, billing, auth, and bad-request errors end the turn;
// the router sees those through message_end and applies a long cooldown at
// the next routing decision.
// ---------------------------------------------------------------------------

export type FailureKind = "stall" | "rate_limit" | "overloaded" | "network" | "overflow" | "quota" | "auth" | "bad_request" | "unknown";

const PATTERNS: Array<[FailureKind, RegExp]> = [
  // The harness stall watchdog's own wording (runtime/stall-watchdog.ts). First, because the
  // message quotes seconds: "no data in 503 s" must not read as an overload, nor "401 s" as auth,
  // and it also says "timed out" (network).
  ["stall", /stream stalled|stall watchdog/i],
  ["quota", /insufficient_quota|quota exceeded|out of budget|billing|usage limit|available balance|credit balance/i],
  ["auth", /\b401\b|\b403\b|unauthori[sz]ed|forbidden|invalid api key|invalid x-api-key|authentication|no api key|missing .*key/i],
  ["overflow", /context.?length|context window|too many tokens|prompt is too long|maximum context|input is too long|exceeds the context/i],
  ["rate_limit", /rate.?limit|too many requests|(?<![a-z0-9])429(?![a-z0-9])/i],
  ["overloaded", /overloaded|server_busy|servers are currently busy|high demand|at capacity|(?<![a-z0-9])(?:500|502|503|504|520|524|529)(?![a-z0-9])|service.?(?:is.?)?(?:temporarily.?)?unavailable|server.?error|internal.?error/i],
  ["network", /connection.?(?:error|refused|lost)|network.?error|fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|other side closed|timed? ?out|timeout/i],
  ["bad_request", /\b400\b|\b404\b|\b422\b|invalid_request|not found|does not exist|unsupported/i],
];

export function classifyFailure(errorMessage: string | undefined): FailureKind {
  const text = errorMessage ?? "";
  for (const [kind, pattern] of PATTERNS) {
    if (pattern.test(text)) return kind;
  }
  return "unknown";
}

/** Base cooldown per failure kind, in ms. Repeated failures double it. */
const BASE_COOLDOWN_MS: Record<FailureKind, number> = {
  // Only from a model's second stall in a row (the first retries it at once): see engine.ts.
  stall: 60_000,
  rate_limit: 60_000,
  overloaded: 60_000,
  network: 30_000,
  overflow: 0,
  quota: 60 * 60_000,
  auth: 60 * 60_000,
  bad_request: 30 * 60_000,
  unknown: 60_000,
};
const MAX_COOLDOWN_MS = 2 * 60 * 60_000;

/** Network failures usually take the whole endpoint down; others are per model. */
export function cooldownScope(kind: FailureKind): "provider" | "model" {
  return kind === "network" ? "provider" : "model";
}

export interface CooldownRecord {
  until: number;
  strikes: number;
  kind: FailureKind;
}

/** Cooldowns keyed by `model:<provider>/<id>` or `provider:<provider>`. Plain JSON for router state. */
export type CooldownMap = Record<string, CooldownRecord>;

export function cooldownKey(scope: "provider" | "model", provider: string, modelId: string): string {
  return scope === "provider" ? `provider:${provider}` : `model:${provider}/${modelId}`;
}

export function applyCooldown(
  map: CooldownMap,
  provider: string,
  modelId: string,
  kind: FailureKind,
  now: number,
): CooldownMap {
  const base = BASE_COOLDOWN_MS[kind];
  if (base <= 0) return map;
  const key = cooldownKey(cooldownScope(kind), provider, modelId);
  const previous = map[key];
  const strikes = previous && previous.until > now - base ? previous.strikes + 1 : 1;
  const proposed = now + Math.min(MAX_COOLDOWN_MS, base * 2 ** (strikes - 1));
  // Never shorten a cooldown that is still active: a rate-limit failure must
  // not replace a longer quota/auth block, and the stronger kind is kept.
  const until = Math.max(previous?.until ?? 0, proposed);
  const effectiveKind = previous && previous.until > proposed ? previous.kind : kind;
  return { ...map, [key]: { until, strikes, kind: effectiveKind } };
}

export function coolingUntil(map: CooldownMap, provider: string, modelId: string, now: number): number | undefined {
  const times = [map[`model:${provider}/${modelId}`]?.until, map[`provider:${provider}`]?.until].filter(
    (t): t is number => typeof t === "number" && t > now,
  );
  return times.length ? Math.max(...times) : undefined;
}

export function pruneCooldowns(map: CooldownMap, now: number): CooldownMap {
  const next: CooldownMap = {};
  for (const [key, record] of Object.entries(map)) {
    // Keep expired records for one more base period (of their own kind) so
    // strikes can accumulate: a quota block's base is an hour, not ten minutes.
    const keep = Math.max(BASE_COOLDOWN_MS[record.kind as FailureKind] ?? 0, 10 * 60_000);
    if (record.until > now - keep) next[key] = record;
  }
  return next;
}

/**
 * Cool a model down until an explicit time (from a provider's Retry-After),
 * keeping whichever cooldown ends later.
 */
export function setCooldownUntil(map: CooldownMap, provider: string, modelId: string, until: number, kind: FailureKind): CooldownMap {
  const key = cooldownKey("model", provider, modelId);
  const previous = map[key];
  if (previous && previous.until >= until) return map;
  return { ...map, [key]: { until, strikes: (previous?.strikes ?? 0) + 1, kind } };
}

/** Milliseconds from Retry-After (seconds or HTTP date) or retry-after-ms, clamped to 1s..15min. */
export function retryAfterMs(headers: Record<string, string> | undefined, now: number): number | undefined {
  if (!headers) return undefined;
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = String(v);
  let ms: number | undefined;
  const msHeader = Number(lower["retry-after-ms"]);
  if (Number.isFinite(msHeader) && msHeader > 0) ms = msHeader;
  else if (lower["retry-after"]) {
    const v = lower["retry-after"].trim();
    const seconds = Number(v);
    if (Number.isFinite(seconds)) ms = seconds * 1000;
    else {
      const date = Date.parse(v);
      if (Number.isFinite(date)) ms = date - now;
    }
  }
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return undefined;
  return Math.min(15 * 60_000, Math.max(1_000, ms));
}

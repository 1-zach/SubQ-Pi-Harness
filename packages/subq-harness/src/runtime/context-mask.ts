// ---------------------------------------------------------------------------
// Context mask: which OLD tool results context editing clears, and when.
//
// "legacy" is what shipped first and stays the default: keep the newest 10
// results, clear older ones over 4,000 chars once the total saving reaches
// 20,000, re-decided on every call. A 24 h trace of 11 fleet boxes (20,076
// model calls) found the results under 4,000 chars - never cleared - are ~50%
// of all tool-result text; replaying "keep 10, clear results over 600 chars,
// in batches of 20" cut the average context per call by 18% and cache-miss
// tokens by 14%, while clearing on every new result instead of in batches
// raised cache misses by 66%. That replay is "v2" (`step` in pruneToolResults).
// It is opt-in until an A/B approves it: subqHarness.contextMask, with
// PI_SUBQ_CONTEXT_MASK overriding it. Pure, no host imports.
// ---------------------------------------------------------------------------

export interface ContextMaskPolicy {
  keepRecent: number;
  minChars: number;
  minTotalChars: number;
  step: number;
}

export interface ContextMask {
  /** A preset, or "custom" for an object or a key=value list. */
  name: "legacy" | "v2" | "off" | "custom";
  /** What pruneToolResults gets; undefined when context editing is off. */
  policy: Readonly<ContextMaskPolicy> | undefined;
  /** What was not understood; that part fell back to legacy. */
  problem?: string;
}

/** What shipped first, and the default. */
export const LEGACY_MASK: Readonly<ContextMaskPolicy> = Object.freeze({ keepRecent: 10, minChars: 4_000, minTotalChars: 20_000, step: 1 });
/** Smaller results too, no total floor, and the frontier moves every 20 results. */
export const V2_MASK: Readonly<ContextMaskPolicy> = Object.freeze({ keepRecent: 10, minChars: 600, minTotalChars: 0, step: 20 });

/** Inclusive bounds an explicit integer is clamped to. */
const BOUNDS: Readonly<Record<keyof ContextMaskPolicy, readonly [number, number]>> = {
  keepRecent: [0, 1_000],
  minChars: [0, 1_000_000],
  minTotalChars: [0, 10_000_000],
  step: [1, 1_000],
};

/** Field names, lower-cased: the short env form and the full names. A Map, so "constructor" is not a field. */
const FIELDS = new Map<string, keyof ContextMaskPolicy>([
  ["keep", "keepRecent"],
  ["keeprecent", "keepRecent"],
  ["min", "minChars"],
  ["minchars", "minChars"],
  ["total", "minTotalChars"],
  ["mintotalchars", "minTotalChars"],
  ["step", "step"],
]);

const OFF_WORDS = new Set(["off", "0", "false", "none"]);
const LEGACY: ContextMask = Object.freeze({ name: "legacy", policy: LEGACY_MASK });

/** An integer from a number or a decimal string; anything else (2.5, "1e3", "abc") is undefined. */
function toInteger(raw: unknown): number | undefined {
  if (typeof raw === "number") return Number.isInteger(raw) ? raw : undefined;
  if (typeof raw === "string" && /^\s*[+-]?\d+\s*$/.test(raw)) return Number(raw);
  return undefined;
}

/** Legacy values overridden by every valid field; the rest is reported. */
function custom(entries: ReadonlyArray<readonly [string, unknown]>, problems: string[]): ContextMask {
  const policy: ContextMaskPolicy = { ...LEGACY_MASK };
  for (const [key, raw] of entries) {
    const field = FIELDS.get(key.trim().toLowerCase());
    if (!field) {
      problems.push(`"${key.trim()}" is not a field`);
      continue;
    }
    const value = toInteger(raw);
    if (value === undefined) {
      problems.push(`"${key.trim()}=${String(raw).trim()}" is not an integer`);
      continue;
    }
    const [lo, hi] = BOUNDS[field];
    policy[field] = Math.min(hi, Math.max(lo, value));
  }
  const mask: ContextMask = { name: "custom", policy };
  if (problems.length > 0) mask.problem = `${problems.join(", ")} (the legacy value stands)`;
  return mask;
}

/**
 * Parse subqHarness.contextMask or PI_SUBQ_CONTEXT_MASK: "legacy" (also unset
 * or empty), "v2", "off" (or 0, false, "none"), a key=value list
 * ("keep=10,min=600,step=20,total=0", any subset, "," or ";") or an object with
 * keepRecent, minChars, minTotalChars and step. Explicit integers are clamped
 * (keep 0..1000, min 0..1,000,000, total 0..10,000,000, step 1..1000); a
 * missing or invalid field keeps its legacy value.
 */
export function parseContextMask(value: unknown): ContextMask {
  if (value === undefined || value === null) return LEGACY;
  if (typeof value === "object" && !Array.isArray(value)) return custom(Object.entries(value), []);
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
    return { ...LEGACY, problem: "expected a preset name, key=value pairs or an object; using legacy" };
  }
  const text = String(value).trim();
  const word = text.toLowerCase();
  if (word === "" || word === "legacy") return LEGACY;
  if (word === "v2") return { name: "v2", policy: V2_MASK };
  if (OFF_WORDS.has(word)) return { name: "off", policy: undefined };
  if (!text.includes("=")) return { ...LEGACY, problem: `"${text}" is not legacy, v2, off or key=value pairs; using legacy` };
  const entries: Array<readonly [string, string]> = [];
  const problems: string[] = [];
  // ";" too: `pi-eval --variant` splits its value on commas.
  for (const part of text.split(/[,;]/)) {
    const item = part.trim();
    if (!item) continue;
    const eq = item.indexOf("=");
    if (eq < 0) problems.push(`"${item}" is not key=value`);
    else entries.push([item.slice(0, eq), item.slice(eq + 1)]);
  }
  return custom(entries, problems);
}

/**
 * The env form wins over the setting (it is what an A/B run varies); an empty
 * env value counts as unset. A problem names where the value came from.
 */
export function resolveContextMask(env: string | undefined, setting: unknown): ContextMask {
  const fromEnv = Boolean(env?.trim());
  const mask = parseContextMask(fromEnv ? env : setting);
  return mask.problem ? { ...mask, problem: `${fromEnv ? "PI_SUBQ_CONTEXT_MASK" : "subqHarness.contextMask"}: ${mask.problem}` } : mask;
}

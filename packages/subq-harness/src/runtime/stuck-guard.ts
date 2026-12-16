// A conservative detector for agent loops that the failure/churn guards miss:
// the same call returning the same result, ping-pong cycles, and long stretches
// with no file mutation. It never blocks by itself - callers decide what to do
// with the verdict. Off unless PI_SUBQ_STUCK_GUARD=1.

export interface ToolCallRecord {
  tool: string;
  args?: unknown;
  result?: unknown;
  isError?: boolean;
}

export type StuckKind = "repeat" | "cycle" | "stall";

export interface StuckVerdict {
  stuck: boolean;
  kind?: StuckKind;
  detail?: string;
}

export interface StuckGuardOptions {
  /** Identical (tool, args, result, isError) entries in the window before firing. */
  repeatThreshold?: number;
  /** Entries kept in memory. */
  window?: number;
  /** Longest cycle period considered. */
  maxCycleLength?: number;
  /** How many times the cycle must repeat. */
  cycleRepeats?: number;
  /** Consecutive calls without a file mutation before firing a stall. */
  stallCalls?: number;
}

const MUTATING_TOOLS = new Set(["write", "edit", "apply_patch", "multi_edit"]);

/** Stable stringify: object key order and whitespace never change the hash. */
export function canonicalValue(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? String(value);
  if (Array.isArray(value)) return `[${value.map(canonicalValue).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${canonicalValue(obj[k])}`).join(",")}}`;
}

export class StuckGuard {
  private history: { fp: string; mutated: boolean }[] = [];

  private readonly options: StuckGuardOptions;

  constructor(options: StuckGuardOptions = {}) {
    this.options = options;
  }

  private get opts() {
    return {
      repeatThreshold: 3,
      window: 200,
      maxCycleLength: 4,
      cycleRepeats: 2,
      stallCalls: 12,
      ...this.options,
    };
  }

  /** Record one finished tool call and return the verdict for the window so far. */
  record(call: ToolCallRecord): StuckVerdict {
    const fp = `${call.tool}|${canonicalValue(call.args)}|${canonicalValue(call.result)}|${call.isError ? 1 : 0}`;
    this.history.push({ fp, mutated: MUTATING_TOOLS.has(call.tool) });
    if (this.history.length > this.opts.window) this.history.shift();
    return this.check();
  }

  check(): StuckVerdict {
    const h = this.history;
    const o = this.opts;

    // 1. The same call with the same result: a poll that never changes.
    const counts = new Map<string, number>();
    for (const entry of h) {
      const n = (counts.get(entry.fp) ?? 0) + 1;
      counts.set(entry.fp, n);
      if (n >= o.repeatThreshold) {
        return { stuck: true, kind: "repeat", detail: `the same call and result repeated ${n} times` };
      }
    }

    // 2. A cycle A,B,A,B (or longer) - each step looks new, the pattern is not.
    for (let period = 2; period <= o.maxCycleLength; period++) {
      const need = period * o.cycleRepeats;
      if (h.length < need) continue;
      const tail = h.slice(-need).map((e) => e.fp);
      let repeats = true;
      for (let i = period; i < need && repeats; i++) if (tail[i] !== tail[i - period]) repeats = false;
      if (repeats) return { stuck: true, kind: "cycle", detail: `a ${period}-step cycle repeated ${o.cycleRepeats} times` };
    }

    // 3. Nothing has been written for a long stretch: reading forever.
    if (h.length >= o.stallCalls && h.slice(-o.stallCalls).every((e) => !e.mutated)) {
      return { stuck: true, kind: "stall", detail: `${o.stallCalls} calls with no file mutation` };
    }

    return { stuck: false };
  }

  reset(): void {
    this.history = [];
  }

  get size(): number {
    return this.history.length;
  }
}

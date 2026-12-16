// ---------------------------------------------------------------------------
// Report harness-side model spend (Snap calls) into Pi's own session totals
// with pi.appendUsage (Pi 1.8+). The harness ledger stays the source of truth;
// this only makes the footer and /session show the same spend.
// ---------------------------------------------------------------------------

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SNAP_MODEL, SNAP_PRICE_PER_M_INPUT } from "../snap.ts";

export function snapUsageRecord(inputTokens: number, usd: number, note: string) {
  const input = Math.max(0, Math.round(inputTokens));
  return {
    kind: "snap",
    provider: "subq",
    model: SNAP_MODEL,
    note,
    usage: {
      input,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: input,
      cost: { input: usd, output: 0, cacheRead: 0, cacheWrite: 0, total: usd },
    },
  };
}

/** Snap bills input only, so its token count follows from the catalog-priced cost. */
export function snapTokensFromCost(catalogUsd: number): number {
  return Math.round((catalogUsd / SNAP_PRICE_PER_M_INPUT) * 1_000_000);
}

/** pi.appendUsage when available (Pi 1.8+); a no-op on older Pi or a stale session. */
export function recordUsage(pi: ExtensionAPI, record: ReturnType<typeof snapUsageRecord>): void {
  const append = (pi as unknown as { appendUsage?: (r: unknown) => void }).appendUsage;
  if (typeof append !== "function") return;
  try {
    append.call(pi, record);
  } catch {
    // never fail a tool or a route over a usage record
  }
}

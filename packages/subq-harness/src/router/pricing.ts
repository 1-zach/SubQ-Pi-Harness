// ---------------------------------------------------------------------------
// Price overrides, e.g. a provider's free promotion:
//   "subqHarness": { "priceOverrides": [ { "provider": "subq", "until": "2026-12-13", "factor": 0 } ] }
// `factor` multiplies catalog prices (0 = free). `until` is a local date,
// inclusive. `model` optionally narrows the override to one model id.
// Applied to message costs at the source (message_end), to Snap spend, and to
// the router's cost ranking.
// ---------------------------------------------------------------------------

import * as fs from "node:fs";
import type { ModelPrices } from "./cost.ts";
import { endOfLocalDay, isValidLocalDate } from "./mode.ts";

export interface PriceOverride {
  provider: string;
  model?: string;
  until?: string;
  factor: number;
}

export function validateOverrides(raw: unknown): PriceOverride[] {
  if (!Array.isArray(raw)) return [];
  const out: PriceOverride[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    if (typeof r.provider !== "string" || !r.provider) continue;
    const factor = typeof r.factor === "number" && Number.isFinite(r.factor) && r.factor >= 0 ? r.factor : undefined;
    if (factor === undefined) continue;
    const entry: PriceOverride = { provider: r.provider, factor };
    if (typeof r.model === "string" && r.model) entry.model = r.model;
    if (r.until !== undefined) {
      // Fail closed: an override with a malformed date must not silently become
      // permanent (it would undercharge the ledger forever).
      if (typeof r.until !== "string" || !isValidLocalDate(r.until)) continue;
      entry.until = r.until;
    }
    out.push(entry);
  }
  return out;
}

export function readOverrides(settingsFile: string): PriceOverride[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsFile, "utf8")) as { subqHarness?: { priceOverrides?: unknown } };
    return validateOverrides(parsed.subqHarness?.priceOverrides);
  } catch {
    return [];
  }
}

/**
 * Price factor for a provider/model at a time; 1 when no override applies.
 * A model-specific override wins over a provider-wide one whatever their
 * order in the list, so a narrow override cannot be shadowed by a broad one.
 */
export function priceFactor(overrides: readonly PriceOverride[], provider: string, modelId: string | undefined, now: number): number {
  let providerWide: number | undefined;
  for (const o of overrides) {
    if (o.provider !== provider) continue;
    if (o.model && o.model !== modelId) continue;
    if (o.until && now >= endOfLocalDay(o.until)) continue;
    if (o.model === modelId) return o.factor;
    providerWide ??= o.factor;
  }
  return providerWide ?? 1;
}

export function scalePrices(cost: ModelPrices, factor: number): ModelPrices {
  if (factor === 1) return cost;
  return {
    input: cost.input * factor,
    output: cost.output * factor,
    cacheRead: cost.cacheRead * factor,
    cacheWrite: cost.cacheWrite * factor,
    tiers: cost.tiers?.map((t) => ({
      ...t,
      input: t.input * factor,
      output: t.output * factor,
      cacheRead: t.cacheRead * factor,
      cacheWrite: t.cacheWrite * factor,
    })),
  };
}

/** Scale a pi Usage object's cost block (input/output/cacheRead/cacheWrite/total). */
export function scaleUsageCost<T extends { cost?: Record<string, unknown> }>(usage: T, factor: number): T {
  if (factor === 1 || !usage?.cost) return usage;
  const cost: Record<string, unknown> = { ...usage.cost };
  for (const key of Object.keys(cost)) {
    if (typeof cost[key] === "number") cost[key] = (cost[key] as number) * factor;
  }
  return { ...usage, cost };
}

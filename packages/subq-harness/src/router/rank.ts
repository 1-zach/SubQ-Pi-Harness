// ---------------------------------------------------------------------------
// Cost-aware ranking. Pure: no Pi imports.
//
// Snap supplies a success probability per model. This module filters models
// that cannot serve the request, prices one attempt on each, and orders the
// failover chain:
//   1. models at or above the success floor, cheapest expected cost per
//      success (attempt cost / p) first;
//   2. then models below the floor, most likely to succeed first, as a last
//      resort.
// ---------------------------------------------------------------------------

import { estimateAttemptUsd, type ModelPrices } from "./cost.ts";
import { coolingUntil, type CooldownMap } from "./failover.ts";

export interface Candidate {
  key: string;
  provider: string;
  modelId: string;
  /** Undefined when the model is not in the catalog. */
  contextWindow?: number;
  maxTokens?: number;
  input?: readonly string[];
  cost?: ModelPrices;
  hasAuth: boolean;
}

export interface RankInput {
  candidates: readonly Candidate[];
  /** Success probability per candidate key. */
  scores: Readonly<Record<string, number>>;
  turns: number;
  contextTokens: number;
  needsImage: boolean;
  floor: number;
  /** Remaining session budget in USD; Infinity when uncapped. */
  budgetRemainingUsd: number;
  cooldowns: CooldownMap;
  now: number;
  /** Key of the model that answered last; it is priced with a warm cache. */
  warmKey?: string;
  /** Keys excluded for this request (e.g. already failed in this retry sequence). */
  exclude?: ReadonlySet<string>;
  /** Minimum context window, overriding the size check (used after an overflow). */
  minContextWindow?: number;
  /** Highest prompt size at which each key was observed to overflow (learned at runtime). */
  contextLimits?: Readonly<Record<string, number>>;
}

export interface RankedEntry {
  key: string;
  provider: string;
  modelId: string;
  pSuccess: number;
  attemptUsd: number;
  usdPerSuccess: number;
  aboveFloor: boolean;
}

export interface DroppedEntry {
  key: string;
  reason: string;
  /** The attempt's estimated cost when it could be priced (used by the cooling fallback). */
  attemptUsd?: number;
}

export interface RankResult {
  chain: RankedEntry[];
  dropped: DroppedEntry[];
}

/** Context headroom kept free for output and the next tool result. */
export function requiredWindow(contextTokens: number, maxTokens: number | undefined): number {
  const output = Math.min(maxTokens ?? 32_000, 32_000);
  return Math.ceil(contextTokens * 1.1) + output;
}

export function rankCandidates(input: RankInput): RankResult {
  const dropped: DroppedEntry[] = [];
  const ranked: RankedEntry[] = [];

  for (const candidate of input.candidates) {
    const drop = (reason: string) => dropped.push({ key: candidate.key, reason });
    if (input.exclude?.has(candidate.key)) {
      drop("already failed in this attempt sequence");
      continue;
    }
    if (candidate.contextWindow === undefined || !candidate.cost) {
      drop("not in model catalog");
      continue;
    }
    if (!candidate.hasAuth) {
      drop("no credentials configured");
      continue;
    }
    const needed = Math.max(
      requiredWindow(input.contextTokens, candidate.maxTokens),
      input.minContextWindow ?? 0,
    );
    if (candidate.contextWindow < needed) {
      drop(`context window ${candidate.contextWindow} < needed ${needed}`);
      continue;
    }
    const observed = input.contextLimits?.[candidate.key];
    if (observed !== undefined && input.contextTokens >= observed) {
      drop(`context ${input.contextTokens} reached its observed limit ${observed} (an earlier request overflowed)`);
      continue;
    }
    if (input.needsImage && !(candidate.input ?? []).includes("image")) {
      drop("no image input");
      continue;
    }
    const attemptUsd = estimateAttemptUsd(candidate.cost, {
      contextTokens: input.contextTokens,
      turns: input.turns,
      warm: input.warmKey === candidate.key,
    });
    // A catalog price that is not a finite non-negative number (a typo in the
    // provider config: a string, a missing field) would poison the ordering and
    // slip past the budget check, where NaN compares false.
    if (!Number.isFinite(attemptUsd) || attemptUsd < 0) {
      drop(`unpriceable: the catalog prices give ${attemptUsd} for one attempt`);
      continue;
    }
    const cooling = coolingUntil(input.cooldowns, candidate.provider, candidate.modelId, input.now);
    if (cooling !== undefined) {
      dropped.push({ key: candidate.key, reason: `cooling down for ${Math.ceil((cooling - input.now) / 1000)}s`, attemptUsd });
      continue;
    }

    const pSuccess = clampProbability(input.scores[candidate.key]);
    if (attemptUsd > input.budgetRemainingUsd) {
      drop(`attempt ~$${attemptUsd.toFixed(3)} exceeds remaining budget $${input.budgetRemainingUsd.toFixed(3)}`);
      continue;
    }
    ranked.push({
      key: candidate.key,
      provider: candidate.provider,
      modelId: candidate.modelId,
      pSuccess,
      attemptUsd,
      usdPerSuccess: attemptUsd / Math.max(pSuccess, 1e-6),
      aboveFloor: pSuccess >= input.floor,
    });
  }

  const above = ranked.filter((r) => r.aboveFloor).sort((a, b) => a.usdPerSuccess - b.usdPerSuccess || b.pSuccess - a.pSuccess);
  const below = ranked.filter((r) => !r.aboveFloor).sort((a, b) => b.pSuccess - a.pSuccess || a.attemptUsd - b.attemptUsd);
  return { chain: [...above, ...below], dropped };
}

function clampProbability(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

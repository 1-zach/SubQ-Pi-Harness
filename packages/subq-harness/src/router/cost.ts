// ---------------------------------------------------------------------------
// Cash-cost estimates for one attempt of a task on one model, from the
// model's catalog prices ($ per 1M tokens), including tiered pricing.
// ---------------------------------------------------------------------------

export interface PriceTier {
  inputTokensAbove: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ModelPrices {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  tiers?: readonly PriceTier[];
}

export interface FlatPrices {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** Prices that apply to a request whose prompt has `promptTokens` tokens. */
export function pricesAt(cost: ModelPrices, promptTokens: number): FlatPrices {
  let flat: FlatPrices = {
    input: cost.input,
    output: cost.output,
    cacheRead: cost.cacheRead,
    cacheWrite: cost.cacheWrite,
  };
  let threshold = -1;
  for (const tier of cost.tiers ?? []) {
    if (promptTokens > tier.inputTokensAbove && tier.inputTokensAbove > threshold) {
      threshold = tier.inputTokensAbove;
      flat = { input: tier.input, output: tier.output, cacheRead: tier.cacheRead, cacheWrite: tier.cacheWrite };
    }
  }
  return flat;
}

export interface AttemptEstimate {
  /** Current conversation size in tokens. */
  contextTokens: number;
  /** Expected agent turns (model requests) to finish the task. */
  turns: number;
  /** Whether this model already holds the conversation in its prompt cache. */
  warm: boolean;
  /** New input tokens per turn (tool results, user text). */
  newTokensPerTurn?: number;
  /** Output tokens per turn. */
  outputTokensPerTurn?: number;
}

/**
 * Expected USD for one attempt. The first request pays the whole prompt as a
 * cache write (or plain input) unless the model is warm, in which case it reads
 * the cache. Later requests read the growing prefix from cache and pay for the
 * new tokens. A switch to another model therefore costs one uncached prefix.
 */
export function estimateAttemptUsd(cost: ModelPrices, estimate: AttemptEstimate): number {
  const turns = Math.max(1, estimate.turns);
  const fresh = estimate.newTokensPerTurn ?? 5_000;
  const out = estimate.outputTokensPerTurn ?? 2_000;
  const ctx = Math.max(0, estimate.contextTokens);

  let usd = 0;
  // First request.
  {
    const p = pricesAt(cost, ctx + fresh);
    const coldRate = p.cacheWrite > 0 ? p.cacheWrite : p.input;
    usd += estimate.warm ? ctx * p.cacheRead : ctx * coldRate;
    usd += fresh * coldRate + out * p.output;
  }
  // Later requests: prefix grows by fresh + out each turn.
  for (let turn = 1; turn < turns; turn++) {
    const prefix = ctx + turn * (fresh + out);
    const p = pricesAt(cost, prefix + fresh);
    const writeRate = p.cacheWrite > 0 ? p.cacheWrite : p.input;
    usd += prefix * p.cacheRead + fresh * writeRate + out * p.output;
  }
  return usd / 1_000_000;
}

// ---------------------------------------------------------------------------
// Routing engine: the decision behind the virtual model's route().
// Pure apart from injected dependencies, so it is unit-testable without Pi.
//
//   user          -> score the roster with Snap (priors if Snap is down),
//                    rank by expected cost per success, take the head.
//   continuation  -> stay on the model that answered last (prompt cache).
//   retry         -> classify the failure, cool the model/provider down,
//                    take the next usable model in the stored ranking
//                    (a model's first stall retries that same model).
//   direct        -> cheapest model that fits (compaction summaries etc.).
// ---------------------------------------------------------------------------

import {
  applyCooldown,
  classifyFailure,
  coolingUntil,
  pruneCooldowns,
  type CooldownMap,
  type FailureKind,
} from "./failover.ts";
import { rankCandidates, requiredWindow, type Candidate, type RankResult } from "./rank.ts";
import type { RosterEntry } from "./roster.ts";
import { priorScores, type ScoreInput, type ScoreResult } from "./scoring.ts";

export type FailureNoteKind = FailureKind | "capability";

export interface FailureNote {
  key: string;
  provider: string;
  modelId: string;
  kind: FailureNoteKind;
  note: string;
  at: number;
}

export interface RouterState {
  v: 1;
  /** Ranked keys for the current user turn. */
  chain: string[];
  /** Key routed to most recently. */
  current?: string;
  /** Keys that failed during the current user turn's retry sequence. */
  tried: string[];
  scores?: Record<string, number>;
  turns?: number;
  source?: "snap" | "prior" | "single";
  cooldowns: CooldownMap;
  failures: FailureNote[];
  /** Highest prompt size at which a key overflowed, learned from real overflow errors. */
  contextLimits?: Record<string, number>;
  snapUsd: number;
  decisions: number;
}

export interface FailedRequest {
  provider: string;
  modelId: string;
  errorMessage?: string;
  contextWindow?: number;
}

export interface EngineRequest {
  reason: "user" | "continuation" | "retry" | "direct";
  state?: RouterState;
  previous?: { provider: string; modelId: string };
  failed?: FailedRequest;
  contextTokens: number;
  needsImage: boolean;
  task: string;
  recentActivity?: string;
  /** Failures observed outside route() since the last decision (drained by the caller). */
  pending: readonly FailureNote[];
  signal?: AbortSignal;
}

export interface EngineDeps {
  roster: readonly RosterEntry[];
  candidates: () => Candidate[];
  score: (input: ScoreInput, signal?: AbortSignal) => Promise<ScoreResult | null>;
  floor: number;
  budgetRemainingUsd: () => number;
  now: () => number;
}

export interface EngineDecision {
  provider: string;
  modelId: string;
  key?: string;
  /** New state, or undefined to keep the stored one. */
  state?: RouterState;
  why: string;
  rank?: RankResult;
  snap?: { costUsd: number; inputTokens: number } | null;
}

const FAILURE_MEMORY_MS = 30 * 60_000;
const MAX_FAILURE_NOTES = 8;
/** Probability multiplier for a model that failed this task on capability. */
const CAPABILITY_PENALTY = 0.5;
/** A model that stalls again within this window is cooled down and failed over; the first stall retries it. */
const STALL_REPEAT_MS = 10 * 60_000;

export function freshState(): RouterState {
  return { v: 1, chain: [], tried: [], cooldowns: {}, failures: [], contextLimits: {}, snapUsd: 0, decisions: 0 };
}

function keyOf(roster: readonly RosterEntry[], provider: string, modelId: string): string | undefined {
  return roster.find((e) => e.provider === provider && e.modelId === modelId)?.key;
}

/** Fold externally observed failures into state: cooldowns plus notes for re-scoring. */
function absorb(state: RouterState, pending: readonly FailureNote[], now: number): RouterState {
  let cooldowns = pruneCooldowns(state.cooldowns, now);
  const failures = state.failures.filter((f) => now - f.at < FAILURE_MEMORY_MS);
  for (const note of pending) {
    if (note.kind !== "capability") cooldowns = applyCooldown(cooldowns, note.provider, note.modelId, note.kind, now);
    failures.push(note);
  }
  return { ...state, cooldowns, failures: failures.slice(-MAX_FAILURE_NOTES) };
}

function usable(candidate: Candidate | undefined): candidate is Candidate & { contextWindow: number } {
  return Boolean(candidate && candidate.contextWindow !== undefined && candidate.cost && candidate.hasAuth);
}

export async function decide(req: EngineRequest, deps: EngineDeps): Promise<EngineDecision> {
  const now = deps.now();
  const candidates = deps.candidates();
  const byKey = new Map(candidates.map((c) => [c.key, c]));
  const base = absorb(req.state ?? freshState(), req.pending, now);
  const stateChanged = req.pending.length > 0 || !req.state;

  // ---- direct: compaction summaries and extension calls ----------------------
  if (req.reason === "direct") {
    const fitting = candidates
      .filter((c) => usable(c) && c.contextWindow! >= requiredWindow(req.contextTokens, c.maxTokens))
      .sort((a, b) => a.cost!.input - b.cost!.input);
    const pick = fitting[0];
    if (!pick) {
      // Name each candidate's actual blocker: "credentials" was a guess.
      const reasons = candidates.map((c) => {
        if (!usable(c)) return `${c.key}: no credentials or price`;
        return `${c.key}: window ${c.contextWindow} < ${requiredWindow(req.contextTokens, c.maxTokens)} needed`;
      });
      throw new Error(`subq-router: no model fits this request (context ${req.contextTokens}). ${reasons.join("; ")}`);
    }
    // Persist absorbed failures (cooldowns, notes) like every other reason: the
    // caller already drained them from the process state.
    return { provider: pick.provider, modelId: pick.modelId, key: pick.key, state: stateChanged ? base : undefined, why: "direct: cheapest model that fits" };
  }

  // ---- continuation: sticky on the model that answered last -------------------
  if (req.reason === "continuation" && req.previous) {
    const key = keyOf(deps.roster, req.previous.provider, req.previous.modelId);
    return {
      provider: req.previous.provider,
      modelId: req.previous.modelId,
      key,
      state: stateChanged ? base : undefined,
      why: "continuation: sticky on previous model",
    };
  }

  // ---- retry: fail over along the stored ranking -------------------------------
  if (req.reason === "retry" && req.failed) {
    const failed = req.failed;
    const failedKey = keyOf(deps.roster, failed.provider, failed.modelId);
    const kind = classifyFailure(failed.errorMessage);
    const note: FailureNote = {
      key: failedKey ?? `${failed.provider}/${failed.modelId}`,
      provider: failed.provider,
      modelId: failed.modelId,
      kind,
      note: `${failedKey ?? failed.modelId} failed with ${kind}: ${(failed.errorMessage ?? "").slice(0, 160)}`,
      at: now,
    };
    // A stall (the watchdog cut a stream that sent only keepalives) is one stuck request, not a
    // sick model, and the watchdog rewrites the stuck prefix on the retry: the first one retries
    // the same model at once - no cooldown, not marked tried, the note still kept. A second stall
    // of that model within STALL_REPEAT_MS cools it down and fails over like any other failure.
    const sameModel = candidates.find((c) => c.provider === failed.provider && c.modelId === failed.modelId);
    const firstStall =
      kind === "stall" && usable(sameModel) && !base.failures.some((f) => f.kind === "stall" && f.key === note.key && now - f.at < STALL_REPEAT_MS);
    if (firstStall) {
      return {
        provider: failed.provider,
        modelId: failed.modelId,
        key: failedKey,
        state: { ...base, failures: [...base.failures, note].slice(-MAX_FAILURE_NOTES), current: failedKey, decisions: base.decisions + 1 },
        why: `retry: stall on ${note.key}, retrying the same model once`,
      };
    }
    let cooldowns = base.cooldowns;
    if (kind !== "overflow") cooldowns = applyCooldown(cooldowns, failed.provider, failed.modelId, kind, now);
    const tried = [...new Set([...base.tried, ...(failedKey ? [failedKey] : [])])];
    // Remember where it overflowed: a prompt that size or larger must never be sent to it again.
    const contextLimits =
      failedKey && kind === "overflow"
        ? { ...base.contextLimits, [failedKey]: Math.min(base.contextLimits?.[failedKey] ?? Number.POSITIVE_INFINITY, req.contextTokens) }
        : base.contextLimits;
    const scores = base.scores ?? priorScores(deps.roster);
    const rank = rankCandidates({
      candidates,
      scores,
      turns: base.turns ?? 7,
      contextTokens: req.contextTokens,
      needsImage: req.needsImage,
      floor: deps.floor,
      budgetRemainingUsd: deps.budgetRemainingUsd(),
      cooldowns,
      now,
      exclude: new Set(tried),
      minContextWindow: kind === "overflow" ? (failed.contextWindow ?? 0) + 1 : undefined,
      contextLimits,
    });
    const next = rank.chain[0];
    const state: RouterState = {
      ...base,
      cooldowns,
      contextLimits,
      tried,
      failures: [...base.failures, note].slice(-MAX_FAILURE_NOTES),
      current: next?.key ?? failedKey,
      decisions: base.decisions + 1,
    };
    if (next) {
      return { provider: next.provider, modelId: next.modelId, key: next.key, state, rank, why: `retry: ${kind} on ${note.key}, failing over` };
    }
    // Nothing else can serve: stay on the failed model and let Pi's backoff work.
    return {
      provider: failed.provider,
      modelId: failed.modelId,
      key: failedKey,
      state,
      rank,
      why: `retry: ${kind} on ${note.key}, no alternative left; retrying same model`,
    };
  }

  // ---- user (and anything without a usable previous model): rank afresh -------
  const recent = base.failures.filter((f) => now - f.at < FAILURE_MEMORY_MS);
  // Nothing to rank when at most one model can serve (e.g. a single-provider
  // mode): skip the Snap call entirely.
  const usableCount = rankCandidates({
    candidates,
    scores: priorScores(deps.roster),
    turns: 7,
    contextTokens: req.contextTokens,
    needsImage: req.needsImage,
    floor: 0,
    budgetRemainingUsd: Number.POSITIVE_INFINITY,
    cooldowns: base.cooldowns,
    now,
    contextLimits: base.contextLimits,
  }).chain.length;
  const scored =
    usableCount <= 1
      ? null
      : await deps.score(
          {
            task: req.task,
            recentActivity: req.recentActivity,
            contextTokens: req.contextTokens,
            needsImage: req.needsImage,
            failureNotes: recent.map((f) => f.note),
          },
          req.signal,
        );
  const scoreSkipped = usableCount <= 1;
  const scores: Record<string, number> = { ...(scored?.scores ?? priorScores(deps.roster)) };
  for (const f of recent) {
    const score = scores[f.key];
    if (f.kind === "capability" && score !== undefined) scores[f.key] = score * CAPABILITY_PENALTY;
  }
  const turns = scored?.turns ?? 7;
  const previousKey = req.previous ? keyOf(deps.roster, req.previous.provider, req.previous.modelId) : undefined;
  const rank = rankCandidates({
    candidates,
    scores,
    turns,
    contextTokens: req.contextTokens,
    needsImage: req.needsImage,
    floor: deps.floor,
    budgetRemainingUsd: deps.budgetRemainingUsd(),
    cooldowns: base.cooldowns,
    now,
    warmKey: previousKey,
    contextLimits: base.contextLimits,
  });
  const head = rank.chain[0];
  const state: RouterState = {
    ...base,
    chain: rank.chain.map((r) => r.key),
    current: head?.key,
    tried: [],
    scores,
    turns,
    source: scored ? "snap" : scoreSkipped ? "single" : "prior",
    snapUsd: base.snapUsd + (scored?.costUsd ?? 0),
    decisions: base.decisions + 1,
  };
  const snap = scored ? { costUsd: scored.costUsd, inputTokens: scored.inputTokens } : null;
  if (head) {
    return {
      provider: head.provider,
      modelId: head.modelId,
      key: head.key,
      state,
      rank,
      snap,
      why: `${req.reason}: ${scoreSkipped ? "single usable model" : scored ? "ranked by Snap" : "ranked by priors (Snap unavailable)"}`,
    };
  }
  const prev = previousKey ? byKey.get(previousKey) : undefined;
  if (req.previous && usable(prev)) {
    return { provider: req.previous.provider, modelId: req.previous.modelId, key: previousKey, state, rank, snap, why: "no ranked model; keeping previous" };
  }
  // Nothing outside a cooldown. On a single-provider fleet a persisted 429
  // cooldown would otherwise brick every turn until it expires, so try the model
  // whose cooldown ends soonest and let the provider answer (Pi backs off).
  const cooling = rank.dropped
    .filter((d) => d.reason.startsWith("cooling down"))
    // The fallback must still respect the budget: "cooling" is not a reason to
    // blow the spend cap, and the route-start check only fires next request.
    .filter((entry) => entry.attemptUsd === undefined || entry.attemptUsd <= deps.budgetRemainingUsd())
    .map((d) => {
      const entry = byKey.get(d.key);
      const until = entry ? coolingUntil(base.cooldowns, entry.provider, entry.modelId, now) : undefined;
      return { entry, until };
    })
    .filter((x): x is { entry: Candidate; until: number } => Boolean(x.entry) && x.until !== undefined)
    .sort((a, b) => a.until - b.until);
  const soonest = cooling[0];
  if (soonest !== undefined) {
    const { entry, until } = soonest;
    return {
      provider: entry.provider,
      modelId: entry.modelId,
      key: entry.key,
      state,
      rank,
      snap,
      why: `all models are cooling down; trying ${entry.key} (cooldown ends in ${Math.max(0, Math.ceil((until - now) / 1000))}s)`,
    };
  }
  const dropped = rank.dropped.map((d) => `${d.key}: ${d.reason}`).join("; ");
  throw new Error(
    dropped
      ? `subq-router: no usable model (${dropped})`
      : "subq-router: no model is configured for this request; check the roster and provider credentials",
  );
}

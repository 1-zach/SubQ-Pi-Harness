// ---------------------------------------------------------------------------
// Snap scoring: one call rates every roster model for the current task.
//
// Each model gets its own yes/no ("noul") question, so probabilities are
// independent and rank meaningfully below the top pick (a single "choice"
// question is far too peaked for failover ordering). One "score" question
// estimates how many agent turns the task needs, which drives the cost model.
// Snap never sees prices: the cash arithmetic happens in rank.ts.
// ---------------------------------------------------------------------------

import type { SnapCallOptions, SnapCallResult, SnapQuestion } from "../snap.ts";
import type { RosterEntry } from "./roster.ts";

export const TURN_BUCKETS = ["1-3 agent turns", "4-10 agent turns", "11-25 agent turns", "more than 25 agent turns"];
const TURN_MIDPOINTS = [2, 7, 18, 35];

export interface ScoreInput {
  task: string;
  recentActivity?: string;
  contextTokens: number;
  needsImage: boolean;
  /** Human-readable notes about earlier failures on this task. */
  failureNotes: readonly string[];
}

export interface ScoreResult {
  scores: Record<string, number>;
  turns: number;
  costUsd: number;
  inputTokens: number;
}

export function buildScoringQuestions(roster: readonly RosterEntry[]): Record<string, SnapQuestion> {
  const questions: Record<string, SnapQuestion> = {};
  for (const entry of roster) {
    questions[`can_${entry.key}`] = {
      type: "noul",
      instructions: `Model under evaluation -> ${entry.description}\nWould this model, working alone as a coding agent, complete the task in state correctly (tests pass, no regressions) on its first attempt? Account for any earlier failures listed in state.`,
      criteria: {
        true: "Very likely succeeds on the first attempt",
        false: "Likely fails, stalls, or needs escalation",
      },
    };
  }
  questions.turns = {
    type: "score",
    instructions: "How many agent turns (tool-calling steps) will a competent model need to finish this task?",
    criteria: TURN_BUCKETS,
  };
  return questions;
}

export function buildScoringState(input: ScoreInput): Record<string, unknown> {
  const state: Record<string, unknown> = {
    task: input.task,
    contextTokensEstimate: input.contextTokens,
  };
  if (input.recentActivity) state.recentActivity = input.recentActivity;
  if (input.needsImage) state.attachments = "The task includes one or more images.";
  if (input.failureNotes.length) state.earlierFailures = input.failureNotes;
  return state;
}

/** Expected turns from the score answer: probability-weighted bucket midpoints. */
export function expectedTurns(answer: unknown): number {
  const probabilities = (answer as { probabilities?: Record<string, number> } | undefined)?.probabilities;
  if (probabilities) {
    let total = 0;
    let weight = 0;
    for (const [level, p] of Object.entries(probabilities)) {
      const mid = TURN_MIDPOINTS[Number(level)];
      if (mid !== undefined && typeof p === "number") {
        total += p * mid;
        weight += p;
      }
    }
    if (weight > 0) return total / weight;
  }
  const score = (answer as { score?: number } | undefined)?.score;
  if (typeof score === "number" && Number.isFinite(score)) {
    // Clamp first: an out-of-range score must never interpolate to a
    // negative (or past-the-last-bucket) expected turn count.
    const clamped = Math.max(0, Math.min(TURN_MIDPOINTS.length - 1, score));
    const low = Math.floor(clamped);
    const high = Math.min(TURN_MIDPOINTS.length - 1, low + 1);
    const frac = clamped - low;
    const lowValue = TURN_MIDPOINTS[low] ?? 0;
    const highValue = TURN_MIDPOINTS[high] ?? lowValue;
    return lowValue * (1 - frac) + highValue * frac;
  }
  return 7;
}

export type SnapCaller = (
  state: unknown,
  questions: Record<string, SnapQuestion>,
  images: string[],
  signal: AbortSignal | undefined,
  options: SnapCallOptions,
) => Promise<SnapCallResult>;

/** Score the roster. Returns null when Snap fails, so the caller falls back to priors. */
export async function scoreRoster(
  call: SnapCaller,
  roster: readonly RosterEntry[],
  input: ScoreInput,
  options: SnapCallOptions,
  signal?: AbortSignal,
): Promise<ScoreResult | null> {
  try {
    const { data, costUsd, estimatedTokens } = await call(
      buildScoringState(input),
      buildScoringQuestions(roster),
      [],
      signal,
      options,
    );
    const scores: Record<string, number> = {};
    for (const entry of roster) {
      const value = Number(data.answers?.[`can_${entry.key}`]?.noul);
      if (Number.isFinite(value)) scores[entry.key] = value;
    }
    if (Object.keys(scores).length === 0) return null;
    return { scores, turns: expectedTurns(data.answers?.turns), costUsd, inputTokens: estimatedTokens };
  } catch {
    return null;
  }
}

export function priorScores(roster: readonly RosterEntry[]): Record<string, number> {
  return Object.fromEntries(roster.map((entry) => [entry.key, entry.prior]));
}

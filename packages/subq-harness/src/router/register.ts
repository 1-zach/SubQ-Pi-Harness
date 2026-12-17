// ---------------------------------------------------------------------------
// Registers the `subq-router/auto` virtual model. Called by the root harness
// activation only (see runtime/process-state.ts): a second registration would
// replace this one and break routing for the parent after a child exits.
//
// route() runs with the root's ctx even for subagent requests, so it never
// reads ctx.sessionManager for request data: it uses request.messages,
// request.state, and the process-wide state (ledger, cap, mode, health,
// price overrides, pending failure signals).
// ---------------------------------------------------------------------------

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { callSubQSnap } from "../snap.ts";
import { emit, processState } from "../runtime/process-state.ts";
import { recordUsage, snapUsageRecord } from "../runtime/usage.ts";
import { findPreset } from "./presets.ts";
import { decide, freshState, type RouterState } from "./engine.ts";
import { appendWithRotation } from "./log-file.ts";
import { mergeHealth } from "./health-store.ts";
import { childHintFor, parseRouteHint, tierAtLeast, type RouteHint } from "./hints.ts";
import { blocks, estimateTokens, lastUserIndex, overheadTokensFor, promptTokens, recentActivity, textOf, type Msg } from "./messages.ts";
import { effectiveMode, isModelAllowed, shortMode, type ModeSpec } from "./mode.ts";
import { priceFactor, scalePrices } from "./pricing.ts";
import { rankCandidates, type Candidate, type RankResult } from "./rank.ts";
import { loadRoster, type RosterEntry } from "./roster.ts";
import { priorScores, scoreRoster } from "./scoring.ts";

export const ROUTER_PROVIDER = "subq-router";
export const ROUTER_ID = "auto";
export const ROUTER_SNAP_MODEL = "subq-snap-1.3";

export interface RouterOptions {
  agentDir: string;
  /** Resolves the SubQ key (env first, then auth.json). */
  snapKey: () => string | undefined;
  /** Decision log (JSONL). */
  logPath: string;
  rosterFile?: string;
  floor: number;
  /** System prompt + tool declarations before the first response. */
  overheadTokens: number;
  snapEndpoint?: string;
  now?: () => number;
}

export interface RouterHandle {
  setFloor(value: number): void;
  floor(): number;
  /** Last decision, for /router status. */
  last(): { pick?: string; why?: string; rank?: RankResult; state?: RouterState; hint?: RouteHint; mode?: ModeSpec; provider?: string; modelId?: string };
  roster(): RosterEntry[];
  currentMode(): ModeSpec;
}

const mergeCooldowns = mergeHealth;

/** Effective provider mode: the harness mode, narrowed to subq-only by a preset that asks for it. */
export function modeNow(t: number): ModeSpec {
  const ps = processState();
  const mode = effectiveMode(ps.sessionMode, ps.savedMode, t);
  const preset = findPreset(ps.sessionPreset ?? ps.savedPreset);
  if (preset?.subqOnly && mode.name === "auto") return { name: "subq-only" };
  return mode;
}

/** Subagent requests use their agent hint; root requests use the active preset's hint. */
export function effectiveHint(agentHint: RouteHint, entries: readonly RosterEntry[]): RouteHint {
  if (agentHint.agent) return agentHint;
  const ps = processState();
  const preset = findPreset(ps.sessionPreset ?? ps.savedPreset);
  return { ...preset?.hint(entries, ps.tier3), ...agentHint };
}

/**
 * Rank physical models for an ad-hoc task (snap_route_task, delegate tools)
 * under the current mode, without routing a request. One Snap call; priors
 * when Snap is unavailable.
 */
/** Run work after failure notes were drained; restore them if it throws. */
export async function guardDrainedFailures<T, N>(notes: N[], drained: N[], work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    notes.unshift(...drained);
    throw error;
  }
}

export async function rankForTask(
  ctx: ExtensionContext,
  opts: { rosterFile?: string; snapKey: () => string | undefined; floor: number; snapEndpoint?: string },
  task: string,
  signal?: AbortSignal,
  extra: { contextTokens?: number; minTier?: RouteHint["tier"] } = {},
): Promise<{ chain: RankResult["chain"]; source: "snap" | "prior"; snapUsd: number; snapTokens: number }> {
  const ps = processState();
  const t = Date.now();
  const mode = modeNow(t);
  const allowed = [...ps.extraRoster, ...loadRoster(opts.rosterFile)].filter((e) => isModelAllowed(mode, e.provider, e.modelId));
  // A minimum tier narrows the choice, but never to nothing (the mode wins).
  const tiered = extra.minTier ? allowed.filter((e) => tierAtLeast(e.tier, extra.minTier!)) : allowed;
  const entries = tiered.length ? tiered : allowed;
  const contextTokens = extra.contextTokens ?? 30_000;
  const candidates: Candidate[] = entries.map((entry) => {
    const model = ctx.modelRegistry.find(entry.provider, entry.modelId) as any;
    const factor = priceFactor(ps.priceOverrides, entry.provider, entry.modelId, t);
    return {
      key: entry.key,
      provider: entry.provider,
      modelId: entry.modelId,
      contextWindow: model?.contextWindow,
      maxTokens: model?.maxTokens,
      input: model?.input,
      cost: model?.cost ? scalePrices(model.cost, factor) : undefined,
      hasAuth: model ? ctx.modelRegistry.hasConfiguredAuth(model) : false,
    };
  });
  // Nothing to rank with a single allowed model: skip the Snap call.
  const scored = entries.length <= 1 ? null : await scoreRoster(
    callSubQSnap,
    entries,
    { task: task.slice(0, 6_000), contextTokens, needsImage: false, failureNotes: [] },
    { apiKey: opts.snapKey(), model: ROUTER_SNAP_MODEL, timeoutMs: 8_000, maxRetries: 1, ...(opts.snapEndpoint ? { endpoint: opts.snapEndpoint } : {}) },
    signal,
  );
  const snapUsd = (scored?.costUsd ?? 0) * priceFactor(ps.priceOverrides, "subq", ROUTER_SNAP_MODEL, t);
  if (snapUsd > 0) ps.ledger.addSnapCost(snapUsd); // mutate-ignore: addSnapCost already ignores a non-positive cost
  const { chain } = rankCandidates({
    candidates,
    scores: scored?.scores ?? priorScores(entries),
    turns: scored?.turns ?? 7,
    contextTokens,
    needsImage: false,
    floor: opts.floor,
    budgetRemainingUsd: Math.max(0, ps.capUsd - ps.ledger.total()),
    cooldowns: ps.health,
    now: t,
  });
  return { chain, source: scored ? "snap" : "prior", snapUsd, snapTokens: scored?.inputTokens ?? 0 };
}

export function registerRouter(pi: ExtensionAPI, opts: RouterOptions): RouterHandle {
  const now = opts.now ?? (() => Date.now());
  let floor = opts.floor;
  let last: ReturnType<RouterHandle["last"]> = {};

  const roster = (): RosterEntry[] => [...processState().extraRoster, ...loadRoster(opts.rosterFile)];
  const currentMode = (): ModeSpec => modeNow(now());

  let logBytes: number | undefined;
  const log = (entry: Record<string, unknown>) => {
    try {
      // Bounded: the decision log rotates at 10 MB and keeps one backup.
      logBytes = appendWithRotation(opts.logPath, JSON.stringify({ t: new Date(now()).toISOString(), ...entry }) + "\n", { size: logBytes });
    } catch {
      // Logging never breaks routing.
    }
  };

  /** Catalog candidates allowed by the mode, priced with active overrides, narrowed by the agent hint. */
  const candidatesFor = (ctx: ExtensionContext, entries: RosterEntry[], mode: ModeSpec, hint: RouteHint): Candidate[] => {
    const ps = processState();
    const t = now();
    const all: Array<Candidate & { tier?: RosterEntry["tier"] }> = [];
    for (const entry of entries) {
      if (!isModelAllowed(mode, entry.provider, entry.modelId)) continue;
      const model = ctx.modelRegistry.find(entry.provider, entry.modelId) as any;
      const factor = priceFactor(ps.priceOverrides, entry.provider, entry.modelId, t);
      all.push({
        key: entry.key,
        provider: entry.provider,
        modelId: entry.modelId,
        contextWindow: model?.contextWindow,
        maxTokens: model?.maxTokens,
        input: model?.input,
        cost: model?.cost ? scalePrices(model.cost, factor) : undefined,
        hasAuth: model ? ctx.modelRegistry.hasConfiguredAuth(model) : false,
        tier: entry.tier,
      });
    }
    const imageOk = (c: Candidate) => (c.input ?? []).includes("image");
    let narrowed = hint.requireImage ? all.filter(imageOk) : all;
    if (hint.tier) narrowed = narrowed.filter((c) => tierAtLeast(c.tier, hint.tier!));
    if (hint.prefer?.length) {
      const preferred = narrowed.filter((c) => hint.prefer!.includes(c.key));
      if (preferred.some((c) => c.hasAuth && c.contextWindow !== undefined)) narrowed = preferred;
    }
    // A hint never leaves the request with nothing to route to: fall back to the mode's allow-list.
    return narrowed.some((c) => c.hasAuth && c.contextWindow !== undefined) ? narrowed : all;
  };

  pi.registerVirtualModel<RouterState>({
    provider: ROUTER_PROVIDER,
    id: ROUTER_ID,
    name: "Auto (SubQ cost-aware failover)",
    thinkingLevels: ["minimal", "low", "medium", "high", "xhigh"],
    contextWindow: 4_000_000,
    maxTokens: 128_000,
    input: ["text", "image"],
    async route(request, ctx) {
      const ps = processState();
      const t = now();
      const total = ps.ledger.total();
      if (total >= ps.capUsd) {
        throw new Error(
          `BUDGET_EXHAUSTED: session spend $${total.toFixed(4)} reached the cap ($${ps.capUsd.toFixed(2)}). Raise it with /budget.`,
        );
      }

      const messages = request.messages as unknown as Msg[];
      const entries = roster();
      const hint = effectiveHint(childHintFor(messages, processState().childHints) ?? parseRouteHint(messages), entries);
      const mode = currentMode();

      // pin: exactly one model, no ranking and no failover.
      if (mode.name === "pin" && mode.pin) { // mutate-ignore: a ModeSpec carries pin only with name pin (validateModeSpec)
        const [provider = "", ...rest] = mode.pin.split("/");
        const model = ctx.modelRegistry.find(provider, rest.join("/"));
        if (!model) throw new Error(`subq-router: pinned model ${mode.pin} is not in the catalog`);
        if (!ctx.modelRegistry.hasConfiguredAuth(model)) throw new Error(`subq-router: pinned model ${mode.pin} has no credentials`);
        last = { pick: mode.pin, why: `${request.reason}: pinned`, mode, hint };
        log({ reason: request.reason, pick: mode.pin, why: "pinned", mode: shortMode(mode), agent: hint.agent });
        return { model, thinkingLevel: request.thinkingLevel };
      }

      const userAt = lastUserIndex(messages);
      const lastUser = userAt >= 0 ? messages[userAt] : undefined;
      const stored = request.state ?? freshState();
      const state: RouterState = { ...stored, cooldowns: mergeCooldowns(ps.health, stored.cooldowns) };
      const drained = ps.pendingFailures.splice(0, ps.pendingFailures.length);
      // decide() can throw (no usable model, catalog miss): the notes must come back
      // then, or the router silently forgets why models failed.
      const decideGuarded = (work: () => ReturnType<typeof decide>) => guardDrainedFailures(ps.pendingFailures, drained, work);
      // The fixed overhead constant is too small for a tool-heavy session: raise
      // it to what the last response actually billed beyond the visible text.
      const contextTokens = Math.max(promptTokens(messages, overheadTokensFor(opts.overheadTokens, ps.lastPromptTokens, estimateTokens(messages))), hint.minContext ?? 0);

      const decision: Awaited<ReturnType<typeof decide>> = await decideGuarded(() => decide(
        {
          reason: request.reason,
          state,
          previous: request.previous ? { provider: request.previous.model.provider, modelId: request.previous.model.id } : undefined,
          failed: request.failed
            ? {
                provider: request.failed.model.provider,
                modelId: request.failed.model.id,
                errorMessage: request.failed.message.errorMessage,
                contextWindow: request.failed.model.contextWindow,
              }
            : undefined,
          contextTokens,
          needsImage: Boolean(hint.requireImage) || blocks(lastUser?.content).some((b) => b?.type === "image"),
          task: textOf(lastUser).slice(0, 6_000) || "(no user text)",
          recentActivity: recentActivity(messages, userAt >= 0 ? userAt : messages.length),
          pending: drained,
          signal: request.signal,
        },
        {
          roster: entries,
          candidates: () => candidatesFor(ctx, entries, mode, hint),
          score: (input, signal) =>
            scoreRoster(
              callSubQSnap,
              entries.filter((e) => isModelAllowed(mode, e.provider, e.modelId)),
              input,
              {
                apiKey: opts.snapKey(),
                model: ROUTER_SNAP_MODEL,
                timeoutMs: 8_000,
                maxRetries: 1,
                ...(opts.snapEndpoint ? { endpoint: opts.snapEndpoint } : {}),
              },
              signal,
            ),
          floor: hint.floor ?? floor,
          budgetRemainingUsd: () => Math.min(Math.max(0, ps.capUsd - ps.ledger.total()), hint.maxUsdPerAttempt ?? Number.POSITIVE_INFINITY),
          now,
        },
      ));

      if (decision.state) ps.health = mergeCooldowns(ps.health, decision.state.cooldowns);
      if (decision.snap) {
        const charged = decision.snap.costUsd * priceFactor(ps.priceOverrides, "subq", ROUTER_SNAP_MODEL, t);
        ps.ledger.addSnapCost(charged);
        recordUsage(pi, snapUsageRecord(decision.snap.inputTokens, charged, "router ranking"));
      }

      const model = ctx.modelRegistry.find(decision.provider, decision.modelId);
      if (!model) throw new Error(`subq-router: ${decision.provider}/${decision.modelId} is not in the catalog`);

      const pick = decision.key ?? `${decision.provider}/${decision.modelId}`;
      last = { pick, why: decision.why, rank: decision.rank ?? last.rank, state: decision.state ?? last.state, hint, mode, provider: decision.provider, modelId: decision.modelId };

      log({
        reason: request.reason,
        pick,
        why: decision.why,
        mode: shortMode(mode),
        agent: hint.agent,
        thinking: request.thinkingLevel,
        failed: request.failed ? `${request.failed.model.provider}/${request.failed.model.id}: ${(request.failed.message.errorMessage ?? "").slice(0, 200)}` : undefined,
        pendingAbsorbed: drained.length ? drained.map((d) => `${d.key}:${d.kind}`) : undefined,
        source: decision.state?.source,
        turns: request.reason === "user" && decision.state?.turns !== undefined ? +decision.state.turns.toFixed(1) : undefined,
        snap: decision.snap,
        contextTokens,
        chain: decision.rank?.chain.map((r) => `${r.key} p=${r.pSuccess.toFixed(3)} $${r.attemptUsd.toFixed(4)}${r.aboveFloor ? "" : " (below floor)"}`),
        dropped: decision.rank?.dropped.map((d) => `${d.key}: ${d.reason}`),
      });

      const summary = {
        reason: request.reason,
        pick,
        why: decision.why,
        mode: shortMode(mode),
        preset: hint.agent ? undefined : (processState().sessionPreset ?? processState().savedPreset),
        agent: hint.agent,
        source: decision.state?.source,
        contextTokens,
        chain: decision.rank?.chain.slice(0, 5).map((r) => ({ key: r.key, p: +r.pSuccess.toFixed(3), usd: +r.attemptUsd.toFixed(4), aboveFloor: r.aboveFloor })),
      };
      emit({ type: "decision", data: summary });
      // Transcript record for root user turns only (subagent requests carry an agent tag).
      if (!hint.agent && request.reason === "user") {
        try {
          pi.appendEntry("subq-router-decision", summary);
        } catch {
          // Never fail a request over a transcript entry.
        }
      }

      return { model, thinkingLevel: request.thinkingLevel, state: decision.state };
    },
  });

  return {
    setFloor: (value) => {
      floor = value;
    },
    floor: () => floor,
    last: () => last,
    roster,
    currentMode,
  };
}

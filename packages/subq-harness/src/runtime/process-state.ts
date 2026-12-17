// ---------------------------------------------------------------------------
// Per-process harness state shared by the root session and its subagents.
//
// @tintinweb/pi-subagents runs children in the same process and re-runs every
// global extension factory for each child, with a fresh pi.events bus. The
// only channel parent and child share is globalThis, so everything that must
// be process-wide lives here: the spend ledger, the cap, router health
// (cooldowns), the active harness mode, failure signals for the router, and
// the root's confirmation bridge.
//
// The first harness activation in a process claims the root slot (and alone
// registers the virtual model, owns flags, the status UI, the orchestrator
// lock and ledger persistence). Later activations are children (subagents) and
// only run guards that check the shared ledger and mode. The root releases the
// slot on session_shutdown, so /reload, /new and /fork re-claim it cleanly.
// ---------------------------------------------------------------------------

import { HarnessLedger } from "../ledger.ts";
import type { CooldownMap } from "../router/failover.ts";
import type { FailureNote } from "../router/engine.ts";
import type { ModeSpec } from "../router/mode.ts";
import type { PriceOverride } from "../router/pricing.ts";
import type { RosterEntry } from "../router/roster.ts";

export const HARNESS_VERSION = "2.1.0";
const STATE_KEY = Symbol.for("subq-harness:process/v2");

export type Role = "root" | "child" | "duplicate";

/** State changes broadcast to the HUD and the local web panel. */
export type HarnessEvent =
  | { type: "decision"; data: Record<string, unknown> }
  | { type: "ledger" }
  | { type: "mode" }
  | { type: "guard"; data: { tool: string; reason: string; blocked: boolean } };

export function emit(event: HarnessEvent): void {
  for (const listener of processState().listeners) {
    try {
      listener(event);
    } catch {
      // A broken listener never affects routing or guards.
    }
  }
}

export interface ProcessState {
  version: string;
  /** Token of the activation that owns the root slot, if any. */
  rootToken?: symbol;
  ledger: HarnessLedger;
  /** Spend cap in USD (Infinity = uncapped). Written by the root. */
  capUsd: number;
  /** Provider/model cooldowns, shared by every router decision in the process. */
  health: CooldownMap;
  /** Mode set for this session (/harness-mode without --save, or --harness-mode). */
  sessionMode?: ModeSpec;
  /** Mode saved in settings.json (subqHarness.mode). */
  savedMode?: ModeSpec;
  /** Execution preset for the root conversation (session, else saved). */
  sessionPreset?: string;
  savedPreset?: string;
  /** Frontier escalation target chosen with /tier3 (roster key). */
  tier3?: string;
  /** Orchestrator lock as resolved for the root (presets may force it on). */
  lock: boolean;
  /** Listeners notified when routing or ledger state changes (HUD, web panel). */
  listeners: Set<(event: HarnessEvent) => void>;
  priceOverrides: PriceOverride[];
  /** Failures seen outside route(), drained by the next routing decision. */
  pendingFailures: FailureNote[];
  /** Child task text → route hint, registered by each child at before_agent_start. */
  childHints: Map<string, import("../router/hints.ts").RouteHint>;
  /** Extra roster entries (test fixtures only). */
  extraRoster: RosterEntry[];
  /** Risky-command rule labels relaxed by the operator (global settings / env). */
  riskAllow?: string[];
  /** Prompt tokens the provider billed for the root's last request (input + cache). */
  lastPromptTokens?: number;
  /** Opt-in OS sandbox in force for bash and file tools ("bwrap" or unset). */
  sandbox?: string;
  /** Extra writable paths of that sandbox. */
  sandboxWritable?: string[];
  /** Whether that sandbox keeps network access (default true). */
  sandboxNetwork?: boolean;
  /** How many `verify` steps may run at once (default 1 = serial). */
  verifyParallel?: number;
  /** The test command used by the opt-in test-impact runner. */
  testCommand?: string;
  /** How long a risky-command confirmation waits for a human (ms, always > 0). */
  confirmTimeoutMs?: number;
  /** Ask the root's UI to confirm something; undefined when the root has no UI. */
  confirm?: (title: string, message: string) => Promise<import("../risk.ts").ConfirmAnswer>;
  /** Stall watchdog limits, read by the process-wide fetch wrapper on every request; undefined = off. */
  stallWatch?: import("./stall-watchdog.ts").StallWatchdogOptions;
  /** The global fetch is wrapped (once per process: subagent activations must not wrap it again). */
  stallWatchInstalled?: boolean;
}

export function processState(): ProcessState {
  const g = globalThis as unknown as Record<symbol, ProcessState | undefined>;
  let state = g[STATE_KEY];
  if (!state) {
    state = {
      version: HARNESS_VERSION,
      ledger: new HarnessLedger(),
      capUsd: Number.POSITIVE_INFINITY,
      health: {},
      priceOverrides: [],
      pendingFailures: [],
      extraRoster: [],
      childHints: new Map(),
      lock: false,
      listeners: new Set(),
    };
    g[STATE_KEY] = state;
  }
  return state;
}

/**
 * Claim the root slot for this activation if it is free. Returns true when this
 * activation is now the root. A slot held by a different harness version is
 * never taken over.
 */
export function claimRoot(token: symbol): boolean {
  const state = processState();
  if (state.version !== HARNESS_VERSION) return false;
  if (state.rootToken && state.rootToken !== token) return false;
  state.rootToken = token;
  return true;
}

export function isRoot(token: symbol): boolean {
  return processState().rootToken === token;
}

/** Release the root slot (only by its owner) and reset per-session data. */
export function releaseRoot(token: symbol): void {
  const state = processState();
  if (state.rootToken !== token) return;
  state.rootToken = undefined;
  state.sessionMode = undefined;
  state.sessionPreset = undefined;
  state.tier3 = undefined;
  state.childHints.clear();
  state.lock = false;
  state.confirm = undefined;
  state.pendingFailures = [];
  // The billed prompt size belongs to the session that measured it: keeping it
  // makes the next session's first request look huge.
  state.lastPromptTokens = undefined;
}

/**
 * Role of a non-root activation. Children (subagents) never have a UI; an
 * activation with a UI that is not the root is a second copy of the harness
 * loaded into the same session and must stay inert.
 */
export function classifyNonRoot(hasUI: boolean): Role {
  return hasUI ? "duplicate" : "child";
}

/** Name from the `<active_agent name="X"/>` tag pi-subagents puts in a child's system prompt. */
export function activeAgentName(systemPrompt: string): string | undefined {
  const matches = [...systemPrompt.matchAll(/<active_agent name="([^"]+)"\s*\/>/g)];
  return matches.at(-1)?.[1];
}

/** Test helper: drop the process state entirely. */
export function resetProcessStateForTests(): void {
  const g = globalThis as unknown as Record<symbol, ProcessState | undefined>;
  delete g[STATE_KEY];
}

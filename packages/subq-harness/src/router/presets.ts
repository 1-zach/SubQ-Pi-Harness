// ---------------------------------------------------------------------------
// Execution presets: one-click routing styles layered on the router.
//
// A preset shapes how the ROOT conversation is routed (subagents keep their own
// agent hints). It never widens the provider allow-list of the harness mode;
// `pure_subq_audit` additionally switches the mode to subq-only, and the
// read-only presets turn on the orchestrator lock.
// ---------------------------------------------------------------------------

import type { RouteHint } from "./hints.ts";
import type { RosterEntry } from "./roster.ts";

export type PresetName =
  | "fast_direct"
  | "savant_anchor"
  | "frontier_lead"
  | "pure_subq_audit"
  | "browser_qa"
  | "plan_readonly";

export interface Preset {
  name: PresetName;
  description: string;
  /** Switch the harness mode to subq-only while the preset is active. */
  subqOnly?: boolean;
  /** Turn on the orchestrator lock (edits only under _workspace/). */
  lock?: boolean;
  hint: (roster: readonly RosterEntry[], tier3?: string) => RouteHint;
}

export const PRESETS: readonly Preset[] = [
  {
    name: "fast_direct",
    description: "Cheapest capable model first; escalates only on failure",
    hint: (roster) => ({ prefer: roster.filter((e) => e.tier === "cheap").map((e) => e.key), floor: 0.6 }),
  },
  {
    name: "savant_anchor",
    description: "Keep the main thread on Savant (4M context); others only on failover",
    hint: () => ({ prefer: ["savant"] }),
  },
  {
    name: "frontier_lead",
    description: "Frontier models lead; /tier3 picks which one goes first",
    hint: (_roster, tier3) => ({ tier: "frontier", floor: 0.7, ...(tier3 ? { prefer: [tier3] } : {}) }),
  },
  {
    name: "pure_subq_audit",
    description: "SubQ only and read-only: audits and reviews without spending elsewhere",
    subqOnly: true,
    lock: true,
    hint: () => ({}),
  },
  {
    name: "browser_qa",
    description: "Image-capable models for screenshot and UI verification",
    hint: () => ({ requireImage: true }),
  },
  {
    name: "plan_readonly",
    description: "Plan without editing: orchestrator lock on, writes only to _workspace/",
    lock: true,
    hint: () => ({}),
  },
];

export function findPreset(name: string | undefined): Preset | undefined {
  if (!name) return undefined;
  const n = name.trim().toLowerCase().replace(/-/g, "_");
  return PRESETS.find((p) => p.name === n);
}

/** Frontier escalation targets the /tier3 command knows about (roster keys). */
export const TIER3_CHOICES: ReadonlyArray<{ key: string; label: string; unavailable?: boolean }> = [
  { key: "kimi", label: "Kimi K3.1 Pro (DeepInfra)" },
  { key: "glm", label: "GLM-5.3 (DeepInfra)" },
  { key: "opus55", label: "Claude Opus 5.5 (Anthropic)" },
  { key: "fable52", label: "Claude Fable 5.2 (Anthropic)" },
  { key: "ergo", label: "Amazon Ergo 1.0 (Bedrock)", unavailable: true },
];

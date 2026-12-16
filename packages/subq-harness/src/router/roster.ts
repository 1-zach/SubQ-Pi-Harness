// ---------------------------------------------------------------------------
// Router roster: every model the router may pick, in a fixed order.
//
// Snap scores the whole roster on every ranking call, always in this order:
// scores shift slightly with batch order and composition, so a stable roster
// keeps decisions reproducible. Models that are not in the catalog, lack
// credentials, or do not fit are filtered out after scoring.
//
// `description` is what Snap sees. It is the main tuning knob for routing
// quality and should be calibrated against logged outcomes.
// `prior` is the success probability used when Snap is unavailable.
// ---------------------------------------------------------------------------

import * as fs from "node:fs";
import type { Tier } from "./hints.ts";

export interface RosterEntry {
  /** Stable short key used in router state, logs, and Snap question ids. */
  key: string;
  provider: string;
  modelId: string;
  description: string;
  prior: number;
  /** Capability tier for agent hints (cheap < mid < frontier). */
  tier?: Tier;
}

export const DEFAULT_ROSTER: readonly RosterEntry[] = [
  {
    key: "savant",
    tier: "mid",
    provider: "subq",
    modelId: "subq-savant-1.4",
    description:
      "SubQ Savant 1.4: 4M-token context; strongest at reading and reasoning over very large codebases and logs; moderate tool-use reliability.",
    prior: 0.55,
  },
  {
    key: "haiku55",
    tier: "cheap",
    provider: "anthropic",
    modelId: "claude-haiku-5-5",
    description:
      "Claude Haiku 5.5: small fast model; reliable on well-scoped edits, boilerplate and unit tests; weaker on deep multi-step reasoning; 1M context.",
    prior: 0.65,
  },
  {
    key: "sonnet55",
    tier: "mid",
    provider: "anthropic",
    modelId: "claude-sonnet-5-5",
    description:
      "Claude Sonnet 5.5: strong general agentic coder; reliable on multi-file features and standard bug fixes; 1M context.",
    prior: 0.8,
  },
  {
    key: "opus55",
    tier: "frontier",
    provider: "anthropic",
    modelId: "claude-opus-5-5",
    description:
      "Claude Opus 5.5: frontier reasoning and agentic coding; strong on subtle concurrency and security bugs and architecture; 1M context.",
    prior: 0.9,
  },
  {
    key: "fable52",
    tier: "frontier",
    provider: "anthropic",
    modelId: "claude-fable-5-2",
    description:
      "Claude Fable 5.2: the most capable model; highest success on the hardest problems; 1M context.",
    prior: 0.95,
  },
  {
    key: "dsflash",
    tier: "cheap",
    provider: "deepinfra",
    modelId: "deepseek-ai/DeepSeek-V4.1-Flash",
    description:
      "DeepSeek V4.1 Flash: cheap fast open-weight model; good at routine edits and boilerplate; weaker on subtle bugs; 1M context.",
    prior: 0.6,
  },
  {
    key: "dsflash-direct",
    tier: "cheap",
    provider: "deepseek",
    modelId: "deepseek-v4.1-flash",
    description:
      "DeepSeek V4.1 Flash: cheap fast open-weight model; good at routine edits and boilerplate; weaker on subtle bugs; 128K context.",
    prior: 0.6,
  },
  {
    key: "kimi",
    tier: "frontier",
    provider: "deepinfra",
    modelId: "moonshotai/Kimi-K3.1-Pro",
    description:
      "Kimi K3.1 Pro: frontier open-weight model; strong at hard debugging and multi-file refactors; multimodal; 1M context.",
    prior: 0.85,
  },
  {
    key: "glm",
    tier: "mid",
    provider: "deepinfra",
    modelId: "zai-org/GLM-5.3",
    description:
      "GLM-5.3: agentic open-weight model; solid on multi-file features; text only; 1M context.",
    prior: 0.75,
  },
  {
    key: "mimo",
    tier: "mid",
    provider: "deepinfra",
    modelId: "XiaomiMiMo/MiMo-V2.6-Pro",
    description:
      "MiMo V2.6 Pro: multimodal open-weight model; good at screenshot and visual UI debugging; 1M context.",
    prior: 0.6,
  },
];

export function rosterKeyFor(
  roster: readonly RosterEntry[],
  provider: string,
  modelId: string,
): string | undefined {
  return roster.find((entry) => entry.provider === provider && entry.modelId === modelId)?.key;
}

/**
 * Load the roster from a JSON file (an array of RosterEntry), falling back to
 * DEFAULT_ROSTER when the file is missing or invalid. Order is preserved: Snap
 * scores are slightly order-sensitive, so keep the file's order stable.
 */
function parseRoster(raw: unknown): RosterEntry[] | undefined {
  const list = Array.isArray(raw) ? raw : (raw as { roster?: unknown } | undefined)?.roster;
  if (!Array.isArray(list)) return undefined;
  const valid = list.filter(
    (e: any) =>
      e && typeof e.key === "string" && typeof e.provider === "string" && typeof e.modelId === "string" &&
      typeof e.description === "string" && typeof e.prior === "number",
  ) as RosterEntry[];
  // A duplicate key makes the second entry unreachable (the retry exclusion is
  // keyed) and `current` ambiguous: keep the first, which is the listed winner.
  const seen = new Set<string>();
  const unique = valid.filter((e) => (seen.has(e.key) ? false : (seen.add(e.key), true)));
  return unique.length ? unique : undefined;
}

export function loadRoster(file: string | undefined): RosterEntry[] {
  if (!file) return [...DEFAULT_ROSTER];
  try {
    return parseRoster(JSON.parse(fs.readFileSync(file, "utf8"))) ?? [...DEFAULT_ROSTER];
  } catch {
    return [...DEFAULT_ROSTER];
  }
}

/**
 * Why a roster file was ignored, or undefined when it is absent or usable.
 * Falling back silently would change every routing decision with no word.
 */
export function rosterFileProblem(file: string | undefined): string | undefined {
  if (!file) return undefined;
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : `cannot read ${file}: ${(error as Error).message}`;
  }
  try {
    return parseRoster(JSON.parse(text)) ? undefined : `${file}: expected a non-empty array of roster entries (or {roster: [...]})`;
  } catch (error) {
    return `${file} is not valid JSON: ${(error as Error).message}`;
  }
}

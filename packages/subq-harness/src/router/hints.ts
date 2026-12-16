// ---------------------------------------------------------------------------
// Routing hints from agent definitions.
//
// route() runs with the root's context even for subagent requests, so the
// only way to know which agent a request belongs to is its system prompt.
// pi-subagents starts every child system prompt with
// `<active_agent name="X"/>`; an agent body may add
//   <subq-route tier="frontier" floor="0.85" prefer="opus55,fable52" minContext="2000000" maxUsdPerAttempt="0.5"/>
// Only messages[0] with role "system" is parsed, never user or tool text, so a
// prompt cannot inject a hint. Hints narrow choices inside the mode's
// allow-list and are ignored when they would leave nothing to route to.
// ---------------------------------------------------------------------------

export type Tier = "cheap" | "mid" | "frontier";

export interface RouteHint {
  agent?: string;
  tier?: Tier;
  floor?: number;
  prefer?: string[];
  minContext?: number;
  maxUsdPerAttempt?: number;
  /** Route only to image-capable models (presets such as browser_qa). */
  requireImage?: boolean;
}

const TIER_RANK: Record<Tier, number> = { cheap: 0, mid: 1, frontier: 2 };

export function tierAtLeast(entryTier: Tier | undefined, minimum: Tier): boolean {
  return TIER_RANK[entryTier ?? "mid"] >= TIER_RANK[minimum];
}

function systemText(messages: readonly { role: string; content?: unknown }[]): string {
  const first = messages[0];
  if (!first || first.role !== "system") return "";
  const c = first.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((b: any) => (b?.type === "text" ? String(b.text ?? "") : "")).join("\n");
  return "";
}

function attr(tag: string, name: string): string | undefined {
  // Exactly this attribute: \b would also match "data-tier" when looking for "tier".
  return new RegExp(`(?:^|\\s)${name}\\s*=\\s*"([^"]*)"`).exec(tag)?.[1];
}

function userText(c: unknown): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((b: any) => (b?.type === "text" ? String(b.text ?? "") : "")).join("\n");
  return "";
}

/** Key under which a child's task text is registered (see childHintFor). */
export function hintKey(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 2_000);
}

/**
 * Hint for a request from a subagent: route() does not receive the system
 * prompt, so each child harness instance registers its hint (parsed from its
 * own system prompt at before_agent_start) under its task text, and the router
 * looks the task up among the request's user messages (newest first, so a
 * child that inherited the parent conversation still matches its own task).
 */
export function childHintFor(
  messages: readonly { role: string; content?: unknown }[],
  registry: ReadonlyMap<string, RouteHint>,
): RouteHint | undefined {
  if (registry.size === 0) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m === undefined || m.role !== "user") continue;
    const hit = registry.get(hintKey(userText(m.content)));
    if (hit) return hit;
  }
  return undefined;
}

export function parseRouteHint(messages: readonly { role: string; content?: unknown }[]): RouteHint {
  return parseRouteHintText(systemText(messages));
}

/** Parse <active_agent> and <subq-route .../> tags out of a system prompt. */
export function parseRouteHintText(text: string): RouteHint {
  if (!text) return {};
  const hint: RouteHint = {};
  const agents = [...text.matchAll(/<active_agent name="([^"]+)"\s*\/>/g)];
  if (agents.length) hint.agent = agents.at(-1)![1];
  const tag = [...text.matchAll(/<subq-route\b[^>]*\/>/g)].at(-1)?.[0];
  if (!tag) return hint;
  const tier = attr(tag, "tier");
  if (tier === "cheap" || tier === "mid" || tier === "frontier") hint.tier = tier;
  const floor = Number(attr(tag, "floor"));
  if (Number.isFinite(floor) && floor >= 0 && floor <= 1) hint.floor = floor;
  const prefer = attr(tag, "prefer");
  if (prefer) hint.prefer = prefer.split(",").map((s) => s.trim()).filter(Boolean);
  const minContext = Number(attr(tag, "minContext"));
  if (Number.isFinite(minContext) && minContext > 0) hint.minContext = minContext;
  const maxUsd = Number(attr(tag, "maxUsdPerAttempt"));
  if (Number.isFinite(maxUsd) && maxUsd > 0) hint.maxUsdPerAttempt = maxUsd;
  return hint;
}

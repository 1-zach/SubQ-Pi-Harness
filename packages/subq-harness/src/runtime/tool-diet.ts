// ---------------------------------------------------------------------------
// Tool diet: leave the tools a box never calls out of the declared tool set.
//
// Every model request carries the schema of every active tool. A fleet box's
// system message (2026-12-17) was 200,118 chars, about 57K tokens, before any
// work; 161,884 of them were 99 tool declarations: computer-use/browser MCP
// tools 102,606, SubagentWorkflow 25,065, Agent 10,397, ask_user_question
// 4,809, the harness's own 4,650 and Pi's built-ins 2,964. A 24 h profile of 11
// boxes (20,446 model calls) saw the computer-use tools called on one or two
// boxes and SubagentWorkflow essentially never. Opt-in: subqHarness.toolDiet,
// or PI_SUBQ_TOOL_DIET (which wins, for A/B runs):
//
//   absent, "off"                          no diet (the default)
//   { "drop": [...], "keep": [...] }        patterns; keep wins over drop
//   "mcp_computer_*;SubagentWorkflow"       a drop list separated by ";" or ","
//                                           (pi-eval --variant splits on ","),
//                                           where "!name" keeps
//
// A pattern is a tool name in which `*` matches any run of characters, the rule
// of Pi's own --tools (case-sensitive; nothing else is special). Pi's core
// tools and the harness's own tools are never dropped, whatever the patterns.
//
// When: at session_start, after every extension registered its tools at load,
// and again at before_agent_start for tools registered since (an MCP server
// that connected late). Only active tools are ever deactivated, Pi's order is
// kept, and nothing is called when nothing new matches, so every request of a
// session declares the same set and the cached prompt prefix stays valid.
// `enable_tools` (registered once the diet dropped something) re-activates
// dropped tools for the rest of the session, a resume included (the patterns
// are kept in the session); each call that activates something changes the
// declared set once, which is one prompt-cache miss.
// ---------------------------------------------------------------------------

import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { emit } from "./process-state.ts";

/** Pi's core tools: never dropped. */
export const CORE_TOOLS: ReadonlySet<string> = new Set(["read", "bash", "edit", "write", "grep", "find", "ls"]);
export const ENABLE_TOOLS = "enable_tools";
/** The harness's own tools: never dropped (a test checks that index.ts registers no other). */
export const HARNESS_TOOLS: ReadonlySet<string> = new Set([
  "snap_route_task",
  "snap_curate_files",
  "snap_verify_gate",
  "delegate_distilled_brief",
  "delegate",
  "read_many",
  "recall",
  "verify",
  ENABLE_TOOLS,
]);
/** Session entry holding enable_tools patterns, so a resumed session keeps them. */
export const ENABLE_ENTRY = "subq-tool-diet";
/** The guard events' tool label (HUD and panel). */
const GUARD = "tool-diet";
/** Budget for the dropped-tool list in enable_tools' description. */
const LIST_BUDGET = 1_500;

export interface ToolDietConfig {
  drop: string[];
  keep: string[];
}

export interface ToolDietSetting {
  /** Undefined: no diet. */
  config?: ToolDietConfig;
  /** What was not understood; the rest still applies. */
  problem?: string;
}

export function isProtected(name: string): boolean {
  return CORE_TOOLS.has(name) || HARNESS_TOOLS.has(name);
}

/** A tool-name pattern as a RegExp: `*` matches any run of characters, everything else is literal. */
export function toolPattern(pattern: string): RegExp {
  return new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
}

/** One predicate for a pattern list: exact names by lookup, the rest as patterns. */
export function patternMatcher(patterns: readonly string[]): (name: string) => boolean {
  const exact = new Set(patterns.filter((pattern) => !pattern.includes("*")));
  const globs = patterns.filter((pattern) => pattern.includes("*")).map(toolPattern);
  return (name) => exact.has(name) || globs.some((glob) => glob.test(name));
}

/**
 * The active tools the diet takes out, in their order: a drop pattern matches,
 * no keep or session-enabled pattern does, and the tool is not protected.
 */
export function planDrops(active: readonly string[], config: ToolDietConfig, enabled: readonly string[] = []): string[] {
  const dropped = patternMatcher(config.drop);
  const spared = patternMatcher([...config.keep, ...enabled]);
  return active.filter((name) => !isProtected(name) && dropped(name) && !spared(name));
}

const OFF_WORDS = new Set(["off", "0", "false", "none"]);
const ON_WORDS = new Set(["on", "1", "true", "yes"]);

function show(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Patterns from one field of the object form: a list, or a ";"/","-separated string. */
function patternList(value: unknown, field: string, problems: string[]): string[] {
  if (value === undefined || value === null) return [];
  if (typeof value === "string") return value.split(/[,;]/).map((part) => part.trim()).filter(Boolean);
  if (!Array.isArray(value)) {
    problems.push(`${field} must be a list of tool names or patterns, not ${show(value)}`);
    return [];
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim()) out.push(item.trim());
    else problems.push(`${field} entry ${show(item)} is not a tool name or pattern`);
  }
  return out;
}

function finish(config: ToolDietConfig, problems: string[]): ToolDietSetting {
  if (config.drop.length === 0 && (config.keep.length > 0 || problems.length > 0)) problems.push("no drop pattern, so there is no diet");
  const out: ToolDietSetting = config.drop.length > 0 ? { config } : {};
  if (problems.length > 0) out.problem = problems.join("; ");
  return out;
}

/**
 * Parse subqHarness.toolDiet or PI_SUBQ_TOOL_DIET: unset, "off" (also "",
 * "0", "false", "none") or false is no diet; a string is a drop list ("a;b,c",
 * "!name" keeps); an array is drop patterns; an object has `drop` and `keep`
 * (lists, or strings in the list form). A bare "on" names no tools and is
 * reported, as is anything else not understood.
 */
export function parseToolDiet(value: unknown): ToolDietSetting {
  if (value === undefined || value === null) return {};
  const scalar = typeof value === "boolean" || typeof value === "number" ? String(value) : value;
  if (typeof scalar === "string") {
    const text = scalar.trim();
    const word = text.toLowerCase();
    if (!text || OFF_WORDS.has(word)) return {};
    if (ON_WORDS.has(word)) return { problem: `"${text}" names no tools; give a drop list such as mcp_computer_*;SubagentWorkflow (no diet)` };
    const config: ToolDietConfig = { drop: [], keep: [] };
    for (const part of text.split(/[,;]/)) {
      const item = part.trim();
      if (item.startsWith("!")) {
        if (item.slice(1).trim()) config.keep.push(item.slice(1).trim());
      } else if (item) config.drop.push(item);
    }
    return finish(config, []);
  }
  const problems: string[] = [];
  if (Array.isArray(scalar)) return finish({ drop: patternList(scalar, "drop", problems), keep: [] }, problems);
  if (typeof scalar === "object") {
    const raw = scalar as Record<string, unknown>;
    for (const key of Object.keys(raw)) if (key !== "drop" && key !== "keep") problems.push(`"${key}" is not drop or keep`);
    return finish({ drop: patternList(raw.drop, "drop", problems), keep: patternList(raw.keep, "keep", problems) }, problems);
  }
  return { problem: `expected "off", a drop list or { "drop": [...], "keep": [...] }, not ${show(scalar)} (no diet)` };
}

/** The env form wins over the setting (it is what an A/B varies); an empty env value counts as unset. */
export function resolveToolDiet(env: string | undefined, setting: unknown): ToolDietSetting {
  const fromEnv = Boolean(env?.trim());
  const parsed = parseToolDiet(fromEnv ? env : setting);
  return parsed.problem ? { ...parsed, problem: `${fromEnv ? "PI_SUBQ_TOOL_DIET" : "subqHarness.toolDiet"}: ${parsed.problem}` } : parsed;
}

/** Parts joined with ", " up to a budget; what does not fit becomes "+N more". */
function withinBudget(parts: ReadonlyArray<{ text: string; count: number }>, budget: number): string {
  const shown: string[] = [];
  let used = 0;
  let rest = 0;
  for (const part of parts) {
    if (rest > 0 || (shown.length > 0 && used + part.text.length + 2 > budget)) rest += part.count;
    else {
      shown.push(part.text);
      used += part.text.length + 2;
    }
  }
  return rest > 0 ? `${shown.join(", ")}, +${rest} more` : shown.join(", ");
}

/**
 * Tool names, sorted, with a shared two-word prefix written once:
 * mcp_computer_{click,page}, SubagentWorkflow. Over the budget, groups become
 * a pattern and a count (mcp_computer_* (34)), then the tail "+N more".
 */
export function compactNames(names: readonly string[], budget = LIST_BUDGET): string {
  const groups = new Map<string, string[]>();
  for (const name of [...new Set(names)].sort()) {
    const split = /^([^_]+_+[^_]+_+)(.+)$/.exec(name);
    const prefix = split?.[1] ?? name;
    const rests = groups.get(prefix) ?? [];
    rests.push(split?.[2] ?? "");
    groups.set(prefix, rests);
  }
  const entries = [...groups].map(([prefix, rests]) => ({ prefix, rests }));
  const full = entries.map(({ prefix, rests }) => (rests.length > 1 ? `${prefix}{${rests.join(",")}}` : `${prefix}${rests[0]}`)).join(", ");
  if (full.length <= budget) return full;
  return withinBudget(
    entries.map(({ prefix, rests }) => ({ text: rests.length > 1 ? `${prefix}* (${rests.length})` : `${prefix}${rests[0]}`, count: rests.length })),
    budget,
  );
}

/** About what a tool's declaration costs in a request: its name, description and parameter schema. */
export function declarationChars(tool: { name: string; description?: string; parameters?: unknown }): number {
  let schema = 0;
  try {
    schema = JSON.stringify(tool.parameters ?? {}).length;
  } catch {
    schema = 0;
  }
  return tool.name.length + (tool.description?.length ?? 0) + schema;
}

function formatChars(chars: number): string {
  return chars >= 1_000 ? `${Math.round(chars / 1_000)}K` : String(chars);
}

export function enableToolsDescription(dropped: readonly string[]): string {
  return [
    `Re-activate tools that the harness's tool diet took out of your tool list to save context: ${compactNames(dropped)}.`,
    "Pass their names or patterns (* matches any characters, e.g. mcp_computer_*); they stay active for the rest of the session.",
    "Each call that activates tools costs one prompt-cache miss, so ask for everything the task needs in one call.",
  ].join(" ");
}

const ENABLE_PARAMS = Type.Object({
  tools: Type.Array(Type.String(), { minItems: 1, description: 'Tool names or patterns, e.g. ["mcp_computer_*"].' }),
});

export interface EnableDetails {
  activated: string[];
  alreadyActive: string[];
  unmatched: string[];
  active: string[];
}

/** The patterns enable_tools recorded on this branch of the session (all entries without a branch view). */
export function restoreEnabled(session: { getBranch?(): readonly unknown[]; getEntries?(): readonly unknown[] } | undefined): string[] {
  let entries: readonly unknown[] = [];
  try {
    entries = session?.getBranch?.() ?? session?.getEntries?.() ?? [];
  } catch {
    entries = [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    const e = entry as { type?: unknown; customType?: unknown; data?: { enable?: unknown } } | null;
    if (e?.type !== "custom" || e.customType !== ENABLE_ENTRY || !Array.isArray(e.data?.enable)) continue;
    for (const pattern of e.data.enable) {
      if (typeof pattern === "string" && pattern.trim() && !out.includes(pattern.trim())) out.push(pattern.trim());
    }
  }
  return out;
}

export type ToolDietApi = Pick<ExtensionAPI, "getActiveTools" | "getAllTools" | "setActiveTools" | "registerTool" | "appendEntry">;
export interface ToolDietContext {
  hasUI: boolean;
  ui: { notify(message: string, type?: "info" | "warning" | "error"): void };
  sessionManager?: { getBranch?(): readonly unknown[]; getEntries?(): readonly unknown[] };
}

function notify(ctx: ToolDietContext, text: string, type: "info" | "warning"): void {
  try {
    ctx.ui.notify(text, type);
  } catch {
    // UI gone
  }
}

function guard(reason: string): void {
  emit({ type: "guard", data: { tool: GUARD, reason, blocked: false } });
}

/** The diet of one session (one extension activation). */
export class ToolDiet {
  private readonly pi: ToolDietApi;
  private config: ToolDietConfig | undefined;
  private enabled: string[] = [];
  /** Every tool this activation took out of the active set. */
  private readonly dropped = new Set<string>();
  /** The description enable_tools was last registered with. */
  private description: string | undefined;
  private root = false;
  private notified = false;

  constructor(pi: ToolDietApi) {
    this.pi = pi;
  }

  /** session_start: read the setting (the env wins), restore this branch's enable_tools patterns, apply. */
  start(ctx: ToolDietContext, env: string | undefined, setting: unknown, root: boolean): void {
    const { config, problem } = resolveToolDiet(env, setting);
    this.config = config;
    this.root = root;
    if (problem && root) notify(ctx, `Tool diet: ${problem}`, "warning");
    if (!config) return;
    this.enabled = restoreEnabled(ctx.sessionManager);
    this.apply(ctx, true);
  }

  /** Take the active tools the diet drops out of the active set; report at session start and on every change. */
  apply(ctx: ToolDietContext, sessionStart = false): void {
    const config = this.config;
    if (!config) return;
    try {
      const active = this.pi.getActiveTools();
      const drops = planDrops(active, config, this.enabled);
      if (drops.length === 0 && !sessionStart) return;
      if (drops.length > 0) {
        const gone = new Set(drops);
        this.pi.setActiveTools(active.filter((name) => !gone.has(name)));
        for (const name of drops) this.dropped.add(name);
        this.registerEnableTools();
      }
      this.report(ctx);
    } catch (error) {
      // A host that cannot do this must not take the session down with it.
      this.config = undefined;
      const reason = `tool diet off: ${error instanceof Error ? error.message : String(error)}`;
      guard(reason);
      if (this.root) notify(ctx, reason, "warning");
    }
  }

  /** The root's line only: subagents share its guard ring, and one line per subagent would push real blocks out. */
  private report(ctx: ToolDietContext): void {
    if (!this.root) return;
    const active = this.pi.getActiveTools().filter((name) => name !== ENABLE_TOOLS);
    const activeSet = new Set(active);
    const inactive = this.pi.getAllTools().filter((tool) => this.dropped.has(tool.name) && !activeSet.has(tool.name));
    const chars = inactive.reduce((sum, tool) => sum + declarationChars(tool), 0);
    const reason = `tool diet: ${inactive.length} of ${active.length + inactive.length} tools inactive${inactive.length > 0 ? ` (~${formatChars(chars)} chars)` : ""}`;
    guard(reason);
    if (ctx.hasUI && inactive.length > 0 && !this.notified) {
      this.notified = true;
      notify(ctx, `${reason}; enable_tools re-activates them`, "info");
    }
  }

  /** Registered on the first drop, and again only when the set of dropped tools grows (same request boundary). */
  private registerEnableTools(): void {
    const description = enableToolsDescription([...this.dropped]);
    if (description === this.description) return;
    this.description = description;
    this.pi.registerTool({
      name: ENABLE_TOOLS,
      label: "Enable tools",
      description,
      parameters: ENABLE_PARAMS,
      // A bare string ("mcp_computer_*") is a common slip; take it as a one-element list.
      prepareArguments: (args) => {
        const tools = (args as { tools?: unknown } | null | undefined)?.tools;
        return { tools: typeof tools === "string" ? tools.split(/[\s,;]+/).filter(Boolean) : tools } as { tools: string[] };
      },
      execute: async (_toolCallId, params) => this.enable(params.tools),
    });
  }

  /** enable_tools: re-activate the dropped tools matching the patterns, and keep the patterns for the session. */
  enable(patterns: readonly string[]): AgentToolResult<EnableDetails> {
    const wanted = [...new Set(patterns.map((pattern) => pattern.trim()).filter(Boolean))];
    const before = this.pi.getActiveTools();
    if (wanted.length === 0) {
      return { content: [{ type: "text", text: 'Give tool names or patterns, e.g. ["mcp_computer_*"].' }], details: { activated: [], alreadyActive: [], unmatched: [], active: before }, isError: true };
    }
    const activeSet = new Set(before);
    const matches = patternMatcher(wanted);
    const candidates = this.pi.getAllTools().map((tool) => tool.name).filter((name) => this.dropped.has(name) && matches(name));
    const activated = candidates.filter((name) => !activeSet.has(name));
    const alreadyActive = candidates.filter((name) => activeSet.has(name));
    const unmatched = wanted.filter((pattern) => !candidates.some(patternMatcher([pattern])));
    if (activated.length > 0) {
      this.pi.setActiveTools([...before, ...activated]);
      guard(`tool diet: enable_tools re-activated ${activated.length} tool(s): ${compactNames(activated, 200)}`);
    }
    const fresh = wanted.filter((pattern) => !this.enabled.includes(pattern));
    this.enabled.push(...fresh);
    try {
      if (fresh.length > 0) this.pi.appendEntry(ENABLE_ENTRY, { enable: fresh });
    } catch {
      // not persisted: the patterns still hold for this process
    }
    const active = this.pi.getActiveTools();
    const lines = [
      activated.length > 0 ? `Activated ${activated.length} tool(s): ${compactNames(activated)}. They are in your tool list from your next step on (one prompt-cache miss).` : "",
      alreadyActive.length > 0 ? `Already active: ${compactNames(alreadyActive)}.` : "",
      unmatched.length > 0 ? `No tool the diet dropped matches: ${unmatched.join(", ")}. Dropped: ${compactNames([...this.dropped])}.` : "",
      `Active tools (${active.length}): ${compactNames(active)}.`,
    ];
    return {
      content: [{ type: "text", text: lines.filter(Boolean).join("\n") }],
      details: { activated, alreadyActive, unmatched, active },
      isError: activated.length === 0 && alreadyActive.length === 0,
    };
  }
}

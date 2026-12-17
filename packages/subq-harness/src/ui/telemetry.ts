// ---------------------------------------------------------------------------
// Telemetry for the HUD widget and the /router-ui panel: ring buffers of
// routing decisions and guard events, plus a plain-text HUD (no ANSI escapes,
// at most 3 lines) that is rebuilt only on state transitions.
// ---------------------------------------------------------------------------

import { execFileSync } from "node:child_process";
import { processState, type HarnessEvent } from "../runtime/process-state.ts";
import { describeMode, isExpired, shortMode } from "../router/mode.ts";
import { PRESETS, TIER3_CHOICES } from "../router/presets.ts";
import { modeNow } from "../router/register.ts";

const RING = 50;

export interface Telemetry {
  decisions: Array<Record<string, unknown>>;
  guards: Array<{ tool: string; reason: string; at: number; blocked: boolean }>;
  /** Streams the stall watchdog cut since the HUD started (counted here: the guard ring forgets). */
  stalls?: number;
  dispose(): void;
}

export function createTelemetry(onChange: (event: HarnessEvent) => void): Telemetry {
  const t: Telemetry = {
    decisions: [],
    guards: [],
    dispose: () => {
      processState().listeners.delete(listener);
    },
  };
  const listener = (event: HarnessEvent) => {
    if (event.type === "decision") {
      t.decisions.push({ ...event.data, at: Date.now() });
      if (t.decisions.length > RING) t.decisions.shift();
    } else if (event.type === "guard") {
      t.guards.push({ tool: event.data.tool, reason: event.data.reason, at: Date.now(), blocked: event.data.blocked !== false });
      if (t.guards.length > RING) t.guards.shift();
      if (event.data.tool === "stall-watchdog") t.stalls = (t.stalls ?? 0) + 1;
    }
    onChange(event);
  };
  processState().listeners.add(listener);
  return t;
}

function fmtTokens(n: unknown): string {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return "-";
  // Round first, then choose the unit: 999_600 rounds to 1000K, not 1M, otherwise.
  if (v >= 999_500) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${Math.round(v / 1000)}K`;
  return String(Math.round(v));
}

interface HudSegment {
  text: string;
  /** Lower is more important: the highest number is dropped first when the line is too wide. */
  priority: number;
}

/**
 * Join segments with " · " within `width` columns: drop the least important
 * segment (the later one on a tie) until it fits, then cut with an ellipsis.
 * Without a width (tests, a non-TTY) nothing is dropped or cut.
 */
export function fitLine(segments: HudSegment[], width?: number): string {
  const join = (list: HudSegment[]) => list.map((s) => s.text).join(" · ");
  if (!width || width <= 0) return join(segments);
  const kept = [...segments];
  while (kept.length > 1 && join(kept).length > width) {
    let worst = 0;
    for (let i = 1; i < kept.length; i++) if ((kept[i]?.priority ?? 0) >= (kept[worst]?.priority ?? 0)) worst = i;
    kept.splice(worst, 1);
  }
  const line = join(kept);
  return line.length > width ? `${line.slice(0, Math.max(0, width - 1))}…` : line;
}

/** HUD lines: plain text only, rebuilt on transitions (never on a timer). */
export function hudLines(t: Telemetry, opts: { budgetLabel: string; turnsLabel: string; thinking?: string; contextWindow?: number; width?: number }): string[] {
  const ps = processState();
  const mode = modeNow(Date.now());
  // An active session mode (/mode, a preset with an end date) IS the effective
  // mode: the HUD must show it, with its end date, not the time-based default.
  // Only while it is in force: an expired session mode is no mode, and the router ignores it.
  const session = ps.sessionMode && !isExpired(ps.sessionMode, Date.now()) ? ps.sessionMode : undefined;
  // A mode set without --until has no end date to show (and /mode sets one like that).
  const until = session?.until;
  const modeLabel = session ? `${session.name.toUpperCase()}${until ? `→${until.slice(5).replace("-", "/")}` : ""}` : shortMode(mode).toUpperCase();
  const preset = ps.sessionPreset ?? ps.savedPreset;
  const last = [...t.decisions].reverse().find((d) => !d.agent) ?? t.decisions.at(-1);
  const head = (last?.chain as Array<{ key: string; p: number }> | undefined)?.[0];
  const now = Date.now();
  const coolingEntries = Object.entries(ps.health).filter(([, c]) => c.until > now);
  const cooling = coolingEntries.length;
  // Name what is cooling (two at most) - "cooldowns 1" alone says nothing.
  const coolingLabel = `cooldowns ${cooling}${coolingEntries
    .slice(0, 2)
    .map(([m, c]) => ` (${m.split("/").pop()} ${Math.max(1, Math.round((c.until - now) / 1000))}s)`)
    .join("")}`;
  const fails = ps.pendingFailures.length;
  // An approved risky command is a guard event too, but not a block.
  const blocked = t.guards.filter((g) => g.blocked).length;
  const l = ps.ledger;
  // Prefer what the provider billed over the router's estimate.
  const used = Number(ps.lastPromptTokens ?? last?.contextTokens);
  const pct = opts.contextWindow && Number.isFinite(used) && used > 0 ? (used / opts.contextWindow) * 100 : undefined;
  const headroom = pct === undefined ? "" : ` (${pct.toFixed(1)}%${pct >= 80 ? " - compact soon" : ""})`;
  const width = opts.width;
  return [
    fitLine(
      [
        { text: `${modeLabel}${preset ? ` +${preset}` : ""}`, priority: 0 },
        ...(ps.lock ? [{ text: "LOCKED", priority: 2 }] : []),
        { text: `model ${last?.pick ?? "-"}${opts.thinking ? ` (${opts.thinking})` : ""}`, priority: 1 },
        ...(ps.tier3 ? [{ text: `tier3 ${ps.tier3}`, priority: 3 }] : []),
      ],
      width,
    ),
    fitLine(
      [
        { text: `context ${fmtTokens(used)}${headroom}`, priority: 0 },
        { text: `routing ${last?.source ?? "-"}${head ? ` p=${head.p}` : ""}`, priority: 1 },
        { text: coolingLabel, priority: 3 },
        { text: `fails ${fails}`, priority: 2 },
      ],
      width,
    ),
    fitLine(
      [
        { text: `spend $${l.total().toFixed(3)} of ${opts.budgetLabel}`, priority: 0 },
        { text: `turns ${l.turns}/${opts.turnsLabel}`, priority: 0 },
        { text: `guard blocks ${blocked}`, priority: 2 },
        ...(t.stalls ? [{ text: `stalls ${t.stalls}`, priority: 3 }] : []),
      ],
      width,
    ),
  ];
}

export function listWorktrees(cwd: string): string[] {
  try {
    const out = execFileSync("git", ["-C", cwd, "worktree", "list"], { encoding: "utf8", timeout: 3_000, stdio: ["ignore", "pipe", "ignore"] });
    return out.split(/\r?\n/).filter(Boolean).slice(0, 20);
  } catch {
    return [];
  }
}

export function panelSnapshot(
  t: Telemetry,
  opts: { cwd?: string; budgetLabel: string; turnsLabel: string; floor?: number; lastWhy?: string },
): Record<string, unknown> {
  const ps = processState();
  // An active session mode (/mode, a preset with an end date) IS the effective mode.
  const session = ps.sessionMode;
  const mode = session ?? modeNow(Date.now());
  const l = ps.ledger;
  const last = t.decisions.at(-1);
  return {
    mode: mode.name,
    // The panel's mode line should read like the HUD's: mode + the active preset.
    modeText: `${describeMode(mode)}${ps.sessionPreset ?? ps.savedPreset ? ` +${ps.sessionPreset ?? ps.savedPreset}` : ""}`,
    preset: ps.sessionPreset ?? ps.savedPreset ?? null,
    presets: PRESETS.map((p) => ({ name: p.name, description: p.description })),
    tier3: ps.tier3 ?? null,
    tier3Choices: TIER3_CHOICES.filter((c) => !c.unavailable),
    lock: ps.lock,
    ledger: {
      total: l.total(),
      llm: l.llmCostUsd,
      nested: l.nestedCostUsd,
      snap: l.snapCostUsd,
      turns: l.turns,
      cap: Number.isFinite(ps.capUsd) ? ps.capUsd : null,
      capLabel: opts.budgetLabel,
      turnsLabel: opts.turnsLabel,
    },
    router: {
      pick: last?.pick ?? null,
      why: last?.why ?? null,
      // Same source as the HUD: the provider's billed prompt size wins over the
      // router's estimate, or the panel and the HUD disagree on one number.
      contextTokens: ps.lastPromptTokens ?? last?.contextTokens ?? null,
      floor: opts.floor ?? null,
      cooldowns: Object.entries(ps.health)
        .filter(([, v]) => v.until > Date.now())
        .map(([k, v]) => `${k} (${v.kind})`),
    },
    decisions: t.decisions,
    guards: t.guards,
    worktrees: opts.cwd ? listWorktrees(opts.cwd) : [],
  };
}

/**
 * usage-footer — realtime session / main-agent / subagent usage under the built-in footer.
 *
 * Wraps pi's built-in footer (pwd line + stats line + extension statuses) and inserts
 * extra lines directly below the built-in stats line:
 *
 *   Σ unified …  │ main …  │ subagents …          (always)
 *   models  main: … │ sub: … ×N …                   (once any model has been used)
 *   live  ● agent [model] 0:42 ↑… ↓… $… 5 tools …   (only while subagents are running)
 *
 * Data sources:
 *   - main agent:      assistant messages in the session (sessionManager.getEntries()).
 *   - @tintinweb/pi-subagents ("Agent" tool): `subagents:usage` (per assistant message,
 *                      realtime, nested included exactly once) + started/completed/failed.
 *   - pi-subagents ("subagent" tool): cumulative per-child snapshots in
 *                      tool_execution_update / tool_execution_end `details.results[]`.
 *   - anything else:   any other tool result carrying `usage` (advisor, crew, ...).
 *
 * Subagent ledger is persisted as a custom session entry so it survives resume.
 *
 * Commands: /usage-footer [on|off|details|reset]
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

// ---------------------------------------------------------------------------
// Types & helpers
// ---------------------------------------------------------------------------

interface U {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

type RunStatus = "running" | "done" | "failed" | "background";

interface SubRun {
  key: string;
  source: "Agent" | "subagent" | "tool";
  agent: string;
  model?: string;
  thinking?: string;
  usage: U;
  turns: number;
  tools: number;
  status: RunStatus;
  startedAt: number;
  endedAt?: number;
}

const ENTRY_TYPE = "usage-footer-subagents";
const TINTINWEB_TOOLS = new Set(["Agent", "SubagentWorkflow", "get_subagent_result", "steer_subagent"]);

const zero = (): U => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function addU(into: U, d: Partial<U>) {
  into.input += num(d.input);
  into.output += num(d.output);
  into.cacheRead += num(d.cacheRead);
  into.cacheWrite += num(d.cacheWrite);
  into.cost += num(d.cost);
}

/** Normalize pi `Usage` (cost.total) or pi-subagents Usage (cost: number). */
export function toU(raw: any): U | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const cost = typeof raw.cost === "number" ? raw.cost : num(raw.cost?.total);
  const u = {
    input: num(raw.input),
    output: num(raw.output),
    cacheRead: num(raw.cacheRead),
    cacheWrite: num(raw.cacheWrite),
    cost,
  };
  return u.input || u.output || u.cacheRead || u.cacheWrite || u.cost ? u : undefined;
}

export function fmtTok(n: number): string {
  if (n < 1000) return `${Math.round(n)}`;
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1_000_000) {
    const k = Math.round(n / 1000);
    // Rounding must not produce the ugly "1000k": that is 1M.
    return k >= 1000 ? `${(n / 1_000_000).toFixed(1)}M` : `${k}k`;
  }
  if (n < 10_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  return `${Math.round(n / 1_000_000)}M`;
}

const fmtCost = (c: number) => `$${c < 10 ? c.toFixed(3) : c.toFixed(2)}`;

export function fmtU(u: U, opts: { cache?: boolean } = {}): string {
  const parts = [fmtCost(u.cost), `↑${fmtTok(u.input)}`, `↓${fmtTok(u.output)}`];
  if (opts.cache && u.cacheRead) parts.push(`R${fmtTok(u.cacheRead)}`);
  if (opts.cache && u.cacheWrite) parts.push(`W${fmtTok(u.cacheWrite)}`);
  return parts.join(" ");
}

export function fmtDur(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

export const shortModel = (m?: string) => (m ? m.split("/").pop()! : "?");

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function usageFooter(pi: ExtensionAPI) {
  let enabled = true;
  let ctxRef: ExtensionContext | undefined;
  let tuiRef: { requestRender: () => void } | undefined;
  let builtin: { render: (w: number) => string[]; invalidate?: () => void } | undefined;
  let mode: "footer" | "widget" | "off" = "off";

  const runs = new Map<string, SubRun>();
  let dirty = false;
  let ticker: ReturnType<typeof setInterval> | undefined;

  // ---- main-agent stats (cached by entry count) ----
  let mainCache: { key: string; usage: U; turns: number; models: Map<string, U> } | undefined;

  function mainStats() {
    const sm: any = ctxRef?.sessionManager;
    if (!sm) return { usage: zero(), turns: 0, models: new Map<string, U>() };
    let key = "";
    try {
      key = `${sm.getSessionId?.()}:${sm.getEntryCount?.() ?? sm.getEntries().length}`;
    } catch {
      return mainCache ?? { usage: zero(), turns: 0, models: new Map<string, U>() };
    }
    if (mainCache?.key === key) return mainCache;
    const usage = zero();
    const models = new Map<string, U>();
    let turns = 0;
    for (const e of sm.getEntries() as any[]) {
      if (e.type !== "message" || e.message?.role !== "assistant") continue;
      const u = toU(e.message.usage);
      turns += 1;
      if (!u) continue;
      addU(usage, u);
      const m = shortModel(e.message.model ?? e.message.modelId);
      if (!models.has(m)) models.set(m, zero());
      addU(models.get(m)!, u);
    }
    mainCache = { key, usage, turns, models };
    return mainCache;
  }

  // ---- subagent ledger ----
  function getRun(key: string, init: Partial<SubRun> & Pick<SubRun, "source" | "agent">): SubRun {
    let r = runs.get(key);
    if (!r) {
      r = { key, usage: zero(), turns: 0, tools: 0, status: "running", startedAt: Date.now(), ...init };
      runs.set(key, r);
    }
    return r;
  }

  function changed() {
    dirty = true;
    const live = [...runs.values()].some((r) => r.status === "running");
    if (live && !ticker) {
      ticker = setInterval(() => tuiRef?.requestRender(), 1000);
      (ticker as any).unref?.();
    } else if (!live && ticker) {
      clearInterval(ticker);
      ticker = undefined;
    }
    tuiRef?.requestRender();
  }

  function persist() {
    if (!dirty) return;
    dirty = false;
    try {
      pi.appendEntry(ENTRY_TYPE, { runs: [...runs.values()] });
    } catch {
      // ignore (e.g. stale ctx during shutdown)
    }
  }

  function restore(ctx: ExtensionContext) {
    runs.clear();
    try {
      const entries = ctx.sessionManager.getEntries() as any[];
      for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i];
        if (e.type === "custom" && e.customType === ENTRY_TYPE && Array.isArray(e.data?.runs)) {
          for (const r of e.data.runs as SubRun[]) {
            // Anything still "running" in a saved snapshot is from a previous process.
            runs.set(r.key, { ...r, status: r.status === "running" ? "done" : r.status });
          }
          break;
        }
      }
    } catch {
      // fresh ledger
    }
    dirty = false;
  }

  function subTotals() {
    const usage = zero();
    let turns = 0;
    let live = 0;
    const models = new Map<string, { u: U; n: number }>();
    for (const r of runs.values()) {
      addU(usage, r.usage);
      turns += r.turns;
      if (r.status === "running") live += 1;
      const m = r.model ? shortModel(r.model) : r.source === "tool" ? `${r.agent}(tool)` : "?";
      if (!models.has(m)) models.set(m, { u: zero(), n: 0 });
      const slot = models.get(m)!;
      addU(slot.u, r.usage);
      slot.n += 1;
    }
    return { usage, turns, live, count: runs.size, models };
  }

  // ---- rendering ----
  function extraLines(width: number, theme: any): string[] {
    if (!enabled) return [];
    const dim = (s: string) => theme.fg("dim", s);
    const acc = (s: string) => theme.fg("accent", s);
    const main = mainStats();
    const sub = subTotals();
    const all = zero();
    addU(all, main.usage);
    addU(all, sub.usage);
    const sep = dim(" │ ");

    const liveTxt = sub.live ? theme.fg("success", ` ${sub.live} live`) : "";
    const line1 =
      acc("Σ ") + dim(fmtU(all, { cache: true })) +
      sep + acc("main ") + dim(`${fmtU(main.usage)} · ${main.turns} turns`) +
      sep + acc("sub ") + dim(`${fmtU(sub.usage)} · ${sub.count} runs · ${sub.turns} turns`) + liveTxt;
    const lines = [truncateToWidth(line1, width, dim("…"))];

    if (main.models.size || sub.models.size) {
      const mainParts = [...main.models.entries()]
        .sort((a, b) => b[1].cost - a[1].cost)
        .map(([m, u]) => `${m} ${fmtU(u)}`);
      const subParts = [...sub.models.entries()]
        .sort((a, b) => b[1].u.cost - a[1].u.cost || b[1].n - a[1].n)
        .map(([m, s]) => `${m} ×${s.n} ${fmtU(s.u)}`);
      const line2 =
        acc("models ") +
        dim(`main: ${mainParts.join(" · ") || "—"}`) +
        sep +
        dim(`sub: ${subParts.join(" · ") || "—"}`);
      lines.push(truncateToWidth(line2, width, dim("…")));
    }

    const live = [...runs.values()].filter((r) => r.status === "running");
    if (live.length) {
      const now = Date.now();
      const parts = live
        .sort((a, b) => a.startedAt - b.startedAt)
        .map((r) => {
          const think = r.thinking ? `·${r.thinking}` : "";
          return (
            theme.fg("success", "● ") +
            dim(`${r.agent} [${shortModel(r.model)}${think}] ${fmtDur(now - r.startedAt)} ${fmtU(r.usage)}` +
              `${r.turns ? ` ${r.turns}t` : ""}${r.tools ? ` ${r.tools} tools` : ""}`)
          );
        });
      lines.push(truncateToWidth(acc("live ") + parts.join(dim("  ")), width, dim("…")));
    }
    return lines;
  }

  // ---- footer installation ----
  function findBuiltinFooter(root: any): any {
    const seen = new Set<any>();
    const stack = [root];
    while (stack.length) {
      const n = stack.pop();
      if (!n || typeof n !== "object" || seen.has(n)) continue;
      seen.add(n);
      if (typeof n.setAutoCompactEnabled === "function" && typeof n.render === "function" && n.footerData) return n;
      if (Array.isArray(n.children)) stack.push(...n.children);
    }
    return undefined;
  }

  function install(ctx: ExtensionContext) {
    // TUI only: the footer is a terminal component. Desktop shells and RPC
    // clients (pi-desktop, ThinkRail, pi-gui, pi-anywhere) run with hasUI true
    // but mode "rpc", where custom footers are unsupported.
    if (!ctx.hasUI || !enabled || (ctx as any).mode !== "tui") return;
    // Grab the TUI root via a throwaway widget factory, then locate the built-in footer.
    let tui: any;
    try {
      ctx.ui.setWidget("usage-footer-probe", (t: any) => {
        tui = t;
        return { render: () => [], invalidate() {} } as any;
      });
      ctx.ui.setWidget("usage-footer-probe", undefined);
    } catch {
      // ignore
    }
    const found = tui ? findBuiltinFooter(tui) : undefined;
    if (found) builtin = found;

    if (builtin) {
      const base = builtin;
      ctx.ui.setFooter((t: any, theme: any) => {
        tuiRef = t;
        return {
          render(width: number): string[] {
            const lines = base.render(width);
            const at = Math.min(2, lines.length); // after pwd + stats lines, before extension statuses
            return [...lines.slice(0, at), ...extraLines(width, theme), ...lines.slice(at)];
          },
          invalidate() {
            base.invalidate?.();
          },
          dispose() {},
        } as any;
      });
      mode = "footer";
    } else {
      // Fallback: widget directly above the footer.
      tuiRef = tui;
      ctx.ui.setWidget(
        "usage-footer",
        (t: any, theme: any) => {
          tuiRef = t;
          return { render: (w: number) => extraLines(w, theme), invalidate() {} } as any;
        },
        { placement: "belowEditor" },
      );
      mode = "widget";
    }
  }

  function uninstall(ctx: ExtensionContext) {
    if (!ctx.hasUI) return;
    if (mode === "footer") ctx.ui.setFooter(undefined);
    if (mode === "widget") ctx.ui.setWidget("usage-footer", undefined);
    mode = "off";
  }

  // ---- lifecycle ----
  pi.on("session_start", async (_e, ctx) => {
    ctxRef = ctx;
    mainCache = undefined;
    restore(ctx);
    install(ctx);
    changed();
    dirty = false;
  });

  pi.on("session_shutdown", async () => {
    if (ticker) clearInterval(ticker);
    ticker = undefined;
    tuiRef = undefined;
  });

  pi.on("turn_end", async (_e, ctx) => {
    ctxRef = ctx;
    persist();
  });
  pi.on("agent_end", async (_e, ctx) => {
    ctxRef = ctx;
    persist();
    tuiRef?.requestRender();
  });
  pi.on("message_end", async (_e, ctx) => {
    ctxRef = ctx;
    tuiRef?.requestRender();
  });

  // ---- @tintinweb/pi-subagents (Agent tool) ----
  const tKey = (p: any) => `t:${p?.id}`;
  const tInit = (p: any) => ({
    source: "Agent" as const,
    agent: String(p?.type ?? p?.description ?? "agent"),
    startedAt: num(p?.startedAt) || Date.now(),
  });

  pi.events.on("subagents:usage", (p: any) => {
    const u = toU(p?.usage);
    const r = getRun(tKey(p), tInit(p));
    if (p?.model) r.model = String(p.model);
    if (p?.thinking) r.thinking = String(p.thinking);
    if (u) addU(r.usage, u);
    r.turns += 1;
    if (r.status !== "running" && !r.endedAt) r.status = "running";
    changed();
  });
  pi.events.on("subagents:started", (p: any) => {
    const r = getRun(tKey(p), tInit(p));
    r.status = "running";
    r.endedAt = undefined;
    changed();
  });
  const tFinish = (status: RunStatus) => (p: any) => {
    const r = getRun(tKey(p), tInit(p));
    r.status = status;
    r.endedAt = num(p?.completedAt) || Date.now();
    r.tools = num(p?.toolUses) || r.tools;
    // If we missed the per-message stream (e.g. listener attached late), use the run's own spend.
    const own = toU(p?.ownUsage);
    if (own && !r.usage.input && !r.usage.output && !r.usage.cost) r.usage = own;
    changed();
  };
  pi.events.on("subagents:completed", tFinish("done"));
  pi.events.on("subagents:failed", tFinish("failed"));

  // ---- pi-subagents (subagent tool) ----
  function ingestSubagentDetails(toolCallId: string, details: any, final: boolean, isError: boolean) {
    const results: any[] = Array.isArray(details?.results) ? details.results : [];
    const progress: any[] = Array.isArray(details?.progress) ? details.progress : [];
    const runId = details?.runId ?? toolCallId;
    const byIndex = new Map<number, any>();
    for (const p of progress) if (typeof p?.index === "number") byIndex.set(p.index, p);
    const seen = new Set<string>();

    const rows = results.length ? results : progress;
    rows.forEach((res, i) => {
      const idx = typeof res?.index === "number" ? res.index : i;
      const prog = byIndex.get(idx) ?? (res === progress[i] ? res : progress[i]);
      const key = `s:${res?.runId ?? runId}:${idx}`;
      seen.add(key);
      const r = getRun(key, { source: "subagent", agent: String(res?.agent ?? prog?.agent ?? "subagent") });
      const u =
        toU(res?.usage) ??
        toU({
          input: prog?.inputTokens,
          output: prog?.outputTokens,
          cacheRead: prog?.cacheRead,
          cacheWrite: prog?.cacheWrite,
        });
      if (u) r.usage = u; // snapshots are cumulative → replace
      r.turns = num(res?.usage?.turns) || num(prog?.turnCount) || r.turns;
      r.tools = num(prog?.toolCount) || r.tools;
      r.model = res?.model ?? prog?.model ?? r.model;
      r.thinking = res?.thinking ?? prog?.thinking ?? r.thinking;
      if (final) {
        r.endedAt = Date.now();
        r.status = res?.detached ? "background" : isError || (typeof res?.exitCode === "number" && res.exitCode !== 0) ? "failed" : "done";
      } else if (prog?.status === "completed") r.status = "done";
      else if (prog?.status === "failed") r.status = "failed";
      else if (prog?.status === "detached") r.status = "background";
      else r.status = "running";
    });

    if (final) {
      // Close out anything from this call that the final payload no longer lists.
      for (const r of runs.values()) {
        if (r.status === "running" && r.key.startsWith(`s:${runId}:`) && !seen.has(r.key)) {
          r.status = isError ? "failed" : "done";
          r.endedAt = Date.now();
        }
      }
    }
    changed();
  }

  pi.on("tool_execution_update", async (e, ctx) => {
    ctxRef = ctx;
    if (e.toolName === "subagent") ingestSubagentDetails(e.toolCallId, e.partialResult?.details, false, false);
  });

  pi.on("tool_execution_end", async (e, ctx) => {
    ctxRef = ctx;
    if (e.toolName === "subagent") {
      ingestSubagentDetails(e.toolCallId, e.result?.details, true, Boolean(e.isError));
      return;
    }
    // Other tools that report their own nested model usage (advisor, crew, ...).
    if (TINTINWEB_TOOLS.has(e.toolName)) return; // counted via subagents:usage
    const u = toU(e.result?.usage);
    if (!u) return;
    const r = getRun(`x:${e.toolCallId}`, { source: "tool", agent: e.toolName });
    r.usage = u;
    r.turns = Math.max(r.turns, 1);
    r.model = e.result?.details?.model ?? r.model;
    r.status = e.isError ? "failed" : "done";
    r.endedAt = Date.now();
    changed();
  });

  // ---- commands ----
  pi.registerCommand("usage-footer", {
    description: "Usage footer lines: /usage-footer [on|off|details|reset]",
    getArgumentCompletions: (prefix: string) => {
      const items = ["on", "off", "details", "reset"].filter((v) => v.startsWith(prefix)).map((v) => ({ value: v, label: v }));
      return items.length ? items : null;
    },
    handler: async (args, ctx) => {
      ctxRef = ctx;
      const a = args.trim().toLowerCase();
      if (a === "off") {
        enabled = false;
        uninstall(ctx);
        ctx.ui.notify("Usage footer lines disabled", "info");
        return;
      }
      if (a === "on" || a === "") {
        if (a === "" && enabled) {
          // no-arg acts as toggle
          enabled = false;
          uninstall(ctx);
          ctx.ui.notify("Usage footer lines disabled", "info");
          return;
        }
        enabled = true;
        install(ctx);
        ctx.ui.notify(`Usage footer lines enabled (${mode})`, "info");
        return;
      }
      if (a === "reset") {
        runs.clear();
        dirty = true;
        persist();
        changed();
        ctx.ui.notify("Subagent usage ledger reset", "info");
        return;
      }
      if (a === "details") {
        const main = mainStats();
        const sub = subTotals();
        const all = zero();
        addU(all, main.usage);
        addU(all, sub.usage);
        const lines = [
          `Unified:   ${fmtU(all, { cache: true })}`,
          `Main:      ${fmtU(main.usage, { cache: true })} · ${main.turns} turns`,
          ...[...main.models.entries()].map(([m, u]) => `  ${m}: ${fmtU(u, { cache: true })}`),
          `Subagents: ${fmtU(sub.usage, { cache: true })} · ${sub.count} runs · ${sub.turns} turns · ${sub.live} live`,
          ...[...runs.values()]
            .sort((a, b) => a.startedAt - b.startedAt)
            .map((r) => {
              const dur = fmtDur((r.endedAt ?? Date.now()) - r.startedAt);
              return `  [${r.status}] ${r.agent} (${r.source}) ${shortModel(r.model)}${r.thinking ? `·${r.thinking}` : ""} ${dur} ${fmtU(r.usage, { cache: true })} ${r.turns}t ${r.tools} tools`;
            }),
        ];
        ctx.ui.notify(lines.join("\n"), "info");
        return;
      }
      ctx.ui.notify("Usage: /usage-footer [on|off|details|reset]", "error");
    },
  });
}

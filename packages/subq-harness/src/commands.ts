import { readSettingsObject, writeSettingsObject } from "./config.ts";
// ---------------------------------------------------------------------------
// Slash commands: /harness-status, /budget, /orchestrator, /harness-mode
// (alias /mode), /tier3, /router, /router-ui, /init.
//
// Interactive pickers use only renderer-agnostic ctx.ui methods (select,
// input, notify), so they work in the TUI, desktop shells and RPC clients.
// Text is plain (no ANSI escapes).
// ---------------------------------------------------------------------------

import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { emit, HARNESS_VERSION, processState, type Role } from "./runtime/process-state.ts";
import { writeAgentsMd } from "./runtime/init-agents.ts";
import { AUTO, describeMode, isExpired, parseModeArgs, writeSavedMode, type ModeSpec } from "./router/mode.ts";
import { findPreset, PRESETS, TIER3_CHOICES } from "./router/presets.ts";
import { modeNow, type RouterHandle, type RouterOptions } from "./router/register.ts";
import { startPanel, type PanelHandle } from "./ui/web-panel.ts";
import { panelSnapshot, type Telemetry } from "./ui/telemetry.ts";

export interface HarnessRuntime {
  pi: ExtensionAPI;
  settingsFile: string;
  role(): Role;
  router(): RouterHandle | undefined;
  maxTurns(): number;
  turnsLabel(): string;
  budgetLabel(): string;
  refresh(ctx?: ExtensionContext): void;
  setConfiguredLock(value: boolean, ctx?: ExtensionContext): void;
  recomputeLock(ctx?: ExtensionContext): void;
  routerOpts: RouterOptions;
  telemetry(): Telemetry | undefined;
  cwd(): string | undefined;
  /** The running /router-ui panel, if any (closed on session_shutdown). */
  panel: PanelHandle | undefined;
}

function updateSettings(file: string, mutate: (harness: Record<string, unknown>) => void): void {
  const raw = readSettingsObject(file);
  const harness = { ...raw.subqHarness };
  mutate(harness);
  raw.subqHarness = harness;
  writeSettingsObject(file, raw);
}

/** Move the entry matching `isCurrent` to the front: the selector has no preselection. */
function currentFirst(options: string[], isCurrent: (option: string) => boolean): string[] {
  const index = options.findIndex(isCurrent);
  if (index <= 0) return options;
  const picked = options[index];
  if (!picked) return options;
  return [picked, ...options.filter((_, i) => i !== index)];
}

export function modeSummary(): string {
  const ps = processState();
  const now = Date.now();
  const mode = modeNow(now);
  const preset = ps.sessionPreset ?? ps.savedPreset;
  const saved = ps.savedMode ? describeMode(ps.savedMode) : "auto";
  const allowed =
    mode.name === "auto"
      ? "all configured models"
      : mode.name === "subq-only"
        ? "SubQ models only"
        : mode.name === "providers"
          ? `providers ${(mode.providers ?? []).join(", ")}`
          : `only ${mode.pin}`;
  return [
    `Harness mode: ${describeMode(mode)} (${allowed})${ps.sessionMode ? " [this session]" : ""}`,
    `Preset: ${preset ?? "none"}${ps.sessionPreset ? " [this session]" : preset ? " [saved]" : ""}`,
    `Saved default: ${saved}${ps.savedPreset ? ` + preset ${ps.savedPreset}` : ""}`,
    `Frontier target (/tier3): ${ps.tier3 ?? "router decides"}`,
    `Orchestrator lock: ${ps.lock ? "ON" : "off"}`,
    `Harness: ${HARNESS_VERSION}`,
    `Sandbox: ${ps.sandbox ? `${ps.sandbox} (opt-in: bash and file tools stay in the working tree and the temp dir)` : "off"}`,
  ].join("\n");
}

/** Apply a mode and/or preset (session or saved). Returns the new summary. Used by commands and the panel. */
export function applyModeChange(rt: HarnessRuntime, spec: ModeSpec | undefined, presetName: string | undefined, save: boolean, ctx?: ExtensionContext): string {
  const ps = processState();
  // The picker can hand over a date that already passed; effectiveMode would
  // then ignore the mode and the change would look like it did nothing.
  if (spec?.until && isExpired(spec, Date.now())) return `--until ${spec.until} is in the past; the mode would expire immediately`;
  const preset = findPreset(presetName);
  if (spec) {
    if (save) {
      writeSavedMode(rt.settingsFile, spec);
      ps.savedMode = spec.name === "auto" ? undefined : spec;
      ps.sessionMode = undefined;
    } else {
      ps.sessionMode = spec;
    }
    if (spec.name === "auto") {
      // auto clears presets too.
      ps.sessionPreset = undefined;
      if (save) {
        ps.savedPreset = undefined;
        updateSettings(rt.settingsFile, (h) => {
          delete h.preset;
        });
      }
    }
  }
  if (preset) {
    if (save) {
      ps.savedPreset = preset.name;
      ps.sessionPreset = undefined;
      updateSettings(rt.settingsFile, (h) => {
        h.preset = preset.name;
      });
    } else {
      ps.sessionPreset = preset.name;
    }
  }
  rt.recomputeLock(ctx);
  rt.refresh(ctx);
  emit({ type: "mode" });
  return modeSummary();
}

/** Parse and apply /harness-mode arguments non-interactively (panel, scripts). */
export function applyModeArgs(rt: HarnessRuntime, args: string, ctx?: ExtensionContext): { ok: boolean; message: string } {
  const trimmed = args.trim();
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const preset = findPreset(tokens[0] ?? "");
  if (preset) {
    // A preset has no expiry: silently dropping --until would look like it applied.
    const extra = tokens.slice(1).filter((t) => t !== "--save");
    if (extra.length) {
      const first = extra[0]!;
      return {
        ok: false,
        message: first === "--until"
          ? `${preset.name} is a preset and never expires; --until applies to modes (e.g. /mode subq-only --until <date>).`
          : `${preset.name} is a preset and takes no option '${first}' (only --save).`,
      };
    }
    return { ok: true, message: applyModeChange(rt, undefined, preset.name, tokens.includes("--save"), ctx) };
  }
  const parsed = parseModeArgs(trimmed);
  if (parsed.error) return { ok: false, message: parsed.error };
  if (parsed.show || !parsed.spec) return { ok: true, message: modeSummary() };
  if (parsed.spec.until && isExpired(parsed.spec, Date.now())) return { ok: false, message: `--until ${parsed.spec.until} is in the past; the mode would expire immediately` };
  if (parsed.spec.name === "pin" && ctx?.modelRegistry) {
    // A typo here would otherwise be accepted and every later turn would fail
    // with "pinned model ... is not in the catalog", with the pin still set.
    const pin = parsed.spec.pin ?? "";
    const slash = pin.indexOf("/");
    const found = slash > 0 ? ctx.modelRegistry.find(pin.slice(0, slash), pin.slice(slash + 1)) : undefined;
    if (!found) return { ok: false, message: `Unknown model ${pin}: it is not in this box's catalog, so pinning it would fail every turn. Use /mode auto to stay on all configured models.` };
  }
  return { ok: true, message: applyModeChange(rt, parsed.spec, undefined, parsed.save, ctx) };
}

/** Set the frontier escalation target (roster key, or "auto"). */
export function applyTier3(rt: HarnessRuntime, choice: string, save: boolean): { ok: boolean; message: string } {
  const ps = processState();
  const chosen = TIER3_CHOICES.find((c) => c.key === choice);
  if (chosen?.unavailable) return { ok: false, message: `${chosen.label} needs AWS Bedrock credentials and a Bedrock provider entry; it is not configured on this machine.` };
  if (choice !== "auto" && !chosen) {
    return { ok: false, message: `Unknown target '${choice}'. Use ${TIER3_CHOICES.map((c) => c.key).join(", ")}, or auto.` };
  }
  ps.tier3 = choice === "auto" ? undefined : choice;
  if (save) {
    updateSettings(rt.settingsFile, (h) => {
      if (ps.tier3) h.tier3 = ps.tier3;
      else delete h.tier3;
    });
  }
  emit({ type: "mode" });
  return { ok: true, message: `Frontier target: ${ps.tier3 ?? "router decides"}${save ? " (saved)" : ""}` };
}

/** Summary of the router decision log: picks, sources, failovers (for tuning descriptions and the floor). */
export function routerStats(logPath: string, maxLines = 5_000): string {
  let lines: string[] = [];
  try {
    lines = fs.readFileSync(logPath, "utf8").trim().split(/\r?\n/).slice(-maxLines);
  } catch (error) {
    // Only a missing file means "not yet"; a permission or directory error has a cause.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return `No router log yet (${logPath}).`;
    return `Cannot read the router log ${logPath}: ${(error as Error).message}`;
  }
  const picks = new Map<string, number>();
  const sources = new Map<string, number>();
  const failovers = new Map<string, number>();
  let users = 0;
  for (const line of lines) {
    let d: any;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (d.reason === "user") {
      // A trimmed or half-written line has no pick: it is not a routed turn.
      if (typeof d.pick !== "string" || !d.pick) continue;
      users += 1;
      picks.set(d.pick, (picks.get(d.pick) ?? 0) + 1);
      sources.set(d.source ?? "-", (sources.get(d.source ?? "-") ?? 0) + 1);
    } else if (d.reason === "retry" && typeof d.failed === "string") {
      const from = d.failed.split(":")[0];
      failovers.set(`${from} -> ${d.pick}`, (failovers.get(`${from} -> ${d.pick}`) ?? 0) + 1);
    }
  }
  const fmt = (m: Map<string, number>) => [...m.entries()].sort((x, y) => y[1] - x[1]).map(([k, v]) => `  ${k}: ${v}`);
  return [
    `Router stats (last ${lines.length} log lines, ${users} routed turns)`,
    "Picks:",
    ...fmt(picks),
    "Ranking source:",
    ...fmt(sources),
    "Failovers:",
    ...(failovers.size ? fmt(failovers) : ["  none"]),
  ].join("\n");
}

/** Thousands-separated integer, locale-independent. */
function grouped(n: number): string {
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * Context-window usage of the last routed request: what the next request would
 * carry against the window of the model that answered, plus any observed
 * overflow limit. Warns from 80%, when compaction or a new session is due.
 */
export function contextSummary(rt: HarnessRuntime, ctx: { modelRegistry?: { find?(provider: string, modelId: string): any } }): string {
  const last = rt.telemetry()?.decisions.at(-1);
  const estimate = Number(last?.contextTokens);
  const billed = Number(processState().lastPromptTokens);
  const used = Number.isFinite(billed) && billed > 0 ? billed : estimate;
  const handle = rt.router()?.last();
  // The picked model is not always in rank.chain (e.g. every model cooling down).
  const head = handle?.provider && handle?.modelId ? { key: handle.pick, provider: handle.provider, modelId: handle.modelId } : handle?.rank?.chain?.[0];
  const model = head && ctx.modelRegistry?.find ? ctx.modelRegistry.find(head.provider, head.modelId) : undefined;
  const window = Number(model?.contextWindow) || undefined;
  const lines: string[] = [];
  if (!Number.isFinite(used) || used <= 0) {
    lines.push("Context: no routed request yet (nothing measured).");
  } else if (window) {
    const pct = (used / window) * 100;
    const source = Number.isFinite(billed) && billed > 0 ? "billed" : "estimated";
    const note = source === "billed" && Number.isFinite(estimate) && estimate > 0 && Math.abs(estimate - billed) > billed * 0.05 ? ` (router estimate ${grouped(estimate)})` : "";
    lines.push(`Context: ~${grouped(used)} ${source} tokens of ${grouped(window)} (${pct.toFixed(1)}%)${note}, ${grouped(Math.max(0, window - used))} left.`);
    if (pct >= 80) lines.push(`WARNING: ${pct.toFixed(0)}% of the window is used - compact or start a new session soon.`);
  } else {
    lines.push(`Context: ~${grouped(used)} tokens (window size unknown for this model).`);
  }
  if (head) lines.push(`Answered by: ${head.provider}/${head.modelId}.`);
  const observed = head?.key ? handle?.state?.contextLimits?.[head.key] : undefined;
  if (observed !== undefined) lines.push(`Observed overflow limit: ${grouped(observed)} tokens (requests at or above it are not routed there again).`);
  return lines.join("\n");
}

/**
 * Argument completions that never swallow the Enter that submits. The host
 * accepts the highlighted completion on Enter, so an empty token (every option
 * matches) or a token that is already an option must offer nothing: typing
 * `/plan on` and pressing Enter used to re-complete instead of submitting.
 */
function completeArguments(options: string[], prefix: string): { value: string; label: string }[] | null {
  const last = prefix.split(/\s+/).pop() ?? "";
  if (last === "" || options.includes(last)) return null;
  const items = options.filter((o) => o.startsWith(last)).map((o) => ({ value: prefix.slice(0, prefix.length - last.length) + o, label: o }));
  return items.length ? items : null;
}

export function registerCommands(rt: HarnessRuntime): void {
  const { pi } = rt;
  const ps = processState();

  // ---- /harness-status -----------------------------------------------------
  pi.registerCommand("harness-status", {
    description: "Show spend ledger, turns, cap, harness mode and lock",
    handler: async (_args, ctx: ExtensionContext) => {
      const l = ps.ledger;
      const total = l.total();
      const remaining = Math.max(0, ps.capUsd - total);
      ctx.ui.notify(
        [
          `Turns: ${l.turns}/${rt.turnsLabel()} | Total: $${total.toFixed(4)} / ${rt.budgetLabel()} (remaining ${Number.isFinite(remaining) ? `$${remaining.toFixed(4)}` : "$∞"})`,
          `Root LLM: $${l.llmCostUsd.toFixed(4)} | Subagents + advisor: $${l.nestedCostUsd.toFixed(4)} | Snap: $${l.snapCostUsd.toFixed(5)}`,
          modeSummary(),
        ].join("\n"),
        "info",
      );
    },
  });

  // ---- /context --------------------------------------------------------------
  pi.registerCommand("context", {
    description: "Show context-window usage of the last routed request (with a warning from 80%)",
    handler: async (_args, ctx: ExtensionContext) => {
      ctx.ui.notify(contextSummary(rt, ctx), "info");
    },
  });

  // ---- /plan ---------------------------------------------------------------
  pi.registerCommand("plan", {
    description: "Plan without editing: /plan turns on the plan_readonly preset, /plan off returns to auto",
    getArgumentCompletions: (prefix: string) => completeArguments(["on", "off"], prefix),
    handler: async (args, ctx: ExtensionContext) => {
      const off = args.trim().toLowerCase() === "off";
      const message = off
        ? applyModeChange(rt, { name: "auto" }, undefined, false, ctx)
        : applyModeChange(rt, undefined, "plan_readonly", false, ctx);
      ctx.ui.notify(message, "info");
    },
  });

  // ---- /init ---------------------------------------------------------------
  pi.registerCommand("init", {
    description: "Draft an AGENTS.md for a directory from what is there: /init [dir] [--force]",
    handler: async (args, ctx: ExtensionContext) => {
      const parts = String(args ?? "").trim().split(/\s+/).filter(Boolean);
      const force = parts.includes("--force");
      const target = parts.find((p) => !p.startsWith("--")) ?? ".";
      const result = writeAgentsMd(path.resolve(ctx.cwd, target), { force });
      ctx.ui.notify(result.written ? `Wrote ${result.path}` : `${result.path}: ${result.reason}`, result.written ? "info" : "warning");
    },
  });

  // ---- /budget ---------------------------------------------------------------
  pi.registerCommand("budget", {
    description: "Show or set the session spend cap: /budget [<usd> | off] [--save]",
    getArgumentCompletions: (prefix: string) => completeArguments(["off", "--save"], prefix),
    handler: async (args, ctx: ExtensionContext) => {
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      const save = tokens.includes("--save");
      const value = tokens.find((t) => t !== "--save");
      const total = ps.ledger.total();
      if (!value) {
        const remaining = Math.max(0, ps.capUsd - total);
        ctx.ui.notify(
          `Spend cap: ${rt.budgetLabel()} | Spent: $${total.toFixed(4)} | Remaining: ${Number.isFinite(remaining) ? `$${remaining.toFixed(4)}` : "$∞"}\nUsage: /budget <usd> | /budget off  (add --save to persist as default)`,
          "info",
        );
        return;
      }
      let next: number;
      if (["off", "none", "unlimited", "0"].includes(value.toLowerCase())) next = Number.POSITIVE_INFINITY;
      else {
        next = Number(value.replace(/^\$/, ""));
        if (!Number.isFinite(next) || next <= 0) {
          ctx.ui.notify("Usage: /budget <usd> | /budget off [--save]", "error");
          return;
        }
      }
      ps.capUsd = next;
      rt.refresh(ctx);
      emit({ type: "ledger" });
      let savedNote = "";
      if (save) {
        try {
          updateSettings(rt.settingsFile, (h) => {
            h.budgetUsd = Number.isFinite(next) ? next : 0;
          });
          savedNote = " (saved as default)";
        } catch (error) {
          ctx.ui.notify(`Cap updated for this session, but saving failed: ${(error as Error).message}`, "warning");
        }
      }
      const warn = total >= ps.capUsd ? " — already exceeded, tool calls stay blocked" : "";
      ctx.ui.notify(`Spend cap set to ${rt.budgetLabel()}${savedNote}${warn}`, warn ? "warning" : "info");
    },
  });

  // ---- /orchestrator --------------------------------------------------------
  pi.registerCommand("orchestrator", {
    description: "Toggle the root orchestrator write-lock (/orchestrator on | off)",
    handler: async (args, ctx: ExtensionContext) => {
      const normalized = args.trim().toLowerCase();
      // A bare /orchestrator toggles, but a typo must not silently lock the
      // session out of writing: anything else than on or off is a usage error.
      if (normalized !== "" && normalized !== "on" && normalized !== "off") {
        ctx.ui.notify("Usage: /orchestrator [on | off]", "error");
        return;
      }
      const next = normalized === "on" ? true : normalized === "off" ? false : !ps.lock;
      rt.setConfiguredLock(next, ctx);
      rt.refresh(ctx);
      emit({ type: "mode" });
      ctx.ui.notify(`Orchestrator write-lock is now ${ps.lock ? "ON" : "off"}${!next && ps.lock ? " (kept on by the active preset)" : ""}`, "info");
    },
  });

  // ---- /harness-mode (alias /mode) -------------------------------------------
  const applyMode = (ctx: ExtensionContext, spec: ModeSpec | undefined, presetName: string | undefined, save: boolean) => {
    ctx.ui.notify(applyModeChange(rt, spec, presetName, save, ctx), "info");
  };

  const pickMode = async (ctx: ExtensionContext) => {
    const options = [
      "auto: Snap ranks every configured model by cost per success",
      "subq-only: SubQ models only (Savant for chat)",
      ...PRESETS.map((p) => `preset ${p.name}: ${p.description}`),
      "providers…: allow only the providers you list",
      "pin…: always use one model, no failover",
      "clear preset",
    ];
    // The selector has no preselection: put the active choice first so Enter
    // keeps the current mode instead of silently switching to the first entry.
    const now = modeNow(Date.now());
    const presetNow = ps.sessionPreset ?? ps.savedPreset;
    const choice = await ctx.ui.select(
      "Harness mode",
      currentFirst(options, (option) =>
        presetNow
          ? option.startsWith(`preset ${presetNow}:`)
          : now.name === "auto"
            ? option.startsWith("auto:")
            : now.name === "subq-only"
              ? option.startsWith("subq-only:")
              : now.name === "providers"
                ? option.startsWith("providers")
                : option.startsWith("pin"),
      ),
    );
    if (!choice) return;
    let spec: ModeSpec | undefined;
    let preset: string | undefined;
    if (choice.startsWith("auto")) spec = AUTO;
    else if (choice.startsWith("subq-only")) spec = { name: "subq-only" };
    else if (choice.startsWith("preset ")) preset = choice.slice(7).split(":")[0];
    else if (choice.startsWith("providers")) {
      const list = await ctx.ui.input("Providers (comma-separated)", "subq,anthropic");
      if (!list) return;
      spec = parseModeArgs(`providers ${list}`).spec;
    } else if (choice.startsWith("pin")) {
      const ref = await ctx.ui.input("Model to pin (provider/modelId)", "subq/subq-savant-1.4");
      if (!ref) return;
      spec = parseModeArgs(`pin ${ref}`).spec;
    } else if (choice === "clear preset") {
      ps.sessionPreset = undefined;
      ps.savedPreset = undefined;
      updateSettings(rt.settingsFile, (h) => {
        delete h.preset;
      });
      rt.recomputeLock(ctx);
      rt.refresh(ctx);
      emit({ type: "mode" });
      ctx.ui.notify(modeSummary(), "info");
      return;
    }
    if (!spec && !preset) {
      ctx.ui.notify("Invalid entry; mode unchanged.", "warning");
      return;
    }
    const scope = await ctx.ui.select("Apply for", ["This session only", "Save as my default", "Save until a date…"]);
    if (!scope) return;
    if (scope.startsWith("Save until")) {
      const until = await ctx.ui.input("Last day (YYYY-MM-DD)", "2026-12-13");
      if (!until) return;
      if (!spec) {
        ctx.ui.notify("--until applies to modes, not presets; saving the preset without an end date.", "warning");
      } else {
        const parsed = parseModeArgs(`${spec.name === "providers" ? `providers ${(spec.providers ?? []).join(",")}` : spec.name === "pin" ? `pin ${spec.pin}` : spec.name} --until ${until}`);
        if (parsed.error || !parsed.spec) {
          ctx.ui.notify(parsed.error ?? "Invalid date", "error");
          return;
        }
        spec = parsed.spec;
      }
    }
    applyMode(ctx, spec, preset, !scope.startsWith("This session"));
  };

  const modeHandler = async (args: string, ctx: ExtensionContext) => {
    if (!args.trim() || args.trim() === "status") {
      if (args.trim() !== "status" && ctx.hasUI && ctx.mode !== "print" && ctx.mode !== "json") await pickMode(ctx);
      else ctx.ui.notify(modeSummary(), "info");
      return;
    }
    const result = applyModeArgs(rt, args, ctx);
    ctx.ui.notify(result.message, result.ok ? "info" : "error");
  };

  const modeCompletions = (prefix: string) =>
    completeArguments(["auto", "subq-only", "providers", "pin", ...PRESETS.map((p) => p.name), "--until", "--save", "status"], prefix);

  const modeDescription =
    "Choose which models the harness may use: /harness-mode [auto | subq-only | providers <a,b> | pin <provider/model> | <preset>] [--until YYYY-MM-DD] [--save]";
  pi.registerCommand("harness-mode", { description: modeDescription, getArgumentCompletions: modeCompletions, handler: modeHandler });
  pi.registerCommand("mode", { description: `Alias of /harness-mode. ${modeDescription}`, getArgumentCompletions: modeCompletions, handler: modeHandler });

  // ---- /tier3 ------------------------------------------------------------------
  pi.registerCommand("tier3", {
    description: "Choose the frontier escalation target: /tier3 [kimi | glm | opus55 | fable52 | auto] [--save]",
    handler: async (args, ctx: ExtensionContext) => {
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      const save = tokens.includes("--save");
      let choice = tokens.find((t) => t !== "--save");
      if (!choice && ctx.hasUI && ctx.mode !== "print" && ctx.mode !== "json") {
        const targets = [...TIER3_CHOICES.filter((c) => !c.unavailable).map((c) => `${c.key}: ${c.label}`), "auto: let the router decide"];
        // Same for /tier3: Enter on the first entry must not change the target.
        const active = ps.tier3 ?? "auto";
        const picked = await ctx.ui.select("Frontier escalation target", currentFirst(targets, (target) => target.split(":")[0] === active));
        if (!picked) return;
        choice = picked.split(":")[0];
      }
      if (!choice) {
        ctx.ui.notify(`Frontier target: ${ps.tier3 ?? "router decides"}`, "info");
        return;
      }
      const result = applyTier3(rt, choice, save);
      ctx.ui.notify(result.message, result.ok ? "info" : "error");
    },
  });

  // ---- /router -------------------------------------------------------------------
  pi.registerCommand("router", {
    description: "Router: /router [status | stats | fail <note> | floor <0-1>]",
    handler: async (args, ctx: ExtensionContext) => {
      const router = rt.router();
      const [sub, ...rest] = args.trim().split(/\s+/);
      if (sub === "floor") {
        if (!router) {
          ctx.ui.notify("The router runs in the main session only.", "error");
          return;
        }
        const value = Number(rest[0]);
        if (!Number.isFinite(value) || value < 0 || value > 1) {
          ctx.ui.notify("Usage: /router floor <0-1>", "error");
          return;
        }
        router.setFloor(value);
        ctx.ui.notify(`Router success floor set to ${value}`, "info");
        return;
      }
      if (sub === "stats") {
        ctx.ui.notify(routerStats(rt.routerOpts.logPath), "info");
        return;
      }
      if (sub === "fail") {
        const last = router?.last();
        const entry = router?.roster().find((e) => e.key === last?.pick);
        if (!entry) {
          ctx.ui.notify("No routed model to mark as failed yet", "warning");
          return;
        }
        ps.pendingFailures.push({
          key: entry.key,
          provider: entry.provider,
          modelId: entry.modelId,
          kind: "capability",
          note: `${entry.key} attempted this task and the user judged it a failure${rest.length ? `: ${rest.join(" ").slice(0, 200)}` : ""}`,
          at: Date.now(),
        });
        ctx.ui.notify(`Marked ${entry.key} as failed; the next turn re-ranks with that in mind`, "info");
        return;
      }
      const last = router?.last() ?? {};
      const state = last.state;
      const cooldowns = Object.entries(ps.health)
        .filter(([, v]) => v.until > Date.now())
        .map(([k, v]) => `${k} (${v.kind}, ${Math.ceil((v.until - Date.now()) / 1000)}s)`);
      ctx.ui.notify(
        [
          `Last pick: ${last.pick ?? "(none)"} — ${last.why ?? "no decision yet"}`,
          `Floor ${router?.floor() ?? rt.routerOpts.floor} · source ${state?.source ?? "-"} · expected turns ${state?.turns?.toFixed(1) ?? "-"}`,
          modeSummary(),
          "Chain:",
          ...(last.rank?.chain ?? []).map(
            (r, i) => `  ${i + 1}. ${r.key.padEnd(15)} p=${r.pSuccess.toFixed(3)}  attempt ~$${r.attemptUsd.toFixed(4)}  per success ~$${r.usdPerSuccess.toFixed(4)}${r.aboveFloor ? "" : "  (below floor)"}`,
          ),
          "Dropped:",
          ...(last.rank?.dropped ?? []).map((d) => `  ${d.key}: ${d.reason}`),
          `Cooldowns: ${cooldowns.join(", ") || "none"}`,
          `Log: ${rt.routerOpts.logPath}`,
        ].join("\n"),
        "info",
      );
    },
  });


  // ---- /router-ui --------------------------------------------------------------
  pi.registerCommand("router-ui", {
    description: "Local control panel in your browser (127.0.0.1, one-time token): /router-ui [start | stop | status]",
    getArgumentCompletions: (prefix: string) => completeArguments(["start", "stop", "status"], prefix),
    handler: async (args, ctx: ExtensionContext) => {
      const sub = args.trim().toLowerCase() || "start";
      if (rt.role() !== "root") {
        ctx.ui.notify("The control panel runs from the main session only.", "warning");
        return;
      }
      if (sub === "stop") {
        if (!rt.panel) return ctx.ui.notify("The control panel is not running.", "info");
        await rt.panel.close();
        rt.panel = undefined;
        return ctx.ui.notify("Control panel stopped; its port is closed.", "info");
      }
      if (sub === "status") {
        return ctx.ui.notify(rt.panel ? `Control panel: ${rt.panel.url}` : "The control panel is not running. Start it with /router-ui start.", "info");
      }
      if (sub !== "start") return ctx.ui.notify("Usage: /router-ui [start | stop | status]", "error");
      if (rt.panel) return ctx.ui.notify(`Control panel already running: ${rt.panel.url}`, "info");
      const telemetry = rt.telemetry();
      if (!telemetry) return ctx.ui.notify("Telemetry is not ready yet; try again after the first message.", "warning");
      rt.panel = await startPanel({
        snapshot: () => panelSnapshot(telemetry, { cwd: rt.cwd(), budgetLabel: rt.budgetLabel(), turnsLabel: rt.turnsLabel(), floor: rt.router()?.floor() }),
        setMode: (a) => applyModeArgs(rt, a),
        setTier3: (key, save) => applyTier3(rt, key, Boolean(save)),
        subscribe: (listener) => {
          const wrapped = (event: any) => listener({ type: event.type, data: event.data });
          processState().listeners.add(wrapped);
          return () => processState().listeners.delete(wrapped);
        },
      });
      ctx.ui.notify(`Control panel: ${rt.panel.url}\nOpen it in a browser (or pi-desktop's browser pane). It stops with /router-ui stop or when the session ends.`, "info");
    },
  });
}

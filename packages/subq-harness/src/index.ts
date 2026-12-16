import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, type BeforeProviderRequestEvent, type ExtensionAPI, type ExtensionContext, type MessageEndEvent, type ToolExecutionEndEvent, type ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { callSubQSnap, resolveSubqApiKey } from "./snap.ts";
import { assessRisk, catastrophicReason, createConfirmQueue, pushesImplicitly, RISK_THRESHOLD, riskyReasons } from "./risk.ts";
import { registerVerifyTool } from "./tools/verify.ts";
import { registerRecallTool } from "./tools/recall.ts";
import { registerDelegateTool } from "./tools/delegate.ts";
import { registerReadManyTool } from "./tools/read-many.ts";
import { registerDelegateBrief } from "./tools/delegate-brief.ts";
import { SavantLeases } from "./savant/lease.ts";
import { pingPayload, SavantWarmer, warmerPromptTokens, warmPingUsd } from "./savant/warmer.ts";
import { randomUUID } from "node:crypto";
import {
  CommandLoopGuard,
  EditChurnGuard,
  bashWritesOutsideWorkspace,
  bashWriteTargets,
  decideEdit,
  extractPathArgs,
  isInsideWorkspace,
  READ_ONLY_TOOLS,
  withinScope,
} from "./guards.ts";
import { DEFAULT_CONFIRM_TIMEOUT_MS, loadHarnessSettings, readHarnessBlocks, resolveConfig } from "./config.ts";
import { detectSandbox, parseSandbox, parseSandboxNetwork, sandboxCommand, sandboxStatus, sandboxWritable, type SandboxKind } from "./sandbox.ts";
import { pruneToolResults, truncateToolResults, type ContextMessage } from "./context-edit.ts";
import {
  activeAgentName,
  classifyNonRoot,
  claimRoot,
  emit,
  isRoot,
  processState,
  releaseRoot,
  type Role,
} from "./runtime/process-state.ts";
import { advisorModel, agentDirs, findAgentModel, findAgentPermission, listAgentPins, splitModelRef } from "./runtime/agents.ts";
import { stopAllSubagents } from "./runtime/subagents.ts";
import { spillToDir } from "./runtime/spill.ts";
import { StuckGuard } from "./runtime/stuck-guard.ts";
import { anchorTail, RECITE_MARKER } from "./runtime/tail-anchor.ts";
import { NOTES_MARKER, readAgentNotes } from "./runtime/agent-notes.ts";
import { ExecutionLedger, LEDGER_MARKER, supersedeMessages, VERIFY_MARKER } from "./runtime/execution-ledger.ts";
import { collectNestedAgentsNotes, nestedAgentsSection } from "./runtime/nested-agents.ts";
import { blockReason, hookWarnings, NO_HOOKS, runHook, type HookConfig } from "./runtime/hooks.ts";
import { classifyFailure, retryAfterMs, setCooldownUntil } from "./router/failover.ts";
import { loadHealth, mergeHealth, saveHealth } from "./router/health-store.ts";
import { recordUsage, snapTokensFromCost, snapUsageRecord } from "./runtime/usage.ts";
import { describeMode, isModelAllowed, readSavedMode, validateModeSpec } from "./router/mode.ts";
import { findPreset } from "./router/presets.ts";
import { hintKey, parseRouteHintText } from "./router/hints.ts";
import { priceFactor, readOverrides, scaleUsageCost } from "./router/pricing.ts";
import { loadRoster, rosterFileProblem, rosterKeyFor } from "./router/roster.ts";
import { modeNow, rankForTask, registerRouter, type RouterHandle, type RouterOptions } from "./router/register.ts";
import { registerSnapTools } from "./tools/snap-tools.ts";
import { registerCommands, type HarnessRuntime } from "./commands.ts";
import { createTelemetry, hudLines, type Telemetry } from "./ui/telemetry.ts";
import { costFromUsage } from "./ledger.ts";

// ---------------------------------------------------------------------------
// SubQ harness v2 composition root.
//
// The first activation in a process is the ROOT (the session you talk to): it
// owns the virtual model `subq-router/auto`, flags, the status line, the
// orchestrator lock, the turn cap and ledger persistence. Later activations in
// the same process are subagent CHILDREN: they keep the safety guards and check
// the shared (process-wide) ledger, cap and mode. See runtime/process-state.ts.
// ---------------------------------------------------------------------------

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE_AGENTS = path.join(PACKAGE_DIR, "agents");
/** Tool results whose `usage` is subagent spend already counted from `subagents:usage`. */
const NESTED_USAGE_COUNTED_ELSEWHERE = new Set(["Agent", "get_subagent_result", "steer_subagent", "SubagentWorkflow", "delegate_distilled_brief"]);
/** Savant prompts at least this large take a cross-process lease. */
const LEASE_MIN_TOKENS = 500_000;
/** Errors Pi retries (route() handles them); anything else ends the turn and is recorded here. */
const RETRY_HANDLED = new Set(["rate_limit", "overloaded", "network", "overflow"]);

/** The default output-efficiency rules. */
export const EFFICIENCY_PROMPT = [
  "- Batch independent tool calls in ONE response (several reads, greps or searches at once): the harness runs them concurrently.",
  "- Read whole modules per call (up to ~100K tokens) instead of one 200-line window, and never re-read what is already in context.",
  "- Prefer one call that answers several questions over several small calls.",
  "- End a turn with code and the tests that prove it, not a plan.",
].join("\n");

export default function subqHarnessExtension(pi: ExtensionAPI) {
  const token = Symbol("subq-harness-activation");
  const ps = processState();
  const agentDir = getAgentDir();
  const settingsFile = path.join(agentDir, "settings.json");
  /** Cooldowns shared by every Pi process on this machine (survives restarts). */
  const healthFile = path.join(agentDir, "state", "router-health.json");
  const subqKey = () => resolveSubqApiKey({ authJsonPath: path.join(agentDir, "auth.json") });

  const floorEnv = Number(process.env.SUBQ_ROUTER_FLOOR ?? "0.6");
  const routerOpts: RouterOptions = {
    agentDir,
    snapKey: subqKey,
    logPath: process.env.SUBQ_ROUTER_LOG ?? path.join(agentDir, "state", "subq-router.jsonl"),
    rosterFile: path.join(agentDir, "subq-harness", "roster.json"),
    floor: Number.isFinite(floorEnv) && floorEnv >= 0 && floorEnv <= 1 ? floorEnv : 0.6,
    overheadTokens: Number(process.env.SUBQ_ROUTER_OVERHEAD_TOKENS ?? "16000") || 16_000,
    snapEndpoint: process.env.SUBQ_ROUTER_SNAP_ENDPOINT,
  };

  let role: Role = claimRoot(token) ? "root" : "child";
  let router: RouterHandle | undefined;
  const ensureRouter = () => {
    if (!router) router = registerRouter(pi, routerOpts);
  };
  if (role === "root") ensureRouter();

  const bashGuard = new CommandLoopGuard();
  const editGuard = new EditChurnGuard();
  const pendingBash = new Map<string, string>();
  // Opt-in: PI_SUBQ_STUCK_GUARD=1 turns on the no-progress detector (A/B-able).
  const stuckGuard = process.env.PI_SUBQ_STUCK_GUARD === "1" ? new StuckGuard() : undefined;
  // Set when a compaction happens and the notes should be re-injected next request.
  let notesAfterCompaction = false;
  // Opt-in output-efficiency rules (batch independent calls, read wide, never re-read).
  let efficiencyText: string | undefined;
  let efficiencyAfterCompaction = false;
  const EFFICIENCY_MARKER = "<!-- subq-efficiency -->";
  // Opt-in execution ledger: what was read/changed (with hashes) and which commands failed.
  const supersedeEnabled = process.env.PI_SUBQ_SUPERSEDE === "1";
  const executionLedger = process.env.PI_SUBQ_LEDGER === "1" || supersedeEnabled ? new ExecutionLedger() : undefined;
  let ledgerAfterCompaction = false;
  // Opt-in prompt-cache-friendly recency anchor; A/B it with --env PI_SUBQ_TAIL_ANCHOR=1.
  const tailAnchor = process.env.PI_SUBQ_TAIL_ANCHOR === "1"
    ? process.env.PI_SUBQ_TAIL_ANCHOR_TEXT?.trim() || "Reminder: answer the most recent user request. Do not repeat work already done in this conversation, and keep edits minimal."
    : undefined;
  // Opt-in recite-then-act: restate the goal and the constraints before acting.
  const recite = process.env.PI_SUBQ_RECITE === "1"
    ? process.env.PI_SUBQ_RECITE_TEXT?.trim() || "Before acting, restate in one short paragraph: (a) the user's goal, (b) the constraints that still apply, (c) what has already been tried and failed. Then continue."
    : undefined;
  let configuredLock = false;
  let maxTurns = Number.POSITIVE_INFINITY;
  let hookConfig: HookConfig = NO_HOOKS;
  let rootCtx: ExtensionContext | undefined;
  let agentName: string | undefined;
  let telemetry: Telemetry | undefined;
  /** Commands a human already approved in this session (no second prompt). */
  const approvedCommands = new Set<string>();
  let verifyFailures = 0;
  /** Context editing (subqHarness.pruneToolResults, on unless disabled). */
  let pruneEnabled = true;
  /** Opt-in OS sandbox for bash calls (subqHarness.sandbox / SUBQ_SANDBOX). */
  let sandboxKind: SandboxKind | undefined;
  /** True when a sandbox was asked for, even if no mechanism is installed. */
  let sandboxRequested = false;
  /** Extra paths the sandbox leaves writable (subqHarness.sandboxWritable). */
  let sandboxWritable_: string[] = [];
  /** Resolved `permissions:` of this activation's agent (children only). */
  let agentPermission: "read-only" | "workspace-only" | undefined;
  let agentAsk: string[] = [];
  let agentScope: string[] = [];
  let agentPermissionResolved = false;
  const leaseId = randomUUID();
  const leases = new SavantLeases({ file: path.join(agentDir, "state", "savant-inflight.json") });
  let leaseHeld = false;
  const releaseLease = () => {
    if (!leaseHeld) return;
    leaseHeld = false;
    void leases.release(leaseId).catch(() => {});
  };
  const savantBaseUrl = (() => {
    try {
      return String(JSON.parse(fs.readFileSync(path.join(agentDir, "models.json"), "utf8"))?.providers?.subq?.baseUrl ?? "https://api.subq.ai/v1").replace(/\/$/, "");
    } catch {
      return "https://api.subq.ai/v1";
    }
  })();
  const warmEnabled = (() => {
    try {
      return JSON.parse(fs.readFileSync(settingsFile, "utf8"))?.subqHarness?.warm !== false;
    } catch {
      return true;
    }
  })();
  const warmer = new SavantWarmer(
    {
      ping: async (payload) => {
        const key = subqKey();
        if (!key) return { ok: false, promptTokens: 0, cachedTokens: 0 };
        const res = await fetch(`${savantBaseUrl}/chat/completions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
          body: JSON.stringify(pingPayload(payload)),
          signal: AbortSignal.timeout(10 * 60_000),
        });
        if (!res.ok) return { ok: false, promptTokens: 0, cachedTokens: 0 };
        const body: any = await res.json();
        const promptTokens = Number(body?.usage?.prompt_tokens ?? 0);
        const cachedTokens = Number(body?.usage?.prompt_tokens_details?.cached_tokens ?? 0);
        return { ok: true, promptTokens, cachedTokens };
      },
      onPing: (result, count) => {
        const savant = loadRoster(routerOpts.rosterFile).find((e) => e.key === "savant");
        const factor = priceFactor(ps.priceOverrides, "subq", savant?.modelId, Date.now());
        const usd = warmPingUsd(result.promptTokens, result.cachedTokens, factor);
        if (usd > 0) ps.ledger.addNestedUsage({ cost: { total: usd } });
        recordUsage(pi, { ...snapUsageRecord(result.promptTokens, usd, `savant cache warm ${count}/4${result.cachedTokens ? "" : " (no cache hit; warming stopped)"}`), kind: "cache-warm", model: savant?.modelId ?? "subq-savant-1.4" });
        emit({ type: "ledger" });
      },
    },
    warmEnabled,
  );

  /** The checked-out branch of a directory, or undefined outside a repo or on a detached HEAD. */
  const currentBranch = (cwd: string): string | undefined => {
    try {
      // symbolic-ref also works on an unborn branch (a fresh repo); it fails on a detached HEAD.
      const out = execFileSync("git", ["-C", cwd, "symbolic-ref", "--short", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3_000 }).trim();
      return out || undefined;
    } catch {
      return undefined;
    }
  };

  const ensureWorkspace = (cwd: string) => fs.mkdirSync(path.resolve(cwd, "_workspace", "tasks"), { recursive: true });
  const budgetLabel = () => (Number.isFinite(ps.capUsd) ? `$${ps.capUsd.toFixed(2)}` : "$∞");
  const turnsLabel = () => (Number.isFinite(maxTurns) ? String(maxTurns) : "∞");

  /** Lock = configured lock OR a read-only preset. Root only. */
  const recomputeLock = (ctx?: ExtensionContext) => {
    const preset = findPreset(ps.sessionPreset ?? ps.savedPreset);
    ps.lock = configuredLock || Boolean(preset?.lock);
    const c = ctx ?? rootCtx;
    if (ps.lock && c) ensureWorkspace(c.cwd);
  };

  /** Window of the model that answered last, for the HUD's context percentage. */
  const hudContextWindow = (): number | undefined => {
    const handle = router?.last();
    // The picked model is not always in rank.chain (e.g. every model cooling down).
    const target = handle?.provider && handle?.modelId ? { provider: handle.provider, modelId: handle.modelId } : handle?.rank?.chain?.[0];
    const model = target && rootCtx?.modelRegistry?.find ? rootCtx.modelRegistry.find(target.provider, target.modelId) : undefined;
    return Number((model as { contextWindow?: number } | undefined)?.contextWindow) || undefined;
  };

  const refresh = (ctx?: ExtensionContext) => {
    const c = ctx ?? rootCtx;
    if (role !== "root" || !c) return;
    const total = ps.ledger.total();
    const mode = modeNow(Date.now());
    const preset = ps.sessionPreset ?? ps.savedPreset;
    const lock = ps.lock ? " · lock" : "";
    const modeLabel = mode.name === "auto" && !preset ? "" : ` · ${describeMode(mode)}${preset ? `+${preset}` : ""}`;
    c.ui.setStatus("subq-harness", `$${total.toFixed(3)}/${budgetLabel()} · ${ps.ledger.turns}/${turnsLabel()}t${lock}${modeLabel}`);
  };

  const appendLedger = () => {
    try {
      pi.appendEntry("subq-harness-ledger", ps.ledger.snapshot());
    } catch {
      // stale ctx during shutdown
    }
  };

  /** The physical model that answered last in this activation's own session. */
  const lastPhysicalModel = (ctx: ExtensionContext): { provider: string; modelId: string } | undefined => {
    try {
      const entries = ctx.sessionManager.getEntries() as any[];
      for (let i = entries.length - 1; i >= 0; i--) {
        const m = entries[i]?.message;
        if (entries[i]?.type === "message" && m?.role === "assistant" && m.provider && m.model && m.provider !== "subq-router") {
          return { provider: String(m.provider), modelId: String(m.model) };
        }
      }
    } catch {
      // no session
    }
    return undefined;
  };

  /** Tell the router this model could not do the task (penalised at the next ranking). */
  const signalCapabilityFailure = (ctx: ExtensionContext, why: string) => {
    const model = lastPhysicalModel(ctx);
    if (!model) return;
    const roster = loadRoster(routerOpts.rosterFile);
    const key = rosterKeyFor([...ps.extraRoster, ...roster], model.provider, model.modelId);
    if (!key) return;
    ps.pendingFailures.push({ key, provider: model.provider, modelId: model.modelId, kind: "capability", note: `${key}${agentName ? ` (as ${agentName})` : ""}: ${why}`, at: Date.now() });
  };

  const warnUnavailableModels = (ctx: ExtensionContext) => {
    for (const pin of listAgentPins(agentDirs(ctx.cwd, agentDir, PACKAGE_AGENTS))) {
      if (!pin.model || pin.model === "subq-router/auto") continue;
      const ref = splitModelRef(pin.model);
      const model = ref ? ctx.modelRegistry.find(ref.provider, ref.modelId) : undefined;
      if (!model || !ctx.modelRegistry.hasConfiguredAuth(model)) {
        ctx.ui.notify(
          `Subagent '${pin.name}' pins unavailable model '${pin.model}'; it will inherit the parent model. Configure the provider key or change the pin.`,
          "warning",
        );
      }
    }
  };

  // -------------------------------------------------------------------------
  // Flags (root reads them; registering them everywhere is harmless).
  // No defaults: an unset flag reads as undefined, so any explicit value wins.
  // -------------------------------------------------------------------------
  pi.registerFlag("orchestrator-lock", {
    description: "Lock the root agent from editing files outside _workspace/; force subagent delegation",
    type: "boolean",
  });
  pi.registerFlag("budget-usd", {
    description: "Hard session spend cap in USD (root + subagents + advisor + Snap); 0 or off = uncapped",
    type: "string",
  });
  pi.registerFlag("max-session-turns", {
    description: "Optional hard turn limit for autonomous runs (0 = unlimited)",
    type: "string",
  });
  pi.registerFlag("harness-mode", {
    description: "Harness mode for this run: auto | subq-only | providers:<a,b> | pin:<provider/model> | <preset>",
    type: "string",
  });

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------
  pi.on("session_start", async (_event, ctx) => {
    // These are ordinary settings, so a TRUSTED project's .pi/settings.json
    // applies too - reading only the global file silently ignored it (and made
    // a project that asked for a sandbox run unsandboxed).
    const settings = {
      subqHarness: readHarnessBlocks(settingsFile, ctx.isProjectTrusted() ? path.join(ctx.cwd, ".pi", "settings.json") : undefined) as {
        pruneToolResults?: boolean; sandbox?: string; sandboxWritable?: string[]; sandboxNetwork?: unknown; verifyParallel?: unknown; efficiencyPrompt?: unknown;
      },
    };
    pruneEnabled = settings.subqHarness?.pruneToolResults !== false;
    const sandboxSetting = parseSandbox(process.env.SUBQ_SANDBOX ?? settings.subqHarness?.sandbox);
    ps.sandboxNetwork = parseSandboxNetwork(settings.subqHarness?.sandboxNetwork);
    // The env form is what an A/B varies (settings files are not pi arguments).
    const envEfficiency = process.env.PI_SUBQ_EFFICIENCY_PROMPT;
    const rawEfficiency = envEfficiency !== undefined ? (envEfficiency === "1" ? true : envEfficiency) : settings.subqHarness?.efficiencyPrompt;
    // Default ON after the A/B (longctx-r2: -32% cost per task, same success;
    // neutral on the edit smoke suite). Turn it off with false/"0"/"off".
    const efficiencyOff = rawEfficiency === false || rawEfficiency === "0" || rawEfficiency === "off" || rawEfficiency === "";
    efficiencyText = efficiencyOff
      ? undefined
      : rawEfficiency === undefined || rawEfficiency === true
        ? EFFICIENCY_PROMPT
        : typeof rawEfficiency === "string" && rawEfficiency.trim()
          ? rawEfficiency.trim()
          : EFFICIENCY_PROMPT;
    const verifyParallel = Number(settings.subqHarness?.verifyParallel);
    ps.verifyParallel = Number.isInteger(verifyParallel) && verifyParallel > 0 ? Math.min(16, verifyParallel) : 1;
    sandboxRequested = sandboxSetting !== "off";
    const onPath = (name: string) => (process.env.PATH ?? "").split(path.delimiter).some((dir) => dir && fs.existsSync(path.join(dir, name)));
    const hasBwrap = onPath("bwrap");
    const hasSrt = onPath("srt");
    sandboxKind = sandboxSetting === "off" ? undefined : detectSandbox(hasBwrap ? ["bwrap"] : []);
    const writableEnv = (process.env.SUBQ_SANDBOX_WRITABLE ?? "").split(",").map((dir) => dir.trim()).filter(Boolean);
    sandboxWritable_ = writableEnv.length > 0 ? writableEnv : (settings.subqHarness?.sandboxWritable ?? []).filter((dir): dir is string => typeof dir === "string" && dir.length > 0);
    ps.sandbox = sandboxKind;
    ps.sandboxWritable = sandboxWritable_;
    if (!isRoot(token) && claimRoot(token)) {
      role = "root";
      ensureRouter();
    }
    if (!isRoot(token)) {
      role = classifyNonRoot(ctx.hasUI);
      agentName = activeAgentName(ctx.getSystemPrompt());
      if (role === "duplicate") {
        ctx.ui.notify("subq-harness is loaded twice in this session; the second copy stays inactive. Remove the duplicate package entry.", "warning");
        return;
      }
      // Hooks are operator policy: a subagent must not bypass a blocking pre
      // hook just because it is a separate activation of this extension.
      const childSettings = loadHarnessSettings(agentDir, ctx.cwd, ctx.isProjectTrusted());
      hookConfig = resolveConfig({ flags: {}, env: process.env, project: childSettings.project, global: childSettings.global }).hooks;
      return;
    }

    role = "root";
    rootCtx = ctx;
    if (sandboxRequested && !sandboxKind && ctx.hasUI) {
      ctx.ui.notify(`Sandbox requested (subqHarness.sandbox / SUBQ_SANDBOX) but ${sandboxStatus(hasBwrap ? ["bwrap"] : hasSrt ? ["srt"] : []).note}.`, "warning");
    }
    // A verify streak does not survive a new session: one failure in a fresh
    // session must not trip the capability signal on the strength of an old one.
    verifyFailures = 0;
    // Pick up cooldowns other processes on this machine already learned.
    ps.health = mergeHealth(loadHealth(healthFile, Date.now()), ps.health);
    ps.ledger.reset();
    ps.ledger.restoreFromEntries(ctx.sessionManager.getEntries());

    const { global, project, problems } = loadHarnessSettings(agentDir, ctx.cwd, ctx.isProjectTrusted());
    for (const problem of problems) ctx.ui.notify(`Settings ignored: ${problem}`, "warning");
    const rosterProblem = rosterFileProblem(routerOpts.rosterFile);
    if (rosterProblem) ctx.ui.notify(`Roster ignored (using the default roster): ${rosterProblem}`, "warning");
    const config = resolveConfig({
      flags: {
        budgetUsd: pi.getFlag("budget-usd"),
        maxSessionTurns: pi.getFlag("max-session-turns"),
        orchestratorLock: pi.getFlag("orchestrator-lock"),
      },
      env: process.env,
      project,
      global,
    });
    ps.capUsd = config.budgetCapUsd;
    maxTurns = config.maxTurns;
    configuredLock = config.orchestratorLock;
    ps.riskAllow = config.riskAllow;
    ps.confirmTimeoutMs = config.confirmTimeoutMs;
    hookConfig = config.hooks;

    ps.savedMode = readSavedMode(settingsFile);
    ps.priceOverrides = readOverrides(settingsFile);
    try {
      const harness = JSON.parse(fs.readFileSync(settingsFile, "utf8"))?.subqHarness ?? {};
      ps.savedPreset = findPreset(harness.preset)?.name;
      if (typeof harness.tier3 === "string") ps.tier3 = harness.tier3;
    } catch {
      // no settings file
    }
    const flagMode = pi.getFlag("harness-mode");
    if (typeof flagMode === "string" && flagMode) {
      const preset = findPreset(flagMode);
      if (preset) ps.sessionPreset = preset.name;
      else {
        const spec = validateModeSpec(flagMode.replace(":", " "));
        if (spec) ps.sessionMode = spec;
        else ctx.ui.notify(`Unknown --harness-mode '${flagMode}'; staying in ${describeMode(modeNow(Date.now()))}.`, "warning");
      }
    }
    recomputeLock(ctx);

    // One confirmation at a time, for the root and for subagents (which have no UI).
    // An RPC client that never answers the dialog must not hang the agent forever:
    // after subqHarness.confirmTimeoutMs (default 10 minutes) it fails closed.
    ps.confirm = ctx.hasUI
      ? createConfirmQueue((title, message) => ctx.ui.confirm(title, message, { timeout: ps.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS }), { timeoutMs: ps.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS })
      : undefined;

    // One plain-text HUD widget, rebuilt only on state transitions (decision,
    // ledger, mode, guard), never on a timer. Disable with subqHarness.hud=false.
    telemetry?.dispose();
    let hudEnabled = true;
    try {
      hudEnabled = JSON.parse(fs.readFileSync(settingsFile, "utf8"))?.subqHarness?.hud !== false;
    } catch {
      // default on
    }
    telemetry = createTelemetry(() => {
      if (!hudEnabled || !rootCtx?.hasUI) return;
      try {
        rootCtx.ui.setWidget("subq-hud", hudLines(telemetry!, { budgetLabel: budgetLabel(), turnsLabel: turnsLabel(), thinking: pi.getThinkingLevel?.(), contextWindow: hudContextWindow() }));
      } catch {
        // UI gone (shutdown)
      }
    });
    if (hudEnabled && ctx.hasUI) ctx.ui.setWidget("subq-hud", hudLines(telemetry, { budgetLabel: budgetLabel(), turnsLabel: turnsLabel(), contextWindow: hudContextWindow() }));
    warnUnavailableModels(ctx);
    refresh(ctx);
    emit({ type: "mode" });
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    warmer.cancel();
    releaseLease();
    if (role !== "root") return;
    try {
      ctx.ui.setStatus("subq-harness", undefined);
      ctx.ui.setStatus("subq-router", undefined);
    } catch {
      // ignore
    }
    try {
      ctx.ui.setWidget("subq-hud", undefined);
    } catch {
      // ignore
    }
    telemetry?.dispose();
    telemetry = undefined;
    if (runtime.panel) {
      await runtime.panel.close();
      runtime.panel = undefined;
    }
    rootCtx = undefined;
    saveHealth(healthFile, ps.health, Date.now());
    releaseRoot(token);
  });

  // Children register their routing hint (from their own system prompt) under
  // their task text; route() runs with the root's ctx and cannot see it.
  // Root: static, cache-friendly orchestration contract (no volatile text).
  // What the environment allows, said up front so the agent does not learn it by
  // getting "Read-only file system" back.
  const sandboxContract = (): string =>
    sandboxKind
      ? [
          "## SANDBOX CONTRACT",
          `Your bash commands and file writes run in an OS sandbox: only the working directory, the temp directory${sandboxWritable_.length ? ` and ${sandboxWritable_.join(", ")}` : ""} are writable; the rest of the filesystem is read-only.`,
          "A 'Read-only file system' error means that, not a permissions bug: keep writes in the working tree, or ask for the path to be added.",
        ].join("\n")
      : "";

  pi.on("before_agent_start", async (event, ctx) => {
    // Rules living in a subdirectory are invisible to Pi's upward loader.
    const nested = nestedAgentsSection(collectNestedAgentsNotes(ctx.cwd), { untrusted: !(ctx.isProjectTrusted?.() ?? false) });
    const efficiency = efficiencyText ? `## OUTPUT EFFICIENCY\n${efficiencyText}` : "";
    if (role === "child") {
      const prompt = (event as any).prompt;
      if (typeof prompt === "string" && prompt.trim()) {
        const hint = parseRouteHintText(event.systemPrompt);
        ps.childHints.set(hintKey(prompt), { ...hint, agent: hint.agent ?? agentName ?? "subagent" });
        while (ps.childHints.size > 200) ps.childHints.delete(ps.childHints.keys().next().value as string);
      }
      const note = sandboxContract();
      const extra = [nested, efficiency, note].filter(Boolean).join("\n\n");
      return extra ? { systemPrompt: `${event.systemPrompt}\n\n${extra}` } : undefined;
    }
    const sandboxNote = sandboxContract();
    if (role !== "root" || !ps.lock) {
      const extra = [nested, efficiency, sandboxNote].filter(Boolean).join("\n\n");
      return extra ? { systemPrompt: `${event.systemPrompt}\n\n${extra}` } : undefined;
    }
    const contract = [
      "## ORCHESTRATOR CONTROL-PLANE CONTRACT",
      "1. You are running in Orchestrator Lock mode. Direct code mutations outside `_workspace/` are blocked.",
      "2. Write task contracts and interface specs into `_workspace/tasks/<task-id>.md`.",
      "3. Call `snap_curate_files` to filter candidate files and `snap_route_task` to rank models for each subtask.",
      "4. Delegate implementation via `Agent` (`coder`, `test-runner`, `reviewer`, `savant-scout`, `savant-architect`).",
      "5. Validate diffs and test outputs with `snap_verify_gate` before accepting or escalating.",
    ].join("\n");
    return { systemPrompt: `${event.systemPrompt}\n\n${[contract, nested, efficiency, sandboxNote].filter(Boolean).join("\n\n")}` };
  });

  // -------------------------------------------------------------------------
  // Spend accounting (root only; children's spend arrives on the root's bus)
  // -------------------------------------------------------------------------
  pi.on("turn_end", async (event, ctx) => {
    if (role !== "root") return;
    ps.ledger.turns += 1;
    ps.ledger.addParentUsage((event as any).message?.usage);
    appendLedger();
    refresh(ctx);
    emit({ type: "ledger" });
  });

  // Once the cap has stopped the fleet, do not re-run the RPC on every usage
  // event; and a bus that throws must not become an unhandled rejection.
  let subagentsStoppedForCap = false;
  pi.events.on("subagents:usage", (payload: any) => {
    if (role !== "root") return;
    ps.ledger.addNestedUsage(payload?.usage);
    refresh();
    emit({ type: "ledger" });
    if (ps.ledger.total() >= ps.capUsd && !subagentsStoppedForCap) {
      subagentsStoppedForCap = true;
      void stopAllSubagents(pi.events as any)
        .then((n) => {
          if (n > 0) rootCtx?.ui.notify(`Budget cap reached: stopped ${n} running subagent(s).`, "warning");
        })
        .catch(() => {
          // the subagent service may be gone; the cap still blocks new turns
        });
    }
  });

  // Price overrides at the source: every assistant message's cost is rescaled
  // (e.g. SubQ free until a date), in the root and in children, so the ledger,
  // the footer and subagent usage all see the same numbers.
  pi.on("message_end", async (event: MessageEndEvent) => {
    if (role === "duplicate") return undefined;
    const message = event?.message;
    if (message?.role !== "assistant") return undefined;

    if (message.stopReason === "error" && message.errorMessage && message.provider && message.model) {
      const kind = classifyFailure(message.errorMessage);
      if (!RETRY_HANDLED.has(kind)) {
        const key = rosterKeyFor([...ps.extraRoster, ...loadRoster(routerOpts.rosterFile)], String(message.provider), String(message.model));
        ps.pendingFailures.push({
          key: key ?? `${message.provider}/${message.model}`,
          provider: String(message.provider),
          modelId: String(message.model),
          kind,
          note: `${message.model} ended the turn with ${kind}: ${String(message.errorMessage).slice(0, 160)}`,
          at: Date.now(),
        });
      }
    }

    const billed = Number(message.usage?.input ?? 0) + Number(message.usage?.cacheRead ?? 0) + Number(message.usage?.cacheWrite ?? 0);
    if (role === "root" && billed > 0) ps.lastPromptTokens = billed;
    if (String(message.model ?? "").startsWith("subq-savant") && message.usage) {
      warmer.onResponse(warmerPromptTokens(message.usage));
    }
    if (message.usage?.cost && message.provider) {
      const factor = priceFactor(ps.priceOverrides, String(message.provider), message.model ? String(message.model) : undefined, Date.now());
      if (factor !== 1) return { message: { ...message, usage: scaleUsageCost(message.usage, factor) } };
    }
    return undefined;
  });

  pi.on("tool_result", async (event: ToolResultEvent, ctx) => {
    if (role === "duplicate") return;
    // `details` is tool-specific and typed unknown by the host.
    const details = event.details as { gateAction?: unknown } | undefined;
    if (event.toolName === "snap_verify_gate" && String(details?.gateAction ?? "").startsWith("escalate_")) {
      signalCapabilityFailure(ctx, `snap_verify_gate chose ${String(details?.gateAction)}`);
    }
    // Record file activity only when it actually happened: a blocked write
    // never changed the file, so it must not supersede a read or ask for tests.
    if (executionLedger && !event.isError) {
      const args = (event.input ?? {}) as Record<string, any>;
      if (typeof args.path === "string") {
        if (event.toolName === "read") executionLedger.file("read", args.path, undefined, event.toolCallId);
        else if (event.toolName === "write") executionLedger.file("write", args.path, String(args.content ?? ""), event.toolCallId);
        else if (event.toolName === "edit") executionLedger.file("edit", args.path, JSON.stringify(args), event.toolCallId);
      }
    }
    const command = pendingBash.get(event.toolCallId);
    if (command) {
      bashGuard.recordResult(command, Boolean(event.isError));
      executionLedger?.bash(command, Boolean(event.isError));
      pendingBash.delete(event.toolCallId);
    }
    if (hookConfig.postToolUse.length) {
      const resultText = (event.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("\n").slice(0, 4_000);
      const outcomes = hookConfig.postToolUse.map((hook) =>
        runHook(hook, { event: "postToolUse", tool: event.toolName, input: event.input, isError: event.isError, result: resultText }, { cwd: ctx.cwd }),
      );
      const failed = outcomes.filter((o) => o.timedOut || o.code !== 0);
      if (failed.length) emit({ type: "guard", data: { tool: event.toolName, reason: `post-tool hook failed: ${failed.map((o) => o.hook).join(", ")}`, blocked: false } });
    }
    if (stuckGuard) {
      const text = (event.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("\n");
      const verdict = stuckGuard.record({ tool: event.toolName, args: event.input, result: text, isError: event.isError });
      if (verdict.stuck) {
        emit({ type: "guard", data: { tool: event.toolName, reason: `STUCK DETECTOR: ${verdict.detail}. Change approach or stop.`, blocked: false } });
        stuckGuard.reset();
      }
    }
    if (role !== "root") return;
    const nested = event.usage;
    if (nested && !NESTED_USAGE_COUNTED_ELSEWHERE.has(event.toolName) && costFromUsage(nested) > 0) {
      ps.ledger.addNestedUsage(nested);
      appendLedger();
      refresh(ctx);
      emit({ type: "ledger" });
    }
  });

  // Provider Retry-After → an exact cooldown for the model this session just
  // called (Pi 1.8 fires after_provider_response for 4xx/5xx too). The event
  // carries no model, so remember the model id of this session's last request.
  let lastRequestModelId: string | undefined;
  pi.on("before_provider_request", async (event: BeforeProviderRequestEvent) => {
    const payload = event.payload as Record<string, unknown>;
    const id = payload?.model;
    if (typeof id === "string") lastRequestModelId = id;
    if (role === "duplicate" || typeof id !== "string" || !id.startsWith("subq-savant")) return;
    warmer.onRequest(payload);
    const estimate = Math.ceil(JSON.stringify(payload).length / 3.6);
    if (estimate >= LEASE_MIN_TOKENS) {
      const granted = await leases.acquire(leaseId, estimate);
      leaseHeld = true;
      if (!granted) rootCtx?.ui.notify("Savant concurrency lease timed out; sending anyway.", "warning");
    }
  });
  pi.on("after_provider_response", async (event) => {
    releaseLease();
    const status = Number(event.status);
    if (!lastRequestModelId || !(status === 429 || status === 503 || status === 529)) return;
    const now = Date.now();
    const ms = retryAfterMs(event.headers, now);
    if (!ms) return;
    for (const entry of [...ps.extraRoster, ...loadRoster(routerOpts.rosterFile)]) {
      if (entry.modelId === lastRequestModelId) {
        ps.health = setCooldownUntil(ps.health, entry.provider, entry.modelId, now + ms, status === 429 ? "rate_limit" : "overloaded");
      }
    }
  });

  // Compaction is where a long session loses detail; make it visible rather
  // than silent (the panel/HUD shows the event, and the root is told).
  pi.on("session_compact", async (event, ctx) => {
    if (role === "duplicate") return;
    const why = event.reason === "overflow" ? "after an overflow" : event.reason === "manual" ? "on request" : "at the context threshold";
    emit({ type: "guard", data: { tool: "compaction", reason: `context compacted ${why}${event.willRetry ? " (retrying the turn)" : ""}`, blocked: false } });
    // The next request gets the notes back (opt-in); the summary may drop them.
    if (process.env.PI_SUBQ_NOTES === "1") notesAfterCompaction = true;
    if (executionLedger) ledgerAfterCompaction = true;
    // The compacted history is what re-seeds the one-call habit: restate the rules.
    if (efficiencyText) efficiencyAfterCompaction = true;
    if (hookConfig.postCompact.length) {
      const outcomes = hookConfig.postCompact.map((hook) =>
        runHook(hook, { event: "postCompact", reason: event.reason, willRetry: event.willRetry }, { cwd: ctx.cwd }),
      );
      const failed = outcomes.filter((o) => o.timedOut || o.code !== 0);
      if (failed.length) emit({ type: "guard", data: { tool: "compaction", reason: `post-compact hook failed: ${failed.map((o) => o.hook).join(", ")}`, blocked: false } });
    }
    if (role === "root") {
      try {
        ctx.ui.notify(`Context compacted ${why}. Older detail is now only in the summary and the session file.`, "info");
      } catch {
        // UI gone
      }
    }
  });

  pi.on("agent_settled", async () => {
    releaseLease();
    if (role === "root") saveHealth(healthFile, ps.health, Date.now());
    if (role !== "duplicate") warmer.onSettled();
  });

  /** Keep an oversized result's full text on disk (private, bounded) so truncation is lossless. */
  const spillToolResult = (text: string, message: ContextMessage): string | undefined =>
    spillToDir(path.join(agentDir, "state", "tool-results"), text, { toolName: message.toolName, toolCallId: message.toolCallId });

  // Context editing: bound what OLD tool results cost before every model call.
  // Recent results, errors and user/assistant messages are never touched.
  pi.on("context", async (event, ctx) => {
    let messages = event.messages;
    if (pruneEnabled) {
      const pruned = pruneToolResults(event.messages as ContextMessage[]);
      const capped = truncateToolResults(pruned.messages, { spill: spillToolResult });
      messages = capped.messages as typeof event.messages;
      if (pruned.pruned > 0 || capped.truncated > 0) {
        const parts = [
          pruned.pruned ? `${pruned.pruned} old result(s) cleared` : "",
          capped.truncated ? `${capped.truncated} oversized result(s) capped` : "",
        ].filter(Boolean);
        // Observable, but not a block: the panel/HUD can show what was edited away.
        emit({ type: "guard", data: { tool: "context", reason: `context edit: ${parts.join(", ")} (saved ~${pruned.savedChars + capped.elidedChars} chars)`, blocked: false } });
      }
    }
    if (tailAnchor) messages = anchorTail(messages, tailAnchor) as typeof event.messages;
    if (recite) messages = anchorTail(messages, recite, { marker: RECITE_MARKER }) as typeof event.messages;
    if (notesAfterCompaction) {
      notesAfterCompaction = false;
      const notes = readAgentNotes(ctx.cwd);
      if (notes.text) messages = anchorTail(messages, notes.text, { marker: NOTES_MARKER }) as typeof event.messages;
    }
    if (supersedeEnabled && executionLedger) {
      // A read result that a later edit made stale is worse than absent.
      const result = supersedeMessages(messages, executionLedger.supersededCallIds());
      if (result.superseded > 0) messages = result.messages as typeof event.messages;
    }
    if (executionLedger) {
      const unverified = executionLedger.needsVerification();
      const text = unverified.length > 0 ? `VERIFICATION: ${unverified.slice(0, 6).join(", ")} changed after your last command. Run the tests before claiming done.` : "";
      messages = anchorTail(messages, text, { marker: VERIFY_MARKER, remove: true }) as typeof event.messages;
    }
    if (efficiencyAfterCompaction && efficiencyText) {
      efficiencyAfterCompaction = false;
      messages = anchorTail(messages, `## OUTPUT EFFICIENCY\n${efficiencyText}`, { marker: EFFICIENCY_MARKER }) as typeof event.messages;
    }
    if (ledgerAfterCompaction && executionLedger) {
      ledgerAfterCompaction = false;
      const section = executionLedger.section();
      if (section) messages = anchorTail(messages, section, { marker: LEDGER_MARKER }) as typeof event.messages;
    }
    return messages === event.messages ? undefined : { messages };
  });

  // Blocked calls never produce a tool_result; drop their pending entries here.
  pi.on("tool_execution_end", async (event: ToolExecutionEndEvent) => {
    pendingBash.delete(event?.toolCallId);
  });

  // -------------------------------------------------------------------------
  // Guards (root and children)
  // -------------------------------------------------------------------------
  const block = (tool: string, reason: string) => {
    emit({ type: "guard", data: { tool, reason, blocked: true } });
    return { block: true as const, reason };
  };

  pi.on("tool_call", async (event, ctx) => {
    if (role === "duplicate") return undefined;
    const total = ps.ledger.total();
    if (total >= ps.capUsd) {
      return block(event.toolName, `CIRCUIT BREAKER: Session spend ($${total.toFixed(4)}) reached cap (${budgetLabel()}). Summarize the current state and stop; raise the cap with /budget.`);
    }
    if (role === "root" && ps.ledger.turns >= maxTurns) {
      return block(event.toolName, `CIRCUIT BREAKER: Turn count (${ps.ledger.turns}) reached max (${maxTurns}). Stop tool calls and emit a final handoff summary.`);
    }

    if (hookConfig.preToolUse.length) {
      const outcomes = hookConfig.preToolUse.map((command) =>
        runHook(command, { event: "preToolUse", tool: event.toolName, input: event.input, cwd: ctx.cwd }, { cwd: ctx.cwd }),
      );
      const reason = blockReason(outcomes);
      if (reason) return block(event.toolName, `PRE-TOOL HOOK: ${reason}`);
      const warnings = hookWarnings(outcomes);
      if (warnings.length) emit({ type: "guard", data: { tool: event.toolName, reason: `pre-tool hook error: ${warnings.join("; ")}`, blocked: false } });
    }

    const toolName = event.toolName;
    const input = (event.input ?? {}) as Record<string, any>;
    const mode = modeNow(Date.now());

    // Plan mode means no edits - including the ones a subagent would make. The
    // orchestrator lock only forces delegation; it does not make the delegate
    // read-only, so a coder could write outside _workspace (seen live).
    if (toolName === "Agent" && (ps.sessionPreset ?? ps.savedPreset) === "plan_readonly") {
      const requested = String(input.subagent_type ?? "");
      const declared = requested ? findAgentPermission(requested, agentDirs(ctx.cwd, agentDir, PACKAGE_AGENTS))?.permission : undefined;
      if (declared !== "read-only") {
        return block(toolName, `PLAN MODE: only read-only subagents may run (asked for '${requested || "default"}'). Use reviewer or savant-scout, or leave plan mode with /plan off.`);
      }
    }

    // Mode enforcement: nothing may spend outside the allow-list.
    if (mode.name !== "auto" && toolName === "Agent") {
      const requested = typeof input.model === "string" && input.model ? input.model : undefined;
      const pin = requested ?? findAgentModel(String(input.subagent_type ?? ""), agentDirs(ctx.cwd, agentDir, PACKAGE_AGENTS))?.model;
      if (pin && pin !== "subq-router/auto") {
        const ref = splitModelRef(pin);
        if (!ref) {
          return block(toolName, `HARNESS MODE (${describeMode(mode)}): model '${pin}' must be given as provider/model, or omit it so the router picks an allowed model.`);
        }
        if (!isModelAllowed(mode, ref.provider, ref.modelId)) {
          return block(toolName, `HARNESS MODE (${describeMode(mode)}): '${pin}' is outside the allowed models. Omit the model (the router picks an allowed one) or change the mode with /harness-mode.`);
        }
      }
    }
    if (mode.name !== "auto" && toolName === "advisor") {
      const adv = advisorModel(agentDir);
      if (adv && !isModelAllowed(mode, adv.provider, adv.modelId)) {
        return block(toolName, `HARNESS MODE (${describeMode(mode)}): the advisor uses ${adv.provider}/${adv.modelId}, which is outside the allowed models. Switch it with /advisor-pi model subq/subq-savant-1.4, or change the mode.`);
      }
    }

    // A read-only agent (permissions: read-only in its definition) gets the same
    // write-lock as a locked orchestrator, even though it runs as a child.
    if (role === "child" && agentName && !agentPermissionResolved) {
      const declared = findAgentPermission(agentName, agentDirs(ctx.cwd, agentDir, PACKAGE_AGENTS));
      agentPermission = declared?.permission;
      agentAsk = declared?.ask ?? [];
      agentScope = declared?.scope ?? [];
      agentPermissionResolved = true;
    }
    const readOnly = role === "child" && agentPermission === "read-only";
    const workspaceOnly = role === "child" && agentPermission === "workspace-only";
    const lock = (role === "root" && ps.lock) || workspaceOnly;
    const lockLabel = role === "root" ? "ORCHESTRATOR WRITE-LOCK" : workspaceOnly ? "WORKSPACE-ONLY AGENT" : "READ-ONLY AGENT";
    if (role === "child" && agentAsk.includes(toolName)) {
      if (!ps.confirm) return block(toolName, `ASK POLICY: '${toolName}' needs a confirmation, and this run has no UI to ask in.`);
      const answer = await ps.confirm(`Allow ${toolName}?`, `${agentName ?? "The agent"} wants to use '${toolName}'.`);
      if (!answer.ok) return block(toolName, `ASK POLICY: '${toolName}' was not approved${answer.timedOut ? " (no answer in time)" : ""}.`);
    }

    if (toolName === "bash") {
      const command = String(input.command ?? "").trim();
      const catastrophe = catastrophicReason(command);
      if (catastrophe) {
        return block(toolName, `SAFETY BLOCK: '${command}' ${catastrophe}; the harness never runs this.`);
      }
      const reasons = riskyReasons(command, ps.riskAllow ?? []);
      // A bare `git push` pushes the CURRENT branch, which the text rules cannot see.
      if (
        !reasons.includes("push to main/master") &&
        !(ps.riskAllow ?? []).includes("push to main/master") &&
        pushesImplicitly(command) &&
        ["main", "master"].includes(currentBranch(ctx.cwd) ?? "")
      ) {
        reasons.push("push to main/master");
      }
      if (reasons.length > 0 && !approvedCommands.has(command)) {
        const assessment = await assessRisk(
          callSubQSnap,
          command,
          { cwd: ctx.cwd, reasons, agent: role === "child" ? agentName : undefined },
          { apiKey: subqKey(), timeoutMs: 8_000, maxRetries: 1, ...(routerOpts.snapEndpoint ? { endpoint: routerOpts.snapEndpoint } : {}) },
        );
        if (assessment.costUsd > 0) {
          const charged = assessment.costUsd * priceFactor(ps.priceOverrides, "subq", undefined, Date.now());
          ps.ledger.addSnapCost(charged);
          recordUsage(pi, snapUsageRecord(assessment.inputTokens, charged, "bash risk gate"));
        }
        if (assessment.score >= RISK_THRESHOLD) {
          const label = `risk ${assessment.score.toFixed(1)}/3${assessment.source === "fallback" ? " (Snap unavailable)" : ""}`;
          if (!ps.confirm) {
            return block(toolName, `RISK GATE (${label}): '${command}' needs human approval (${reasons.join(", ")}), and no one can approve in this headless session. Ask the user to run it, or choose a safer approach.`);
          }
          const who = role === "child" ? `Subagent ${agentName ?? "subagent"}` : "The agent";
          const answer = await ps.confirm(`Allow risky command? (${label})`, `${who} wants to run:

${command}

Flagged: ${reasons.join(", ")}
Directory: ${ctx.cwd}`);
          if (!answer.ok) {
            if (answer.timedOut) {
              const waitS = Math.round((ps.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS) / 1000);
              return block(toolName, `RISK GATE: no human answered the confirmation within ${waitS}s, so '${command}' was declined (${reasons.join(", ")}). Do not retry it: use the landing path (push your branch and ask the landing box to land it) or record the blocker in ~/.agent/needs-owner.md.`);
            }
            if (answer.errored) {
              return block(toolName, `RISK GATE: the confirmation for '${command}' failed, so it was declined (${reasons.join(", ")}). Do not retry it; choose another approach or ask the user.`);
            }
            return block(toolName, `RISK GATE: no approval was given for '${command}' (${reasons.join(", ")}). Do not retry it; choose another approach or ask the user.`);
          }
          approvedCommands.add(command);
          emit({ type: "guard", data: { tool: toolName, reason: `approved by user: ${command} (${label})`, blocked: false } });
        }
      }
      const loop = bashGuard.check(command);
      if (loop.block) {
        signalCapabilityFailure(ctx, `the same command failed ${bashGuard.failureCount(command)} times in a row`);
        return block(toolName, loop.reason!);
      }
      if (readOnly) {
        const verdict = bashWritesOutsideWorkspace(command, ctx.cwd);
        const writes = verdict.targets.filter((t) => t !== "/dev/null");
        if (writes.length > 0) return block(toolName, `READ-ONLY AGENT: bash command writes (${writes.join(", ")}); this agent may not write anything.`);
      } else if (lock) {
        const verdict = bashWritesOutsideWorkspace(command, ctx.cwd);
        if (verdict.outside) {
          return block(toolName, `${lockLabel}: bash command writes outside _workspace/ (${verdict.targets.join(", ")}). Keep writes in _workspace/ or ask a coder agent to make them.`);
        }
      }
      // Opt-in containment, applied after every policy check: the command the
      // agent runs is the sandboxed one, but the gate judged the original.
      // Always wrapped, even when the command itself starts with bwrap: a
      // self-supplied bwrap profile could otherwise mount the tree writable and
      // escape the containment this is here to give.
      if (role === "child" && agentScope.length > 0) {
        const outside = bashWriteTargets(command).filter((target) => !withinScope(ctx.cwd, target, agentScope));
        if (outside.length > 0) return block(toolName, `AGENT SCOPE: bash writes outside this agent's declared scope (${agentScope.join(", ")}): ${outside.slice(0, 3).join(", ")}`);
      }
      if (ps.sandbox === "bwrap") {
        input.command = sandboxCommand(command, { kind: "bwrap", cwd: ctx.cwd, writable: sandboxWritable_, network: ps.sandboxNetwork !== false });
      }
      pendingBash.set(event.toolCallId, command);
      return undefined;
    }

    if (toolName === "write" || toolName === "edit") {
      const target = String(input.path ?? "");
      if (readOnly) return block(toolName, `READ-ONLY AGENT: '${toolName}' on '${target}' is blocked; this agent may not write anything.`);

      // The bwrap sandbox only wraps bash; keep the file tools inside the same
      // writable set (the working tree and /tmp) so the containment is coherent.
      if (ps.sandbox && !sandboxWritable(target, { cwd: ctx.cwd, writable: sandboxWritable_ })) {
        return block(toolName, `SANDBOX: '${toolName}' on '${target}' is outside the sandbox's writable area (the working directory, the temp dir and any configured extra paths).`);
      }
      if (role === "child" && agentScope.length > 0 && !withinScope(ctx.cwd, target, agentScope)) {
        return block(toolName, `AGENT SCOPE: '${target}' is outside this agent's declared scope (${agentScope.join(", ")}).`);
      }
      const decision = decideEdit(editGuard, target, { locked: lock, cwd: ctx.cwd, tool: toolName, lockLabel });
      if (decision.churnBlocked) {
        signalCapabilityFailure(ctx, `'${target}' was edited ${editGuard.editCount(target)} times without converging`);
      }
      if (decision.block) return block(toolName, decision.block);
      return undefined;
    }

    if (lock && !READ_ONLY_TOOLS.has(toolName)) {
      const outside = extractPathArgs(input).filter((t) => typeof t === "string" && !isInsideWorkspace(ctx.cwd, t));
      if (outside.length > 0) {
        return block(toolName, `${lockLabel}: '${toolName}' targets paths outside _workspace/ (${outside.slice(0, 3).join(", ")}). Delegate this change to a coder subagent.`);
      }
    }
    return undefined;
  });

  // -------------------------------------------------------------------------
  // Tools and commands
  // -------------------------------------------------------------------------
  registerSnapTools(pi, {
    addSnapCost: (usd) => {
      const charged = usd * priceFactor(ps.priceOverrides, "subq", undefined, Date.now());
      ps.ledger.addSnapCost(charged);
      recordUsage(pi, snapUsageRecord(snapTokensFromCost(usd), charged, "snap tool"));
      emit({ type: "ledger" });
    },
    snapOptions: () => ({ apiKey: subqKey(), timeoutMs: 120_000, maxRetries: 2 }),
    rankModels: async (ctx, task, signal) => {
      const ranked = await rankForTask(ctx, { rosterFile: routerOpts.rosterFile, snapKey: subqKey, floor: router?.floor() ?? routerOpts.floor, snapEndpoint: routerOpts.snapEndpoint }, task, signal);
      if (ranked.snapTokens > 0) recordUsage(pi, snapUsageRecord(ranked.snapTokens, ranked.snapUsd, "snap_route_task ranking"));
      return ranked.chain.map((r) => ({ model: `${r.provider}/${r.modelId}`, pSuccess: +r.pSuccess.toFixed(3), attemptUsd: +r.attemptUsd.toFixed(4), aboveFloor: r.aboveFloor }));
    },
  });

  registerDelegateBrief(pi, {
    rank: async (ctx, goal, contextTokens, minTier, signal) => {
      const ranked = await rankForTask(ctx, { rosterFile: routerOpts.rosterFile, snapKey: subqKey, floor: router?.floor() ?? routerOpts.floor, snapEndpoint: routerOpts.snapEndpoint }, goal, signal, { contextTokens, minTier });
      if (ranked.snapTokens > 0) recordUsage(pi, snapUsageRecord(ranked.snapTokens, ranked.snapUsd, "delegate ranking"));
      return ranked.chain.map((r) => ({ provider: r.provider, modelId: r.modelId, key: r.key }));
    },
    addSpend: (usage, provider, modelId) => {
      if (!usage) return undefined;
      const scaled = scaleUsageCost(usage, priceFactor(ps.priceOverrides, provider, modelId, Date.now()));
      ps.ledger.addNestedUsage(scaled);
      emit({ type: "ledger" });
      return scaled;
    },
  });

  // Opt-in: read-only recall from the spilled full text of cleared results.
  if (process.env.PI_SUBQ_RECALL === "1") registerRecallTool(pi, agentDir);

  // Opt-in wide read: one call, many files, numbered and capped.
  if (process.env.PI_SUBQ_READ_MANY === "1") registerReadManyTool(pi);

  // Opt-in short-context delegation: only with a worker script configured.
  if (process.env.PI_SUBQ_DELEGATE === "1") {
    const delegateWorker = process.env.PI_SUBQ_DELEGATE_WORKER?.trim();
    if (delegateWorker) registerDelegateTool(pi, { workerPath: delegateWorker });
    else if (role === "root" && rootCtx) rootCtx.ui.notify("PI_SUBQ_DELEGATE=1 but PI_SUBQ_DELEGATE_WORKER is not set; the delegate tool stays off.", "warning");
  }

  registerVerifyTool(pi, (passed, ctx) => {
    if (passed) {
      verifyFailures = 0;
      return;
    }
    verifyFailures += 1;
    if (verifyFailures >= 2) signalCapabilityFailure(ctx, `project checks failed ${verifyFailures} times in a row`);
  });

  const runtime: HarnessRuntime = {
    pi,
    settingsFile,
    role: () => role,
    router: () => router,
    maxTurns: () => maxTurns,
    turnsLabel,
    budgetLabel,
    refresh,
    setConfiguredLock: (value, ctx) => {
      configuredLock = value;
      recomputeLock(ctx);
    },
    recomputeLock,
    routerOpts,
    telemetry: () => telemetry,
    cwd: () => rootCtx?.cwd,
    panel: undefined,
  };
  registerCommands(runtime);
}

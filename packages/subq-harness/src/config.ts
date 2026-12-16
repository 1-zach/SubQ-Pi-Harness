import * as fs from "node:fs";
import * as path from "node:path";
import { parseRiskAllow } from "./risk.ts";
import { mergeHooks, NO_HOOKS, parseHooks, type HookConfig } from "./runtime/hooks.ts";

// ---------------------------------------------------------------------------
// Harness configuration with one precedence everywhere:
//   CLI flag  >  environment  >  trusted project .pi/settings.json  >  global settings.json  >  default
// Flags are registered without defaults, so `undefined` means "not passed" and
// any explicit value wins (including values equal to the old defaults).
// Pure apart from file reads, so it is unit-testable outside Pi.
// ---------------------------------------------------------------------------

export const DEFAULT_BUDGET_USD = 5;

/** How long a risky-command confirmation waits for a human before failing closed. */
export const DEFAULT_CONFIRM_TIMEOUT_MS = 10 * 60_000;

export interface HarnessSettings {
  budgetUsd?: number;
  maxSessionTurns?: number;
  orchestratorLock?: boolean;
  /** Risky-command rule labels the operator relaxed. Honoured from the GLOBAL settings only. */
  riskAllow?: string[];
  /** Milliseconds a confirmation dialog may wait for a human (never 0 = infinite). */
  confirmTimeoutMs?: number;
  /** Shell commands run around tool calls (project hooks only when the project is trusted). */
  hooks?: HookConfig;
}

export interface HarnessSettingsRead {
  settings: HarnessSettings;
  /** Set only when the file exists but cannot be read or parsed - a silent
   * fallback would quietly drop a spend cap or the risk allow-list. */
  error?: string;
}

/** Read the `subqHarness` block of one settings file, keeping only valid values. */
export function readHarnessSettingsFile(file: string): HarnessSettings {
  return readHarnessSettingsFileWithError(file).settings;
}

/** As readHarnessSettingsFile, but says why a present file was ignored. */
export function readHarnessSettingsFileWithError(file: string): HarnessSettingsRead {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { settings: {} };
    return { settings: {}, error: `cannot read ${file}: ${(error as Error).message}` };
  }
  let raw: unknown;
  try {
    raw = (JSON.parse(text) as { subqHarness?: unknown }).subqHarness;
  } catch (error) {
    return { settings: {}, error: `${file} is not valid JSON: ${(error as Error).message}` };
  }
  if (!raw || typeof raw !== "object") return { settings: {} };
  const s = raw as Record<string, unknown>;
  const out: HarnessSettings = {};
  if (typeof s.budgetUsd === "number" && Number.isFinite(s.budgetUsd) && s.budgetUsd >= 0) out.budgetUsd = s.budgetUsd;
  if (typeof s.maxSessionTurns === "number" && Number.isFinite(s.maxSessionTurns) && s.maxSessionTurns >= 0) {
    out.maxSessionTurns = s.maxSessionTurns;
  }
  if (typeof s.orchestratorLock === "boolean") out.orchestratorLock = s.orchestratorLock;
  const confirmTimeoutMs = parseConfirmTimeout(s.confirmTimeoutMs);
  if (confirmTimeoutMs !== undefined) out.confirmTimeoutMs = confirmTimeoutMs;
  const allow = parseRiskAllow(s.riskAllow);
  if (allow !== undefined) out.riskAllow = allow;
  const hooks = parseHooks(s.hooks);
  if (hooks.preToolUse.length || hooks.postToolUse.length || hooks.preCompact.length || hooks.postCompact.length) out.hooks = hooks;
  return { settings: out };
}

/**
 * One settings file as an object. A missing, unreadable, corrupt or non-object
 * file reads as {} - the same tolerance readHarnessSettingsFile has, so a
 * command that saves a setting never crashes on a broken file.
 */
export function readSettingsObject(file: string): Record<string, any> {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

/** The raw `subqHarness` block of one settings file ({} when absent or broken). */
export function readHarnessBlock(file: string): Record<string, unknown> {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"))?.subqHarness;
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

/**
 * Raw blocks overlaid with the usual precedence: a trusted project's file wins
 * over the global one. Fields not modelled by HarnessSettings (sandbox,
 * pruneToolResults, sandboxWritable) are read from this too.
 */
export function readHarnessBlocks(globalFile: string, projectFile?: string): Record<string, unknown> {
  return { ...readHarnessBlock(globalFile), ...(projectFile ? readHarnessBlock(projectFile) : {}) };
}

export function loadHarnessSettings(agentDir: string, cwd: string, projectTrusted: boolean) {
  const global = readHarnessSettingsFileWithError(path.join(agentDir, "settings.json"));
  const project = projectTrusted ? readHarnessSettingsFileWithError(path.join(cwd, ".pi", "settings.json")) : { settings: {} };
  return {
    global: global.settings,
    project: project.settings,
    problems: [global.error, project.error].filter((e): e is string => Boolean(e)),
  };
}

export interface FlagValues {
  budgetUsd?: unknown;
  maxSessionTurns?: unknown;
  orchestratorLock?: unknown;
}

export interface ResolvedConfig {
  /** Infinity when uncapped. */
  budgetCapUsd: number;
  /** Infinity when unlimited. */
  maxTurns: number;
  orchestratorLock: boolean;
  /** Relaxed risky-command rules (empty = every rule applies). */
  riskAllow: string[];
  /** Milliseconds a confirmation may wait for a human; always > 0. */
  confirmTimeoutMs: number;
  /** Global hooks first, then trusted-project hooks. */
  hooks: HookConfig;
  sources: { budget: string; turns: string; lock: string; riskAllow: string; confirmTimeout: string };
}

/** Parse a budget value: "off"/"none"/"unlimited"/0 mean uncapped. */
export function parseBudget(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "string" && ["off", "none", "unlimited"].includes(value.trim().toLowerCase())) {
    return Number.POSITIVE_INFINITY;
  }
  const n = typeof value === "number" ? value : Number(String(value).replace(/^\$/, ""));
  if (!Number.isFinite(n) || n < 0) return undefined;
  return n === 0 ? Number.POSITIVE_INFINITY : n;
}

/** Parse a turn limit: 0 means unlimited. */
export function parseTurns(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return n === 0 ? Number.POSITIVE_INFINITY : Math.floor(n);
}

export function parseBool(value: unknown): boolean | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "boolean") return value;
  const v = String(value).trim().toLowerCase();
  if (["1", "true", "on", "yes"].includes(v)) return true;
  if (["0", "false", "off", "no"].includes(v)) return false;
  return undefined;
}

/**
 * Parse a confirmation timeout in milliseconds. Only a positive, finite value
 * is accepted: 0 would mean "no timeout" in createConfirmQueue, and in RPC
 * mode an unanswered dialog must always fail closed rather than hang forever.
 */
export function parseConfirmTimeout(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.floor(n);
}

export function resolveConfig(input: {
  flags: FlagValues;
  env: NodeJS.ProcessEnv;
  project: HarnessSettings;
  global: HarnessSettings;
}): ResolvedConfig {
  const pick = <T>(candidates: Array<[string, T | undefined]>, fallback: [string, T]): [string, T] => {
    for (const [source, value] of candidates) if (value !== undefined) return [source, value];
    return fallback;
  };

  const [budgetSource, budgetCapUsd] = pick<number>(
    [
      ["flag", parseBudget(input.flags.budgetUsd)],
      ["env", parseBudget(input.env.PI_BUDGET_USD)],
      ["project", parseBudget(input.project.budgetUsd)],
      ["global", parseBudget(input.global.budgetUsd)],
    ],
    ["default", DEFAULT_BUDGET_USD],
  );
  const [turnsSource, maxTurns] = pick<number>(
    [
      ["flag", parseTurns(input.flags.maxSessionTurns)],
      ["env", parseTurns(input.env.PI_MAX_TURNS)],
      ["project", parseTurns(input.project.maxSessionTurns)],
      ["global", parseTurns(input.global.maxSessionTurns)],
    ],
    ["default", Number.POSITIVE_INFINITY],
  );
  const [lockSource, orchestratorLock] = pick<boolean>(
    [
      ["flag", parseBool(input.flags.orchestratorLock)],
      ["env", parseBool(input.env.PI_ORCHESTRATOR_LOCK)],
      ["project", input.project.orchestratorLock],
      ["global", input.global.orchestratorLock],
    ],
    ["default", false],
  );

  // Relaxing the risk gate is an operator decision: a project's .pi/settings.json can never do it.
  const [riskAllowSource, riskAllow] = pick<string[]>(
    [
      // An explicitly empty env var means "no relaxations", not "use the file".
      ["env", input.env.SUBQ_RISK_ALLOW === undefined ? undefined : (parseRiskAllow(input.env.SUBQ_RISK_ALLOW) ?? [])],
      ["global", input.global.riskAllow],
    ],
    ["default", []],
  );

  const [confirmTimeoutSource, confirmTimeoutMs] = pick<number>(
    [
      ["env", parseConfirmTimeout(input.env.SUBQ_CONFIRM_TIMEOUT_MS)],
      ["project", parseConfirmTimeout(input.project.confirmTimeoutMs)],
      ["global", parseConfirmTimeout(input.global.confirmTimeoutMs)],
    ],
    ["default", DEFAULT_CONFIRM_TIMEOUT_MS],
  );

  return {
    budgetCapUsd,
    maxTurns,
    orchestratorLock,
    riskAllow,
    confirmTimeoutMs,
    hooks: mergeHooks(input.global.hooks ?? NO_HOOKS, input.project.hooks ?? NO_HOOKS),
    sources: { budget: budgetSource, turns: turnsSource, lock: lockSource, riskAllow: riskAllowSource, confirmTimeout: confirmTimeoutSource },
  };
}

/**
 * Write a settings file atomically (temp file + rename in the same directory):
 * a crash or full disk mid-write must never truncate the user's settings.
 */
export function writeSettingsObject(file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

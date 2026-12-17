// User-configured lifecycle hooks around tool calls.
//
//   "subqHarness": { "hooks": { "preToolUse": ["cmd ..."], "postToolUse": ["cmd ..."] } }
//
// A pre hook that exits non-zero (or times out) blocks the call with its
// stderr; a post hook can only report. Each command gets the event as JSON on
// stdin and PI_HOOK_EVENT / PI_HOOK_TOOL in the environment. Hooks are user
// configuration, so they run with the user's own privileges - and project
// hooks only load when the project is trusted (loadHarnessSettings gates that).

import { spawnSync } from "node:child_process";

export const MAX_HOOKS = 10;
export const HOOK_TIMEOUT_MS = 10_000;
export const OUTPUT_LIMIT = 8_000;

export interface HookConfig {
  preToolUse: string[];
  postToolUse: string[];
  /** Runs before Pi compacts the session - cancel is not offered, but side effects are. */
  preCompact: string[];
  /** Runs after Pi compacts the session - the moment to re-anchor notes. */
  postCompact: string[];
}

export interface HookOutcome {
  hook: string;
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export const NO_HOOKS: HookConfig = { preToolUse: [], postToolUse: [], preCompact: [], postCompact: [] };

const clip = (text: string | null | undefined): string => {
  const s = String(text ?? "");
  return s.length > OUTPUT_LIMIT ? `${s.slice(0, OUTPUT_LIMIT)}…` : s;
};

/** Keep only non-empty string commands, bounded per event. */
export function parseHooks(raw: unknown): HookConfig {
  const out: HookConfig = { preToolUse: [], postToolUse: [], preCompact: [], postCompact: [] };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const obj = raw as Record<string, unknown>;
  for (const event of ["preToolUse", "postToolUse", "preCompact", "postCompact"] as const) {
    const value = obj[event];
    const list = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
    for (const command of list) {
      if (out[event].length >= MAX_HOOKS) break;
      if (typeof command === "string" && command.trim()) out[event].push(command.trim());
    }
  }
  return out;
}

/** Merge two configs: global hooks first, then project hooks. */
export function mergeHooks(global: HookConfig, project: HookConfig): HookConfig {
  return {
    preToolUse: [...global.preToolUse, ...project.preToolUse].slice(0, MAX_HOOKS),
    postToolUse: [...global.postToolUse, ...project.postToolUse].slice(0, MAX_HOOKS),
    preCompact: [...global.preCompact, ...project.preCompact].slice(0, MAX_HOOKS),
    postCompact: [...global.postCompact, ...project.postCompact].slice(0, MAX_HOOKS),
  };
}

/** Run one hook synchronously with a bounded time and output. */
export function runHook(command: string, payload: unknown, options: { cwd: string; timeoutMs?: number; env?: NodeJS.ProcessEnv }): HookOutcome {
  const event = (payload as { event?: unknown } | undefined)?.event;
  const tool = (payload as { tool?: unknown } | undefined)?.tool;
  const result = spawnSync(command, {
    shell: true,
    cwd: options.cwd,
    input: JSON.stringify(payload ?? {}),
    encoding: "utf8",
    timeout: Math.max(100, options.timeoutMs ?? HOOK_TIMEOUT_MS),
    maxBuffer: 256 * 1024,
    windowsHide: true,
    env: { ...process.env, ...options.env, PI_HOOK_EVENT: String(event ?? ""), PI_HOOK_TOOL: String(tool ?? "") },
  });
  return {
    hook: command,
    code: result.status,
    stdout: clip(result.stdout),
    stderr: clip(result.stderr),
    timedOut: (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" || result.signal === "SIGTERM",
  };
}

/**
 * Why a pre-tool hook blocks the call. Follows the ecosystem convention
 * (Claude Code hooks): exit 2 is a deliberate block; any other non-zero exit is
 * an error to report, not a denial. A timeout always blocks - the hook never
 * got to decide.
 */
export function blockReason(outcomes: readonly HookOutcome[]): string | undefined {
  for (const outcome of outcomes) {
    if (outcome.timedOut) return `${outcome.hook} timed out`;
    if (outcome.code === 2) return `${outcome.hook} blocked the call${outcome.stderr.trim() ? `: ${outcome.stderr.trim().slice(0, 300)}` : ""}`;
  }
  return undefined;
}

/** Non-blocking hook problems (an error exit other than 2), for a guard note. */
export function hookWarnings(outcomes: readonly HookOutcome[]): string[] {
  return outcomes
    .filter((o) => !o.timedOut && o.code !== 0 && o.code !== 2)
    .map((o) => `${o.hook} exited ${o.code}${o.stderr.trim() ? `: ${o.stderr.trim().slice(0, 200)}` : ""}`);
}

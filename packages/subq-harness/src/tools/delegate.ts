// `delegate`: hand mechanical sub-work to a fresh short-context worker.
//
// The point is cost: this agent's context is huge and mostly re-read on every
// call, while a worker can start from a ~50K brief. The parent only accepts a
// result that applies cleanly and passes the acceptance commands named in the
// brief. Opt-in (PI_SUBQ_DELEGATE=1) and only when a worker script is configured.

import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export interface DelegateBrief {
  goal: string;
  context?: string;
  acceptance: string[];
  timeoutMin?: number;
}

const MAX_GOAL = 2_000;
const MAX_CONTEXT = 20_000;
const MAX_ACCEPTANCE = 8;
const MAX_COMMAND = 500;

/** Strict brief validation: a vague brief is the main way a delegate fails. */
export function validateBrief(input: Record<string, unknown>): { ok: true; brief: DelegateBrief } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const goal = typeof input.goal === "string" ? input.goal.trim() : "";
  if (!goal) errors.push("goal is required");
  else if (goal.length > MAX_GOAL) errors.push(`goal is longer than ${MAX_GOAL} characters`);
  const context = typeof input.context === "string" ? input.context : undefined;
  if (context !== undefined && context.length > MAX_CONTEXT) errors.push(`context is longer than ${MAX_CONTEXT} characters`);
  const acceptance = Array.isArray(input.acceptance) ? input.acceptance.filter((c): c is string => typeof c === "string" && c.trim() !== "").map((c) => c.trim()) : [];
  if (acceptance.length === 0) errors.push("acceptance needs at least one command");
  if (acceptance.length > MAX_ACCEPTANCE) errors.push(`acceptance has more than ${MAX_ACCEPTANCE} commands`);
  for (const command of acceptance) if (command.length > MAX_COMMAND) errors.push(`acceptance command is longer than ${MAX_COMMAND} characters: ${command.slice(0, 40)}...`);
  const rawTimeout = input.timeoutMin;
  const timeoutMin = rawTimeout === undefined ? undefined : Number(rawTimeout);
  if (timeoutMin !== undefined && (!Number.isInteger(timeoutMin) || timeoutMin < 1 || timeoutMin > 60)) errors.push("timeoutMin must be an integer from 1 to 60");
  if (errors.length) return { ok: false, errors };
  return { ok: true, brief: { goal, context, acceptance, timeoutMin } };
}

/** The self-contained task text the worker receives. */
export function buildTaskText(brief: DelegateBrief): string {
  return [
    "You are a short-context worker. Do exactly this task in this repository, then stop.",
    "",
    `GOAL: ${brief.goal}`,
    ...(brief.context ? ["", "CONTEXT (from the parent agent):", brief.context] : []),
    "",
    "ACCEPTANCE - these commands must pass before you finish, run from the repository root:",
    ...brief.acceptance.map((c) => `- ${c}`),
    "",
    "Keep the change minimal. Do not touch files the goal does not need. End with a 3-line summary.",
  ].join("\n");
}

export interface WorkerReceipt {
  status?: string;
  error?: string;
  worktreePath?: string;
  lastAssistantText?: string;
  usageSummary?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; costUsd?: number };
  toolCalls?: { names?: string[] };
}

/** Parse the worker's one-line JSON receipt without trusting its shape. */
export function parseWorkerReceipt(stdout: string): WorkerReceipt | undefined {
  const text = String(stdout ?? "").trim();
  if (!text) return undefined;
  const asObject = (value: unknown): WorkerReceipt | undefined =>
    value && typeof value === "object" && !Array.isArray(value) ? (value as WorkerReceipt) : undefined;
  try {
    const whole = asObject(JSON.parse(text));
    if (whole) return whole;
  } catch {
    // log lines before the receipt
  }
  // The worker pretty-prints its receipt, so the JSON spans lines: try every
  // line that opens a block, from the last one backwards.
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]!.trim().startsWith("{")) continue;
    try {
      const parsed = asObject(JSON.parse(lines.slice(i).join("\n")));
      if (parsed) return parsed;
    } catch {
      // not the start of the receipt
    }
  }
  return undefined;
}

export interface DelegateRunner {
  workerPath: string;
  /** Run the worker; resolves its stdout/stderr/exit code. */
  run(args: string[], input: { cwd: string; timeoutMs: number }): Promise<{ code: number | null; stdout: string; stderr: string }>;
  /** Run a command in the parent tree (git and the acceptance commands). */
  exec(command: string, args: string[], opts: { cwd: string; stdin?: string }): { status: number | null; stdout: string; stderr: string };
}

const defaultRunner: DelegateRunner = {
  workerPath: "",
  run(args, input) {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, args, { cwd: input.cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      const timer = setTimeout(() => child.kill("SIGKILL"), input.timeoutMs);
      timer.unref?.();
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        resolve({ code: null, stdout, stderr: `${stderr}\n${error.message}` });
      });
    });
  },
  exec(command, args, opts) {
    const r = spawnSync(command, args, { cwd: opts.cwd, encoding: "utf8", input: opts.stdin, maxBuffer: 32 * 1024 * 1024 });
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  },
};

/**
 * Run one delegation and verify its result in the parent tree: the diff must
 * apply, and the acceptance commands must pass after it. A rejected result is
 * reverted, never left half-applied.
 */
export async function runDelegation(
  brief: DelegateBrief,
  options: { cwd: string; workerPath: string; runner?: Partial<DelegateRunner>; timeoutMin?: number },
): Promise<{ ok: boolean; summary: string; files?: string[]; tests?: Array<{ command: string; code: number | null }>; costUsd?: number }> {
  const runner: DelegateRunner = { ...defaultRunner, workerPath: options.workerPath, ...options.runner };
  if (!runner.workerPath || !fs.existsSync(runner.workerPath)) return { ok: false, summary: `delegate: no worker script at '${runner.workerPath}' (set PI_SUBQ_DELEGATE_WORKER)` };
  const timeoutMin = brief.timeoutMin ?? options.timeoutMin ?? 20;
  const taskFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "delegate-")), "brief.md");
  fs.writeFileSync(taskFile, buildTaskText(brief));
  const branch = `delegate-${Date.now().toString(36)}`;
  const args = [runner.workerPath, "--repo", options.cwd, "--task-file", taskFile, "--branch", branch, "--model", "subq-router/auto", "--thinking", "medium", "--timeout-min", String(timeoutMin), "--max-session-turns", "40"];
  const run = await runner.run(args, { cwd: options.cwd, timeoutMs: (timeoutMin + 2) * 60_000 });
  const receipt = parseWorkerReceipt(run.stdout);
  if (!receipt) return { ok: false, summary: `delegate: the worker printed no receipt (exit ${run.code}): ${run.stderr.trim().slice(-300)}` };
  if (receipt.status !== "completed") return { ok: false, summary: `delegate: the worker ${receipt.status ?? "failed"}${receipt.error ? `: ${String(receipt.error).slice(0, 300)}` : ""}` };
  const worktree = receipt.worktreePath;
  if (!worktree || !fs.existsSync(worktree)) return { ok: false, summary: "delegate: the worker reported no worktree" };

  runner.exec("git", ["-C", worktree, "add", "-A"], { cwd: options.cwd });
  const diff = runner.exec("git", ["-C", worktree, "diff", "--cached", "HEAD"], { cwd: options.cwd }).stdout;
  if (!diff.trim()) return { ok: true, summary: `${receipt.lastAssistantText?.slice(0, 600) ?? "no change"} (no files changed)`, files: [], costUsd: receipt.usageSummary?.costUsd };

  const check = runner.exec("git", ["apply", "--check", "-"], { cwd: options.cwd, stdin: diff });
  if (check.status !== 0) return { ok: false, summary: `delegate: the worker's diff does not apply here: ${(check.stderr || check.stdout).trim().slice(0, 300)}` };
  const applied = runner.exec("git", ["apply", "-"], { cwd: options.cwd, stdin: diff });
  if (applied.status !== 0) return { ok: false, summary: `delegate: applying the diff failed: ${(applied.stderr || applied.stdout).trim().slice(0, 300)}` };

  const files = runner.exec("git", ["-C", options.cwd, "diff", "--name-only", "HEAD"], { cwd: options.cwd }).stdout.split("\n").filter(Boolean);
  const tests: Array<{ command: string; code: number | null }> = [];
  for (const command of brief.acceptance) {
    const r = runner.exec(process.env.SHELL && process.platform !== "win32" ? process.env.SHELL : "sh", ["-c", command], { cwd: options.cwd });
    tests.push({ command, code: r.status });
    if (r.status !== 0) {
      runner.exec("git", ["apply", "-R", "-"], { cwd: options.cwd, stdin: diff });
      return { ok: false, summary: `delegate: acceptance failed after the change: '${command}' (exit ${r.status})\n${(r.stdout + r.stderr).trim().slice(-800)}\nThe change was reverted.`, files, tests, costUsd: receipt.usageSummary?.costUsd };
    }
  }
  return { ok: true, summary: receipt.lastAssistantText?.slice(0, 1_000) ?? "done", files, tests, costUsd: receipt.usageSummary?.costUsd };
}

/** Register the tool: opt-in and only with a worker script. */
export function registerDelegateTool(pi: ExtensionAPI, options: { workerPath: string }): void {
  pi.registerTool({
    name: "delegate",
    label: "Delegate",
    description:
      "Hand mechanical sub-work (apply an edit set, run tests and fix lint/type errors, search and report file:line) to a fresh short-context worker that starts from your brief. Its result is applied and verified against your acceptance commands before you see it; a rejected result is reverted.",
    parameters: Type.Object({
      goal: Type.String({ description: "What to do, in one or two sentences (max 2000 chars)." }),
      context: Type.Optional(Type.String({ description: "Everything the worker needs that it cannot get from the repo (max 20000 chars)." })),
      acceptance: Type.Array(Type.String(), { description: "Commands that must pass after the change, run from the repo root." }),
      timeoutMin: Type.Optional(Type.Number({ description: "Worker timeout in minutes (1-60, default 20)." })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const checked = validateBrief(params as Record<string, unknown>);
      if (!checked.ok) return { content: [{ type: "text" as const, text: `delegate: ${checked.errors.join("; ")}` }], details: { ok: false, summary: checked.errors.join("; ") }, isError: true };
      const result = await runDelegation(checked.brief, { cwd: ctx.cwd, workerPath: options.workerPath });
      const text = [
        `DELEGATE ${result.ok ? "ACCEPTED" : "REJECTED"}: ${result.summary}`,
        result.files?.length ? `files: ${result.files.join(", ")}` : "",
        result.tests?.length ? `acceptance: ${result.tests.map((t) => `${t.code === 0 ? "pass" : `fail(${t.code})`} ${t.command}`).join(" · ")}` : "",
        result.costUsd !== undefined ? `worker cost: $${Number(result.costUsd).toFixed(4)}` : "",
      ].filter(Boolean).join("\n");
      return { content: [{ type: "text" as const, text }], details: result, isError: !result.ok };
    },
  });
}

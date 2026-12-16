// ---------------------------------------------------------------------------
// Verification commands: discovery (trusted project settings, else package.json
// scripts) and a step runner. No host imports, so it is unit-testable.
// ---------------------------------------------------------------------------

import { spawn, spawnSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import * as fs from "node:fs";
import * as path from "node:path";

export interface VerifyStep {
  command: string;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  outputTail: string;
}

const STEP_TIMEOUT_MS = 5 * 60_000;

/**
 * A step only passes when it actually finished. A command that traps SIGTERM
 * and exits 0 after the timeout reports exitCode 0, which must not read as PASS.
 */
export function stepStatus(step: Pick<VerifyStep, "exitCode" | "timedOut">): "pass" | "timeout" | "fail" {
  if (step.timedOut) return "timeout";
  return step.exitCode === 0 ? "pass" : "fail";
}

/**
 * Run verify commands, up to `parallel` at once, keeping the input order in the
 * result. A batch with any non-pass stops the run: later commands are not
 * started (their failures would only repeat the first one's cause).
 */
export async function runVerifySteps(
  commands: readonly string[],
  parallel: number,
  run: (command: string) => Promise<VerifyStep>,
): Promise<VerifyStep[]> {
  const width = Math.max(1, Math.min(Math.floor(parallel) || 1, commands.length || 1));
  const steps: VerifyStep[] = [];
  if (width === 1) {
    for (const command of commands) {
      const step = await run(command);
      steps.push(step);
      if (stepStatus(step) !== "pass") break;
    }
    return steps;
  }
  for (let i = 0; i < commands.length; i += width) {
    const batch = commands.slice(i, i + width);
    const done = await Promise.all(batch.map((command) => run(command)));
    steps.push(...done);
    if (done.some((step) => stepStatus(step) !== "pass")) break;
  }
  return steps;
}
/** After SIGTERM, how long a step gets before the whole tree is killed. */
const KILL_GRACE_MS = 5_000;
const TAIL_CHARS = 3_000;

export function packageManager(cwd: string): string {
  // The manifest's own declaration is authoritative (a repo can carry a stray
  // lockfile of another manager); an unknown value is ignored.
  try {
    const declared = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"))?.packageManager;
    const name = typeof declared === "string" ? declared.split("@")[0] : undefined;
    if (name === "pnpm" || name === "yarn" || name === "npm" || name === "bun") return name;
  } catch {
    // no package.json: the lockfiles decide
  }
  if (fs.existsSync(path.join(cwd, "pnpm-lock.yaml"))) return "pnpm";
  if (fs.existsSync(path.join(cwd, "yarn.lock"))) return "yarn";
  if (fs.existsSync(path.join(cwd, "bun.lockb")) || fs.existsSync(path.join(cwd, "bun.lock"))) return "bun";
  return "npm";
}

/** Verification commands for a project, or [] when none can be found. */
export function discoverVerifyCommands(cwd: string, trusted: boolean): { commands: string[]; source: string } {
  if (trusted) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(cwd, ".pi", "settings.json"), "utf8"))?.subqHarness?.verify;
      if (Array.isArray(raw)) {
        const commands = raw.filter((c): c is string => typeof c === "string" && c.trim().length > 0);
        if (commands.length) return { commands, source: ".pi/settings.json subqHarness.verify" };
      }
    } catch {
      // no project settings
    }
  }
  try {
    const scripts = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"))?.scripts ?? {};
    const pm = packageManager(cwd);
    const commands = ["typecheck", "lint", "test"].filter((s) => typeof scripts[s] === "string").map((s) => (pm === "npm" && s === "test" ? "npm test" : `${pm} run ${s}`));
    if (commands.length) return { commands, source: "package.json scripts" };
  } catch {
    // no package.json
  }
  return { commands: [], source: "none" };
}

export function runStep(command: string, cwd: string, signal?: AbortSignal, timeoutMs = STEP_TIMEOUT_MS): Promise<VerifyStep> {
  const started = Date.now();
  return new Promise((resolve) => {
    let output = "";
    let timedOut = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ command, exitCode, durationMs: Date.now() - started, timedOut, outputTail: output.slice(-TAIL_CHARS) });
    };
    // Trusted, user-authored command strings: run through the platform shell.
    // A new process group on POSIX lets a timeout kill the shell AND the
    // commands it started (a test runner that ignores SIGTERM would otherwise
    // keep the step, and the agent, waiting forever).
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      detached: process.platform !== "win32",
      env: { ...process.env, CI: process.env.CI ?? "1" },
    });
    const killTree = (sig: NodeJS.Signals) => {
      const pid = child.pid;
      if (pid === undefined) return;
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
        return;
      }
      try {
        process.kill(-pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // already gone
        }
      }
    };
    /** Ask the step to stop; kill it for real when it does not. */
    const terminate = () => {
      killTree("SIGTERM");
      if (killTimer) return;
      killTimer = setTimeout(() => {
        killTree("SIGKILL");
        finish(null);
      }, KILL_GRACE_MS);
      killTimer.unref?.();
    };
    const onAbort = () => terminate();
    // Decode per stream across chunk boundaries: a multibyte character can be
    // split between two pipe reads, and toString() would turn it into U+FFFD.
    const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
    const keep = (d: Buffer, which: "stdout" | "stderr") => {
      output = (output + decoders[which].write(d)).slice(-TAIL_CHARS * 4);
    };
    child.stdout?.on("data", (d: Buffer) => keep(d, "stdout"));
    child.stderr?.on("data", (d: Buffer) => keep(d, "stderr"));
    timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    // An abort that happened before this call never fires the listener: honour it now.
    if (signal?.aborted) terminate();
    child.on("close", (code) => finish(code));
    child.on("error", (error) => {
      output = String(error.message);
      finish(null);
    });
  });
}

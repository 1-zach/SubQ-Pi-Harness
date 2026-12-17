// Default timeout for bash tool calls (2026-12-16).
//
// Pi's bash tool waits forever when the model gives no `timeout`. A command that
// never returns (a mutation-test mutant in an infinite loop, a dev server started
// in the foreground, a prompt waiting on stdin) then holds the whole turn until
// the fleet driver's wedge detector gives up - seen live: a fleet box lost two turns of
// 75 minutes each to one `python3 test_fastcdc.py`. With a default, the command is
// killed after the limit, the model gets a timeout error and can carry on.
//
// The model can still ask for any limit by passing `timeout` itself; this only
// fills the gap. Setting: subqHarness.bashTimeoutSec (seconds), env
// PI_SUBQ_BASH_TIMEOUT overrides; 0, "off" or "false" disables.

export const DEFAULT_BASH_TIMEOUT_SEC = 1800;

/** Seconds to apply, or undefined when disabled. Invalid values fall back to the default. */
export function resolveBashTimeoutSec(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_BASH_TIMEOUT_SEC;
  if (raw === false) return undefined;
  const text = String(raw).trim().toLowerCase();
  if (["0", "off", "false", "none"].includes(text)) return undefined;
  const n = Number(text);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_BASH_TIMEOUT_SEC;
}

/** Fill in `timeout` on a bash call's input when the model gave none. Returns true when it did. */
export function applyBashTimeout(toolName: string, input: Record<string, unknown>, seconds: number | undefined): boolean {
  if (toolName !== "bash" || seconds === undefined) return false;
  if (input.timeout !== undefined && input.timeout !== null) return false;
  input.timeout = seconds;
  return true;
}

// ---------------------------------------------------------------------------
// `verify` tool: run the project's checks and report pass/fail.
//
// Commands come from the TRUSTED project's `.pi/settings.json`
//   "subqHarness": { "verify": ["npm run typecheck", "npm test"] }
// and otherwise from package.json scripts (typecheck, lint, test, in that
// order) run with the project's package manager. An untrusted project's
// `.pi` settings are never read. package.json scripts still run: they are the
// project's own code, which running its tests executes by definition - the
// sandbox (subqHarness.sandbox) is what contains them, and a failure returns
// isError, which also feeds the router's capability signal.
// ---------------------------------------------------------------------------

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { processState } from "../runtime/process-state.ts";
import { sandboxCommand } from "../sandbox.ts";
import { discoverVerifyCommands, runStep, runVerifySteps, stepStatus, type VerifyStep } from "../verify-core.ts";

/** The command to actually run: under the sandbox too, since it is not bash. */
export function sandboxedVerifyCommand(command: string, cwd: string): string {
  const ps = processState();
  return ps.sandbox ? sandboxCommand(command, { kind: ps.sandbox, cwd, writable: ps.sandboxWritable, network: ps.sandboxNetwork !== false }) : command;
}

export function registerVerifyTool(pi: ExtensionAPI, onResult: (passed: boolean, ctx: ExtensionContext) => void): void {
  pi.registerTool({
    name: "verify",
    label: "Verify",
    description:
      "Run this project's checks (typecheck, lint, tests) and report pass/fail with the failing output. Run it after code changes and before saying a task is done.",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, signal, _onUpdate, ctx) {
      const { commands, source } = discoverVerifyCommands(ctx.cwd, ctx.isProjectTrusted());
      if (commands.length === 0) {
        const details = { passed: false, source, steps: [] as VerifyStep[] };
        return {
          content: [{ type: "text" as const, text: "No verification commands found. Add \"subqHarness\": { \"verify\": [\"...\"] } to the trusted project's .pi/settings.json, or test/typecheck/lint scripts to package.json." }],
          details,
          isError: true,
        };
      }
      // report the project's command, not the wrapper
      const parallel = Number(processState().verifyParallel ?? 1);
      const started = Date.now();
      const steps: VerifyStep[] = await runVerifySteps(commands, parallel, async (command) => ({
        ...(await runStep(sandboxedVerifyCommand(command, ctx.cwd), ctx.cwd, signal)),
        command,
      }));
      const totalMs = Date.now() - started;
      const passed = steps.length === commands.length && steps.every((s) => stepStatus(s) === "pass");
      onResult(passed, ctx);
      const lines = steps.map((s) => {
        const status = stepStatus(s);
        return `${status === "pass" ? "PASS" : status === "timeout" ? "TIMEOUT" : "FAIL"} ${s.command} (${(s.durationMs / 1000).toFixed(1)}s${status !== "pass" && s.exitCode !== null ? `, exit ${s.exitCode}` : ""})`;
      });
      const failed = steps.find((s) => stepStatus(s) !== "pass");
      const text = [
        `Verification ${passed ? "passed" : "FAILED"} (${source}) - ${steps.length} step(s) in ${(totalMs / 1000).toFixed(1)}s${parallel > 1 ? `, up to ${parallel} at once` : ""}`,
        ...lines,
        ...(failed ? ["", `Output of ${failed.command} (tail):`, failed.outputTail] : []),
      ].join("\n");
      return { content: [{ type: "text" as const, text }], details: { passed, source, steps }, isError: !passed };
    },
  });
}

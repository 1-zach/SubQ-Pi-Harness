// After a failing test command, one retry tells a flake from a real failure -
// the first slice of "test-impact auto-run" (Part C item 6). Opt-in, and only
// for commands that look like test runs, because re-running can have side
// effects and can take as long as the original.

const TEST_COMMAND_RE =
  /\b(?:node\s+--test|npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+test|bun\s+test|pytest|python3?\s+-m\s+pytest|vitest|jest|playwright|ctest|cargo\s+test|go\s+test|mvn\s+test|gradlew?\s+test|rspec|phpunit)\b/i;

/** Does this command look like a test runner (worth one retry)? */
export function looksLikeTestCommand(command: string): boolean {
  return TEST_COMMAND_RE.test(String(command ?? ""));
}

/** The line appended to a failed test result after one retry. */
export function retryNote(secondExit: number | null): string {
  return secondExit === 0
    ? "FLAKY: the same command passed on a retry - the failure is not reproducible."
    : "CONFIRMED FAILURE: the retry failed too.";
}

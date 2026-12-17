import assert from "node:assert/strict";
import { test } from "node:test";

import { looksLikeTestCommand, retryNote } from "../src/runtime/flaky-rerun.ts";

test("only test-runner commands are worth a retry", () => {
  for (const command of ["node --test test/x.test.ts", "npm test", "pnpm run test", "pytest -q", "cargo test", "go test ./...", "npx vitest run"]) {
    assert.equal(looksLikeTestCommand(command), true, command);
  }
  for (const command of ["npm run build", "git status", "node script.mjs", "echo testify", ""]) {
    assert.equal(looksLikeTestCommand(command), false, command);
  }
});

test("the retry note separates a flake from a real failure", () => {
  assert.match(retryNote(0), /^FLAKY:/);
  assert.match(retryNote(1), /^CONFIRMED FAILURE/);
  assert.match(retryNote(null), /^CONFIRMED FAILURE/);
});

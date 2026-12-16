// node --test scripts/test/*.test.mjs
// The verify gate is only as good as its command list: a typo in a glob makes a
// check match nothing and pass forever. This test runs every glob in
// .pi/settings.json against the repo.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

test("every glob in the verify gate matches at least one file", () => {
  const settings = JSON.parse(fs.readFileSync(path.join(repo, ".pi", "settings.json"), "utf8"));
  const commands = settings.subqHarness?.verify ?? [];
  assert.ok(commands.length >= 6, `only ${commands.length} verify commands`);
  const empty = [];
  for (const command of commands) {
    for (const token of command.split(/\s+/).filter((t) => t.includes("*"))) {
      const matches = fs.globSync(token, { cwd: repo });
      if (!matches.length) empty.push(`${command}: '${token}' matches nothing`);
    }
  }
  assert.deepEqual(empty, [], "a verify glob that matches nothing silently disables that check");
});

// A glob that matches nothing is caught above; a plain path that no longer
// exists is the same silent failure without a star.
test("every file path named in the verify gate exists", () => {
  const settings = JSON.parse(fs.readFileSync(path.join(repo, ".pi", "settings.json"), "utf8"));
  const commands = settings.subqHarness?.verify ?? [];
  const missing = [];
  for (const command of commands) {
    for (const token of command.split(/\s+/).filter((t) => !t.includes("*") && /\/.+\.(?:mjs|cjs|js|ts|json|sh)$/.test(t))) {
      if (!fs.existsSync(path.join(repo, token))) missing.push(`${command}: '${token}' does not exist`);
    }
  }
  assert.deepEqual(missing, []);
});

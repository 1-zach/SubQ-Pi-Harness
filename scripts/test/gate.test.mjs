// node --test scripts/test/*.test.mjs
// The gate entry point and its drift check against CI.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readGate, runCommands, selectCommands } from "../gate.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

test("readGate takes only the non-empty string commands", () => {
  assert.deepEqual(readGate({ subqHarness: { verify: ["a", "", "  ", 3, "b"] } }), ["a", "b"]);
  assert.deepEqual(readGate({}), []);
  assert.deepEqual(readGate({ subqHarness: { verify: "not a list" } }), []);
});

test("selectCommands filters by substring and keeps the order", () => {
  const commands = ["node --test a.test.mjs", "npx tsc", "node --test b.test.mjs"];
  assert.deepEqual(selectCommands(commands), commands);
  assert.deepEqual(selectCommands(commands, ["--test"]), [commands[0], commands[2]]);
  assert.deepEqual(selectCommands(commands, ["tsc", "b.test"]), [commands[1], commands[2]]);
});

test("runCommands stops at the first failure unless keepGoing", () => {
  const ran = [];
  const spawn = (cmd) => {
    ran.push(cmd);
    return cmd === "bad" ? 1 : 0;
  };
  const stopped = runCommands(["ok", "bad", "later"], { spawn });
  assert.deepEqual(ran, ["ok", "bad"]);
  assert.deepEqual(stopped.map((r) => r.status), [0, 1]);
  ran.length = 0;
  const kept = runCommands(["ok", "bad", "later"], { spawn, keepGoing: true });
  assert.deepEqual(ran, ["ok", "bad", "later"]);
  assert.deepEqual(kept.map((r) => r.status), [0, 1, 0]);
});

test("every check the verify list runs is also run by CI", () => {
  // Drift is the failure mode: a check that exists only in .pi/settings.json
  // never runs in CI, and one only in YAML cannot be run locally.
  const settings = JSON.parse(fs.readFileSync(path.join(ROOT, ".pi", "settings.json"), "utf8"));
  const ci = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
  assert.ok(ci.includes("working-directory: packages/subq-harness"), "the harness leg still runs from its package");
  const commands = readGate(settings);
  assert.ok(commands.length >= 5, `parsed ${commands.length} verify commands`);
  for (const command of commands) {
    for (const glob of command.match(/[\w./-]+\/test\/\*\.test\.[a-z]+/g) ?? []) {
      // The harness leg runs in packages/subq-harness, so CI names only test/*.test.ts.
      const needle = glob.startsWith("packages/subq-harness/") ? glob.slice("packages/subq-harness/".length) : glob;
      assert.ok(ci.includes(needle), `CI never runs ${glob} (from: ${command})`);
    }
  }
});

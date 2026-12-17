import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { loadHarnessSettings, resolveConfig } from "../src/config.ts";
import { blockReason, hookWarnings, HOOK_TIMEOUT_MS, MAX_HOOKS, mergeHooks, OUTPUT_LIMIT, parseHooks, runHook } from "../src/runtime/hooks.ts";

function echoScript(t: any) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hooks-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, "hook.cjs");
  fs.writeFileSync(
    script,
    [
      `const fs = require("fs");`,
      `const payload = JSON.parse(fs.readFileSync(0, "utf8"));`,
      `console.log(payload.tool + ":" + process.env.PI_HOOK_TOOL + ":" + (payload.input?.path ?? "-"));`,
      `if (payload.mode === "fail") { console.error("nope"); process.exit(3); }`,
      `if (payload.mode === "slow") setTimeout(() => {}, 5000);`,
    ].join("\n"),
  );
  return `"${process.execPath}" "${script}"`;
}

test("parseHooks keeps real commands, accepts one string, ignores junk and caps", () => {
  const parsed = parseHooks({ preToolUse: ["a", "", 3, "  b  "], postToolUse: "c", postCompact: ["d"] });
  assert.deepEqual(parsed, { preToolUse: ["a", "b"], postToolUse: ["c"], preCompact: [], postCompact: ["d"] });
  const many = parseHooks({ preToolUse: Array.from({ length: MAX_HOOKS + 5 }, (_, i) => `cmd${i}`) });
  assert.equal(many.preToolUse.length, MAX_HOOKS);
  assert.deepEqual(parseHooks(undefined), { preToolUse: [], postToolUse: [], preCompact: [], postCompact: [] });
  assert.deepEqual(parseHooks(null), { preToolUse: [], postToolUse: [], preCompact: [], postCompact: [] });
  assert.deepEqual(parseHooks(["not", "an", "object"]), { preToolUse: [], postToolUse: [], preCompact: [], postCompact: [] });
});

test("mergeHooks puts global hooks first and caps each event", () => {
  const merged = mergeHooks({ preToolUse: ["g1"], postToolUse: [], preCompact: ["gpc"], postCompact: ["gc"] }, { preToolUse: ["p1"], postToolUse: ["p2"], preCompact: [], postCompact: ["pc"] });
  assert.deepEqual(merged.preToolUse, ["g1", "p1"]);
  assert.deepEqual(merged.postToolUse, ["p2"]);
  assert.deepEqual(merged.preCompact, ["gpc"]);
  assert.deepEqual(merged.postCompact, ["gc", "pc"]);
});

test("runHook passes the payload on stdin and the tool in the environment", (t) => {
  const outcome = runHook(echoScript(t), { event: "preToolUse", tool: "bash", input: { path: "x.ts" } }, { cwd: os.tmpdir() });
  assert.equal(outcome.code, 0);
  assert.equal(outcome.stdout.trim(), "bash:bash:x.ts");
  assert.equal(outcome.timedOut, false);
});

test("output exactly at the limit is kept whole", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hooks-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, "big.cjs");
  fs.writeFileSync(script, `process.stdout.write("x".repeat(${OUTPUT_LIMIT}));\n`);
  const outcome = runHook(`"${process.execPath}" "${script}"`, {}, { cwd: os.tmpdir() });
  assert.equal(outcome.stdout, "x".repeat(OUTPUT_LIMIT), "the ellipsis only appears past the limit");
});

test("runHook reports a non-zero exit and its stderr", (t) => {
  const outcome = runHook(echoScript(t), { tool: "read", mode: "fail" }, { cwd: os.tmpdir() });
  assert.equal(outcome.code, 3);
  assert.match(outcome.stderr, /nope/);
});

test("runHook times out instead of hanging the agent", (t) => {
  const started = Date.now();
  const outcome = runHook(echoScript(t), { tool: "read", mode: "slow" }, { cwd: os.tmpdir(), timeoutMs: 200 });
  assert.equal(outcome.timedOut, true);
  assert.ok(Date.now() - started < HOOK_TIMEOUT_MS);
});

test("config merges global hooks with trusted project hooks only", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hooks-config-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const agentDir = path.join(dir, "agent");
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ subqHarness: { hooks: { preToolUse: ["global-pre"] } } }));
  fs.writeFileSync(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ subqHarness: { hooks: { preToolUse: ["project-pre"], postToolUse: ["project-post"] } } }));
  const resolve = (trusted: boolean) => {
    const { global, project } = loadHarnessSettings(agentDir, cwd, trusted);
    return resolveConfig({ flags: {}, env: {}, project, global }).hooks;
  };
  assert.deepEqual(resolve(true), { preToolUse: ["global-pre", "project-pre"], postToolUse: ["project-post"], preCompact: [], postCompact: [] });
  assert.deepEqual(resolve(false), { preToolUse: ["global-pre"], postToolUse: [], preCompact: [], postCompact: [] }, "an untrusted project's hooks never load");
});

test("only exit 2 blocks a pre-tool hook; other errors are warnings and a timeout blocks", () => {
  assert.equal(blockReason([]), undefined);
  assert.equal(blockReason([{ hook: "a", code: 1, stdout: "", stderr: "boom", timedOut: false }]), undefined, "exit 1 is an error, not a denial");
  assert.match(String(blockReason([{ hook: "a", code: 0, stdout: "", stderr: "", timedOut: false }, { hook: "b", code: 2, stdout: "", stderr: "bad", timedOut: false }])), /b blocked the call: bad/);
  assert.match(String(blockReason([{ hook: "a", code: null, stdout: "", stderr: "", timedOut: true }])), /a timed out/);
  assert.deepEqual(hookWarnings([{ hook: "a", code: 1, stdout: "", stderr: "boom", timedOut: false }, { hook: "b", code: 2, stdout: "", stderr: "", timedOut: false }]), ["a exited 1: boom"]);
});

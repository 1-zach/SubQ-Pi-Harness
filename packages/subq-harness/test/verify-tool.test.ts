// The `verify` tool end to end: command discovery (trusted project settings,
// then package.json) feeding runStep, and the pass/fail it reports back.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

type Mod = typeof import("../src/tools/verify.ts");
let mod: Mod | undefined;
try {
  mod = await import("../src/tools/verify.ts");
} catch (error) {
  // Only a missing peer package may turn into a skip: a real crash must fail.
  if ((error as NodeJS.ErrnoException)?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  mod = undefined;
}
const skip = mod ? false : "host packages not installed (npm install at the repo root)";

function setup(t: any, { commands, trusted = true }: { commands?: string[]; trusted?: boolean }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verify-tool-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (commands) {
    fs.mkdirSync(path.join(dir, ".pi"));
    fs.writeFileSync(path.join(dir, ".pi", "settings.json"), JSON.stringify({ subqHarness: { verify: commands } }));
  }
  let tool: any;
  const results: boolean[] = [];
  mod!.registerVerifyTool({ registerTool: (def: any) => (tool = def) } as any, (passed) => results.push(passed));
  const ctx = { cwd: dir, isProjectTrusted: () => trusted };
  const run = () => tool.execute("call-1", {}, undefined, undefined, ctx);
  return { dir, run, results };
}

const node = (code: string) => `node -e "process.exit(${code})"`;

test("no verification commands: a clear message, not an error signal", { skip }, async (t) => {
  const { run, results } = setup(t, {});
  const out = await run();
  assert.match(out.content[0].text, /No verification commands found/);
  assert.equal(out.details.passed, false);
  assert.deepEqual(results, [], "onResult is not called when nothing ran");
});

test("a passing command reports success", { skip }, async (t) => {
  const { run, results } = setup(t, { commands: [node("0")] });
  const out = await run();
  assert.equal(out.isError, false);
  assert.equal(out.details.passed, true);
  assert.equal(out.details.steps[0].exitCode, 0);
  assert.deepEqual(results, [true]);
  assert.match(out.content[0].text, /Verification passed/);
  assert.match(out.content[0].text, /1 step\(s\) in \d+\.\d+s/);
});

test("a failing command stops the run and reports the output", { skip }, async (t) => {
  const { run, results } = setup(t, { commands: [node("3"), node("0")] });
  const out = await run();
  assert.equal(out.isError, true);
  assert.equal(out.details.passed, false);
  assert.equal(out.details.steps.length, 1, "stops at the first failure");
  assert.equal(out.details.steps[0].exitCode, 3);
  assert.deepEqual(results, [false]);
  assert.match(out.content[0].text, /Verification FAILED/);
});

test("an untrusted project's settings are ignored", { skip }, async (t) => {
  const { run, results } = setup(t, { commands: [node("0")], trusted: false });
  const out = await run();
  assert.match(out.content[0].text, /No verification commands found/);
  assert.deepEqual(results, []);
});

test("verify commands run under the sandbox when it is on", { skip }, async (t) => {
  const { processState } = await import("../src/runtime/process-state.ts");
  const ps = processState();
  const before = { sandbox: ps.sandbox, writable: ps.sandboxWritable, network: ps.sandboxNetwork };
  t.after(() => {
    ps.sandbox = before.sandbox;
    ps.sandboxWritable = before.writable;
    ps.sandboxNetwork = before.network;
  });
  assert.equal(mod!.sandboxedVerifyCommand("node --test", "/repo"), "node --test", "off by default");
  ps.sandbox = "bwrap";
  ps.sandboxWritable = ["/extra"];
  const wrapped = mod!.sandboxedVerifyCommand("node --test", "/repo");
  assert.match(wrapped, /^bwrap /);
  assert.match(wrapped, /--bind \/extra \/extra/);
  assert.match(wrapped, /-- sh -c 'node --test'$/);
  assert.doesNotMatch(wrapped, /--unshare-net/, "network is kept by default");
  ps.sandboxNetwork = false;
  assert.match(mod!.sandboxedVerifyCommand("node --test", "/repo"), /--unshare-net/, "the verify step follows the session's network setting");
});

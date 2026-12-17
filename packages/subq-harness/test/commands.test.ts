// The harness-mode commands' logic (no UI): the same functions the slash
// commands and the web panel call. They touch process state and a settings file.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { emit, processState, resetProcessStateForTests } from "../src/runtime/process-state.ts";

type Mod = typeof import("../src/commands.ts");
let mod: Mod | undefined;
try {
  mod = await import("../src/commands.ts");
} catch (error) {
  // Only a missing peer package may turn into a skip: a real crash must fail.
  if ((error as NodeJS.ErrnoException)?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  mod = undefined;
}
const skip = mod ? false : "host packages not installed (npm install at the repo root)";

function setup(t: any) {
  resetProcessStateForTests();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "commands-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    resetProcessStateForTests();
  });
  const settingsFile = path.join(dir, "settings.json");
  const commands = new Map<string, any>();
  const rt = {
    pi: { registerCommand: (name: string, def: any) => commands.set(name, def) } as any,
    settingsFile,
    role: () => "root",
    router: () => undefined,
    maxTurns: () => Number.POSITIVE_INFINITY,
    turnsLabel: () => "∞",
    budgetLabel: () => "$5.00",
    refresh: () => {},
    setConfiguredLock: (value: boolean) => {
      processState().lock = value;
    },
    recomputeLock: () => {},
    routerOpts: {} as any,
    telemetry: () => undefined,
    cwd: () => "/repo",
    panel: undefined,
  };
  return { rt: rt as any, settingsFile, ps: processState(), commands };
}

test("modeSummary reports mode, preset, tier3, lock and the saved default", { skip }, (t) => {
  const { ps: state } = setup(t);
  assert.match(mod!.modeSummary(), /Sandbox: off/);
  state.sandbox = "bwrap";
  assert.match(mod!.modeSummary(), /Sandbox: bwrap \(opt-in/);
  const { ps } = setup(t);
  ps.sessionMode = { name: "providers", providers: ["subq", "anthropic"] };
  ps.sessionPreset = "frontier_lead";
  ps.tier3 = "kimi";
  ps.lock = true;
  const text = mod!.modeSummary();
  assert.match(text, /Harness mode: providers subq,anthropic .*\[this session\]/);
  assert.match(text, /Preset: frontier_lead \[this session\]/);
  assert.match(text, /Frontier target \(.tier3\): kimi/);
  assert.match(text, /Orchestrator lock: ON/);
  assert.match(text, /Harness: \d+\.\d+\.\d+/);
});

test("applyModeArgs sets a session mode, a preset, and clears both with auto --save", { skip }, (t) => {
  const { rt, settingsFile, ps } = setup(t);
  const subq = mod!.applyModeArgs(rt, "subq-only");
  assert.equal(subq.ok, true);
  assert.equal(ps.sessionMode?.name, "subq-only");

  const preset = mod!.applyModeArgs(rt, "frontier_lead --save");
  assert.equal(preset.ok, true);
  assert.equal(ps.savedPreset, "frontier_lead");
  assert.equal(JSON.parse(fs.readFileSync(settingsFile, "utf8")).subqHarness.preset, "frontier_lead");

  mod!.applyModeArgs(rt, "auto --save");
  assert.equal(ps.sessionMode, undefined, "auto clears the session mode");
  assert.equal(ps.savedPreset, undefined, "auto clears the preset");
  const saved = JSON.parse(fs.readFileSync(settingsFile, "utf8")).subqHarness;
  assert.equal(saved.mode, undefined);
  assert.equal(saved.preset, undefined);
});

test("applyModeArgs rejects junk and reports status for no arguments", { skip }, (t) => {
  const { rt } = setup(t);
  assert.equal(mod!.applyModeArgs(rt, "bogus").ok, false);
  assert.equal(mod!.applyModeArgs(rt, "providers").ok, false);
  const shown = mod!.applyModeArgs(rt, "");
  assert.equal(shown.ok, true);
  assert.match(shown.message, /Harness mode:/);
});

test("applyTier3 validates the target and persists with --save", { skip }, (t) => {
  const { rt, settingsFile, ps } = setup(t);
  assert.equal(mod!.applyTier3(rt, "kimi", false).ok, true);
  assert.equal(ps.tier3, "kimi");
  assert.equal(mod!.applyTier3(rt, "ergo", false).ok, false, "not configured on this machine");
  assert.equal(mod!.applyTier3(rt, "bogus", false).ok, false);
  assert.equal(mod!.applyTier3(rt, "auto", false).ok, true);
  assert.equal(ps.tier3, undefined);
  mod!.applyTier3(rt, "glm", true);
  assert.equal(JSON.parse(fs.readFileSync(settingsFile, "utf8")).subqHarness.tier3, "glm");
  mod!.applyTier3(rt, "auto", true);
  assert.equal(JSON.parse(fs.readFileSync(settingsFile, "utf8")).subqHarness.tier3, undefined, "auto --save removes the saved target");
});

test("/tier3 applies a choice and /router-ui reports an unstarted panel", { skip }, async (t) => {
  const { rt, commands, ps } = setup(t);
  mod!.registerCommands(rt);
  const notes: Array<{ message: string; level: string }> = [];
  const ctx = { cwd: "/repo", ui: { notify: (message: string, level: string) => notes.push({ message, level }), select: async () => undefined } };
  await commands.get("tier3").handler("glm", ctx);
  assert.equal(ps.tier3, "glm");
  assert.match(notes.at(-1)!.message, /Frontier target: glm/);
  await commands.get("router-ui").handler("status", ctx);
  assert.match(notes.at(-1)!.message, /not running/);
  await commands.get("router-ui").handler("stop", ctx);
  assert.match(notes.at(-1)!.message, /not running/);
  await commands.get("router-ui").handler("bogus", ctx);
  assert.equal(notes.at(-1)!.level, "error");
});

test("the /tier3 picker offers only configured targets", { skip }, async (t) => {
  const { rt, commands, ps } = setup(t);
  mod!.registerCommands(rt);
  let offered: string[] = [];
  const ctx = {
    cwd: "/repo",
    hasUI: true,
    mode: "tui",
    ui: {
      notify: () => {},
      select: async (_title: string, options: string[]) => {
        offered = options;
        return undefined;
      },
    },
  };
  await commands.get("tier3").handler("", ctx);
  assert.ok(offered.some((o) => o.startsWith("kimi:")), "a configured target is offered");
  assert.ok(offered.some((o) => o.startsWith("auto:")), "auto is offered");
  assert.ok(!offered.some((o) => o.startsWith("ergo:")), "an unconfigured target is not offered");
  assert.ok(offered[0]!.startsWith("auto:"), "with no target set, Enter keeps auto");
  ps.tier3 = "glm";
  await commands.get("tier3").handler("", ctx);
  assert.ok(offered[0]!.startsWith("glm:"), "the active target is first, so Enter keeps it");
});

test("a mode date that already passed is refused instead of silently ignored", { skip }, async (t) => {
  const { rt, commands } = setup(t);
  mod!.registerCommands(rt);
  const past = mod!.applyModeArgs(rt, "providers subq --until 2020-01-01");
  assert.equal(past.ok, false);
  assert.match(past.message, /in the past/);
  // The picker path goes through applyModeChange, which must refuse too.
  await commands.get("harness-mode").handler("", scriptedCtx(["providers…: allow only these", "subq", "Save until a date…", "2020-01-01"]).ctx);
  assert.equal(processState().savedMode, undefined, "an expired date is not saved");
});

test("a preset rejects an expiry or an unknown option instead of dropping it", { skip }, (t) => {
  const { rt } = setup(t);
  const ok = mod!.applyModeArgs(rt, "fast_direct --save");
  assert.equal(ok.ok, true);
  const until = mod!.applyModeArgs(rt, "fast_direct --until 2026-12-13");
  assert.equal(until.ok, false);
  assert.match(until.message, /never expires/);
  assert.equal(mod!.applyModeArgs(rt, "fast_direct --bogus").ok, false);
});

test("/router floor without a router says where it runs", { skip }, async (t) => {
  const { rt, commands } = setup(t);
  mod!.registerCommands(rt);
  const notes: Array<{ message: string; level: string }> = [];
  const ctx = { cwd: "/repo", ui: { notify: (message: string, level: string) => notes.push({ message, level }) } };
  await commands.get("router").handler("floor 0.5", ctx);
  assert.match(notes.at(-1)!.message, /main session only/);
});

test("/router fail with nothing routed only warns", { skip }, async (t) => {
  const { rt, commands } = setup(t);
  mod!.registerCommands(rt);
  const notes: Array<{ message: string; level: string }> = [];
  const ctx = { cwd: "/repo", ui: { notify: (message: string, level: string) => notes.push({ message, level }) } };
  await commands.get("router").handler("fail", ctx);
  assert.match(notes.at(-1)!.message, /No routed model/);
  assert.equal(notes.at(-1)!.level, "warning");
});

test("/plan turns the plan_readonly preset on and off (and recomputes the lock each time)", { skip }, async (t) => {
  const { rt, commands, ps } = setup(t);
  let locks = 0;
  rt.recomputeLock = () => { locks += 1; };
  mod!.registerCommands(rt);
  const ctx = { cwd: "/repo", ui: { notify: () => {} } };
  await commands.get("plan").handler("", ctx);
  assert.equal(ps.sessionPreset, "plan_readonly");
  await commands.get("plan").handler("off", ctx);
  assert.equal(ps.sessionPreset, undefined);
  assert.equal(ps.sessionMode?.name, "auto");
  assert.equal(locks, 2, "the write-lock is recomputed on both transitions");
});

test("/init writes a draft once and then refuses to overwrite", { skip }, async (t) => {
  const { rt, commands } = setup(t);
  mod!.registerCommands(rt);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "init-cmd-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
  const notes: Array<{ message: string; level: string }> = [];
  const ctx = { cwd: dir, ui: { notify: (message: string, level: string) => notes.push({ message, level }) } };
  await commands.get("init").handler("", ctx);
  assert.ok(fs.existsSync(path.join(dir, "AGENTS.md")));
  assert.match(notes[0]!.message, /Wrote/);
  await commands.get("init").handler("", ctx);
  assert.match(notes[1]!.message, /already exists/);
  assert.equal(notes[1]!.level, "warning");
});

test("routerStats counts picks, ranking sources and failovers", { skip }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-stats-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, "router.jsonl");
  fs.writeFileSync(
    log,
    [
      { reason: "user", pick: "savant", source: "snap" },
      { reason: "user", pick: "savant", source: "snap" },
      { reason: "user", pick: "haiku55", source: "prior" },
      { reason: "retry", failed: "subq/subq-savant-1.4: rate_limit", pick: "haiku55" },
      { reason: "continuation", pick: "haiku55" },
      { reason: "user" },
      { not: "json" },
    ]
      .map((l) => JSON.stringify(l))
      .join("\n") + "\n",
  );
  const text = mod!.routerStats(log);
  assert.match(text, /7 log lines, 3 routed turns/, "a line without a pick is not a turn");
  assert.doesNotMatch(text, /undefined/);
  assert.match(text, /savant: 2/);
  assert.match(text, /haiku55: 1/);
  assert.match(text, /snap: 2/);
  assert.match(text, /prior: 1/);
  assert.match(text, /subq\/subq-savant-1.4 -> haiku55: 1/);
  assert.match(mod!.routerStats(path.join(dir, "missing.jsonl")), /No router log yet/);
});

function uiCtx() {
  const notices: Array<[string, string | undefined]> = [];
  return {
    notices,
    ctx: {
      hasUI: true,
      mode: "tui",
      cwd: "/repo",
      ui: {
        notify: (message: string, type?: string) => notices.push([message, type]),
        select: async () => undefined,
        input: async () => undefined,
      },
    } as any,
  };
}

test("/budget sets, clears and validates the cap, and --save persists it", { skip }, async (t) => {
  const { rt, commands, settingsFile, ps } = setup(t);
  mod!.registerCommands(rt);
  const { ctx, notices } = uiCtx();
  const budget = commands.get("budget");

  await budget.handler("7", ctx);
  assert.equal(ps.capUsd, 7);
  await budget.handler("off", ctx);
  assert.equal(ps.capUsd, Number.POSITIVE_INFINITY);
  const before = ps.capUsd;
  await budget.handler("abc", ctx);
  assert.equal(ps.capUsd, before, "an invalid value changes nothing");
  assert.equal(notices.at(-1)?.[1], "error");
  await budget.handler("7 --save", ctx);
  assert.equal(JSON.parse(fs.readFileSync(settingsFile, "utf8")).subqHarness.budgetUsd, 7);
});

test("/budget completions never extend a number or the empty argument on Enter", { skip }, async (t) => {
  const { rt, commands } = setup(t);
  mod!.registerCommands(rt);
  const complete = commands.get("budget").getArgumentCompletions!;
  // The TUI accepts the highlighted completion on Enter: a menu for "1" would
  // turn /budget 1 into /budget 10 before the user ever submits.
  assert.equal(complete("1"), null);
  assert.equal(complete(""), null);
  assert.deepEqual(complete("o")?.map((i: { value: string }) => i.value), ["off"]);
  assert.deepEqual(complete("7 --s")?.map((i: { value: string }) => i.value), ["7 --save"]);
});

test("no command's completions swallow the Enter that submits", { skip }, async (t) => {
  const { rt, commands } = setup(t);
  mod!.registerCommands(rt);
  for (const [name, def] of commands) {
    if (!def.getArgumentCompletions) continue;
    assert.equal(def.getArgumentCompletions(""), null, `${name}: an empty argument must not insert an option`);
  }
  // An exactly typed option is already complete: the host would accept it on Enter
  // instead of submitting (the /router-ui start and /plan on double-Enter bug).
  const exact: [string, string][] = [
    ["plan", "on"], ["plan", "off"], ["budget", "off"], ["budget", "--save"],
    ["mode", "auto"], ["mode", "subq-only"], ["harness-mode", "providers"],
    ["router-ui", "start"], ["router-ui", "stop"], ["router-ui", "status"],
  ];
  for (const [name, arg] of exact) assert.equal(commands.get(name).getArgumentCompletions(arg), null, `${name} ${arg}`);
  // A typed number is complete too: /budget 1 must never be extended to 10.
  assert.equal(commands.get("budget").getArgumentCompletions("1"), null);
  // A partial word still completes.
  assert.deepEqual(commands.get("plan").getArgumentCompletions("o").map((i: { value: string }) => i.value), ["on", "off"]);
  assert.deepEqual(commands.get("router-ui").getArgumentCompletions("sta").map((i: { value: string }) => i.value), ["start", "status"]);
});

test("/harness-status and /orchestrator reflect the live state", { skip }, async (t) => {
  const { rt, commands, ps } = setup(t);
  mod!.registerCommands(rt);
  const { ctx, notices } = uiCtx();

  await commands.get("harness-status").handler("", ctx);
  assert.match(notices.at(-1)![0], /Turns: 0\/∞ \| Total: \$0\.0000/);
  assert.match(notices.at(-1)![0], /Harness mode:/);

  await commands.get("orchestrator").handler("on", ctx);
  assert.equal(ps.lock, true);
  await commands.get("orchestrator").handler("off", ctx);
  assert.equal(ps.lock, false);
  // A bare call toggles, a typo is refused instead of toggling the lock.
  await commands.get("orchestrator").handler("", ctx);
  assert.equal(ps.lock, true);
  await commands.get("orchestrator").handler("bogus", ctx);
  assert.equal(ps.lock, true);
  assert.equal(notices.at(-1)![0], "Usage: /orchestrator [on | off]");
  await commands.get("orchestrator").handler("off", ctx);
  assert.equal(ps.lock, false);
});

test("/router floor validates and applies the floor", { skip }, async (t) => {
  const { rt } = setup(t);
  let floor = 0.6;
  rt.router = () => ({ setFloor: (v: number) => (floor = v), floor: () => floor, last: () => ({}), roster: () => [], currentMode: () => ({ name: "auto" }) });
  const commands = commandsFrom(rt);
  const { ctx, notices } = uiCtx();
  const router = commands.get("router");
  await router.handler("floor 0.8", ctx);
  assert.equal(floor, 0.8);
  await router.handler("floor nope", ctx);
  assert.equal(floor, 0.8, "invalid input is rejected");
  assert.equal(notices.at(-1)?.[1], "error");
});

function commandsFrom(rt: any) {
  const commands = new Map<string, any>();
  rt.pi = { registerCommand: (name: string, def: any) => commands.set(name, def) };
  mod!.registerCommands(rt);
  return commands;
}

test("/harness-mode handler applies arguments", { skip }, async (t) => {
  const { rt, ps } = setup(t);
  const commands = commandsFrom(rt);
  const { ctx } = uiCtx();
  await commands.get("harness-mode").handler("subq-only", ctx);
  assert.equal(ps.sessionMode?.name, "subq-only");
  await commands.get("harness-mode").handler("bogus", ctx);
  assert.equal(ps.sessionMode?.name, "subq-only", "an unknown mode changes nothing");
});

test("/router status prints the last ranking, cooldowns and mode", { skip }, async (t) => {
  const { rt, ps } = setup(t);
  const ranked = { key: "savant", provider: "subq", modelId: "subq-savant-1.4", pSuccess: 0.9, attemptUsd: 0.001, usdPerSuccess: 0.0011, aboveFloor: true };
  rt.router = () => ({
    setFloor: () => {},
    floor: () => 0.6,
    last: () => ({
      pick: "savant",
      why: "user: ranked by Snap",
      rank: { chain: [ranked], dropped: [{ key: "haiku55", reason: "cooling down for 30s" }] },
      state: { source: "snap", turns: 5 },
    }),
    roster: () => [],
    currentMode: () => ({ name: "auto" }),
  });
  ps.health = { "model:subq/subq-savant-1.4": { until: Date.now() + 30_000, strikes: 1, kind: "rate_limit" } };
  const commands = commandsFrom(rt);
  const { ctx, notices } = uiCtx();
  await commands.get("router").handler("", ctx);
  const text = notices.at(-1)![0];
  assert.match(text, /Last pick: savant/);
  assert.match(text, /Floor 0\.6/);
  assert.match(text, /1\. savant +p=0\.900/);
  assert.match(text, /haiku55: cooling down/);
  assert.match(text, /Cooldowns: model:subq\/subq-savant-1\.4 \(rate_limit/);
});

test("/router-ui reports its state and starts/stops the panel", { skip }, async (t) => {
  const { rt } = setup(t);
  rt.telemetry = () => ({ decisions: [], guards: [], dispose: () => {} });
  const commands = commandsFrom(rt);
  const { ctx, notices } = uiCtx();

  rt.role = () => "child";
  await commands.get("router-ui").handler("status", ctx);
  assert.match(notices.at(-1)![0], /main session only/, "subagents cannot open the panel");

  rt.role = () => "root";
  await commands.get("router-ui").handler("status", ctx);
  assert.match(notices.at(-1)![0], /not running/);
  await commands.get("router-ui").handler("start", ctx);
  assert.ok(rt.panel?.url?.startsWith("http://127.0.0.1:"), "the panel is a loopback URL");
  await commands.get("router-ui").handler("status", ctx);
  assert.match(notices.at(-1)![0], /Control panel: http/);
  await commands.get("router-ui").handler("stop", ctx);
  assert.equal(rt.panel, undefined);
  await commands.get("router-ui").handler("stop", ctx);
  assert.match(notices.at(-1)![0], /not running/);
});

test("the panel's HTTP API serves state, applies mode/tier3 and rejects a bad token", { skip }, async (t) => {
  const { rt, ps } = setup(t);
  rt.telemetry = () => ({ decisions: [], guards: [], dispose: () => {} });
  rt.cwd = () => process.cwd();
  const commands = commandsFrom(rt);
  const { ctx } = uiCtx();
  await commands.get("router-ui").handler("start", ctx);
  const panel = rt.panel;
  t.after(async () => {
    if (rt.panel) await rt.panel.close();
  });
  const base = `http://127.0.0.1:${panel.port}`;

  const state = await fetch(`${base}/api/state?token=${panel.token}`);
  assert.equal(state.status, 200);
  assert.equal((await state.json()).mode, "auto");

  const mode = await fetch(`${base}/api/mode?token=${panel.token}`, { method: "POST", body: JSON.stringify({ args: "subq-only" }) });
  assert.equal(mode.status, 200);
  assert.equal(ps.sessionMode?.name, "subq-only");

  const tier = await fetch(`${base}/api/tier3?token=${panel.token}`, { method: "POST", body: JSON.stringify({ key: "kimi" }) });
  assert.equal(tier.status, 200);
  assert.equal(ps.tier3, "kimi");

  assert.equal((await fetch(`${base}/api/state?token=wrong`)).status, 401);
  assert.equal((await fetch(`${base}/nope?token=${panel.token}`)).status, 404);
  assert.equal((await fetch(`${base}/api/mode?token=${panel.token}`, { method: "POST", body: "{ not json" })).status, 400);

  // The SSE stream forwards harness events to the panel.
  const controller = new AbortController();
  const sse = await fetch(`${base}/api/events?token=${panel.token}`, { signal: controller.signal });
  assert.equal(sse.status, 200);
  assert.match(sse.headers.get("content-type") ?? "", /text\/event-stream/);
  const reader = sse.body!.getReader();
  const decoder = new TextDecoder();
  let received = "";
  emit({ type: "ledger" });
  const deadline = Date.now() + 5_000;
  while (!received.includes("event: ledger") && Date.now() < deadline) {
    const chunk = await reader.read();
    if (chunk.done) break;
    received += decoder.decode(chunk.value);
  }
  controller.abort();
  assert.match(received, /event: ledger/);
});

/** A local date a week out, so the --until tests do not expire with the calendar. */
const FUTURE_DATE = (() => {
  const d = new Date(Date.now() + 7 * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
})();

function scriptedCtx(answers: Array<string | undefined>) {
  const notices: Array<[string, string | undefined]> = [];
  const ctx = {
    hasUI: true,
    mode: "tui",
    cwd: "/repo",
    ui: {
      notify: (message: string, type?: string) => notices.push([message, type]),
      select: async () => answers.shift(),
      input: async () => answers.shift(),
    },
  } as any;
  return { ctx, notices };
}

test("the interactive mode picker applies each choice", { skip }, async (t) => {
  const { rt, ps } = setup(t);
  const commands = commandsFrom(rt);
  const mode = commands.get("harness-mode");

  // A mode for this session only.
  await mode.handler("", scriptedCtx(["auto: Snap ranks every configured model", "This session only"]).ctx);
  assert.equal(ps.sessionMode?.name, "auto");

  // A preset saved as the default.
  await mode.handler("", scriptedCtx(["preset frontier_lead: frontier leads", "Save as my default"]).ctx);
  assert.equal(ps.savedPreset, "frontier_lead");

  // A provider allow-list, saved through the --until branch.
  await mode.handler("", scriptedCtx(["providers…: allow only these", "subq,anthropic", "Save until a date…", FUTURE_DATE]).ctx);
  assert.equal(ps.savedMode?.name, "providers");
  assert.deepEqual(ps.savedMode?.providers, ["subq", "anthropic"]);
  assert.equal(ps.savedMode?.until, FUTURE_DATE);

  // A pin with an end date.
  await mode.handler("", scriptedCtx(["pin…: always one model", "subq/subq-savant-1.4", "Save until a date…", FUTURE_DATE]).ctx);
  assert.equal(ps.savedMode?.name, "pin");
  assert.equal(ps.savedMode?.pin, "subq/subq-savant-1.4");
  assert.equal(ps.savedMode?.until, FUTURE_DATE);

  // Clearing the preset, and cancelling the picker.
  await mode.handler("", scriptedCtx(["clear preset"]).ctx);
  assert.equal(ps.savedPreset, undefined);
  await mode.handler("", scriptedCtx([undefined]).ctx);
});

test("/budget with no value shows the cap and usage", { skip }, async (t) => {
  const { rt } = setup(t);
  mod!.registerCommands(rt);
  const { ctx, notices } = uiCtx();
  const commands = commandsFrom(rt);
  await commands.get("budget").handler("", ctx);
  assert.match(notices.at(-1)![0], /Spend cap: \$5\.00 \| Spent: \$0\.0000/);
});

test("/router fail marks the last pick as a capability failure", { skip }, async (t) => {
  const { rt, ps } = setup(t);
  rt.router = () => ({
    setFloor: () => {},
    floor: () => 0.6,
    last: () => ({ pick: "savant" }),
    roster: () => [{ key: "savant", provider: "subq", modelId: "subq-savant-1.4", description: "x", prior: 0.5 }],
    currentMode: () => ({ name: "auto" }),
  });
  const commands = commandsFrom(rt);
  const { ctx, notices } = uiCtx();
  await commands.get("router").handler("fail slow and wrong", ctx);
  assert.equal(ps.pendingFailures.length, 1);
  assert.equal(ps.pendingFailures[0]!.kind, "capability");
  assert.match(ps.pendingFailures[0]!.note, /slow and wrong/);
  assert.match(notices.at(-1)![0], /Marked savant as failed/);
});

test("/router stats summarises the decision log", { skip }, async (t) => {
  const { rt } = setup(t);
  const log = path.join(path.dirname(rt.settingsFile), "router.jsonl");
  fs.writeFileSync(log, JSON.stringify({ reason: "user", pick: "savant", source: "snap" }) + "\n");
  rt.routerOpts = { logPath: log };
  mod!.registerCommands(rt);
  const commands = commandsFrom(rt);
  const { ctx, notices } = uiCtx();
  await commands.get("router").handler("stats", ctx);
  const text = notices.at(-1)![0];
  assert.match(text, /Router stats \(last 1 log lines, 1 routed turns\)/);
  assert.match(text, /savant: 1/);
});

test("/tier3 with no argument opens the picker", { skip }, async (t) => {
  const { rt, ps } = setup(t);
  const commands = commandsFrom(rt);
  const { ctx } = uiCtx();
  ctx.ui.select = async () => "kimi: Kimi K3.1 Pro (DeepInfra)";
  await commands.get("tier3").handler("", ctx);
  assert.equal(ps.tier3, "kimi");
});

test("/router fail without a routed pick only warns", { skip }, async (t) => {
  const { rt, ps } = setup(t);
  rt.router = () => ({ setFloor: () => {}, floor: () => 0.6, last: () => ({}), roster: () => [], currentMode: () => ({ name: "auto" }) });
  const commands = commandsFrom(rt);
  const { ctx, notices } = uiCtx();
  await commands.get("router").handler("fail nope", ctx);
  assert.equal(ps.pendingFailures.length, 0);
  assert.match(notices.at(-1)![0], /No routed model/);
  assert.equal(notices.at(-1)![1], "warning");
});

test("/router-ui start twice reuses the running panel", { skip }, async (t) => {
  const { rt } = setup(t);
  rt.telemetry = () => ({ decisions: [], guards: [], dispose: () => {} });
  const commands = commandsFrom(rt);
  const { ctx, notices } = uiCtx();
  await commands.get("router-ui").handler("start", ctx);
  const first = rt.panel;
  t.after(async () => {
    if (rt.panel) await rt.panel.close();
  });
  await commands.get("router-ui").handler("start", ctx);
  assert.equal(rt.panel, first, "the same panel is kept");
  assert.match(notices.at(-1)![0], /already running/);
});

test("the mode picker puts the active choice first", { skip }, async (t) => {
  const { rt, ps } = setup(t);
  const mode = commandsFrom(rt).get("harness-mode");
  const offered: string[][] = [];
  const ctx = {
    hasUI: true,
    mode: "tui",
    cwd: "/repo",
    ui: {
      notify: () => {},
      select: async (_title: string, options: string[]) => {
        offered.push(options);
        return undefined;
      },
      input: async () => undefined,
    },
  } as any;
  ps.savedPreset = "frontier_lead";
  await mode.handler("", ctx);
  assert.ok(offered.at(-1)![0]!.startsWith("preset frontier_lead:"), "the active preset is first");
  ps.savedPreset = undefined;
  ps.savedMode = { name: "pin", pin: "subq/subq-savant-1.4" };
  await mode.handler("", ctx);
  assert.ok(offered.at(-1)![0]!.startsWith("pin"), "the active pinned mode is first");
  ps.savedMode = undefined;
  await mode.handler("", ctx);
  assert.ok(offered.at(-1)![0]!.startsWith("auto:"), "auto is first when nothing is set");
});

test("a preset chosen with 'Save until a date' warns and saves the preset", { skip }, async (t) => {
  const { rt, ps } = setup(t);
  const commands = commandsFrom(rt);
  const { ctx, notices } = uiCtx();
  const answers = ["preset frontier_lead: frontier", "Save until a date…", "2026-12-13"];
  ctx.ui.select = async () => answers.shift();
  ctx.ui.input = async () => answers.shift();
  await commands.get("harness-mode").handler("", ctx);
  assert.equal(ps.savedPreset, "frontier_lead");
  assert.ok(notices.some(([m]) => /--until applies to modes, not presets/.test(m)));
});

test("contextSummary shows window usage, warns at 80%, and names an observed limit", { skip }, (t) => {
  const { rt, ps } = setup(t);
  rt.telemetry = () => ({ decisions: [{ contextTokens: 9_000 }], guards: [], dispose: () => {} });
  rt.router = () => ({
    last: () => ({ rank: { chain: [{ key: "savant", provider: "subq", modelId: "subq-savant-1.4" }] }, state: { contextLimits: { savant: 3_500_000 } } }),
    roster: () => [],
    floor: () => 0.6,
    setFloor: () => {},
    currentMode: () => ({ name: "auto" }),
  });
  const ctx = { modelRegistry: { find: () => ({ contextWindow: 10_000 }) } };
  const text = mod!.contextSummary(rt, ctx);
  assert.match(text, /Context: ~9,000 estimated tokens of 10,000 \(90\.0%\), 1,000 left\./);
  assert.match(text, /WARNING: 90% of the window is used/);
  assert.match(text, /Answered by: subq\/subq-savant-1\.4/);
  assert.match(text, /Observed overflow limit: 3,500,000 tokens/);

  // Once a response has been billed, the billed size wins over the estimate.
  ps.lastPromptTokens = 8_000;
  const billed = mod!.contextSummary(rt, ctx);
  assert.match(billed, /Context: ~8,000 billed tokens of 10,000 \(80\.0%\) \(router estimate 9,000\)/);
  ps.lastPromptTokens = undefined;

  // Under the threshold there is no warning, and an unknown window degrades gracefully.
  rt.telemetry = () => ({ decisions: [{ contextTokens: 1_000 }], guards: [], dispose: () => {} });
  assert.doesNotMatch(mod!.contextSummary(rt, ctx), /WARNING/);
  assert.match(mod!.contextSummary(rt, { modelRegistry: { find: () => undefined } }), /window size unknown/);
  rt.telemetry = () => undefined;
  assert.match(mod!.contextSummary(rt, ctx), /no routed request yet/);
});

test("contextSummary finds the window even when the pick is not in the chain", { skip }, (t) => {
  const { rt } = setup(t);
  rt.telemetry = () => ({ decisions: [{ contextTokens: 1_000 }], guards: [], dispose: () => {} });
  // The all-models-cooling fallback picks a model that is in `dropped`, not `chain`.
  rt.router = () => ({
    last: () => ({ pick: "savant", provider: "subq", modelId: "subq-savant-1.4", rank: { chain: [], dropped: [] }, state: { contextLimits: {} } }),
    roster: () => [],
    floor: () => 0.6,
    setFloor: () => {},
    currentMode: () => ({ name: "auto" }),
  });
  const text = mod!.contextSummary(rt, { modelRegistry: { find: () => ({ contextWindow: 10_000 }) } });
  assert.match(text, /Answered by: subq\/subq-savant-1\.4/);
  assert.match(text, /10\.0%/);
});

test("saving a mode survives a corrupt settings file", { skip }, async (t) => {
  const { writeSavedMode } = await import("../src/router/mode.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "corrupt-settings-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "settings.json");
  fs.writeFileSync(file, "{ not json");
  assert.doesNotThrow(() => writeSavedMode(file, { name: "subq-only" }));
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).subqHarness.mode.name, "subq-only", "the file is valid again");
});

test("a pin to a model this box does not have is refused instead of breaking every turn", { skip }, (t) => {
  const { rt, ps } = setup(t);
  const ctx = { modelRegistry: { find: (provider: string, id: string) => (provider === "subq" && id === "subq-savant-1.4" ? { id } : undefined) } } as any;
  const bad = mod!.applyModeArgs(rt, "pin nope/nothing", ctx);
  assert.equal(bad.ok, false);
  assert.match(bad.message, /Unknown model nope\/nothing/);
  assert.equal(ps.sessionMode, undefined, "the pin is not applied");
  const good = mod!.applyModeArgs(rt, "pin subq/subq-savant-1.4", ctx);
  assert.equal(good.ok, true);
  assert.equal((ps.sessionMode as { pin?: string } | undefined)?.pin, "subq/subq-savant-1.4");
});

// Behaviour of the installed usage-footer extension with a fake Pi API and a
// fake TUI: footer installation, the rendered lines, subagent accounting,
// pi-subagents detail ingestion and the /usage-footer command.
import assert from "node:assert/strict";
import { test } from "node:test";

let usageFooter;
try {
  usageFooter = (await import("../../config/extensions/usage-footer.ts")).default;
} catch {
  usageFooter = undefined;
}
const skip = usageFooter ? false : "host packages not installed (npm install at the repo root)";

function fakePi() {
  const handlers = new Map();
  const eventHandlers = new Map();
  const commands = new Map();
  return {
    handlers,
    eventHandlers,
    commands,
    pi: {
      on: (name, fn) => handlers.set(name, fn),
      events: {
        on: (name, fn) => {
          eventHandlers.set(name, fn);
          return () => {};
        },
        emit: () => {},
      },
      appendEntry: () => {},
      registerCommand: (name, def) => commands.set(name, def),
    },
  };
}

function fakeTui() {
  const builtin = {
    footerData: {},
    render: () => ["/repo", "stats line", "extension status"],
    invalidate: () => {},
    setAutoCompactEnabled: () => {},
  };
  return { requestRender: () => {}, children: [{ children: [builtin] }] };
}

function fakeCtx(entries) {
  const state = { footer: undefined, widgets: new Map() };
  const ctx = {
    hasUI: true,
    mode: "tui",
    sessionManager: { getEntries: () => entries, getSessionId: () => "s1", getEntryCount: () => entries.length },
    ui: {
      setWidget: (key, factory) => {
        if (key === "usage-footer-probe" && typeof factory === "function") factory(fakeTui());
        state.widgets.set(key, factory);
      },
      setFooter: (factory) => {
        state.footer = factory;
      },
      notify: () => {},
    },
  };
  return { ctx, state };
}

const theme = { fg: (_color, text) => text };
const assistantEntry = (usage, model = "subq/subq-savant-1.4") => ({
  type: "message",
  message: { role: "assistant", model, usage },
});

async function start(t, entries = []) {
  const fake = fakePi();
  usageFooter(fake.pi);
  const { ctx, state } = fakeCtx(entries);
  await fake.handlers.get("session_start")({}, ctx);
  const render = (width = 120) => state.footer(fakeTui(), theme).render(width);
  return { ...fake, ctx, state, render };
}

test("it wraps the built-in footer and renders main-agent spend", { skip }, async (t) => {
  const h = await start(t, [
    assistantEntry({ input: 1_000, output: 200, cacheRead: 50, cacheWrite: 0, cost: { total: 0.25 } }),
    assistantEntry({ input: 500, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.05 } }, "anthropic/claude-sonnet-5-5"),
  ]);
  assert.equal(typeof h.state.footer, "function", "the footer was installed");
  const lines = h.render();
  assert.equal(lines[0], "/repo", "built-in lines are kept");
  assert.ok(lines.some((l) => l.includes("Σ")), "a unified line is inserted");
  assert.ok(lines.some((l) => l.includes("main") && l.includes("2 turns")));
  assert.ok(lines.some((l) => l.includes("models") && l.includes("sonnet-5-5")));
});

test("subagent events are accounted once and shown while live", { skip }, async (t) => {
  const h = await start(t);
  h.eventHandlers.get("subagents:started")({ id: "a1", type: "coder", startedAt: 1 });
  h.eventHandlers.get("subagents:usage")({ id: "a1", usage: { input: 10, output: 5, cost: { total: 0.1 } }, model: "subq/subq-savant-1.4" });
  const live = h.render();
  assert.ok(live.some((l) => l.includes("live") && l.includes("coder")));
  h.eventHandlers.get("subagents:completed")({ id: "a1", completedAt: 2, toolUses: 3 });
  const done = h.render();
  assert.ok(done.some((l) => l.includes("sub") && l.includes("1 runs")));
  assert.ok(!done.some((l) => l.includes("live")), "no live line once finished");
});

test("pi-subagents details are ingested as cumulative snapshots", { skip }, async (t) => {
  const h = await start(t);
  await h.handlers.get("tool_execution_update")(
    { toolName: "subagent", toolCallId: "call-1", partialResult: { details: { runId: "run-1", progress: [{ index: 0, agent: "reviewer", inputTokens: 100, outputTokens: 10, turnCount: 1, toolCount: 2, model: "subq/subq-savant-1.4" }] } } },
    h.ctx,
  );
  await h.handlers.get("tool_execution_end")(
    { toolName: "subagent", toolCallId: "call-1", result: { details: { runId: "run-1", results: [{ index: 0, agent: "reviewer", usage: { input: 300, output: 30, cost: { total: 0.02 }, turns: 2 }, exitCode: 0 }] } } },
    h.ctx,
  );
  const notices = [];
  h.ctx.ui.notify = (message) => notices.push(message);
  await h.commands.get("usage-footer").handler("details", h.ctx);
  assert.match(notices.at(-1), /\[done\] reviewer \(subagent\)/);
  assert.match(notices.at(-1), /2t 2 tools/, "final snapshot wins over progress");
});

test("/usage-footer details reports, off uninstalls", { skip }, async (t) => {
  const h = await start(t, [assistantEntry({ input: 10, output: 2, cost: { total: 0.01 } })]);
  const notices = [];
  h.ctx.ui.notify = (message) => notices.push(message);
  const command = h.commands.get("usage-footer");
  await command.handler("details", h.ctx);
  assert.match(notices.at(-1), /Main: .*1 turns/);
  await command.handler("off", h.ctx);
  assert.equal(h.state.footer, undefined, "the footer was removed");
  assert.match(notices.at(-1), /disabled/);
});

test("without a built-in footer it falls back to a widget", { skip }, async () => {
  const fake = fakePi();
  usageFooter(fake.pi);
  const widgets = new Map();
  let footerSet = false;
  const ctx = {
    hasUI: true,
    mode: "tui",
    sessionManager: { getEntries: () => [], getSessionId: () => "s", getEntryCount: () => 0 },
    ui: {
      setWidget: (key, factory) => {
        if (key === "usage-footer-probe" && typeof factory === "function") factory({ requestRender() {}, children: [] });
        widgets.set(key, factory);
      },
      setFooter: () => {
        footerSet = true;
      },
      notify: () => {},
    },
  };
  await fake.handlers.get("session_start")({}, ctx);
  assert.equal(footerSet, false, "no footer to wrap");
  const widget = widgets.get("usage-footer");
  assert.equal(typeof widget, "function", "a widget was installed instead");
  const lines = widget({ requestRender() {} }, theme).render(80);
  assert.ok(lines.some((l) => l.includes("Σ")));
});

test("another tool's nested usage is listed as a tool run", { skip }, async (t) => {
  const h = await start(t);
  await h.handlers.get("tool_execution_end")(
    { toolName: "advisor", toolCallId: "x1", result: { usage: { input: 5, output: 1, cost: { total: 0.02 } }, details: { model: "openai-codex/gpt-5.6-sol" } } },
    h.ctx,
  );
  const notices = [];
  h.ctx.ui.notify = (message) => notices.push(message);
  await h.commands.get("usage-footer").handler("details", h.ctx);
  assert.match(notices.at(-1), /\[done\] advisor \(tool\) gpt-5\.6-sol/);
});

test("/usage-footer reset, on, off, toggle and invalid", { skip }, async (t) => {
  const h = await start(t);
  h.eventHandlers.get("subagents:started")({ id: "a1", type: "coder", startedAt: 1 });
  const command = h.commands.get("usage-footer");
  const notices = [];
  h.ctx.ui.notify = (message) => notices.push(message);

  await command.handler("reset", h.ctx);
  assert.match(notices.at(-1), /reset/);
  await command.handler("off", h.ctx);
  assert.match(notices.at(-1), /disabled/);
  await command.handler("on", h.ctx);
  assert.match(notices.at(-1), /enabled/);
  await command.handler("", h.ctx); // no argument toggles: enabled -> disabled
  assert.match(notices.at(-1), /disabled/);
  await command.handler("", h.ctx); // disabled -> enabled
  assert.match(notices.at(-1), /enabled/);
  await command.handler("bogus", h.ctx);
  assert.match(notices.at(-1), /Usage: \/usage-footer/);
});

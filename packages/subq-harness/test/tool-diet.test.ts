// The opt-in tool diet (src/runtime/tool-diet.ts): the pattern rule, the
// setting parser, the controller against a fake Pi tool registry, and the
// composition root (src/index.ts) wiring it to session_start and
// before_agent_start. The index tests import the host package as index.ts
// does, so they skip when it is not installed (as test/index.test.ts does).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { type HarnessEvent, processState, resetProcessStateForTests } from "../src/runtime/process-state.ts";
import {
  compactNames,
  CORE_TOOLS,
  declarationChars,
  ENABLE_ENTRY,
  ENABLE_TOOLS,
  enableToolsDescription,
  HARNESS_TOOLS,
  parseToolDiet,
  patternMatcher,
  planDrops,
  resolveToolDiet,
  restoreEnabled,
  ToolDiet,
  type ToolDietApi,
  type ToolDietContext,
  toolPattern,
} from "../src/runtime/tool-diet.ts";

// Isolate the harness config dir before index.ts loads the host package.
const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-diet-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.on("exit", () => fs.rmSync(agentDir, { recursive: true, force: true }));

let extension: ((pi: any) => void) | undefined;
try {
  extension = (await import("../src/index.ts")).default as (pi: any) => void;
} catch (error) {
  // Only a missing peer package may turn into a skip: a real crash must fail.
  if ((error as NodeJS.ErrnoException)?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  extension = undefined;
}
const skip = extension ? false : "host packages not installed (npm install at the repo root)";

// ---- a fake Pi tool registry ------------------------------------------------

interface FakeTool {
  name: string;
  description?: string;
  parameters?: unknown;
  execute?: (id: string, params: any) => Promise<any>;
  prepareArguments?: (args: unknown) => any;
}

/**
 * Pi's activation rules: registering a NEW tool activates it (registering an
 * existing name again only replaces its definition); setActiveTools ignores
 * unknown names, keeps the current order of the tools it keeps and appends the
 * others in the order given.
 */
function fakeRegistry(initial: Array<string | FakeTool> = []) {
  const tools = new Map<string, FakeTool>();
  let active: string[] = [];
  const entries: Array<{ type: string; customType: string; data: any }> = [];
  const setCalls: string[][] = [];
  const registered: FakeTool[] = [];
  const api = {
    getAllTools: () => [...tools.values()].map((tool) => ({ name: tool.name, description: tool.description ?? "", parameters: tool.parameters ?? {} })),
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => {
      setCalls.push([...names]);
      const wanted = new Set(names.filter((name) => tools.has(name)));
      active = [...new Set([...active.filter((name) => wanted.has(name)), ...names.filter((name) => wanted.has(name))])];
    },
    registerTool: (definition: FakeTool) => {
      registered.push(definition);
      const fresh = !tools.has(definition.name);
      tools.set(definition.name, definition);
      if (fresh) active.push(definition.name);
    },
    appendEntry: (customType: string, data?: unknown) => {
      entries.push({ type: "custom", customType, data });
    },
  };
  for (const tool of initial) api.registerTool(typeof tool === "string" ? { name: tool } : tool);
  return {
    api,
    pi: api as unknown as ToolDietApi,
    tools,
    entries,
    setCalls,
    registered,
    active: () => [...active],
    /** Another extension switching a tool off (a lazy or deferred tool): not the diet's. */
    deactivate: (name: string) => {
      active = active.filter((n) => n !== name);
    },
  };
}

function fakeCtx(options: { hasUI?: boolean; branch?: unknown[]; entriesOnly?: unknown[]; notifyThrows?: boolean } = {}) {
  const notices: Array<[string, string | undefined]> = [];
  const ctx: ToolDietContext = {
    hasUI: options.hasUI ?? true,
    ui: {
      notify: (message, type) => {
        if (options.notifyThrows) throw new Error("UI gone");
        notices.push([message, type]);
      },
    },
    sessionManager: options.entriesOnly ? { getEntries: () => options.entriesOnly ?? [] } : { getBranch: () => options.branch ?? [], getEntries: () => [] },
  };
  return { ctx, notices };
}

/** Guard events emitted while fn runs. */
function guardsDuring(fn: () => void): string[] {
  const reasons: string[] = [];
  const listener = (event: HarnessEvent) => {
    if (event.type === "guard" && event.data.tool === "tool-diet") reasons.push(event.data.reason);
  };
  processState().listeners.add(listener);
  try {
    fn();
  } finally {
    processState().listeners.delete(listener);
  }
  return reasons;
}

const enableTool = (registry: ReturnType<typeof fakeRegistry>) => registry.tools.get(ENABLE_TOOLS)!;
const textOf = (result: { content: Array<{ type: string; text?: string }> }) => result.content.map((c) => c.text ?? "").join("\n");

// ---- patterns and the plan --------------------------------------------------

test("a pattern: * matches any run of characters, everything else is literal and case-sensitive", () => {
  assert.ok(toolPattern("mcp_computer_*").test("mcp_computer_click"));
  assert.ok(toolPattern("mcp_computer_*").test("mcp_computer_"), "* matches an empty run too");
  assert.ok(!toolPattern("mcp_computer_*").test("mcp_computerclick"));
  assert.ok(!toolPattern("mcp_computer_*").test("x_mcp_computer_click"), "anchored at the start");
  assert.ok(toolPattern("*_click").test("mcp_computer_click"));
  assert.ok(!toolPattern("*_click").test("mcp_computer_click_all"), "anchored at the end");
  assert.ok(toolPattern("mcp_*_click").test("mcp_computer_click"));
  assert.ok(toolPattern("*").test("") && toolPattern("*").test("anything"));
  assert.ok(!toolPattern("a.b").test("axb"), ". is literal");
  assert.ok(toolPattern("a+b?(c)[d]{e}|^$\\").test("a+b?(c)[d]{e}|^$\\"), "regex characters are literal");
  assert.ok(!toolPattern("a+b").test("aab"));
  assert.ok(!toolPattern("SubagentWorkflow").test("subagentworkflow"), "case-sensitive, like Pi's --tools");

  const matches = patternMatcher(["read_many", "mcp_*"]);
  assert.ok(matches("read_many") && matches("mcp_x") && !matches("read") && !matches("read_many2"));
  assert.ok(!patternMatcher([])("read"), "no patterns match nothing");
});

test("the plan: drop patterns, keep wins, session-enabled patterns spare, protected tools never go, order kept", () => {
  const active = ["read", "bash", "mcp_computer_click", "Agent", "SubagentWorkflow", "mcp_computer_page", "verify", ENABLE_TOOLS, "grep", "find", "ls", "edit", "write", "snap_route_task", "read_many"];
  assert.deepEqual(planDrops(active, { drop: ["*"], keep: [] }), ["mcp_computer_click", "Agent", "SubagentWorkflow", "mcp_computer_page"], "* drops everything but Pi's and the harness's own");
  const coding = { drop: ["mcp_computer_*", "SubagentWorkflow"], keep: ["mcp_computer_page"] };
  assert.deepEqual(planDrops(active, coding), ["mcp_computer_click", "SubagentWorkflow"]);
  assert.deepEqual(planDrops(active, coding, ["SubagentWorkflow"]), ["mcp_computer_click"], "an enabled pattern spares the tool");
  assert.deepEqual(planDrops(active, coding), planDrops(active, coding), "deterministic");
  assert.deepEqual(planDrops([], coding), []);
  for (const name of [...CORE_TOOLS, ...HARNESS_TOOLS]) {
    assert.deepEqual(planDrops([name], { drop: [name, "*"], keep: [] }), [], `${name} is protected`);
  }
  assert.deepEqual([...CORE_TOOLS].sort(), ["bash", "edit", "find", "grep", "ls", "read", "write"]);
});

// ---- the setting ------------------------------------------------------------

test("the setting: off forms, the env list form (; or , and !keep), arrays and objects", () => {
  for (const off of [undefined, null, "", "  ", "off", "OFF", " none ", "0", "false", false, 0, {}, { drop: [] }]) {
    assert.deepEqual(parseToolDiet(off), {}, String(off));
  }
  assert.deepEqual(parseToolDiet("mcp_computer_*;SubagentWorkflow"), { config: { drop: ["mcp_computer_*", "SubagentWorkflow"], keep: [] } }, "';' too: pi-eval --variant splits on commas");
  assert.deepEqual(parseToolDiet(" a, b ;; c,!d, ! e ,! ,"), { config: { drop: ["a", "b", "c"], keep: ["d", "e"] } });
  assert.deepEqual(parseToolDiet(["x", " y "]), { config: { drop: ["x", "y"], keep: [] } });
  assert.deepEqual(parseToolDiet({ drop: ["mcp_computer_*", "SubagentWorkflow"], keep: ["mcp_computer_screenshot"] }), {
    config: { drop: ["mcp_computer_*", "SubagentWorkflow"], keep: ["mcp_computer_screenshot"] },
  });
  assert.deepEqual(parseToolDiet({ drop: "a;b", keep: "c" }), { config: { drop: ["a", "b"], keep: ["c"] } }, "a field may use the list form");
  assert.deepEqual(parseToolDiet({ drop: ["a"], keep: null }), { config: { drop: ["a"], keep: [] } });
});

test("the setting: what is not understood is named, and the rest still applies", () => {
  for (const on of ["on", "1", "true", " YES ", true, 1]) {
    const parsed = parseToolDiet(on);
    assert.equal(parsed.config, undefined, String(on));
    assert.match(parsed.problem!, /names no tools; give a drop list such as mcp_computer_\*;SubagentWorkflow \(no diet\)/);
  }
  assert.deepEqual(parseToolDiet("!x"), { problem: "no drop pattern, so there is no diet" }, "keep alone is no diet");
  assert.deepEqual(parseToolDiet({ keep: ["x"] }), { problem: "no drop pattern, so there is no diet" });

  const partial = parseToolDiet({ drop: ["a", 3, "", "b"], kep: ["b"] });
  assert.deepEqual(partial.config, { drop: ["a", "b"], keep: [] });
  for (const part of ["drop entry 3 is not a tool name or pattern", 'drop entry "" is not a tool name or pattern', '"kep" is not drop or keep']) {
    assert.ok(partial.problem?.includes(part), `${part} missing from: ${partial.problem}`);
  }
  const wrongType = parseToolDiet({ drop: 5 });
  assert.equal(wrongType.config, undefined);
  assert.equal(wrongType.problem, "drop must be a list of tool names or patterns, not 5; no drop pattern, so there is no diet");
  assert.match(parseToolDiet([10n]).problem!, /drop entry 10 is not a tool name or pattern/, "a value JSON cannot show is still named");
  for (const odd of [Symbol("x"), () => 1, 10n]) {
    const parsed = parseToolDiet(odd);
    assert.equal(parsed.config, undefined);
    assert.match(parsed.problem!, /expected "off", a drop list or \{ "drop": \[\.\.\.\], "keep": \[\.\.\.\] \}, not .+ \(no diet\)/);
  }
});

test("the env wins over the setting (an empty value counts as unset), and a problem names its source", () => {
  assert.deepEqual(resolveToolDiet("a;b", { drop: ["c"] }).config, { drop: ["a", "b"], keep: [] });
  assert.deepEqual(resolveToolDiet("off", { drop: ["c"] }), {}, "an A/B arm can switch a configured diet off");
  assert.deepEqual(resolveToolDiet("  ", { drop: ["c"] }).config, { drop: ["c"], keep: [] });
  assert.deepEqual(resolveToolDiet(undefined, { drop: ["c"] }).config, { drop: ["c"], keep: [] });
  assert.match(resolveToolDiet("on", { drop: ["c"] }).problem!, /^PI_SUBQ_TOOL_DIET: "on" names no tools/);
  assert.match(resolveToolDiet(undefined, "on").problem!, /^subqHarness\.toolDiet: "on" names no tools/);
  assert.equal(resolveToolDiet(undefined, undefined).problem, undefined);
});

// ---- compact names and sizes ------------------------------------------------

test("dropped names are listed compactly: one shared two-word prefix per group, sorted", () => {
  assert.equal(compactNames(["mcp_computer_page", "SubagentWorkflow", "mcp_computer_click", "mcp_computer_click", "mcp_computer_double_click"]), "SubagentWorkflow, mcp_computer_{click,double_click,page}");
  assert.equal(compactNames(["mcp__docs__search", "mcp__docs__fetch", "ask_user_question"]), "ask_user_question, mcp__docs__{fetch,search}", "Pi's own mcp__server__tool names group too");
  assert.equal(compactNames(["get_subagent_result"]), "get_subagent_result", "a group of one is the plain name");
  assert.equal(compactNames([]), "");
});

test("over the budget, a group becomes a pattern with a count, then the tail is counted", () => {
  const many = Array.from({ length: 40 }, (_, i) => `mcp_computer_tool${String(i).padStart(2, "0")}`);
  assert.equal(compactNames([...many, "Agent"], 60), "Agent, mcp_computer_* (40)");
  const singles = Array.from({ length: 30 }, (_, i) => `Tool${String(i).padStart(2, "0")}`);
  assert.equal(compactNames(singles, 30), "Tool00, Tool01, Tool02, +27 more", "each part costs its text and a separator");
  assert.equal(compactNames(["Averyveryverylongname"], 5), "Averyveryverylongname", "the first part always shows");
});

test("a declaration's size is its name, description and parameter schema", () => {
  assert.equal(declarationChars({ name: "x", description: "abc", parameters: { type: "object" } }), 1 + 3 + JSON.stringify({ type: "object" }).length);
  assert.equal(declarationChars({ name: "xy" }), 2 + 2, "no description, an empty schema");
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.equal(declarationChars({ name: "x", description: "ab", parameters: cyclic }), 3, "a schema JSON cannot write counts as nothing");
});

test("enable_tools' description names the dropped tools and the cache cost", () => {
  const text = enableToolsDescription(["mcp_computer_page", "SubagentWorkflow", "mcp_computer_click"]);
  assert.match(text, /took out of your tool list to save context: SubagentWorkflow, mcp_computer_\{click,page\}\./);
  assert.match(text, /names or patterns \(\* matches any characters, e\.g\. mcp_computer_\*\); they stay active for the rest of the session/);
  assert.match(text, /Each call that activates tools costs one prompt-cache miss/);
});

test("enabled patterns come back from this branch of the session", () => {
  const entry = (enable: unknown, customType = ENABLE_ENTRY) => ({ type: "custom", customType, data: { enable } });
  const branch = [entry(["SubagentWorkflow", 5, " ", " mcp_x_* "]), entry(["SubagentWorkflow"]), entry(["other"], "someone-else"), entry("not a list"), { type: "message" }, null, { type: "custom", customType: ENABLE_ENTRY }];
  assert.deepEqual(restoreEnabled({ getBranch: () => branch, getEntries: () => [entry(["off-branch"])] }), ["SubagentWorkflow", "mcp_x_*"], "the branch, not every entry");
  assert.deepEqual(restoreEnabled({ getEntries: () => [entry(["a"])] }), ["a"], "all entries when there is no branch view");
  assert.deepEqual(restoreEnabled({}), []);
  assert.deepEqual(restoreEnabled(undefined), []);
  assert.deepEqual(
    restoreEnabled({
      getBranch: () => {
        throw new Error("closed");
      },
    }),
    [],
  );
});

// ---- the controller against a fake Pi ----------------------------------------

/** A box's tool set: Pi's core tools, harness tools, another extension's tools. */
function box() {
  const registry = fakeRegistry([
    "read",
    "bash",
    "edit",
    "write",
    { name: "mcp_computer_click", description: "x".repeat(4_000) },
    "Agent",
    "SubagentWorkflow",
    "mcp_computer_page",
    "read_many",
    "verify",
    "mcp_computer_zoom",
  ]);
  // Inactive before the diet ever runs (another extension's lazy tool): the diet must never touch it.
  registry.deactivate("mcp_computer_zoom");
  return registry;
}

test("off: no setting and no env leave the tool set alone and register nothing", () => {
  for (const [env, setting] of [[undefined, undefined], ["off", { drop: ["*"] }], [undefined, "off"]] as const) {
    const registry = box();
    const before = registry.active();
    const { ctx, notices } = fakeCtx();
    const guards = guardsDuring(() => {
      const diet = new ToolDiet(registry.pi);
      diet.start(ctx, env, setting, true);
      diet.apply(ctx);
    });
    assert.deepEqual(registry.active(), before);
    assert.deepEqual(registry.setCalls, []);
    assert.ok(!registry.tools.has(ENABLE_TOOLS), "enable_tools exists only with a diet");
    assert.deepEqual([guards, notices], [[], []]);
  }
});

test("session start takes matching active tools out, in Pi's order, and reports once", () => {
  const registry = box();
  const { ctx, notices } = fakeCtx();
  const diet = new ToolDiet(registry.pi);
  const guards = guardsDuring(() => diet.start(ctx, "mcp_computer_*;SubagentWorkflow;read_many;bash", undefined, true));
  assert.deepEqual(registry.active(), ["read", "bash", "edit", "write", "Agent", "read_many", "verify", ENABLE_TOOLS], "protected tools stay whatever the patterns say");
  assert.deepEqual(registry.setCalls, [["read", "bash", "edit", "write", "Agent", "read_many", "verify"]], "one call: the active set minus the drops");
  const chars = 18 + 4_000 + 2 + 16 + 2 + 17 + 2;
  assert.equal(chars, 4_057);
  assert.deepEqual(guards, ["tool diet: 3 of 10 tools inactive (~4K chars)"], "mcp_computer_zoom was never active, so it is not counted");
  assert.deepEqual(notices, [["tool diet: 3 of 10 tools inactive (~4K chars); enable_tools re-activates them", "info"]]);
  assert.match(enableTool(registry).description!, /save context: SubagentWorkflow, mcp_computer_\{click,page\}\./);
});

test("deterministic: every later apply leaves the same set and calls nothing when nothing new matches", () => {
  const registry = box();
  const { ctx, notices } = fakeCtx();
  const diet = new ToolDiet(registry.pi);
  diet.start(ctx, undefined, { drop: ["mcp_computer_*", "SubagentWorkflow"] }, true);
  const after = registry.active();
  const guards = guardsDuring(() => {
    for (let i = 0; i < 5; i++) diet.apply(ctx);
  });
  assert.deepEqual(registry.active(), after);
  assert.equal(registry.setCalls.length, 1, "no setActiveTools call after the first");
  assert.equal(registry.registered.filter((t) => t.name === ENABLE_TOOLS).length, 1, "enable_tools is not registered again");
  assert.deepEqual(guards, []);
  assert.equal(notices.length, 1);
});

test("a tool registered after session start is dropped at the next apply, and enable_tools' list follows", () => {
  const registry = box();
  const { ctx, notices } = fakeCtx();
  const diet = new ToolDiet(registry.pi);
  diet.start(ctx, "mcp_computer_*", undefined, true);
  registry.api.registerTool({ name: "unrelated_tool" });
  diet.apply(ctx);
  assert.equal(registry.setCalls.length, 1, "a new tool that does not match changes nothing");
  registry.api.registerTool({ name: "mcp_computer_type" });
  assert.ok(registry.active().includes("mcp_computer_type"), "registering activates it");
  const guards = guardsDuring(() => diet.apply(ctx));
  assert.ok(!registry.active().includes("mcp_computer_type"));
  assert.deepEqual(guards, ["tool diet: 3 of 12 tools inactive (~4K chars)"]);
  assert.match(enableTool(registry).description!, /mcp_computer_\{click,page,type\}/, "re-registered with the longer list");
  assert.equal(registry.registered.filter((t) => t.name === ENABLE_TOOLS).length, 2);
  assert.equal(notices.length, 1, "the notify is once per session");
});

test("a dropped tool another extension switches back on is dropped again at the next apply; enable_tools is not re-registered", () => {
  const registry = box();
  const { ctx } = fakeCtx();
  const diet = new ToolDiet(registry.pi);
  diet.start(ctx, "SubagentWorkflow", undefined, true);
  registry.api.setActiveTools([...registry.active(), "SubagentWorkflow"]);
  const guards = guardsDuring(() => diet.apply(ctx));
  assert.ok(!registry.active().includes("SubagentWorkflow"), "the diet holds; enable_tools is the way to keep it");
  assert.deepEqual(guards, ["tool diet: 1 of 10 tools inactive (~18 chars)"]);
  assert.equal(registry.registered.filter((t) => t.name === ENABLE_TOOLS).length, 1, "same dropped set, same declaration");
});

test("enable_tools re-activates dropped tools for the rest of the session and records the patterns", async () => {
  const registry = box();
  const { ctx } = fakeCtx();
  const diet = new ToolDiet(registry.pi);
  diet.start(ctx, "mcp_computer_*;SubagentWorkflow", undefined, true);
  const tool = enableTool(registry);

  let result: any;
  const guards = await (async () => {
    const reasons: string[] = [];
    const listener = (event: HarnessEvent) => {
      if (event.type === "guard") reasons.push(event.data.reason);
    };
    processState().listeners.add(listener);
    result = await tool.execute!("call-1", { tools: ["mcp_computer_*"] });
    processState().listeners.delete(listener);
    return reasons;
  })();
  assert.deepEqual(result.details.activated, ["mcp_computer_click", "mcp_computer_page"], "registry order");
  assert.equal(result.isError, false);
  assert.match(textOf(result), /^Activated 2 tool\(s\): mcp_computer_\{click,page\}\. They are in your tool list from your next step on \(one prompt-cache miss\)\./);
  assert.match(textOf(result), /Active tools \(10\): /);
  assert.deepEqual(result.details.active, registry.active());
  assert.ok(registry.active().includes("mcp_computer_click") && !registry.active().includes("mcp_computer_zoom"), "never a tool the diet did not drop");
  assert.deepEqual(registry.entries, [{ type: "custom", customType: ENABLE_ENTRY, data: { enable: ["mcp_computer_*"] } }]);
  assert.deepEqual(guards, ["tool diet: enable_tools re-activated 2 tool(s): mcp_computer_{click,page}"]);

  const calls = registry.setCalls.length;
  diet.apply(ctx);
  assert.equal(registry.setCalls.length, calls, "the next prompt does not drop them again");
  registry.api.registerTool({ name: "mcp_computer_new" });
  diet.apply(ctx);
  assert.ok(registry.active().includes("mcp_computer_new"), "a later tool matching an enabled pattern stays");

  const again = await tool.execute!("call-2", { tools: ["mcp_computer_click"] });
  assert.equal(again.isError, false);
  assert.deepEqual(again.details.alreadyActive, ["mcp_computer_click"]);
  assert.match(textOf(again), /^Already active: mcp_computer_click\./);
  assert.equal(registry.entries.length, 2, "a new pattern is recorded");
  await tool.execute!("call-3", { tools: ["mcp_computer_click"] });
  assert.equal(registry.entries.length, 2, "a known one is not");

  const none = await tool.execute!("call-4", { tools: ["nope", "mcp_computer_zoom"] });
  assert.equal(none.isError, true);
  assert.deepEqual(none.details.unmatched, ["nope", "mcp_computer_zoom"]);
  assert.match(textOf(none), /^No tool the diet dropped matches: nope, mcp_computer_zoom\. Dropped: SubagentWorkflow, mcp_computer_\{click,page\}\./);
  assert.ok(!registry.active().includes("mcp_computer_zoom"), "an inactive tool the diet did not drop stays inactive");

  const empty = await tool.execute!("call-5", { tools: [" ", ""] });
  assert.equal(empty.isError, true);
  assert.equal(textOf(empty), 'Give tool names or patterns, e.g. ["mcp_computer_*"].');
});

test("enable_tools takes a bare string as a list", () => {
  const registry = box();
  const diet = new ToolDiet(registry.pi);
  diet.start(fakeCtx().ctx, "SubagentWorkflow", undefined, false);
  const prepare = enableTool(registry).prepareArguments!;
  assert.deepEqual(prepare({ tools: "SubagentWorkflow, mcp_x;y  z" }), { tools: ["SubagentWorkflow", "mcp_x", "y", "z"] });
  assert.deepEqual(prepare({ tools: ["a"] }), { tools: ["a"] });
  assert.deepEqual(prepare(undefined), { tools: undefined }, "the schema then rejects it");
});

test("a pattern that cannot be persisted still holds for this process", async () => {
  const registry = box();
  registry.api.appendEntry = () => {
    throw new Error("session closed");
  };
  const diet = new ToolDiet(registry.pi);
  diet.start(fakeCtx().ctx, "SubagentWorkflow", undefined, true);
  const result = await enableTool(registry).execute!("call", { tools: ["SubagentWorkflow"] });
  assert.equal(result.isError, false);
  diet.apply(fakeCtx().ctx);
  assert.ok(registry.active().includes("SubagentWorkflow"));
});

test("a resumed session keeps what enable_tools enabled on its branch", () => {
  const branch = [{ type: "custom", customType: ENABLE_ENTRY, data: { enable: ["SubagentWorkflow"] } }];
  for (const ctx of [fakeCtx({ branch }).ctx, fakeCtx({ entriesOnly: branch }).ctx]) {
    const registry = box();
    new ToolDiet(registry.pi).start(ctx, "mcp_computer_*;SubagentWorkflow", undefined, true);
    assert.ok(registry.active().includes("SubagentWorkflow"), "still enabled");
    assert.ok(!registry.active().includes("mcp_computer_click"), "the rest is still dropped");
  }
});

test("a root without UI gets the HUD line but no notify; a subagent diets silently", () => {
  for (const [root, hasUI, expected] of [
    [true, false, ["tool diet: 1 of 10 tools inactive (~18 chars)"]],
    [false, false, []],
  ] as const) {
    const registry = box();
    const { ctx, notices } = fakeCtx({ hasUI });
    const guards = guardsDuring(() => new ToolDiet(registry.pi).start(ctx, "SubagentWorkflow", undefined, root));
    assert.ok(!registry.active().includes("SubagentWorkflow"), "dropped either way");
    assert.deepEqual(guards, expected, "under 1K the size is exact; a subagent's line would crowd the root's guard ring");
    assert.deepEqual(notices, []);
  }
});

test("a diet that matches nothing yet says so at session start and registers nothing", () => {
  const registry = box();
  const { ctx, notices } = fakeCtx();
  const guards = guardsDuring(() => new ToolDiet(registry.pi).start(ctx, "not_here_*", undefined, true));
  assert.deepEqual(guards, ["tool diet: 0 of 10 tools inactive"]);
  assert.deepEqual(notices, []);
  assert.deepEqual(registry.setCalls, []);
  assert.ok(!registry.tools.has(ENABLE_TOOLS));
});

test("a setting problem warns the root only, and the diet stays off", () => {
  for (const root of [true, false]) {
    const registry = box();
    const { ctx, notices } = fakeCtx();
    const guards = guardsDuring(() => new ToolDiet(registry.pi).start(ctx, "on", undefined, root));
    assert.deepEqual(notices, root ? [['Tool diet: PI_SUBQ_TOOL_DIET: "on" names no tools; give a drop list such as mcp_computer_*;SubagentWorkflow (no diet)', "warning"]] : []);
    assert.deepEqual([guards, registry.setCalls], [[], []]);
  }
  // A partly understood setting still applies the part it understood.
  const registry = box();
  const { ctx, notices } = fakeCtx();
  new ToolDiet(registry.pi).start(ctx, undefined, { drop: ["SubagentWorkflow"], kep: ["x"] }, true);
  assert.ok(!registry.active().includes("SubagentWorkflow"));
  assert.equal(notices[0]?.[0], 'Tool diet: subqHarness.toolDiet: "kep" is not drop or keep');
});

test("a host that cannot list tools turns the diet off instead of failing the session", () => {
  const registry = box();
  registry.api.getActiveTools = () => {
    throw new Error("no tool API");
  };
  for (const root of [true, false]) {
    const { ctx, notices } = fakeCtx();
    const diet = new ToolDiet(registry.pi);
    const guards = guardsDuring(() => {
      diet.start(ctx, "SubagentWorkflow", undefined, root);
      diet.apply(ctx);
    });
    assert.deepEqual(guards, ["tool diet off: no tool API"], "once: the diet is off after the failure");
    assert.deepEqual(notices, root ? [["tool diet off: no tool API", "warning"]] : []);
  }
  registry.api.getActiveTools = () => {
    throw "a string";
  };
  assert.deepEqual(guardsDuring(() => new ToolDiet(registry.pi).start(fakeCtx().ctx, "x", undefined, false)), ["tool diet off: a string"]);
});

test("a UI that is gone does not stop the diet", () => {
  const registry = box();
  const { ctx } = fakeCtx({ notifyThrows: true });
  assert.doesNotThrow(() => new ToolDiet(registry.pi).start(ctx, "SubagentWorkflow", undefined, true));
  assert.ok(!registry.active().includes("SubagentWorkflow"));
  assert.doesNotThrow(() => new ToolDiet(box().pi).start(ctx, "on", undefined, true));
});

// ---- the composition root (src/index.ts) -------------------------------------

type Handler = (event: any, ctx: any) => Promise<any>;

/** Activate the real extension against a fake Pi that has a tool registry; other extensions' tools first. */
function activate(options: { foreign?: string[]; keepProcessState?: boolean } = {}) {
  if (!options.keepProcessState) resetProcessStateForTests();
  const registry = fakeRegistry(options.foreign ?? []);
  const handlers = new Map<string, Handler>();
  const pi = {
    ...registry.api,
    on: (name: string, fn: Handler) => handlers.set(name, fn),
    registerFlag: () => {},
    registerCommand: () => {},
    registerVirtualModel: () => {},
    getFlag: () => undefined,
    getThinkingLevel: () => "medium",
    events: { on: () => () => {}, emit: () => {} },
  };
  extension!(pi);
  return { handlers, registry };
}

function sessionCtx(cwd: string, hasUI = true) {
  const notices: Array<[string, string | undefined]> = [];
  return {
    notices,
    ctx: {
      cwd,
      hasUI,
      mode: hasUI ? "tui" : "rpc",
      isProjectTrusted: () => true,
      sessionManager: { getEntries: () => [], getEntryCount: () => 0, getBranch: () => [] },
      ui: { setStatus: () => {}, setWidget: () => {}, notify: (message: string, type?: string) => notices.push([message, type]), confirm: async () => true },
      getSystemPrompt: () => "",
    },
  };
}

function withEnv(values: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return fn().finally(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

const FOREIGN = ["mcp_computer_click", "mcp_computer_page", "Agent", "SubagentWorkflow", "ask_user_question"];

test("PI_SUBQ_TOOL_DIET: session_start drops, every before_agent_start keeps the same set, a late tool is caught", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-diet-cwd-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  await withEnv({ PI_SUBQ_TOOL_DIET: "mcp_computer_*;SubagentWorkflow;verify;read_many" }, async () => {
    const { handlers, registry } = activate({ foreign: ["read", "bash", "edit", "write", ...FOREIGN] });
    const s = sessionCtx(cwd);
    assert.ok(registry.active().includes("mcp_computer_click"), "nothing happens at load");
    await handlers.get("session_start")!({ reason: "startup" }, s.ctx);
    const active = registry.active();
    for (const gone of ["mcp_computer_click", "mcp_computer_page", "SubagentWorkflow"]) assert.ok(!active.includes(gone), `${gone} dropped`);
    for (const kept of ["read", "bash", "Agent", "ask_user_question", "verify", "read_many", "snap_route_task", ENABLE_TOOLS]) assert.ok(active.includes(kept), `${kept} kept`);
    assert.ok(s.notices.some(([m, type]) => /^tool diet: 3 of \d+ tools inactive \(~\d+ chars\); enable_tools re-activates them$/.test(m) && type === "info"), JSON.stringify(s.notices));

    const calls = registry.setCalls.length;
    for (let i = 0; i < 3; i++) await handlers.get("before_agent_start")!({ messageType: "user", prompt: `task ${i}`, systemPrompt: "" }, s.ctx);
    assert.deepEqual(registry.active(), active, "the same active set on every call");
    assert.equal(registry.setCalls.length, calls, "and no host call");

    registry.api.registerTool({ name: "mcp_computer_late" });
    await handlers.get("before_agent_start")!({ messageType: "user", prompt: "next", systemPrompt: "" }, s.ctx);
    assert.ok(!registry.active().includes("mcp_computer_late"), "a tool that registered after session start is dropped before the next run");

    const result = await registry.tools.get(ENABLE_TOOLS)!.execute!("call", { tools: ["SubagentWorkflow"] });
    assert.deepEqual(result.details.activated, ["SubagentWorkflow"]);
    await handlers.get("before_agent_start")!({ messageType: "user", prompt: "again", systemPrompt: "" }, s.ctx);
    assert.ok(registry.active().includes("SubagentWorkflow"), "enabled for the rest of the session");
  });
});

test("subqHarness.toolDiet from a trusted project, keep wins; with no setting nothing is touched", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-diet-cwd-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  await withEnv({ PI_SUBQ_TOOL_DIET: undefined }, async () => {
    const plain = activate({ foreign: FOREIGN });
    await plain.handlers.get("session_start")!({ reason: "startup" }, sessionCtx(cwd).ctx);
    await plain.handlers.get("before_agent_start")!({ messageType: "user", prompt: "x", systemPrompt: "" }, sessionCtx(cwd).ctx);
    assert.deepEqual(plain.registry.setCalls, [], "off by default: the tool set is Pi's");
    assert.ok(!plain.registry.tools.has(ENABLE_TOOLS));

    fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ subqHarness: { toolDiet: { drop: ["mcp_*", "SubagentWorkflow"], keep: ["mcp_computer_page"] } } }));
    const { handlers, registry } = activate({ foreign: FOREIGN });
    await handlers.get("session_start")!({ reason: "startup" }, sessionCtx(cwd).ctx);
    assert.ok(!registry.active().includes("mcp_computer_click") && !registry.active().includes("SubagentWorkflow"));
    assert.ok(registry.active().includes("mcp_computer_page"), "keep wins over drop");
  });
});

test("a subagent activation diets its own tools and never notifies; a duplicate copy stays inert", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-diet-cwd-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  await withEnv({ PI_SUBQ_TOOL_DIET: "SubagentWorkflow" }, async () => {
    const root = activate({ foreign: FOREIGN });
    await root.handlers.get("session_start")!({ reason: "startup" }, sessionCtx(cwd).ctx);
    const child = activate({ foreign: FOREIGN, keepProcessState: true });
    const s = sessionCtx(cwd, false);
    await child.handlers.get("session_start")!({ reason: "startup" }, s.ctx);
    assert.ok(!child.registry.active().includes("SubagentWorkflow"), "the child's own session is dieted");
    assert.deepEqual(s.notices, []);

    const duplicate = activate({ foreign: FOREIGN, keepProcessState: true });
    await duplicate.handlers.get("session_start")!({ reason: "startup" }, sessionCtx(cwd, true).ctx);
    await duplicate.handlers.get("before_agent_start")!({ messageType: "user", prompt: "x", systemPrompt: "" }, sessionCtx(cwd, true).ctx);
    assert.deepEqual(duplicate.registry.setCalls, [], "a second copy in one session never touches the tools");
  });
});

test("every tool the harness registers is protected from the diet", { skip }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-diet-cwd-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  await withEnv({ PI_SUBQ_TOOL_DIET: "*", PI_SUBQ_RECALL: "1", PI_SUBQ_DELEGATE: "1", PI_SUBQ_DELEGATE_WORKER: "worker.mjs", PI_SUBQ_READ_MANY: undefined }, async () => {
    const { handlers, registry } = activate({ foreign: FOREIGN });
    const own = [...registry.tools.keys()].filter((name) => !FOREIGN.includes(name));
    assert.ok(own.length >= 8, `the harness registered ${own.join(", ")}`);
    assert.deepEqual(own.filter((name) => !HARNESS_TOOLS.has(name)), [], "add a new harness tool to HARNESS_TOOLS");
    await handlers.get("session_start")!({ reason: "startup" }, sessionCtx(cwd).ctx);
    assert.deepEqual(registry.active(), [...own, ENABLE_TOOLS], "'*' drops every other tool and none of the harness's");
  });
});

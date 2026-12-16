// Exercises the shipped SubagentWorkflow script with mocked workflow globals,
// so its control flow (attempts, escalation, review) is covered without spawning
// real agents. The script is plain JS that expects `agent`, `phase`, `log`,
// `parallel`, `agentError` and `args` in scope.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

const SOURCE = fs.readFileSync(new URL("../workflows/autonomous-feature.js", import.meta.url), "utf8");

interface Mocks {
  agent: (prompt: string, opts: any) => Promise<any>;
  agentError?: (label: string) => string | undefined;
}

async function runWorkflow(args: unknown, mocks: Mocks): Promise<any> {
  // Drop the `export const meta = {...};` prelude: it is data for the host, not logic.
  const body = SOURCE.replace(/^export const meta = \{[\s\S]*?\n\};\n/m, "");
  assert.ok(body !== SOURCE, "meta block was stripped");
  const run = new Function(
    "agent",
    "phase",
    "log",
    "parallel",
    "agentError",
    "args",
    `return (async () => {\n${body}\n})();`,
  );
  return run(
    mocks.agent,
    () => {},
    () => {},
    async (thunks: Array<() => Promise<any>>) => Promise.all(thunks.map((thunk) => thunk())),
    mocks.agentError ?? (() => undefined),
    args,
  );
}

const SUBTASK = { id: "t1", specPath: "_workspace/tasks/t1.md", complexity: "low" };

function mocks(overrides: { impl?: (call: number, opts: any) => any } = {}) {
  const implCalls: any[] = [];
  const agent = async (prompt: string, opts: any) => {
    if (opts.agentType === "savant-scout") return "scout report";
    if (opts.agentType === "savant-architect") return { subtasks: [SUBTASK] };
    if (String(opts.label).startsWith("impl:")) {
      implCalls.push(opts);
      return overrides.impl ? overrides.impl(implCalls.length, opts) : "done";
    }
    if (String(opts.label).startsWith("review:")) return { verdict: "APPROVE", summary: "ok" };
    return null;
  };
  return { agent, implCalls };
}

test("every planned subtask is attempted", async () => {
  const m = mocks();
  const out = await runWorkflow({ task: "add a feature" }, m);
  assert.equal(m.implCalls.length, 1);
  assert.equal(out.completedTasks, 1);
  assert.deepEqual(out.failedTasks, []);
});

test("a non-numeric maxAttempts still runs the default number of attempts", async () => {
  const m = mocks();
  const out = await runWorkflow({ task: "add a feature", maxAttempts: "two" }, m);
  assert.equal(m.implCalls.length, 1, "the loop must not be skipped by NaN");
  assert.equal(out.completedTasks, 1);
});

test("a failed worker is retried as coder-escalate with the gate output", async () => {
  let errorFor: string | undefined;
  const m = mocks({
    impl: (call) => {
      if (call === 1) {
        errorFor = "boom: expected 2, got 3";
        return null;
      }
      return "done";
    },
  });
  const out = await runWorkflow({ task: "add a feature", maxAttempts: 2 }, {
    ...m,
    agentError: (label) => (label === "impl:t1:1" ? errorFor : undefined),
  });
  assert.equal(m.implCalls.length, 2);
  assert.equal(m.implCalls[0].agentType, "coder");
  assert.equal(m.implCalls[1].agentType, "coder-escalate");
  assert.match(m.implCalls[1].label, /^impl:t1:2$/);
  assert.equal(out.results[0].attempts, 2);
});

test("high complexity starts at the frontier tier", async () => {
  const m = mocks();
  await runWorkflow({ task: "hard" }, {
    agent: async (prompt: string, opts: any) => {
      if (opts.agentType === "savant-architect") return { subtasks: [{ ...SUBTASK, complexity: "high" }] };
      return m.agent(prompt, opts);
    },
  });
  assert.equal(m.implCalls[0].agentType, "coder-escalate");
});

test("the gate command is attached to workers only when one is given", async () => {
  const withGate = mocks();
  await runWorkflow({ task: "x", verifyCommand: "pnpm test" }, withGate);
  assert.equal(withGate.implCalls[0].gate, "pnpm test");
  const without = mocks();
  await runWorkflow({ task: "x" }, without);
  assert.equal("gate" in without.implCalls[0], false);
});

test("a worker that never passes is reported failed and gets no review", async () => {
  const m = mocks({ impl: () => null });
  const reviewLabels: string[] = [];
  const out = await runWorkflow({ task: "x", maxAttempts: 2 }, {
    agent: async (prompt, opts) => {
      if (String(opts.label).startsWith("review:")) reviewLabels.push(opts.label);
      return m.agent(prompt, opts);
    },
    agentError: () => "still broken",
  });
  assert.equal(m.implCalls.length, 2);
  assert.equal(out.results[0].status, "failed");
  assert.equal(out.failedTasks.length, 1);
  assert.equal(out.completedTasks, 0);
  assert.deepEqual(reviewLabels, []);
});

test("maxAttempts is capped at 3", async () => {
  const m = mocks({ impl: () => null });
  await runWorkflow({ task: "x", maxAttempts: 10 }, { ...m, agentError: () => "nope" });
  assert.equal(m.implCalls.length, 3);
});

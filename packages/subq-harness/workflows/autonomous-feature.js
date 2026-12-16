// Executed via the SubagentWorkflow tool from @tintinweb/pi-subagents.
// Usage: pass args as an object, e.g.
//   { task: "Build feature X", verifyCommand: "pnpm test", maxAttempts: 2 }
//
// Every agent here runs on the subq-router/auto virtual model: the router picks
// the cheapest model likely to succeed (within the active /harness-mode) and
// fails over on provider errors. Workers run sequentially on purpose (parallel
// coders would edit the same tree). Each worker is checked by its gate command;
// a failed worker is retried as `coder-escalate` (frontier tier) with the gate's
// failure output in its task, which also lowers the failed model's Snap score.
export const meta = {
  name: "autonomous-feature",
  description: "Scout, plan, implement and verify a feature with the routed SubQ roster",
  phases: [
    { title: "Scout", detail: "Map impacted files, types and tests (savant-scout)" },
    { title: "Plan", detail: "Decompose into non-overlapping task specs (savant-architect)" },
    { title: "Implement", detail: "Run gated coders sequentially, escalating on failure" },
    { title: "Verify", detail: "Review each completed task (reviewer)" },
  ],
};

const PLAN_SCHEMA = {
  type: "object",
  properties: {
    subtasks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          specPath: { type: "string" },
          complexity: { type: "string", enum: ["low", "medium", "high"] },
        },
        required: ["id", "specPath", "complexity"],
      },
    },
  },
  required: ["subtasks"],
};

const REVIEW_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["APPROVE", "REQUEST_CHANGES", "BLOCK"] },
    summary: { type: "string" },
    findings: { type: "array", items: { type: "string" } },
  },
  required: ["verdict", "summary"],
};

const input = typeof args === "string" ? { task: args } : args ?? {};
const task = input.task ?? input.prompt;
if (!task) throw new Error('Pass the feature request as args, e.g. { task: "..." }');
const verifyCommand = typeof input.verifyCommand === "string" ? input.verifyCommand : undefined;
const requestedAttempts = Number(input.maxAttempts ?? 2);
const maxAttempts = Number.isFinite(requestedAttempts) ? Math.min(Math.max(Math.floor(requestedAttempts), 1), 3) : 2;

// High-complexity work starts at the frontier tier; everything else starts cheap.
const firstAgent = (complexity) => (complexity === "high" ? "coder-escalate" : "coder");

phase("Scout");
const scoutSummary = await agent(
  `Map all files, types, and test suites impacted by: ${task}. Return a compact but complete report with file:line references and the commands that verify each area.`,
  { agentType: "savant-scout", label: "scout", phase: "Scout" },
);

phase("Plan");
const plan = await agent(
  `Using this scout report:\n${scoutSummary ?? "scout unavailable"}\n\nWrite isolated task specs into _workspace/tasks/ for: ${task}. Every spec must list exact target file paths, invariants, and its verification command. Return the subtask list.`,
  { agentType: "savant-architect", label: "architect", phase: "Plan", schema: PLAN_SCHEMA },
);

const subtasks = plan?.subtasks ?? [];
log(`${subtasks.length} subtask(s) planned${verifyCommand ? `; gate: ${verifyCommand}` : "; no gate command"}`);

phase("Implement");
const results = [];
for (const item of subtasks) {
  let attempt = 0;
  let done = false;
  let lastError;

  while (attempt < maxAttempts && !done) {
    const label = `impl:${item.id}:${attempt + 1}`;
    const agentType = attempt === 0 ? firstAgent(item.complexity) : "coder-escalate";
    const retryContext =
      attempt === 0
        ? ""
        : `\n\nA previous worker failed on this task. Failure output:\n${lastError ?? "unknown"}\nFix the root cause instead of retrying the same approach.`;

    const output = await agent(`Implement the contract in ${item.specPath} and run its verification command.${retryContext}`, {
      agentType,
      label,
      phase: "Implement",
      ...(verifyCommand ? { gate: verifyCommand } : {}),
    });

    if (output !== null) {
      done = true;
      results.push({ id: item.id, status: "done", attempts: attempt + 1, agentType });
    } else {
      lastError = typeof agentError === "function" ? agentError(label) ?? "agent failed" : "agent failed";
      attempt += 1;
    }
  }

  if (!done) results.push({ id: item.id, status: "failed", attempts: attempt, error: lastError });
}

phase("Verify");
const completed = results.filter((result) => result.status === "done");
const reviews = await parallel(
  completed.map((result) => () =>
    agent(
      `Review the changes for task ${result.id} against its spec in _workspace/tasks/. Run \`git diff\` and read the touched files. Report only real defects with file:line and a suggested fix.`,
      { agentType: "reviewer", label: `review:${result.id}`, phase: "Verify", schema: REVIEW_SCHEMA },
    ).then((review) => ({ id: result.id, review })),
  ),
);

const failed = results.filter((result) => result.status === "failed");
if (failed.length > 0) log(`${failed.length} task(s) failed and need escalation`);

return { scoutSummary, completedTasks: completed.length, failedTasks: failed, results, reviews };

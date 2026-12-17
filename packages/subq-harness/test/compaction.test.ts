import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildRecallPrompt,
  capText,
  compactionMode,
  fileLists,
  formatFileLists,
  formatUserRequests,
  maxResultChars,
  previousSummaryBody,
  RECALL_HARNESS,
  RECALL_SYSTEM_PROMPT,
  recallBudgetChars,
  resultCap,
  runRecallCompaction,
  serializeForRecall,
  summarizerModel,
  USER_REQUESTS_HEADING,
  userRequests,
  type MessageLike,
  type RecallInput,
  type SummaryOptions,
  type SummaryRequest,
  type SummaryResponse,
} from "../src/runtime/compaction.ts";

const user = (content: unknown): MessageLike => ({ role: "user", content });
const result = (text: string, extra: Record<string, unknown> = {}): MessageLike => ({ role: "toolResult", toolName: "read", content: [{ type: "text", text }], ...extra });
const big = (n: number, ch = "x") => ch.repeat(n);

test("the mode is Pi's unless recall is asked for, and the environment overrides the setting", () => {
  assert.equal(compactionMode(undefined, undefined), "pi");
  assert.equal(compactionMode(undefined, "recall"), "recall");
  assert.equal(compactionMode(undefined, " Recall "), "recall", "case and spaces do not matter");
  assert.equal(compactionMode("recall", "pi"), "recall");
  assert.equal(compactionMode("pi", "recall"), "pi", "an A/B arm can switch a configured recall off");
  assert.equal(compactionMode("", "recall"), "recall", "an empty variable is unset");
  assert.equal(compactionMode("bogus", "recall"), "pi", "an unknown value means Pi's own");
  assert.equal(compactionMode(undefined, true), "pi", "only the string turns it on");
});

test("the per-result cap knob defaults to 32,000 and never goes below Pi's 2,000", () => {
  assert.equal(maxResultChars(undefined), 32_000);
  assert.equal(maxResultChars(" "), 32_000);
  assert.equal(maxResultChars("lots"), 32_000);
  assert.equal(maxResultChars("100000"), 100_000);
  assert.equal(maxResultChars("50000.7"), 50_000, "a fraction is floored");
  assert.equal(maxResultChars("500"), 2_000);
});

test("the budget is min(1.2M tokens, 40% of the window) at 3.5 characters a token", () => {
  assert.equal(recallBudgetChars(4_000_000), 4_200_000, "Savant: the 1.2M-token ceiling binds");
  assert.equal(recallBudgetChars(1_000_000), 1_400_000);
  assert.equal(recallBudgetChars(128_000), 179_200);
  for (const unknown of [undefined, Number.NaN, Number.POSITIVE_INFINITY, 0, -5, "1000"]) {
    assert.equal(recallBudgetChars(unknown), 0, `${String(unknown)} is no window`);
  }
});

test("every result gets 32,000 when all fit; otherwise the cap shrinks to fit, never below 2,000", () => {
  assert.equal(resultCap([], 0), 32_000, "nothing to cap");
  assert.equal(resultCap([50_000, 1_000], 33_000), 32_000, "32,000 + 1,000 fits exactly");
  // 3 results of 50,000 in a 60,000 budget: water-filling gives each 20,000.
  assert.equal(resultCap([50_000, 50_000, 50_000], 60_000), 20_000);
  // A small result keeps its length and leaves the rest to the big ones.
  assert.equal(resultCap([50_000, 50_000, 1_000], 41_000), 20_000);
  assert.equal(resultCap([50_000, 50_000], 1_000), 2_000, "the floor is Pi's own cap");
  assert.equal(resultCap([50_000], -10), 2_000, "a negative budget is the floor too");
  assert.equal(resultCap([500_000], 10_000_000, 200_000), 200_000, "a larger max (the A/B knob) when it fits");
});

test("a capped text keeps its head and tail and says how much went", () => {
  assert.equal(capText("short", 10), "short");
  const text = `${big(10, "a")}${big(80, "m")}${big(10, "z")}`;
  const capped = capText(text, 20);
  assert.equal(capped, `${big(10, "a")}\n[... 80 characters elided ...]\n${big(10, "z")}`);
  // The cut never splits a surrogate pair, on either side.
  const emoji = "\u{1F600}";
  const head = capText(`abcd${emoji}${big(40)}`, 10); // head would end inside the emoji
  assert.match(head, /^abcd\n\[\.\.\. \d+ characters elided/);
  const tail = capText(`${big(40)}${emoji}abcd`, 11); // tail would start inside the emoji
  assert.match(tail, /elided \.\.\.\]\nabcd$/);
  for (const out of [head, tail]) assert.doesNotMatch(out, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/, "no lone surrogate");
});

test("the serializer keeps user words verbatim, drops thinking, and caps each kind", () => {
  const span = serializeForRecall(
    [
      { role: "system", content: "system prompt text" },
      user("Find the vault code. Never touch prod."),
      user([{ type: "text", text: "and this" }, { type: "image", data: "...", mimeType: "image/png" }]),
      user(big(9_000, "u")),
      user("   "),
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "secret reasoning" },
          { type: "text", text: "Reading the corpus." },
          { type: "toolCall", id: "1", name: "read", arguments: { path: "corpus/a.log", offset: 10 } },
          { type: "toolCall", id: "2", name: "bash", arguments: { command: big(2_000, "c") } },
          { type: "toolCall", id: "3", name: "noargs" },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: big(5_000, "t") }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "only thinking" }] },
      { role: "assistant", content: "a plain-string reply" },
      result("vault VLT-A rotation code ROT-1234"),
      { role: "toolResult", toolName: "read" },
      result("boom", { isError: true }),
      result("   "),
      { role: "toolResult", content: "plain string result" },
      { role: "bashExecution", command: "git status", output: "clean", exitCode: 0 },
      { role: "bashExecution", command: "make", output: "failed", exitCode: 2 },
      { role: "bashExecution", command: "secret", output: "hidden", exitCode: 0, excludeFromContext: true },
      { role: "bashExecution", command: "true" },
      { role: "custom", content: "extension note" },
      { role: "custom", content: [] },
      { role: "branchSummary", summary: "left branch did X" },
      { role: "compactionSummary", summary: " " },
      { role: "mystery", content: "ignored" },
    ],
    [],
    { budgetChars: 1_000_000 },
  );
  const t = span.text;
  assert.match(t, /^\[User\]: Find the vault code\. Never touch prod\.\n\n\[User\]: and this\n\[image\]/, "user messages verbatim, system prompt skipped");
  assert.ok(t.includes(`[User]: ${big(4_000, "u")}\n[... 1000 characters elided ...]\n${big(4_000, "u")}`), "user cap 8,000");
  assert.doesNotMatch(t, /secret reasoning|only thinking/, "thinking omitted");
  assert.match(t, /\[Assistant\]: Reading the corpus\./);
  assert.match(t, /\[Assistant\]: a plain-string reply\n\n\[Tool result \(read\)\]: vault/, "string content has no tool calls; a result without content is skipped");
  assert.ok(t.includes(`[Assistant]: ${big(2_000, "t")}\n[... 1000 characters elided ...]`), "assistant cap 4,000");
  // bash's arguments are `command="` + 2,000 characters + `"` = 2,010: 1,000 kept.
  assert.ok(t.includes(`[Assistant tool calls]: read(path="corpus/a.log", offset=10); bash(command="${big(491, "c")}\n[... 1010 characters elided ...]\n${big(499, "c")}"); noargs()`), "args capped at 1,000");
  assert.match(t, /\[Tool result \(read\)\]: vault VLT-A rotation code ROT-1234/);
  assert.match(t, /\[Tool result \(read\), error\]: boom/);
  assert.match(t, /\[Tool result\]: plain string result/);
  assert.match(t, /\[User shell\]: \$ git status\nclean/);
  assert.match(t, /\[User shell, exit 2\]: \$ make\nfailed/);
  assert.match(t, /\[User shell\]: \$ true\n(\n|$)/);
  assert.doesNotMatch(t, /hidden|ignored/, "a !! command and unknown roles are left out");
  assert.match(t, /\[Extension message\]: extension note/);
  assert.match(t, /\[Earlier summary\]: left branch did X/);
  assert.equal(t.split("[Earlier summary]").length, 2, "a blank summary is skipped");
  assert.equal(span.results, 6, "tool results and user shell outputs, not a blank result or a !! command");
  assert.equal(span.capped, 0);
  assert.equal(span.resultCap, 32_000);
});

test("tool results get 32,000 characters when the budget allows, and share it when it does not", () => {
  const results = [result(`${big(20_000, "h")}FACT-MIDDLE${big(20_000, "t")}`), result(big(40_000, "y")), result("small")];
  const roomy = serializeForRecall(results, [], { budgetChars: 4_200_000 });
  assert.equal(roomy.resultCap, 32_000);
  assert.equal(roomy.capped, 2);
  assert.doesNotMatch(roomy.text, /FACT-MIDDLE/, "the middle of a result past 32,000 is elided");
  assert.match(roomy.text, /\[\.\.\. 8011 characters elided \.\.\.\]/);

  const knob = serializeForRecall(results, [], { budgetChars: 4_200_000, maxResultChars: 100_000 });
  assert.equal(knob.capped, 0);
  assert.match(knob.text, /FACT-MIDDLE/, "a larger cap keeps the whole result");

  // A budget for ~30,000 characters of results: the two big ones share it.
  const tight = serializeForRecall(results, [], { budgetChars: 30_000, fixedChars: 0 });
  assert.ok(tight.resultCap > 2_000 && tight.resultCap < 16_000, `scaled cap ${tight.resultCap}`);
  assert.ok(tight.text.length <= 30_000 + 200, `serialized ${tight.text.length} chars`);
  assert.match(tight.text, /small/, "a small result is never cut");

  const starved = serializeForRecall(results, [], { budgetChars: 1_000, fixedChars: 500 });
  assert.equal(starved.resultCap, 2_000, "Pi's own cap is the floor");
  assert.equal(starved.capped, 2);
});

test("a split turn's prefix follows a marker that says its later messages are kept", () => {
  const span = serializeForRecall([user("old request")], [user("current request"), result("partial")], { budgetChars: 100_000 });
  assert.match(span.text, /\[User\]: old request\n\n\[The current turn starts here\. [^\]]+\]\n\n\[User\]: current request\n\n\[Tool result \(read\)\]: partial/);
  assert.doesNotMatch(serializeForRecall([user("x")], [], { budgetChars: 100_000 }).text, /current turn starts here/);
});

test("the prompt has Pi's sections plus a facts register that keeps only the latest value", () => {
  const prompt = buildRecallPrompt({ conversation: "[User]: hi", requests: [] });
  assert.match(prompt, /^<conversation>\n\[User\]: hi\n<\/conversation>\n\nThe messages above are a conversation to summarize\./);
  for (const heading of ["## Goal", "## Constraints & Preferences", "## Progress", "### Done", "### In Progress", "### Blocked", "## Key Decisions", "## Next Steps", "## Critical Context", "## Facts register"]) {
    assert.ok(prompt.includes(`\n${heading}\n`), heading);
  }
  assert.match(prompt, /keep only the LATEST value, with its date\/source, and drop the superseded ones/);
  assert.match(prompt, /newest date, time or version, even when an older record appears later/);
  assert.match(prompt, /IDs, codes, keys, versions, paths, numbers, names, URLs/);
  assert.doesNotMatch(prompt, /previous-summary|<user-requests>|Additional focus/);
  assert.match(RECALL_SYSTEM_PROMPT, /ONLY output the structured summary/);
});

test("with a previous summary the prompt asks for an update, not a summary of the summary", () => {
  const prompt = buildRecallPrompt({
    conversation: "[User]: next",
    previousSummary: "## Goal\n- old goal\n\n## Facts register\n- VLT-A: ROT-1 (2026-01-02)",
    requests: ["Find the vault code.", "Also list the owners."],
    customInstructions: "  focus on vaults  ",
  });
  assert.match(prompt, /^<user-requests>\nThe user's own messages so far, verbatim, newest last\.[^\n]*\n\n\[1\] Find the vault code\.\n\n\[2\] Also list the owners\.\n<\/user-requests>/);
  assert.match(prompt, /<previous-summary>\n## Goal\n- old goal[\s\S]*ROT-1 \(2026-01-02\)\n<\/previous-summary>/);
  assert.match(prompt, /Update the existing structured summary in <previous-summary> with them; do not summarize the summary itself/);
  assert.match(prompt, /KEEP every entry of the previous summary that is still valid, including every Facts register line/);
  assert.match(prompt, /REPLACE a value the new messages supersede/);
  assert.match(prompt, /## Facts register/);
  assert.doesNotMatch(prompt, /The messages above are a conversation to summarize/);
  assert.match(prompt, /\n\nAdditional focus: focus on vaults$/);
  assert.doesNotMatch(buildRecallPrompt({ conversation: "", requests: [], customInstructions: "  " }), /Additional focus/);
});

test("a previous summary loses the appended requests and file lists before it is updated", () => {
  const ours = `## Goal\n- g${formatUserRequests(["req"])}${formatFileLists(["a.ts"], ["b.ts"])}`;
  assert.equal(previousSummaryBody(ours), "## Goal\n- g");
  const pis = "## Goal\n- g\n\n<read-files>\na.ts\n</read-files>\n\n<modified-files>\nb.ts\n</modified-files>\n";
  assert.equal(previousSummaryBody(pis), "## Goal\n- g", "Pi's own file lists too");
  assert.equal(previousSummaryBody("  plain summary  "), "plain summary");
});

test("the user's requests come from the whole branch up to the first kept entry", () => {
  const entries = [
    { type: "session_info", id: "s" },
    { type: "message", id: "e1", message: user("first request, long ago") },
    { type: "compaction", id: "c1", summary: "..." },
    { type: "message", id: "e2", message: { role: "assistant", content: "ok" } },
    null,
    { type: "custom_message", id: "e3", message: user("not a user turn") },
    { type: "message", id: "e4", message: user([{ type: "text", text: big(3_000, "r") }]) },
    { type: "message", id: "e5", message: user("  ") },
    { type: "message", id: "e6", message: user("kept, still in context") },
  ];
  const requests = userRequests(entries, "e6", []);
  assert.equal(requests.length, 2);
  assert.equal(requests[0], "first request, long ago", "a request from before an earlier compaction survives");
  assert.equal(requests[1], `${big(1_000, "r")}\n[... 1000 characters elided ...]\n${big(1_000, "r")}`, "2,000 characters each");
  const many = Array.from({ length: 12 }, (_, i) => ({ type: "message", id: `m${i}`, message: user(`request ${i}`) }));
  assert.deepEqual(userRequests([...many, { type: "message", id: "k" }], "k", []), ["request 4", "request 5", "request 6", "request 7", "request 8", "request 9", "request 10", "request 11"], "the last 8, newest last");
  // Without the kept entry on the branch, the span's own user messages.
  assert.deepEqual(userRequests(undefined, "k", [user("in the span"), { role: "assistant", content: "x" }]), ["in the span"]);
  assert.deepEqual(userRequests(entries, "missing", [user("span only")]), ["span only"]);
});

test("file lists are cumulative across a recall summary, read-only files apart from modified ones", () => {
  const entries = [
    { type: "compaction", details: { readFiles: ["old-read.ts", 7], modifiedFiles: ["old-mod.ts"] } },
    { type: "message", id: "x" },
    { type: "compaction", details: { readFiles: ["prev-read.ts", "both.ts"], modifiedFiles: ["prev-mod.ts"] } },
    { type: "message", id: "y" },
  ];
  const lists = fileLists({ read: new Set(["b.ts", "a.ts", "both.ts"]), written: new Set(["w.ts"]), edited: new Set(["both.ts"]) }, entries);
  assert.deepEqual(lists, { readFiles: ["a.ts", "b.ts", "prev-read.ts"], modifiedFiles: ["both.ts", "prev-mod.ts", "w.ts"] }, "only the newest compaction is merged (it is cumulative)");
  assert.deepEqual(fileLists(undefined, undefined), { readFiles: [], modifiedFiles: [] });
  assert.deepEqual(fileLists({}, [{ type: "compaction" }]), { readFiles: [], modifiedFiles: [] });
  assert.equal(formatFileLists(["a.ts"], []), "\n\n<read-files>\na.ts\n</read-files>");
  assert.equal(formatFileLists([], ["b.ts"]), "\n\n<modified-files>\nb.ts\n</modified-files>");
  assert.equal(formatFileLists([], []), "");
  assert.equal(formatUserRequests([]), "");
});

test("the summarizer is the session's physical model, or Savant on the virtual router model", () => {
  const sonnet = { provider: "anthropic", id: "claude-sonnet-5-5" };
  const savant = { provider: "subq", id: "subq-savant-1.4" };
  const router = { provider: "subq-router", id: "auto" };
  const registry = (models: Record<string, typeof sonnet>, auth: (m: typeof sonnet) => boolean = () => true) => ({
    find: (provider: string, id: string) => models[`${provider}/${id}`],
    hasConfiguredAuth: auth,
  });
  assert.equal(summarizerModel(sonnet, registry({})), sonnet, "a physical model with credentials summarizes itself");
  assert.equal(summarizerModel(sonnet, registry({}, () => false)), undefined, "no credentials: Pi's own");
  assert.equal(summarizerModel(router, registry({ "subq/subq-savant-1.4": savant })), savant);
  assert.equal(summarizerModel(router, registry({})), undefined, "Savant is not in the catalog");
  assert.equal(summarizerModel(router, registry({ "subq/subq-savant-1.4": savant }, (m) => m !== savant)), undefined, "Savant has no credentials");
  // The harness mode only governs the model the harness picks; the session's own model is the user's choice.
  const anthropicOnly = (provider: string) => provider === "anthropic";
  assert.equal(summarizerModel(router, registry({ "subq/subq-savant-1.4": savant }), anthropicOnly), undefined, "a mode without SubQ: no Savant");
  assert.equal(summarizerModel(router, registry({ "subq/subq-savant-1.4": savant }), (provider, id) => `${provider}/${id}` === "subq/subq-savant-1.4"), savant);
  assert.equal(summarizerModel(sonnet, registry({}), () => false), sonnet);
  assert.equal(summarizerModel(undefined, registry({})), undefined);
  assert.equal(summarizerModel(sonnet, undefined), undefined);
});

// ---- the one model call ------------------------------------------------------

const usage = { input: 900, output: 100, cost: { total: 0.002 } };
const reply = (text: string, extra: Partial<SummaryResponse> = {}): SummaryResponse => ({ content: [{ type: "thinking" }, { type: "text", text }], stopReason: "stop", usage, ...extra });

function preparation(extra: Partial<RecallInput["preparation"]> = {}): RecallInput["preparation"] {
  return {
    messagesToSummarize: [user("Find the current rotation code of vault VLT-A."), { role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { path: "corpus/a.log" } }] }, result("[vault-register] vault VLT-A rotation code ROT-1234 (recorded 2026-03-01)")],
    turnPrefixMessages: [],
    fileOps: { read: new Set(["corpus/a.log"]), written: new Set<string>(), edited: new Set<string>() },
    firstKeptEntryId: "e9",
    tokensBefore: 12_345,
    ...extra,
  };
}

function recorder(response: SummaryResponse | (() => Promise<SummaryResponse>)) {
  const calls: { model: unknown; request: SummaryRequest; options: SummaryOptions }[] = [];
  const complete = async (model: unknown, request: SummaryRequest, options: SummaryOptions) => {
    calls.push({ model, request, options });
    return typeof response === "function" ? response() : response;
  };
  return { calls, complete };
}

const model = { provider: "subq", id: "subq-savant-1.4", contextWindow: 4_000_000, maxTokens: 131_072 };

test("a recall compaction is the model's summary plus the user's requests and the file lists", async () => {
  const { calls, complete } = recorder(reply("## Goal\n- find the code\n\n## Facts register\n- VLT-A rotation code: ROT-1234 (2026-03-01; corpus/a.log)"));
  const signal = new AbortController().signal;
  const out = await runRecallCompaction({ preparation: preparation(), signal, customInstructions: "vaults" }, model, complete);
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.model, model);
  assert.equal(call.request.systemPrompt, RECALL_SYSTEM_PROMPT);
  assert.equal(call.request.messages.length, 1);
  const prompt = call.request.messages[0]!.content[0]!.text;
  assert.match(prompt, /\[Tool result \(read\)\]: \[vault-register\] vault VLT-A rotation code ROT-1234/, "the result reaches the summarizer");
  assert.match(prompt, /\[1\] Find the current rotation code of vault VLT-A\./);
  assert.match(prompt, /Additional focus: vaults$/);
  assert.deepEqual({ ...call.options, sessionId: typeof call.options.sessionId }, { maxTokens: 32_000, signal, cacheRetention: "none", sessionId: "string" });
  assert.equal(
    out.compaction.summary,
    [
      "## Goal\n- find the code\n\n## Facts register\n- VLT-A rotation code: ROT-1234 (2026-03-01; corpus/a.log)",
      "",
      USER_REQUESTS_HEADING,
      "",
      "<user-request>\nFind the current rotation code of vault VLT-A.\n</user-request>",
      "",
      "<read-files>\ncorpus/a.log\n</read-files>",
    ].join("\n"),
  );
  assert.equal(out.compaction.firstKeptEntryId, "e9");
  assert.equal(out.compaction.tokensBefore, 12_345);
  assert.equal(out.compaction.usage, usage);
  assert.deepEqual(out.compaction.details, { readFiles: ["corpus/a.log"], modifiedFiles: [], harness: RECALL_HARNESS });
  assert.deepEqual(out.stats, { messages: 3, results: 1, capped: 0, resultCap: 32_000 });
});

test("an update sends the previous summary without its appended parts, and carries requests across compactions", async () => {
  const { calls, complete } = recorder(reply("## Goal\n- updated"));
  const previous = `## Goal\n- old\n\n## Facts register\n- VLT-A: ROT-1 (2026-01-01)${formatUserRequests(["Find the code."])}${formatFileLists(["x.ts"], [])}`;
  const branchEntries = [
    { type: "message", id: "e1", message: user("Find the code.") },
    { type: "compaction", id: "c1", summary: previous, details: { readFiles: ["x.ts"], modifiedFiles: [], harness: RECALL_HARNESS } },
    { type: "message", id: "e5", message: { role: "assistant", content: [] } },
    { type: "message", id: "e9", message: { role: "assistant", content: [] } },
  ];
  const out = await runRecallCompaction(
    { preparation: preparation({ messagesToSummarize: [result("more")], previousSummary: previous, fileOps: undefined }), branchEntries },
    { provider: "x", id: "y" },
    complete,
  );
  assert.equal(out.ok, true);
  const prompt = calls[0]!.request.messages[0]!.content[0]!.text;
  assert.match(prompt, /<previous-summary>\n## Goal\n- old\n\n## Facts register\n- VLT-A: ROT-1 \(2026-01-01\)\n<\/previous-summary>/);
  assert.equal(prompt.split(USER_REQUESTS_HEADING).length, 1, "the appended requests are not re-summarized");
  assert.match(prompt, /Update the existing structured summary/);
  assert.equal(calls[0]!.options.maxTokens, 32_000, "a model without an output limit gets the default");
  if (!out.ok) return;
  assert.match(out.compaction.summary, /^## Goal\n- updated\n\n## User requests \(verbatim, newest last\)\n\n<user-request>\nFind the code\.\n<\/user-request>\n\n<read-files>\nx\.ts\n<\/read-files>$/, "the request from before the last compaction is still there");
});

test("a small model's output limit is kept", async () => {
  const { calls, complete } = recorder(reply("summary"));
  await runRecallCompaction({ preparation: preparation() }, { provider: "x", id: "small", contextWindow: 32_000, maxTokens: 8_192 }, complete);
  assert.equal(calls[0]!.options.maxTokens, 8_192);
});

test("every failure falls back with a reason instead of throwing", async () => {
  const run = (response: SummaryResponse | (() => Promise<SummaryResponse>), signal?: AbortSignal) =>
    runRecallCompaction({ preparation: preparation(), signal }, model, recorder(response).complete);
  assert.deepEqual(await run(reply("   ")), { ok: false, why: "the summary was empty" });
  assert.deepEqual(await run({ stopReason: "stop" }), { ok: false, why: "the summary was empty" }, "no content at all");
  assert.deepEqual(await run(reply("partial", { stopReason: "length" })), { ok: false, why: "the summary hit the output limit" });
  assert.deepEqual(await run(reply("", { stopReason: "error", errorMessage: "429 rate limited" })), { ok: false, why: "the summarizer stopped with error: 429 rate limited" });
  assert.deepEqual(await run(reply("", { stopReason: "error" })), { ok: false, why: "the summarizer stopped with error: no message" });
  assert.deepEqual(await run(reply("", { stopReason: "aborted" })), { ok: false, why: "aborted" });
  assert.deepEqual(await run(async () => Promise.reject(new Error("socket hang up"))), { ok: false, why: "the summarizer failed: socket hang up" });
  assert.deepEqual(await run(async () => Promise.reject("plain string")), { ok: false, why: "the summarizer failed: plain string" });
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await run(reply("a summary that came anyway"), aborted.signal), { ok: false, why: "aborted" });
  assert.deepEqual(await run(async () => Promise.reject(new Error("The operation was aborted")), aborted.signal), { ok: false, why: "aborted" });
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { blocks, estimateTokens, lastUserIndex, promptTokens, recentActivity, textOf } from "../src/router/messages.ts";

const msg = (role: string, content: unknown, extra: Record<string, unknown> = {}) => ({ role, content, ...extra });

test("blocks normalizes string content and ignores anything else", () => {
  assert.deepEqual(blocks("hi"), [{ type: "text", text: "hi" }]);
  assert.deepEqual(blocks([{ type: "text", text: "x" }]), [{ type: "text", text: "x" }]);
  assert.deepEqual(blocks({ nope: true }), []);
  assert.deepEqual(blocks(undefined), []);
});

test("textOf keeps only text blocks", () => {
  assert.equal(textOf(undefined), "");
  assert.equal(textOf(msg("user", [{ type: "text", text: "a" }, { type: "image", data: "x" }, { type: "text", text: "b" }])), "a\n\nb");
  assert.equal(textOf(msg("user", [{ type: "image" }])), "");
});

test("estimateTokens counts text, thinking, tool arguments and images", () => {
  assert.equal(estimateTokens([msg("user", "abcd")]), 2, "4 chars / 3.6, rounded up");
  assert.equal(estimateTokens([msg("assistant", [{ type: "thinking", thinking: "1234" }])]), 2);
  // toolCall: JSON arguments (7 chars) + a 40-char allowance, over 3.6
  assert.equal(estimateTokens([msg("assistant", [{ type: "toolCall", arguments: { a: 1 } }])]), 14);
  assert.equal(estimateTokens([msg("user", [{ type: "image" }, { type: "image" }])]), 3_000, "1,500 tokens per image");
});

test("promptTokens trusts the last billed response, then estimates what followed", () => {
  const withUsage = [
    msg("system", "s"),
    msg("user", "u"),
    msg("assistant", "a", { usage: { input: 100, cacheRead: 20, cacheWrite: 5, output: 30 } }),
    msg("toolResult", "t", { toolName: "bash" }),
  ];
  // billed 155 (input + cache read + cache write + output) + 1 token for the tool result
  assert.equal(promptTokens(withUsage, 1_000), 156);
  assert.equal(promptTokens([msg("user", "abcd")], 1_000), 1_002, "no response yet: estimate plus overhead");
  const allZero = [msg("assistant", "a", { usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } }), msg("user", "abcd")];
  assert.equal(promptTokens(allZero, 1_000), 1_000 + estimateTokens(allZero), "an all-zero usage is ignored");
});

test("lastUserIndex finds the newest user message", () => {
  const messages = [msg("system", "s"), msg("user", "u"), msg("assistant", "a"), msg("user", "u2")];
  assert.equal(lastUserIndex(messages), 3);
  assert.equal(lastUserIndex([msg("system", "s")]), -1);
});

test("recentActivity labels tools, marks errors and truncates tool output", () => {
  const messages = [msg("system", "ignored"), msg("user", "u"), msg("assistant", "a"), msg("toolResult", "t", { toolName: "bash" })];
  assert.equal(recentActivity(messages, 4), "user: u\nassistant: a\ntool bash: t");
  const long = "x".repeat(400);
  const line = recentActivity([msg("toolResult", long, { toolName: "bash", isError: true })], 1);
  assert.match(line, /^tool bash \(error\): x+$/);
  assert.equal(line.replace("tool bash (error): ", "").length, 300, "tool results are capped at 300 chars");
});

test("lastUserIndex and recentActivity tolerate an empty list", () => {
  assert.equal(lastUserIndex([]), -1);
  assert.equal(recentActivity([], 0), "");
  // An index past the end simply reads the whole list (the caller passes the
  // list length when no user message was found).
  assert.equal(recentActivity([msg("user", "hi")], 99), "user: hi");
});

test("the boundary between ASCII and wide text is exactly 127", () => {
  // U+007F (DEL) is still ASCII: one 3.6-char token. Anything above is wide.
  assert.equal(estimateTokens([{ role: "user", content: "\u007f" }]), 1);
  assert.equal(estimateTokens([{ role: "user", content: "é" }]), 2);
  // Mixed text takes the per-code-point path, where the boundary is checked.
  assert.equal(estimateTokens([{ role: "user", content: "é\u007f" }]), 1 + 2);
});

test("an assistant message without usage falls back to the estimate instead of throwing", () => {
  const messages = [msg("assistant", "a"), msg("user", "abcd")];
  assert.equal(promptTokens(messages, 0), estimateTokens(messages));
});

test("lastUserIndex finds a user message at index 0", () => {
  assert.equal(lastUserIndex([msg("user", "hi")]), 0);
  assert.equal(lastUserIndex([msg("system", "s"), msg("user", "u"), msg("assistant", "a")]), 1);
  assert.equal(lastUserIndex([msg("system", "s")]), -1);
});

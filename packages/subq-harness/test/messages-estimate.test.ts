import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateTokens, overheadTokensFor, promptTokens } from "../src/router/messages.ts";

test("a partial usage object is not trusted", () => {
  const messages = [{ role: "user", content: "x".repeat(3600) }, { role: "assistant", content: "ok", usage: { output: 5 } }];
  assert.ok(promptTokens(messages, 100) >= 1000, "falls back to the estimate instead of returning 5");
});

test("a tool call's input counts like its arguments", () => {
  const withArgs = estimateTokens([{ role: "assistant", content: [{ type: "toolCall", arguments: { q: "x".repeat(400) } }] }]);
  const withInput = estimateTokens([{ role: "assistant", content: [{ type: "toolCall", input: { q: "x".repeat(400) } }] }]);
  assert.equal(withInput, withArgs);
});

test("text is measured in code points, not UTF-16 units", () => {
  // A code point is a code point (an emoji is one, not two UTF-16 units) but
  // it is not a fraction of a token: measured, an emoji is 2 tokens.
  assert.equal(estimateTokens([{ role: "user", content: "😀".repeat(36) }]), 72);
});

test("the overhead estimate learns from the last billed prompt", () => {
  assert.equal(overheadTokensFor(2_000, undefined, 16_000), 2_000, "no billed size: the constant");
  assert.equal(overheadTokensFor(2_000, 49_245, 16_007), 33_238, "billed minus the visible text");
  assert.equal(overheadTokensFor(2_000, 5_000, 16_007), 2_000, "never negative, never below the constant");
  assert.equal(overheadTokensFor(2_000, Number.NaN, 16_007), 2_000, "a NaN is ignored");
});

test("a fully cached prompt is still counted (input 0, cacheRead large)", () => {
  const messages = [
    { role: "assistant", content: "a", usage: { input: 0, cacheRead: 500_000, output: 10 } },
    { role: "user", content: "abcd" },
  ];
  assert.equal(promptTokens(messages, 100), 500_010 + estimateTokens([{ role: "user", content: "abcd" }]));
});

test("a non-ASCII code point is never estimated as a fraction of a token", () => {
  // Measured with cl100k_base: Chinese is ~1 token per character, an emoji 2.
  // Under-counting here makes the router think a request fits a smaller window
  // than it does, so the estimate may be high, never low.
  const chinese = "路由器会选择最便宜且很可能完成任务的模型";
  assert.ok(estimateTokens([{ role: "user", content: chinese }]) >= [...chinese].length, "at least one token per CJK character");
  assert.equal(estimateTokens([{ role: "user", content: "中" }]), 2);
  assert.equal(estimateTokens([{ role: "user", content: "abc 中" }]), Math.ceil(4 / 3.6) + 2, "ASCII keeps its 3.6 ratio");
  assert.equal(estimateTokens([{ role: "user", content: "abcd" }]), 2, "pure ASCII is unchanged");
});

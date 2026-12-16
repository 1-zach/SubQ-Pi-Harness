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
  assert.equal(estimateTokens([{ role: "user", content: "😀".repeat(36) }]), Math.ceil(36 / 3.6));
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

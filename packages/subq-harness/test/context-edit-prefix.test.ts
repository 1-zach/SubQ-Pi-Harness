// Prefix-stability lint for context editing: a cache-friendly edit may only
// touch old tool results, never the head of the conversation. Property test
// over seeded conversations, so a future edit that rewrites a user or system
// message (or a recent result) fails here before it costs anyone a cache miss.
import assert from "node:assert/strict";
import { test } from "node:test";

import { pruneToolResults, truncateToolResults } from "../src/context-edit.ts";

function lcg(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function conversation(rng: () => number) {
  const roles = ["user", "assistant", "toolResult", "toolResult", "toolResult", "toolCall"];
  const messages: any[] = [{ role: "system", content: [{ type: "text", text: "you are an agent" }] }];
  const n = 20 + Math.floor(rng() * 40);
  for (let i = 0; i < n; i++) {
    const role = roles[Math.floor(rng() * roles.length)];
    if (role === "toolResult") {
      const size = Math.floor(rng() * 9_000);
      messages.push({ role, toolName: "bash", toolCallId: `t${i}`, isError: rng() < 0.1, content: [{ type: "text", text: "x".repeat(size) }] });
    } else {
      messages.push({ role, content: [{ type: "text", text: `${role} ${i} ${"y".repeat(Math.floor(rng() * 200))}` }] });
    }
  }
  return messages;
}

const changed = (before: any[], after: any[]) =>
  before.map((m, i) => (JSON.stringify(m) === JSON.stringify(after[i]) ? -1 : i)).filter((i) => i >= 0);

test("pruning only rewrites tool results outside the kept-recent window", () => {
  const rng = lcg(20261215);
  for (let round = 0; round < 50; round++) {
    const messages = conversation(rng);
    const keepRecent = 10;
    const out = pruneToolResults(messages, { keepRecent, minChars: 100, minTotalChars: 100 }).messages;
    for (const i of changed(messages, out)) {
      assert.equal(messages[i].role, "toolResult", `round ${round}: touched ${messages[i].role} at ${i}`);
      assert.ok(i < messages.length - keepRecent, `round ${round}: touched a recent result at ${i}`);
    }
    // Everything before the first change is byte-identical: the prefix is stable.
    const first = changed(messages, out)[0];
    if (first !== undefined) assert.deepEqual(out.slice(0, first), messages.slice(0, first));
  }
});

test("truncation only rewrites tool results", () => {
  const rng = lcg(7);
  for (let round = 0; round < 50; round++) {
    const messages = conversation(rng);
    const out = truncateToolResults(messages, { maxChars: 500, headChars: 200, tailChars: 200 }).messages;
    for (const i of changed(messages, out)) assert.equal(messages[i].role, "toolResult", `round ${round}: touched ${messages[i].role} at ${i}`);
  }
});

test("a small conversation is left completely untouched", () => {
  const messages = [
    { role: "system", content: [{ type: "text", text: "s" }] },
    { role: "user", content: [{ type: "text", text: "u" }] },
    { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "small" }] },
  ];
  const pruned = pruneToolResults(messages, { keepRecent: 2, minChars: 1, minTotalChars: 1 });
  assert.equal(pruned.pruned, 0);
  assert.deepEqual(changed(messages, pruned.messages), []);
});

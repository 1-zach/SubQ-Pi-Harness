import assert from "node:assert/strict";
import { test } from "node:test";

import { CLEARED_PREFIX, pruneToolResults, truncateToolResults, type ContextMessage } from "../src/context-edit.ts";

const big = (toolName: string, chars = 10_000, extra: Partial<ContextMessage> = {}): ContextMessage => ({
  role: "toolResult",
  toolName,
  toolCallId: `call-${toolName}`,
  content: [{ type: "text", text: "x".repeat(chars) }],
  isError: false,
  timestamp: 1,
  ...extra,
});

test("keeps the most recent tool results and clears older large ones", () => {
  const messages: ContextMessage[] = [
    { role: "user", content: [{ type: "text", text: "do the task" }] },
    big("read"),
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    big("bash"),
    big("read"),
    big("bash"),
  ];
  const { messages: out, pruned } = pruneToolResults(messages, { keepRecent: 2, minChars: 4_000, minTotalChars: 0 });
  assert.equal(pruned, 2, "the two oldest results are cleared");
  assert.equal(out[1]!.toolName, "read");
  assert.match((out[1]!.content as any[])[0].text, new RegExp(`^${CLEARED_PREFIX.replace(/[[\]]/g, "\\$&")} read was cleared`));
  assert.equal(out[1]!.toolCallId, "call-read", "the tool-call pairing is preserved");
  assert.match((out[3]!.content as any[])[0].text, /cleared to save context/, "the second-oldest is cleared too");
  assert.equal((out[4]!.content as any[])[0].text.length, 10_000, "the two most recent results are untouched");
  assert.equal((out[4]!.content as any[])[0].text.length, 10_000);
  assert.equal((out[5]!.content as any[])[0].text.length, 10_000);
  assert.equal(out[0]!.content, messages[0]!.content, "non-tool messages are untouched");
  assert.equal(out[2]!.content, messages[2]!.content);
});

test("small results, error results and already-cleared results are kept", () => {
  const messages = [
    big("read", 1_000), // below minChars
    big("bash", 10_000, { isError: true }),
    { ...big("read"), content: [{ type: "text", text: `${CLEARED_PREFIX} read was cleared to save context (9000 chars). Re-run the tool if you need it again.` }] },
    big("bash", 10_000),
  ];
  const { messages: out, pruned } = pruneToolResults(messages, { keepRecent: 1, minChars: 4_000, minTotalChars: 0 });
  assert.equal(pruned, 0, "nothing worth clearing: the last is recent, the rest are exempt");
  assert.equal(out, messages, "the original array is returned when nothing changed");
});

test("clearing is idempotent: a stub is never cleared again", () => {
  const messages = [big("read"), big("bash"), big("read")];
  const once = pruneToolResults(messages, { keepRecent: 1, minChars: 100, minTotalChars: 0 });
  assert.equal(once.pruned, 2);
  const twice = pruneToolResults(once.messages, { keepRecent: 1, minChars: 100, minTotalChars: 0 });
  assert.equal(twice.pruned, 0);
  assert.deepEqual(twice.messages, once.messages);
});

test("an image-only result is worth clearing too", () => {
  const messages: ContextMessage[] = [
    { role: "toolResult", toolName: "get_screenshot", content: [{ type: "image", data: "abc", mimeType: "image/png" }], isError: false },
    big("read"),
  ];
  const { pruned } = pruneToolResults(messages, { keepRecent: 1, minChars: 4_000, minTotalChars: 0 });
  assert.equal(pruned, 1);
});

test("string content works and the counts add up", () => {
  const messages: ContextMessage[] = [
    { role: "toolResult", toolName: "bash", content: "y".repeat(8_000), isError: false },
    big("read"),
  ];
  const { pruned, savedChars } = pruneToolResults(messages, { keepRecent: 1, minChars: 1_000, minTotalChars: 0 });
  assert.equal(pruned, 1);
  assert.ok(savedChars > 7_000, `saved ${savedChars}`);
});

test("an oversized tool result keeps its head and tail with an explicit marker", async () => {
  const { truncateToolResults } = await import("../src/context-edit.ts");
  const body = "HEAD" + "m".repeat(10_000) + "TAIL";
  const messages: ContextMessage[] = [
    { role: "user", content: [{ type: "text", text: "go" }] },
    { role: "toolResult", toolName: "bash", toolCallId: "c1", content: [{ type: "text", text: body }], isError: false },
  ];
  const out = truncateToolResults(messages, { maxChars: 1_000, headChars: 400, tailChars: 300 });
  assert.equal(out.truncated, 1);
  const text = (out.messages[1]!.content as any[])[0].text;
  assert.ok(text.startsWith("HEAD"), "head kept");
  assert.ok(text.endsWith("TAIL"), "tail kept");
  assert.match(text, /subq-harness elided \d+ characters from the middle of this bash result \(10008 total\)/);
  assert.equal(out.elidedChars, 10_008 - 400 - 300);
  assert.equal(out.messages[1]!.toolCallId, "c1");
  assert.equal(out.messages[0]!.content, messages[0]!.content, "other messages untouched");

  // Under the cap: the original array is returned.
  const small = [{ role: "toolResult", toolName: "read", content: [{ type: "text", text: "short" }], isError: false }];
  assert.equal(truncateToolResults(small, { maxChars: 1_000 }).messages, small);
});

test("truncation keeps non-text blocks (images) next to the kept text", async () => {
  const { truncateToolResults } = await import("../src/context-edit.ts");
  const image = { type: "image", data: "abc", mimeType: "image/png" };
  const messages: ContextMessage[] = [
    { role: "toolResult", toolName: "screenshot", content: [{ type: "text", text: "z".repeat(5_000) }, image], isError: false },
  ];
  const out = truncateToolResults(messages, { maxChars: 1_000, headChars: 300, tailChars: 200 });
  const blocks = out.messages[0]!.content as any[];
  assert.equal(blocks[0].type, "text");
  assert.equal(blocks[1], image, "the image survives");
});

test("a spill callback keeps the full text and its handle lands in the marker", async () => {
  const { truncateToolResults } = await import("../src/context-edit.ts");
  const body = "a".repeat(4_000) + "b".repeat(4_000);
  const spilled: string[] = [];
  const messages: ContextMessage[] = [
    { role: "toolResult", toolName: "bash", toolCallId: "c9", content: [{ type: "text", text: body }], isError: false },
  ];
  const out = truncateToolResults(messages, {
    maxChars: 1_000,
    headChars: 300,
    tailChars: 200,
    spill: (text, message) => {
      spilled.push(`${message.toolCallId}:${text.length}`);
      return "/tmp/spill/c9.log";
    },
  });
  assert.deepEqual(spilled, ["c9:8000"], "the whole text is handed to the spill store");
  assert.match((out.messages[0]!.content as any[])[0].text, /full text saved to \/tmp\/spill\/c9\.log \(read or grep it\)/);
});

test("nothing is pruned below the total-saving threshold (the cache matters more)", () => {
  const messages = [big("read"), big("bash"), big("read")];
  const below = pruneToolResults(messages, { keepRecent: 1, minChars: 100, minTotalChars: 1_000_000 });
  assert.equal(below.pruned, 0);
  assert.equal(below.messages, messages, "the prefix is left untouched");
  const above = pruneToolResults(messages, { keepRecent: 1, minChars: 100, minTotalChars: 10_000 });
  assert.equal(above.pruned, 2);
});

// ---------------------------------------------------------------------------
// properties over random message lists (seeded, so a failure is reproducible)
// ---------------------------------------------------------------------------

test("context editing never grows the context, never touches the newest results or errors", () => {
  let seed = 0x9e3779b9;
  const next = (): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const charsOf = (content: unknown): number => (Array.isArray(content) ? content.reduce((n: number, b: any) => n + String(b?.text ?? "").length, 0) : String(content ?? "").length);
  for (let round = 0; round < 200; round++) {
    const messages = Array.from({ length: Math.floor(next() * 30) }, (_, i) => {
      const tool = next() < 0.5;
      return {
        role: tool ? "toolResult" : next() < 0.5 ? "user" : "assistant",
        toolName: tool ? "bash" : undefined,
        toolCallId: tool ? `c${String(i)}` : undefined,
        isError: tool && next() < 0.15,
        content: [{ type: "text", text: "x".repeat(Math.floor(next() * 12_000)) }],
      };
    });
    const keepRecent = Math.floor(next() * 5);
    const pruned = pruneToolResults(messages, { keepRecent, minChars: 1_000, minTotalChars: 0 });
    assert.equal(pruned.messages.length, messages.length, `round ${round}: the list length changed`);
    // Errors and the newest results are kept byte for byte.
    const toolIndexes = messages.map((m, i) => (m.role === "toolResult" ? i : -1)).filter((i) => i >= 0);
    // slice(-0) is slice(0): keepRecent 0 keeps nothing.
    const newest = new Set(keepRecent === 0 ? [] : toolIndexes.slice(-keepRecent));
    for (const i of toolIndexes) {
      const m = messages[i]!;
      if (m.isError || newest.has(i)) assert.deepEqual(pruned.messages[i], m, `round ${round}: touched ${i}`);
    }
    // Never larger, and the reported saving matches the real difference.
    const before = messages.reduce((n, m) => n + charsOf(m.content), 0);
    const after = pruned.messages.reduce((n, m) => n + charsOf(m.content), 0);
    assert.ok(after <= before, `round ${round}: grew ${before} -> ${after}`);
    assert.equal(before - after, pruned.savedChars, `round ${round}: savedChars does not match`);

    const truncated = truncateToolResults(messages, { maxChars: 2_000, headChars: 800, tailChars: 400 });
    assert.equal(truncated.messages.length, messages.length);
    const afterTrunc = truncated.messages.reduce((n, m) => n + charsOf(m.content), 0);
    assert.ok(afterTrunc <= before, `round ${round}: truncation grew the context`);
  }
});

test("truncating a result never splits a surrogate pair", () => {
  const emoji = "\u{1F600}";
  // Head of exactly 11 units with an emoji straddling the cut, and a tail that
  // starts on an emoji's low half.
  const text = "a".repeat(10) + emoji + "b".repeat(10) + emoji;
  const out = truncateToolResults([{ role: "toolResult", toolName: "bash", content: [{ type: "text", text }] }], { maxChars: 5, headChars: 11, tailChars: 3 });
  const kept = (out.messages[0]!.content as any[])[0].text as string;
  const lone: number[] = [];
  for (let i = 0; i < kept.length; i++) {
    const u = kept.charCodeAt(i);
    if (u >= 0xd800 && u <= 0xdbff) {
      const n = kept.charCodeAt(i + 1);
      if (n >= 0xdc00 && n <= 0xdfff) i += 1;
      else lone.push(i);
    } else if (u >= 0xdc00 && u <= 0xdfff) lone.push(i);
  }
  assert.deepEqual(lone, []);
});

// Seeded, so a failure is reproducible.
function lcg(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

test("truncation never duplicates text, claims a negative elision, or splits a surrogate", () => {
  const rng = lcg(20261215);
  let truncatedRounds = 0;
  for (let round = 0; round < 200; round++) {
    const len = Math.floor(rng() * 2_000);
    const text = Array.from({ length: len }, () => (rng() < 0.02 ? "😀" : String.fromCharCode(97 + Math.floor(rng() * 26)))).join("");
    const maxChars = Math.floor(rng() * Math.max(1, len));
    const headChars = Math.floor(rng() * len);
    const tailChars = Math.floor(rng() * len);
    const out = truncateToolResults(
      [{ role: "toolResult", toolName: "bash", content: [{ type: "text", text }] }],
      { maxChars, headChars, tailChars },
    );
    if (text.length > maxChars && headChars + tailChars >= text.length) {
      assert.equal(out.truncated, 0, `round ${round}: nothing to cut must not be cut`);
    }
    if (out.truncated === 0) continue;
    truncatedRounds += 1;
    assert.ok(out.elidedChars > 0, `round ${round}: elided ${out.elidedChars}`);
    const result = (out.messages[0]!.content as any[])[0].text as string;
    assert.match(result, new RegExp(`elided ${out.elidedChars} characters`));
    assert.ok(result.length <= text.length + 400, `round ${round}: the marker is the only growth`);
    for (let i = 0; i < result.length; i++) {
      const unit = result.charCodeAt(i);
      if (unit >= 0xd800 && unit <= 0xdbff) {
        const next = result.charCodeAt(i + 1);
        assert.ok(next >= 0xdc00 && next <= 0xdfff, `round ${round}: lone high surrogate at ${i}`);
        i += 1;
      } else {
        assert.ok(!(unit >= 0xdc00 && unit <= 0xdfff), `round ${round}: lone low surrogate at ${i}`);
      }
    }
  }
  assert.ok(truncatedRounds > 20, `only ${truncatedRounds} rounds actually truncated`);
});

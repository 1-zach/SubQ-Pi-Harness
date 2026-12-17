import assert from "node:assert/strict";
import { test } from "node:test";

import { CLEARED_PREFIX, pruneToolResults, truncateToolResults, type ContextMessage } from "../src/context-edit.ts";
import { LEGACY_MASK } from "../src/runtime/context-mask.ts";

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

test("a text block whose text is not a string counts as zero chars", () => {
  const messages: ContextMessage[] = [
    { role: "toolResult", toolName: "bash", content: [{ type: "text", text: 42 as unknown as string }], isError: false },
  ];
  const { pruned, savedChars } = pruneToolResults(messages, { keepRecent: 0, minChars: 0, minTotalChars: 0 });
  assert.equal(pruned, 0, "a malformed text block saves nothing, so nothing is cleared");
  assert.equal(savedChars, 0);
});

test("empty content is not treated as an already-cleared stub", () => {
  // A tool result may carry no blocks at all: alreadyCleared must not read
  // past the end of the array.
  const messages: ContextMessage[] = [
    { role: "toolResult", toolName: "bash", content: [], isError: false },
    big("bash"),
  ];
  const { pruned } = pruneToolResults(messages, { keepRecent: 1, minChars: 0, minTotalChars: 0 });
  assert.equal(pruned, 0, "an empty result has nothing to clear");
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

// ---------------------------------------------------------------------------
// the clearing frontier (`step`): hysteresis so the cached prompt prefix holds
// ---------------------------------------------------------------------------

/** Characters as pruneToolResults counts them (an image is 5,400). */
function charsCounted(content: unknown): number {
  if (typeof content === "string") return content.length;
  return (content as any[]).reduce((n: number, block: any) => n + (block.type === "image" ? 5_400 : String(block.text).length), 0);
}

const stubFor = (toolName: string, chars: number) => `${CLEARED_PREFIX} ${toolName} was cleared to save context (${chars} chars). Re-run the tool if you need it again.`;

/**
 * pruneToolResults as it was before `step` existed (a newest-first walk that
 * skipped the newest keepRecent results): step 1 must reproduce it exactly.
 */
function pruneBeforeStep(messages: readonly ContextMessage[], o: { keepRecent: number; minChars: number; minTotalChars: number }) {
  const edits = new Map<number, string>();
  let saved = 0;
  let seen = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== "toolResult") continue;
    seen += 1;
    const first = typeof m.content === "string" ? m.content : (m.content as any[])[0]?.text;
    if (seen <= o.keepRecent || m.isError || (typeof first === "string" && first.startsWith(CLEARED_PREFIX))) continue;
    const chars = charsCounted(m.content);
    if (chars < o.minChars) continue;
    const stub = stubFor(m.toolName ?? "a tool", chars);
    edits.set(i, stub);
    saved += chars - stub.length;
  }
  if (edits.size === 0 || saved < o.minTotalChars) return { messages, pruned: 0, savedChars: 0 };
  return {
    messages: messages.map((m, i) => (edits.has(i) ? { ...m, content: [{ type: "text", text: edits.get(i) }] } : m)),
    pruned: edits.size,
    savedChars: saved,
  };
}

const FILLER = "x".repeat(14_000);

/** A seeded transcript: text, string and image results, errors, and old stubs long enough to matter. */
function randomTranscript(rng: () => number, length: number): ContextMessage[] {
  const out: ContextMessage[] = [{ role: "user", content: [{ type: "text", text: "do the task" }] }];
  for (let i = 0; i < length; i++) {
    if (rng() < 0.3) {
      out.push({ role: "assistant", content: [{ type: "text", text: `step ${i}` }] });
      continue;
    }
    const size = Math.floor(rng() * FILLER.length);
    const kind = rng();
    const content =
      kind < 0.1 ? FILLER.slice(0, size)
        : kind < 0.15 ? [{ type: "image", data: "abc", mimeType: "image/png" }]
          : kind < 0.22 ? [{ type: "text", text: `${stubFor("read", 9_000)} ${FILLER.slice(0, size)}` }]
            : [{ type: "text", text: FILLER.slice(0, size) }];
    out.push({ role: "toolResult", toolName: rng() < 0.5 ? "bash" : "read", toolCallId: `c${i}`, isError: rng() < 0.1, content });
  }
  return out;
}

test("step 1, and no step at all, is exactly the old behaviour: everything beyond the newest keepRecent", () => {
  const rng = lcg(20261216);
  let prunedRounds = 0;
  for (let round = 0; round < 300; round++) {
    const messages = randomTranscript(rng, Math.floor(rng() * 50));
    // minChars >= 200 keeps every candidate longer than its stub, where the old code had no guard.
    const o = { keepRecent: Math.floor(rng() * 16), minChars: 200 + Math.floor(rng() * 12_000), minTotalChars: Math.floor(rng() * 60_000) };
    const expected = pruneBeforeStep(messages, o);
    assert.deepEqual(pruneToolResults(messages, { ...o, step: 1 }), expected, `round ${round}`);
    assert.deepEqual(pruneToolResults(messages, o), expected, `round ${round}: no step`);
    if (expected.pruned > 0) prunedRounds += 1;
  }
  assert.ok(prunedRounds > 60, `only ${prunedRounds} rounds cleared anything`);
});

test("pruneToolResults' own defaults are the legacy mask", () => {
  // The hook passes the parsed mask; anything else calling with no options
  // must get the same policy, not a second definition of "legacy".
  const rng = lcg(7);
  let prunedRounds = 0;
  for (let round = 0; round < 60; round++) {
    const messages = randomTranscript(rng, 10 + Math.floor(rng() * 40));
    const legacy = pruneToolResults(messages, LEGACY_MASK);
    assert.deepEqual(pruneToolResults(messages), legacy, `round ${round}`);
    if (legacy.pruned > 0) prunedRounds += 1;
  }
  assert.ok(prunedRounds > 10, `only ${prunedRounds} rounds cleared anything`);
});

test("with a step the cleared set moves only when the frontier crosses a step, and only grows", () => {
  // keep 10, step 20: with R results, the first floor((R - 10) / 20) * 20 of them may be cleared.
  const policy = { keepRecent: 10, minChars: 600, minTotalChars: 0, step: 20 };
  const rng = lcg(42);
  const transcript: ContextMessage[] = [{ role: "user", content: [{ type: "text", text: "go" }] }];
  const eligible = (m: ContextMessage) => !m.isError && !String((m.content as any[])[0].text).startsWith(CLEARED_PREFIX) && charsCounted(m.content) >= policy.minChars;
  let previous = new Set<string>();
  let previousOut: ContextMessage[] = [];
  let previousFrontier = 0;
  const bands = new Map<number, Set<string>>();
  for (let r = 1; r <= 95; r++) {
    const i = r - 1;
    transcript.push({ role: "assistant", content: [{ type: "text", text: `call ${r}` }] });
    const text = i % 11 === 4 ? `${stubFor("read", 9_000)} ${"y".repeat(800)}` : "x".repeat(i % 5 === 0 ? 300 : 700 + Math.floor(rng() * 5_000));
    transcript.push({ role: "toolResult", toolName: "read", toolCallId: `c${i}`, isError: i % 7 === 3, content: [{ type: "text", text }] });
    const out = pruneToolResults(transcript, policy);
    const cleared = new Set(out.messages.filter((m, k) => m !== transcript[k]).map((m) => m.toolCallId!));
    const frontier = Math.max(0, Math.floor((r - 10) / 20) * 20);
    const results = transcript.filter((m) => m.role === "toolResult");
    // Exactly the eligible results before the frontier: errors, small results and old stubs stay as they are.
    assert.deepEqual(cleared, new Set(results.slice(0, frontier).filter(eligible).map((m) => m.toolCallId!)), `R=${r}`);
    for (const id of previous) assert.ok(cleared.has(id), `R=${r}: ${id} was cleared before and is back`);
    if (frontier === previousFrontier) {
      assert.deepEqual(cleared, previous, `R=${r}: the cleared set changed inside a step`);
      // The cache property itself: the last request is a byte-identical prefix of this one.
      assert.deepEqual(out.messages.slice(0, previousOut.length), previousOut, `R=${r}: an earlier message was rewritten inside a step`);
    }
    if (!bands.has(frontier)) bands.set(frontier, cleared);
    previous = cleared;
    // A copy: with nothing cleared the result IS the transcript, which grows.
    previousOut = [...out.messages];
    previousFrontier = frontier;
  }
  assert.deepEqual([...bands.keys()], [0, 20, 40, 60, 80], "the frontier advances every 20 results once 10 are kept");
  assert.equal(bands.get(0)!.size, 0, "nothing is cleared before R reaches keepRecent + step");
  assert.ok([...bands.get(20)!].every((id) => Number(id.slice(1)) < 20), "the first step clears only the first 20 results");
  assert.ok(bands.get(40)!.size > bands.get(20)!.size, "each step clears more");
});

test("a step below 1 or not finite is step 1; a fractional step or keepRecent is floored", () => {
  const messages = Array.from({ length: 12 }, (_, i) => big("read", 5_000, { toolCallId: `c${i}` }));
  const base = { keepRecent: 2, minChars: 100, minTotalChars: 0 };
  const one = pruneToolResults(messages, { ...base, step: 1 });
  assert.equal(one.pruned, 10);
  for (const step of [0, -3, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) assert.deepEqual(pruneToolResults(messages, { ...base, step }), one, `step ${step}`);
  // 12 results, keep 2: step 4 clears floor(10 / 4) * 4 = 8, and 4.9 is 4.
  assert.equal(pruneToolResults(messages, { ...base, step: 4 }).pruned, 8);
  assert.equal(pruneToolResults(messages, { ...base, step: 4.9 }).pruned, 8);
  assert.equal(pruneToolResults(messages, { ...base, step: 11 }).pruned, 0, "fewer than keepRecent + step results: nothing yet");
  assert.deepEqual(pruneToolResults(messages, { ...base, keepRecent: 2.5 }), one, "keepRecent 2.5 keeps 2, as the newest-first walk did");
  assert.equal(pruneToolResults(messages, { ...base, keepRecent: Number.NaN }).pruned, 0, "a keepRecent that is not a number clears nothing, not everything");
});

test("a result no longer than its stub is never replaced by it, so editing never grows the context", () => {
  // A bash stub for a 112-char result is itself 112 chars: the boundary.
  assert.equal(stubFor("bash", 112).length, 112);
  const messages = [big("bash", 5), big("bash", 112), big("bash", 113), big("read", 10_000), big("read", 10)];
  const out = pruneToolResults(messages, { keepRecent: 1, minChars: 0, minTotalChars: 0 });
  assert.equal(out.pruned, 2, "only the 113- and 10,000-char results shrink");
  assert.equal(out.messages[0], messages[0]);
  assert.equal(out.messages[1], messages[1]);
  assert.equal(out.savedChars, 1 + (10_000 - stubFor("read", 10_000).length));

  const rng = lcg(99);
  for (let round = 0; round < 100; round++) {
    const transcript = randomTranscript(rng, Math.floor(rng() * 40));
    const pruned = pruneToolResults(transcript, { keepRecent: Math.floor(rng() * 4), minChars: Math.floor(rng() * 300), minTotalChars: 0, step: 1 + Math.floor(rng() * 6) });
    const before = transcript.reduce((n, m) => n + charsCounted(m.content), 0);
    const after = pruned.messages.reduce((n, m) => n + charsCounted(m.content), 0);
    assert.equal(before - after, pruned.savedChars, `round ${round}: savedChars does not match`);
    assert.ok(pruned.savedChars >= 0 && pruned.messages.every((m, i) => m === transcript[i] || charsCounted(m.content) < charsCounted(transcript[i]!.content)), `round ${round}: a rewrite did not shrink`);
  }
});

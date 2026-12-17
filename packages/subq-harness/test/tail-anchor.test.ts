import assert from "node:assert/strict";
import { test } from "node:test";

import { anchorTail, RECITE_MARKER, TAIL_ANCHOR_MARKER } from "../src/runtime/tail-anchor.ts";

const reminder = "Reminder: answer the latest request.";

test("the anchor goes on the last user message, not the system prompt or an assistant turn", () => {
  const messages = [
    { role: "system", content: "sys" },
    { role: "user", content: "first" },
    { role: "assistant", content: "reply" },
    { role: "user", content: "second" },
  ];
  const out = anchorTail(messages, reminder);
  assert.equal(out[0]?.content, "sys");
  assert.equal(out[1]?.content, "first");
  assert.equal(out[2]?.content, "reply");
  assert.match(String(out[3]?.content), new RegExp(`${TAIL_ANCHOR_MARKER}\\nReminder`));
});

test("array content gets the anchor appended to its last text part", () => {
  const messages = [{ role: "user", content: [{ type: "text", text: "hello" }, { type: "image", data: "x" }] }];
  const out = anchorTail(messages, reminder);
  const parts = (out[0]?.content ?? []) as any[];
  assert.match(String(parts[0]?.text), /^hello/);
  assert.match(String(parts[0]?.text), /Reminder/);
  assert.equal(parts[1]?.type, "image");
});

test("applying the anchor twice is the same as once", () => {
  const messages = [{ role: "user", content: "hello" }];
  const once = anchorTail(messages, reminder);
  const twice = anchorTail(once, reminder);
  assert.deepEqual(twice, once);
  assert.equal(String(twice[0]?.content).split(TAIL_ANCHOR_MARKER).length, 2);
});

test("re-anchoring array content keeps the original text", () => {
  const messages = [{ role: "user", content: [{ type: "text", text: "hello world" }] }];
  const twice = anchorTail(anchorTail(messages, "GOAL"), "GOAL");
  const parts = (twice[0]?.content ?? []) as any[];
  const text = String(parts[0]?.text);
  assert.match(text, /^hello world/);
  assert.equal(text.split(TAIL_ANCHOR_MARKER).length, 2);
});

test("the block is bounded", () => {
  const out = anchorTail([{ role: "user", content: "hi" }], "x".repeat(5_000), { maxChars: 100 });
  const text = String(out[0]?.content);
  assert.ok(text.length < 200);
  assert.match(text, /…$/);
});

test("no user message, or an empty block, leaves the conversation alone", () => {
  const messages = [{ role: "system", content: "sys" }];
  assert.equal(anchorTail(messages, reminder), messages);
  const user = [{ role: "user", content: "hi" }];
  assert.equal(anchorTail(user, "  "), user);
});

test("the tail anchor and the recite anchor are independent", () => {
  const messages = [{ role: "user", content: "hello" }];
  const both = anchorTail(anchorTail(messages, "tail note"), "recite note", { marker: RECITE_MARKER });
  const text = String(both[0]?.content);
  assert.match(text, /tail note/);
  assert.match(text, /recite note/);
  const twice = anchorTail(both, "recite note", { marker: RECITE_MARKER });
  assert.equal(String(twice[0]?.content).split(RECITE_MARKER).length, 2);
  assert.match(String(twice[0]?.content), /tail note/);
});

test("the input is never mutated", () => {
  const messages = [{ role: "user", content: "hello" }];
  anchorTail(messages, reminder);
  assert.equal(messages[0]?.content, "hello");
});

test("an empty block with remove strips the old reminder", () => {
  const messages = [{ role: "user", content: "hello" }];
  const withNote = anchorTail(messages, "VERIFICATION: a.ts changed", { marker: RECITE_MARKER });
  assert.match(String(withNote[0]?.content), /VERIFICATION/);
  const removed = anchorTail(withNote, "", { marker: RECITE_MARKER, remove: true });
  assert.equal(String(removed[0]?.content), "hello");
  assert.equal(anchorTail(messages, "", { marker: RECITE_MARKER }), messages, "without remove an empty block is a no-op");
});

test("append mode leaves the prefix untouched and replaces its own message", () => {
  const messages = [
    { role: "system", content: "s" },
    { role: "user", content: "task" },
    { role: "toolResult", content: "tool output" },
  ];
  const once = anchorTail(messages, "note one", { marker: RECITE_MARKER, append: true });
  assert.equal(once.length, messages.length + 1);
  assert.deepEqual(once.slice(0, messages.length), messages, "the cached prefix is byte-identical");
  assert.match(String(once.at(-1)?.content), /note one/);
  const twice = anchorTail(once, "note two", { marker: RECITE_MARKER, append: true });
  assert.equal(twice.length, messages.length + 1, "the old anchor is replaced, not stacked");
  assert.match(String(twice.at(-1)?.content), /note two/);
  assert.doesNotMatch(String(twice.at(-1)?.content), /note one/);
  assert.deepEqual(anchorTail(twice, "", { marker: RECITE_MARKER, append: true, remove: true }), messages);
});

test("a block exactly at maxChars is not truncated", () => {
  const block = "x".repeat(100);
  const out = anchorTail([{ role: "user", content: "hi" }], block, { maxChars: 100 });
  assert.match(String(out[0]?.content), /x{100}$/);
  assert.doesNotMatch(String(out[0]?.content), /…/);
});

test("append mode tolerates a message without content and finds a marker in array parts", () => {
  const messages = [
    { role: "toolResult" },
    { role: "user", content: [{ type: "text", text: "keep me" }] },
    { role: "user", content: [{ type: "text", text: `\n\n${RECITE_MARKER}\nold note` }] },
  ];
  const out = anchorTail(messages, "new note", { marker: RECITE_MARKER, append: true });
  assert.equal(out.length, 3, "the old array-content anchor is replaced, not stacked");
  assert.match(String(out.at(-1)?.content), /new note/);
  assert.ok(out.some((m) => Array.isArray(m.content) && m.content.some((part: any) => part?.text === "keep me")), "a plain text part is not a marker");
});

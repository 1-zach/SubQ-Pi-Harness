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

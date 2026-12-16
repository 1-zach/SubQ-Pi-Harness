import assert from "node:assert/strict";
import { test } from "node:test";

import { ExecutionLedger, LEDGER_MARKER, supersedeMessages } from "../src/runtime/execution-ledger.ts";

test("the ledger keeps the last state per file with a content hash", () => {
  const ledger = new ExecutionLedger();
  ledger.file("read", "src/a.ts");
  ledger.file("write", "src/a.ts", "version one");
  const changed = ledger.files().find((f) => f.path === "src/a.ts");
  assert.equal(changed?.lastKind, "write");
  assert.equal(changed?.writes, 1);
  assert.equal(changed?.reads, 1);
  assert.match(String(changed?.hash), /^[0-9a-f]{12}$/);
  const first = changed?.hash;
  ledger.file("write", "src/a.ts", "version two");
  assert.notEqual(ledger.files().find((f) => f.path === "src/a.ts")?.hash, first, "a new content is a new hash");
});

test("the section separates changed from read-only files and lists failed commands", () => {
  const ledger = new ExecutionLedger();
  for (let i = 0; i < 14; i++) ledger.file("read", `read-${i}.ts`);
  ledger.file("write", "changed.ts", "x");
  ledger.bash("node --test", false);
  ledger.bash("bad command", true);
  const section = ledger.section();
  assert.match(section, /Changed \(latest hash\):/);
  assert.match(section, /changed\.ts/);
  assert.match(section, /Read only \(14\)/);
  assert.match(section, /FAILED: bad command/);
  assert.match(section, /ok: node --test/);
});

test("the ledger is bounded, and the section is capped", () => {
  const ledger = new ExecutionLedger(5);
  for (let i = 0; i < 20; i++) ledger.bash(`cmd ${i}`, i % 2 === 0);
  assert.equal(ledger.snapshot().length, 5);
  assert.match(String(ledger.snapshot().at(-1)?.command), /cmd 19/);
  const long = new ExecutionLedger();
  for (let i = 0; i < 40; i++) long.bash(`a very long command number ${i} ${"x".repeat(50)}`);
  assert.ok(long.section({ maxChars: 300 }).length <= 300);
  assert.equal(new ExecutionLedger().section(), "");
  assert.match(LEDGER_MARKER, /subq-ledger/);
});

test("a read superseded by a later edit is identified and stubbed", () => {
  const ledger = new ExecutionLedger();
  ledger.file("read", "a.ts", undefined, "call-1");
  ledger.file("read", "b.ts", undefined, "call-2");
  ledger.file("write", "a.ts", "new", "call-3");
  const stale = ledger.supersededCallIds();
  assert.deepEqual([...stale], ["call-1"]);
  const messages = [
    { role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "old" }] },
    { role: "toolResult", toolCallId: "call-2", content: [{ type: "text", text: "b" }] },
    { role: "user", content: "hi" },
  ];
  const { messages: out, superseded } = supersedeMessages(messages, stale);
  assert.equal(superseded, 1);
  assert.match(String((out[0]!.content as any[])[0].text), /stale/);
  assert.deepEqual(out[1], messages[1]);
  assert.deepEqual(out[2], messages[2]);
  assert.deepEqual(supersedeMessages(messages, new Set()).messages, messages);
});

test("an edit after the last command needs verification, and a command clears it", () => {
  const ledger = new ExecutionLedger();
  ledger.file("write", "a.ts", "one", "c1");
  assert.deepEqual(ledger.needsVerification(), ["a.ts"]);
  ledger.bash("node --test", false);
  assert.deepEqual(ledger.needsVerification(), []);
  ledger.file("edit", "b.ts", "x", "c2");
  ledger.file("write", "a.ts", "two", "c3");
  assert.deepEqual(ledger.needsVerification(), ["a.ts", "b.ts"]);
});

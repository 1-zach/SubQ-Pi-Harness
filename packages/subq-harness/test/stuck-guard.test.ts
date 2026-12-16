import assert from "node:assert/strict";
import { test } from "node:test";

import { canonicalValue, StuckGuard } from "../src/runtime/stuck-guard.ts";

const read = (path: string, result: string) => ({ tool: "read", args: { path }, result });

test("canonicalValue ignores object key order", () => {
  assert.equal(canonicalValue({ b: 2, a: 1 }), canonicalValue({ a: 1, b: 2 }));
  assert.notEqual(canonicalValue({ a: 1 }), canonicalValue({ a: 2 }));
});

test("an identical call with an identical result fires at the threshold", () => {
  const g = new StuckGuard({ repeatThreshold: 3 });
  assert.equal(g.record(read("a.ts", "same")).stuck, false);
  assert.equal(g.record(read("a.ts", "same")).stuck, false);
  const v = g.record(read("a.ts", "same"));
  assert.equal(v.stuck, true);
  assert.equal(v.kind, "repeat");
});

test("a changed result is progress and breaks the repeat", () => {
  const g = new StuckGuard({ repeatThreshold: 3 });
  g.record(read("a.ts", "pending"));
  g.record(read("a.ts", "pending"));
  const v = g.record(read("a.ts", "done"));
  assert.equal(v.stuck, false);
});

test("a ping-pong cycle is detected even when every step looks new", () => {
  const g = new StuckGuard({ maxCycleLength: 4, cycleRepeats: 2 });
  const seq = [read("a", "1"), read("b", "2"), read("a", "1"), read("b", "2")];
  let v = { stuck: false } as ReturnType<StuckGuard["record"]>;
  for (const call of seq) v = g.record(call);
  assert.equal(v.stuck, true);
  assert.equal(v.kind, "cycle");
});

test("a long read-only stretch fires a stall, and a write clears it", () => {
  const g = new StuckGuard({ stallCalls: 6 });
  for (let i = 0; i < 5; i++) assert.equal(g.record(read(`f${i}`, `${i}`)).stuck, false);
  const v = g.record(read("f5", "5"));
  assert.equal(v.stuck, true);
  assert.equal(v.kind, "stall");

  g.record({ tool: "write", args: { path: "x.ts" }, result: "ok" });
  assert.equal(g.check().stuck, false, "a mutation is progress");
});

test("the window is bounded and reset clears it", () => {
  const g = new StuckGuard({ window: 50, stallCalls: 1000 });
  for (let i = 0; i < 500; i++) g.record(read(`f${i}`, `${i}`));
  assert.equal(g.size, 50);
  g.reset();
  assert.equal(g.size, 0);
});

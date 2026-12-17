import assert from "node:assert/strict";
import { test } from "node:test";

import { parseTodo, PlanMonitor } from "../src/runtime/plan-monitor.ts";

const todo = (open: string[], done = 0) => [...open.map((x) => `- [ ] ${x}`), ...Array.from({ length: done }, (_, i) => `- [x] done ${i}`), "prose is ignored"].join("\n");

test("a todo is parsed into open and done items, prose ignored", () => {
  assert.deepEqual(parseTodo("- [ ] a\n* [x] b\n- [X] c\nnot an item"), { open: ["a"], done: ["b", "c"] });
  // The Windows leg: CRLF files (and a lone trailing CR) parse to the same todo.
  assert.deepEqual(parseTodo("- [ ] a\r\n* [x] b\r\n- [X] c\r\nnot an item\r\n"), { open: ["a"], done: ["b", "c"] });
  assert.deepEqual(parseTodo("- [ ] a\r"), { open: ["a"], done: [] });
  assert.deepEqual(parseTodo(""), { open: [], done: [] });
});

test("a todo that stops moving raises one reminder at the threshold", () => {
  const monitor = new PlanMonitor({ threshold: 3 });
  assert.equal(monitor.observe(todo(["write the parser"])).reminder, undefined, "first sight is not a stall");
  assert.equal(monitor.observe(todo(["write the parser"])).stalledTurns, 1);
  assert.equal(monitor.observe(todo(["write the parser"])).stalledTurns, 2);
  const stalled = monitor.observe(todo(["write the parser"]));
  assert.equal(stalled.stalledTurns, 3);
  assert.match(String(stalled.reminder), /has not changed for 3 turns/);
  assert.match(String(stalled.reminder), /Next: write the parser/);
});

test("ticking an item or changing the list resets the stall; an empty list never reminds", () => {
  const monitor = new PlanMonitor({ threshold: 2 });
  monitor.observe(todo(["a", "b"]));
  monitor.observe(todo(["a", "b"]));
  assert.equal(monitor.observe(todo(["b"], 1)).stalledTurns, 0, "one item done resets");
  monitor.observe(todo(["b"], 1));
  assert.equal(monitor.observe(todo([], 2)).reminder, undefined, "nothing open, nothing to say");
});

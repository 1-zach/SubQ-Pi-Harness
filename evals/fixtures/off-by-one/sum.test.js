import assert from "node:assert/strict";
import { test } from "node:test";
import { sumTo } from "./sum.js";

test("sumTo", () => {
  assert.equal(sumTo(1), 1);
  assert.equal(sumTo(4), 10);
  assert.equal(sumTo(100), 5050);
});

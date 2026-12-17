import assert from "node:assert/strict";
import { test } from "node:test";

import { recordUsage, snapTokensFromCost, snapUsageRecord } from "../src/runtime/usage.ts";

test("a usage record never throws, even when the host is gone", () => {
  assert.doesNotThrow(() => recordUsage({} as any, snapUsageRecord(10, 0.001, "x")));
  assert.doesNotThrow(() =>
    recordUsage({ appendUsage: () => { throw new Error("gone"); } } as any, snapUsageRecord(10, 0.001, "x")),
  );
  let seen: any;
  recordUsage({ appendUsage: (r: any) => (seen = r) } as any, snapUsageRecord(10, 0.002, "note"));
  assert.equal(seen.note, "note");
});

test("snap usage is priced and never negative", () => {
  assert.equal(snapTokensFromCost(0), 0);
  const record = snapUsageRecord(-5, 1, "x");
  assert.equal(record.usage.input, 0);
  assert.equal(record.usage.cost.total, 1);
  assert.equal(record.model.length > 0, true);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { HarnessLedger, costFromUsage } from "../src/ledger.ts";

test("costFromUsage reads valid costs only", () => {
  assert.equal(costFromUsage({ cost: { total: 0.25 } }), 0.25);
  assert.equal(costFromUsage({ cost: { total: "0.25" } }), 0);
  assert.equal(costFromUsage({ cost: { total: -1 } }), 0);
  assert.equal(costFromUsage(undefined), 0);
});

test("ledger accumulates parent, nested, and Snap spend", () => {
  const ledger = new HarnessLedger();
  ledger.turns = 2;
  ledger.addParentUsage({ cost: { total: 0.1 } });
  ledger.addNestedUsage({ cost: { total: 0.2 } });
  ledger.addSnapCost(0.0004);
  assert.ok(Math.abs(ledger.total() - 0.3004) < 1e-12);
  assert.deepEqual(ledger.snapshot(), {
    turns: 2,
    llmCostUsd: 0.1,
    nestedCostUsd: 0.2,
    snapCostUsd: 0.0004,
  });
});

test("ledger restores the most recent snapshot from session entries", () => {
  const ledger = new HarnessLedger();
  const entries = [
    { type: "custom", customType: "subq-harness-ledger", data: { turns: 1, llmCostUsd: 0.1 } },
    { type: "message", data: {} },
    {
      type: "custom",
      customType: "subq-harness-ledger",
      data: { turns: 7, llmCostUsd: 0.5, nestedCostUsd: 0.25, snapCostUsd: 0.001 },
    },
  ];
  assert.equal(ledger.restoreFromEntries(entries), true);
  assert.equal(ledger.turns, 7);
  assert.equal(ledger.llmCostUsd, 0.5);
  assert.equal(ledger.nestedCostUsd, 0.25);
  assert.equal(ledger.snapCostUsd, 0.001);
});

test("ledger ignores unrelated entries", () => {
  const ledger = new HarnessLedger();
  assert.equal(ledger.restoreFromEntries([{ type: "custom", customType: "other", data: {} }]), false);
  assert.equal(ledger.turns, 0);
});

test("a restored counter must be a real non-negative number", () => {
  const ledger = new HarnessLedger();
  const entries = [
    { type: "custom", customType: "subq-harness-ledger", data: { turns: Number.NaN, llmCostUsd: -1, nestedCostUsd: "0.5", snapCostUsd: Number.POSITIVE_INFINITY } },
  ];
  assert.equal(ledger.restoreFromEntries(entries), true);
  // NaN would make every "spent >= cap" check false, i.e. no budget at all.
  assert.deepEqual(ledger.snapshot(), { turns: 0, llmCostUsd: 0, nestedCostUsd: 0, snapCostUsd: 0 });
});

// node --test packages/subq-harness/test/telemetry.test.ts
// Inline golden values for the HUD: it is plain text, rebuilt on transitions,
// and every state below is one the owner sees in the terminal. Approval-style:
// the expected lines are written out, reviewed, and diffed against the code.
import assert from "node:assert/strict";
import { test } from "node:test";
import { processState, resetProcessStateForTests } from "../src/runtime/process-state.ts";
import { hudLines, type Telemetry } from "../src/ui/telemetry.ts";

const skip = process.platform === "win32";
const NOW = Date.parse("2026-12-17T12:00:00Z");
const OPTS = { budgetLabel: "$50.00", turnsLabel: "∞", contextWindow: 4_000_000 };
const telemetry = (decisions: any[] = [], guards: any[] = []): Telemetry => ({ decisions, guards, dispose: () => {} });

/** A fresh process state with a frozen clock, so cooldown labels are exact. */
function state(t: any, setup: (ps: any) => void = () => {}) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  resetProcessStateForTests();
  t.after(() => resetProcessStateForTests());
  const ps = processState() as any;
  setup(ps);
  return ps;
}

test("the HUD before any request", { skip }, (t) => {
  state(t);
  assert.deepEqual(hudLines(telemetry(), OPTS), [
    "AUTO · model -",
    "context - · routing - · cooldowns 0 · fails 0",
    "spend $0.000 of $50.00 · turns 0/∞ · guard blocks 0",
  ]);
});

test("the HUD after a request, with a cooldown, failures and a block", { skip }, (t) => {
  state(t, (ps) => {
    ps.health = { "subq/subq-savant-1.4": { until: NOW + 45_000, kind: "429" } };
    ps.pendingFailures = ["subq/x", "subq/y"];
    ps.tier3 = "kimi";
    ps.lastPromptTokens = 200_000;
    ps.ledger.addNestedUsage({ cost: { total: 1.234 } });
  });
  const decisions = [{ pick: "savant", source: "single", chain: [{ key: "subq/subq-savant-1.4", p: 0.55 }], contextTokens: 16_000 }];
  const guards = [{ tool: "bash", reason: "risky", blocked: true }];
  assert.deepEqual(hudLines(telemetry(decisions, guards), OPTS), [
    "AUTO · model savant · tier3 kimi",
    // The provider's billed size wins over the router's estimate (16K).
    "context 200K (5.0%) · routing single p=0.55 · cooldowns 1 (subq-savant-1.4 45s) · fails 2",
    "spend $1.234 of $50.00 · turns 0/∞ · guard blocks 1",
  ]);
});

test("the HUD shows an in-force session mode with its end date and a preset", { skip }, (t) => {
  state(t, (ps) => {
    ps.sessionMode = { name: "pin", pin: "subq/subq-savant-1.4", until: "2026-12-31" };
    ps.sessionPreset = "plan_readonly";
    ps.lock = true;
  });
  assert.equal(hudLines(telemetry(), OPTS)[0], "PIN→12/31 +plan_readonly · LOCKED · model -");
});

test("the HUD ignores an expired session mode, like the router does", { skip }, (t) => {
  state(t, (ps) => {
    ps.sessionMode = { name: "pin", pin: "subq/subq-savant-1.4", until: "2020-01-01" };
  });
  assert.equal(hudLines(telemetry(), OPTS)[0], "AUTO · model -");
});

test("the HUD warns to compact from 80% of the window", { skip }, (t) => {
  state(t, (ps) => {
    ps.lastPromptTokens = 3_300_000;
  });
  assert.match(hudLines(telemetry(), OPTS)[1] ?? "", /^context 3\.30M \(82\.5% - compact soon\)/);
});

test("the HUD rounds before choosing a token unit", { skip }, (t) => {
  state(t, (ps) => {
    ps.lastPromptTokens = 999_500;
  });
  assert.match(hudLines(telemetry(), OPTS)[1] ?? "", /^context 1\.00M/, "999.5K is 1.00M, not 1000K");
  (processState() as any).lastPromptTokens = 999_400;
  assert.match(hudLines(telemetry(), OPTS)[1] ?? "", /^context 999K/);
});

test("the HUD warns to compact at exactly 80%", { skip }, (t) => {
  state(t, (ps) => {
    ps.lastPromptTokens = 3_200_000;
  });
  assert.match(hudLines(telemetry(), OPTS)[1] ?? "", /^context 3\.20M \(80\.0% - compact soon\)/);
});

test("the HUD shows no context size for a zero prompt", { skip }, (t) => {
  state(t, (ps) => {
    ps.lastPromptTokens = 0;
  });
  assert.match(hudLines(telemetry(), OPTS)[1] ?? "", /^context - · routing/);
});

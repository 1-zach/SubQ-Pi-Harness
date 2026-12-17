// The route-hint parser and the child-hint registry: exact tier comparison,
// array content blocks, and the registry lookup's newest-first scan.
import assert from "node:assert/strict";
import { test } from "node:test";

import { childHintFor, hintKey, parseRouteHint, tierAtLeast } from "../src/router/hints.ts";

test("tierAtLeast is inclusive and defaults an unknown tier to mid", () => {
  assert.equal(tierAtLeast("mid", "mid"), true, "the same tier satisfies the minimum");
  assert.equal(tierAtLeast("frontier", "frontier"), true);
  assert.equal(tierAtLeast(undefined, "mid"), true, "an unset tier counts as mid");
  assert.equal(tierAtLeast(undefined, "frontier"), false);
  assert.equal(tierAtLeast("cheap", "mid"), false);
});

test("no messages means no system text", () => {
  assert.deepEqual(parseRouteHint([]), {});
  assert.deepEqual(parseRouteHint([{ role: "user", content: '<subq-route tier="cheap"/>' }]), {});
});

test("system text joins text blocks and ignores non-text blocks", () => {
  const hint = parseRouteHint([
    {
      role: "system",
      content: [
        { type: "text", text: '<active_agent name="reviewer"/>' },
        { type: "image", data: "AAAA" },
        { type: "text", text: '<subq-route tier="frontier"/>' },
      ],
    },
  ]);
  assert.equal(hint.agent, "reviewer");
  assert.equal(hint.tier, "frontier");
});

test("child hints match the first user message too", () => {
  const registry = new Map([[hintKey("the only task"), { tier: "cheap" as const }]]);
  assert.deepEqual(childHintFor([{ role: "user", content: "the only task" }], registry), { tier: "cheap" });
});

test("child hint keys read text blocks of array content", () => {
  const registry = new Map([[hintKey("the only task"), { tier: "cheap" as const }]]);
  const messages = [{ role: "user", content: [{ type: "text", text: "the only task" }] }];
  assert.deepEqual(childHintFor(messages, registry), { tier: "cheap" });
});

test("child hints never match non-user messages", () => {
  const registry = new Map([[hintKey("parent prompt"), { tier: "frontier" as const }]]);
  assert.equal(childHintFor([{ role: "assistant", content: "parent prompt" }], registry), undefined);
  assert.equal(childHintFor([{ role: "system", content: "parent prompt" }], registry), undefined);
});

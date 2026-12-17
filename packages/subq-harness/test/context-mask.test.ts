import assert from "node:assert/strict";
import { test } from "node:test";

import { LEGACY_MASK, parseContextMask, resolveContextMask, V2_MASK } from "../src/runtime/context-mask.ts";

test("the presets: unset or legacy is today's policy, v2 the batched one, off nothing", () => {
  assert.deepEqual(LEGACY_MASK, { keepRecent: 10, minChars: 4_000, minTotalChars: 20_000, step: 1 });
  assert.deepEqual(V2_MASK, { keepRecent: 10, minChars: 600, minTotalChars: 0, step: 20 });
  for (const value of [undefined, null, "", "  ", "legacy", " LEGACY "]) {
    assert.deepEqual(parseContextMask(value), { name: "legacy", policy: LEGACY_MASK }, String(value));
  }
  for (const value of ["v2", " V2 "]) assert.deepEqual(parseContextMask(value), { name: "v2", policy: V2_MASK }, value);
  for (const value of ["off", "OFF", "0", "false", "none", 0, false]) {
    assert.deepEqual(parseContextMask(value), { name: "off", policy: undefined }, String(value));
  }
  assert.ok(Object.isFrozen(LEGACY_MASK) && Object.isFrozen(V2_MASK), "a caller cannot change a preset for everyone");
});

test("key=value pairs: any subset over the legacy values, short or full names, clamped", () => {
  assert.deepEqual(parseContextMask("keep=10,min=600,step=20,total=0"), { name: "custom", policy: { ...V2_MASK } });
  assert.deepEqual(parseContextMask("keep=10;min=600;step=20;total=0"), { name: "custom", policy: { ...V2_MASK } }, "';' too: pi-eval --variant splits on commas");
  assert.deepEqual(parseContextMask("step=20"), { name: "custom", policy: { ...LEGACY_MASK, step: 20 } });
  assert.deepEqual(parseContextMask(" keepRecent = 3, MINCHARS=100 ,minTotalChars=5, Step=+4,"), {
    name: "custom",
    policy: { keepRecent: 3, minChars: 100, minTotalChars: 5, step: 4 },
  });
  assert.deepEqual(parseContextMask("keep=5000,min=-1,total=99999999,step=0").policy, { keepRecent: 1_000, minChars: 0, minTotalChars: 10_000_000, step: 1 });
  assert.deepEqual(parseContextMask("keep=-4,min=2000000,step=99999").policy, { keepRecent: 0, minChars: 1_000_000, minTotalChars: 20_000, step: 1_000 });
});

test("invalid fields keep their legacy value and are named in the problem", () => {
  const mask = parseContextMask("keep=abc,step=2.5,foo=1,bare,,min=1e3,constructor=5,=7,total=8");
  assert.equal(mask.name, "custom");
  assert.deepEqual(mask.policy, { ...LEGACY_MASK, minTotalChars: 8 }, "only total=8 was valid");
  for (const part of ['"keep=abc" is not an integer', '"step=2.5" is not an integer', '"foo" is not a field', '"bare" is not key=value', '"min=1e3" is not an integer', '"constructor" is not a field', '"" is not a field']) {
    assert.ok(mask.problem?.includes(part), `${part} missing from: ${mask.problem}`);
  }
  assert.match(mask.problem!, /the legacy value stands/);

  const unknown = parseContextMask("v3");
  assert.deepEqual(unknown.policy, LEGACY_MASK, "an unknown preset is legacy, not off and not v2");
  assert.match(unknown.problem!, /"v3" is not legacy, v2, off or key=value pairs; using legacy/);
  assert.match(parseContextMask(true).problem!, /"true" is not legacy/);
  assert.match(parseContextMask(42).problem!, /"42" is not legacy/);
  for (const odd of [["v2"], Symbol("v2"), () => "v2", 10n]) {
    const parsed = parseContextMask(odd);
    assert.deepEqual(parsed.policy, LEGACY_MASK);
    assert.match(parsed.problem!, /expected a preset name, key=value pairs or an object/);
  }
});

test("an object setting: validated integers, clamped, the rest legacy", () => {
  assert.deepEqual(parseContextMask({ keepRecent: 3, minChars: 100, minTotalChars: 0, step: 5 }), { name: "custom", policy: { keepRecent: 3, minChars: 100, minTotalChars: 0, step: 5 } });
  assert.deepEqual(parseContextMask({}), { name: "custom", policy: { ...LEGACY_MASK } }, "an empty object is the legacy values");
  assert.deepEqual(parseContextMask({ keepRecent: "7", step: 1e9, minTotalChars: -1 }).policy, { ...LEGACY_MASK, keepRecent: 7, step: 1_000, minTotalChars: 0 });
  const bad = parseContextMask({ keepRecent: 2.5, minChars: null, step: Number.NaN, bogus: 1 });
  assert.deepEqual(bad.policy, LEGACY_MASK);
  for (const part of ['"keepRecent=2.5" is not an integer', '"minChars=null" is not an integer', '"step=NaN" is not an integer', '"bogus" is not a field']) {
    assert.ok(bad.problem?.includes(part), `${part} missing from: ${bad.problem}`);
  }
  // A custom policy is its own object: changing it cannot reach the preset.
  const own = parseContextMask({ step: 3 });
  (own.policy as { step: number }).step = 9;
  assert.equal(LEGACY_MASK.step, 1);
});

test("PI_SUBQ_CONTEXT_MASK wins over the setting; an empty one is unset; a problem names its source", () => {
  assert.deepEqual(resolveContextMask("v2", "off"), { name: "v2", policy: V2_MASK });
  assert.deepEqual(resolveContextMask("off", { step: 5 }), { name: "off", policy: undefined });
  assert.deepEqual(resolveContextMask(undefined, "v2"), { name: "v2", policy: V2_MASK });
  assert.deepEqual(resolveContextMask("  ", "v2"), { name: "v2", policy: V2_MASK }, "a blank env value does not override");
  assert.deepEqual(resolveContextMask(undefined, undefined), { name: "legacy", policy: LEGACY_MASK }, "legacy until an A/B approves v2");
  assert.match(resolveContextMask("v3", "v2").problem!, /^PI_SUBQ_CONTEXT_MASK: "v3" is not legacy/);
  assert.match(resolveContextMask("", { minChars: "lots" }).problem!, /^subqHarness\.contextMask: "minChars=lots" is not an integer/);
});

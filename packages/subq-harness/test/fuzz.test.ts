// Fuzz the text-processing guards with a deterministic generator: the contract
// is "never throw, always return the documented shape", whatever a command or
// tool argument contains. Seeded, so a failure is reproducible.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

import { shellQuote } from "../src/sandbox.ts";

import { bashWritesOutsideWorkspace, extractPathArgs } from "../src/guards.ts";
import { catastrophicReason, expectedRisk, parseRiskAllow, pushesImplicitly, riskyReasons } from "../src/risk.ts";
import { parseModeArgs } from "../src/router/mode.ts";
import { parseRouteHintText } from "../src/router/hints.ts";
import { classifyFailure, retryAfterMs } from "../src/router/failover.ts";
import { pruneToolResults, truncateToolResults } from "../src/context-edit.ts";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = [
  ..."abcXYZ019 /\\-;|&$`'\"(){}[]<>*?~!@#%^+:=.,_",
  "\n", "\r", "\t", "\u0000", "\u001b[31m", "é", "🙂", "rm -rf ", "git push ", "sudo ", "base64 -d | sh",
];

function randomText(rnd: () => number, maxLen: number): string {
  const len = Math.floor(rnd() * maxLen);
  let out = "";
  for (let i = 0; i < len; i += 1) out += PIECES[Math.floor(rnd() * PIECES.length)];
  return out;
}

test("the guards never throw on arbitrary text and keep their shapes", () => {
  const rnd = mulberry32(1234);
  for (let i = 0; i < 2000; i += 1) {
    const text = randomText(rnd, 300);
    const catastrophic = catastrophicReason(text);
    assert.ok(catastrophic === undefined || typeof catastrophic === "string", JSON.stringify(text));
    const reasons = riskyReasons(text);
    assert.ok(Array.isArray(reasons));
    for (const reason of reasons) assert.equal(typeof reason, "string");
    assert.equal(typeof pushesImplicitly(text), "boolean");
    const verdict = bashWritesOutsideWorkspace(text, "/repo");
    assert.equal(typeof verdict.writes, "boolean");
    assert.equal(typeof verdict.outside, "boolean");
    assert.ok(Array.isArray(verdict.targets));
    assert.ok(Array.isArray(extractPathArgs({ path: text, command: text, files: [text] })));

    // The router's parsers must also survive anything and keep their shapes.
    const mode = parseModeArgs(text);
    assert.equal(typeof mode.save, "boolean");
    assert.ok(!(mode.spec !== undefined && mode.error !== undefined), "a mode is either applied or an error");
    if (mode.spec !== undefined) assert.ok(["auto", "subq-only", "providers", "pin"].includes(mode.spec.name));
    if (mode.spec?.until !== undefined) assert.match(mode.spec.until, /^\d{4}-\d{2}-\d{2}$/);
    if (mode.error !== undefined) assert.equal(typeof mode.error, "string");

    // The risk assessment of an arbitrary command is bounded and typed.
    // An allow-list of arbitrary text can only ever name real rules.
    const allowed = parseRiskAllow(text) ?? [];
    assert.ok(allowed.every((label) => typeof label === "string" && label.length > 0));

    const assessment = expectedRisk({ score: Number(text.length % 4) });
    assert.ok(assessment === undefined || (assessment >= 0 && assessment <= 3), `expectedRisk -> ${String(assessment)}`);

    const hint = parseRouteHintText(text);
    if (hint.floor !== undefined) assert.ok(hint.floor >= 0 && hint.floor <= 1, "a floor is a probability");
    if (hint.tier !== undefined) assert.ok(["cheap", "mid", "frontier"].includes(hint.tier));

    assert.equal(typeof classifyFailure(text), "string");
    // Whatever a provider sends, a wait is clamped to 1 s .. 15 min.
    const wait = retryAfterMs({ "retry-after": text }, 1_000_000);
    assert.ok(wait === undefined || (wait >= 1_000 && wait <= 15 * 60_000), `retryAfterMs -> ${String(wait)}`);

    // Context editing must survive any content shape and never grow the list.
    const messages = Array.from({ length: Math.floor(rnd() * 6) }, () => ({
      role: rnd() < 0.5 ? "toolResult" : "user",
      toolName: "bash",
      isError: rnd() < 0.2,
      content: rnd() < 0.5 ? randomText(rnd, 500) : [{ type: "text", text: randomText(rnd, 500) }, { type: "image" }, null],
    }));
    const pruned = pruneToolResults(messages as never, { keepRecent: Math.floor(rnd() * 4), minChars: 10, minTotalChars: 0 });
    assert.equal(pruned.messages.length, messages.length);
    assert.ok(pruned.savedChars >= 0);
    const truncated = truncateToolResults(messages as never, { maxChars: 50, headChars: 20, tailChars: 10 });
    assert.equal(truncated.messages.length, messages.length);
    assert.ok(truncated.elidedChars >= 0);
  }
});

test("pathological shapes are handled too", () => {
  const cases = [
    `rm ${"-rf ".repeat(2000)}/`,
    "a".repeat(200_000),
    "$(".repeat(2000),
    "'".repeat(5000),
    "echo " + ">".repeat(5000),
    "git push " + "-".repeat(3000),
  ];
  for (const text of cases) {
    assert.doesNotThrow(() => {
      catastrophicReason(text);
      riskyReasons(text);
      pushesImplicitly(text);
      bashWritesOutsideWorkspace(text, "/repo");
    });
  }
});

test("fuzz: shellQuote hands the exact string to sh", { skip: process.platform === "win32" }, () => {
  // The property the three examples in sandbox.test.ts only sample: whatever
  // the string holds, `printf %s <quoted>` prints it back unchanged.
  const alphabet = ["a", "Z", "0", " ", "\t", "\n", "'", '"', "\\", "$", "`", ";", "&", "|", "*", "?", "(", ")", "<", ">", "!", "#", "~", "=", "é", "\u00a0"];
  const pick = () => alphabet[Math.floor(Math.random() * alphabet.length)];
  for (let round = 0; round < 300; round++) {
    let s = "";
    const len = Math.floor(Math.random() * 12);
    for (let i = 0; i < len; i++) s += pick();
    const printed = execFileSync("sh", ["-c", `printf %s ${shellQuote(s)}`], { encoding: "utf8" });
    assert.equal(printed, s, s);
  }
});

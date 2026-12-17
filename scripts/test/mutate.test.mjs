// The mutation gate: mutant discovery skips comments and strings, the runner
// classifies killed vs survived against a real test command, and the source is
// always restored (including after an interrupted run).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { applyMutant, changedLines, codeMask, coveredLines, exitCode, findMutants, formatReport, ignoredMutants, loadCache, mutate, mutationScore, saveCache, testStamp } from "../mutate.mjs";

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mutate-"));
  const file = path.join(dir, "mod.mjs");
  fs.writeFileSync(file, 'export const clamp = (x) => Math.min(10, Math.max(0, x));\nexport const isPos = (x) => x > 0;\n');
  fs.writeFileSync(
    path.join(dir, "mod.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import { test } from "node:test";',
      'import { clamp, isPos } from "./mod.mjs";',
      'test("clamp", () => assert.equal(clamp(5), 5));',
      'test("isPos", () => assert.equal(isPos(1), true));',
      "",
    ].join("\n"),
  );
  return { dir, file };
}

test("findMutants skips comments, strings and arrows", () => {
  const source = 'const s = "a && b"; // c || d\nconst arrow = (x) => x;\nexport const x = a && b;\n';
  const mutants = findMutants(source);
  assert.deepEqual(mutants.map((m) => [m.op, m.line]), [["&&", 3]]);
});

test("codeMask marks comments and strings as not code", () => {
  const mask = codeMask('a /* b */ "c" // d\ne');
  assert.deepEqual(mask.map((m, i) => (m ? i : -1)).filter((i) => i >= 0), [0, 1, 9, 13, 19]);
});

test("mutate classifies killed and survived, and restores the file", () => {
  const { dir, file } = fixture();
  const before = fs.readFileSync(file, "utf8");
  const results = mutate({ file, cmd: "cd " + JSON.stringify(dir) + " && node --test mod.test.mjs", max: 10 });
  const byOp = Object.fromEntries(results.map((r) => [`${r.op}->${r.to}`, r.status]));
  assert.equal(byOp["Math.min->Math.max"], "killed");
  assert.equal(byOp["Math.max->Math.min"], "killed");
  assert.equal(byOp[">->>="], "survived", "isPos(0) is untested");
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.ok(!fs.existsSync(`${file}.mutate-backup`));
  const report = formatReport(file, results, before);
  assert.match(report, /2 killed, 1 survived/);
  assert.match(report, /survived by operator: > -> >=/);
  assert.match(report, /line 2 \(1\): > -> >=/);
  assert.match(report, /export const isPos = \(x\) => x > 0;/, "the report shows the source line under triage");
});

test("the report groups mutants by line and keeps timeouts apart", () => {
  const source = "const a = x && y || z;\nconst b = n > 1;\n";
  const results = [
    { line: 1, op: "&&", to: "||", status: "survived", ms: 1 },
    { line: 1, op: "||", to: "&&", status: "survived", ms: 1 },
    { line: 1, op: "&&", to: "||", status: "timeout", ms: 120_000 },
    { line: 2, op: ">", to: ">=", status: "killed", ms: 1 },
  ];
  const report = formatReport("m.ts", results, source);
  assert.match(report, /1 killed, 2 survived, 1 timeout \(mutation score 50.0%\)/);
  assert.match(report, /line 1 \(3\): && -> \|\|, \|\| -> &&, TIMEOUT && -> \|\|/);
  assert.match(report, /const a = x && y \|\| z;/);
  assert.ok(!report.includes("line 2"), "a killed mutant is not listed");
  assert.doesNotMatch(formatReport("m.ts", [{ line: 2, op: ">", to: ">=", status: "killed", ms: 1 }]), /line 2/, "no survivors means no section");
});

test("an interrupted run's backup is restored before mutating", () => {
  const { file } = fixture();
  fs.writeFileSync(`${file}.mutate-backup`, "export const kept = 1;\n");
  mutate({ file, cmd: "true", max: 0 });
  assert.equal(fs.readFileSync(file, "utf8"), "export const kept = 1;\n");
  assert.ok(!fs.existsSync(`${file}.mutate-backup`));
});

test("mutate-ignore annotations suppress the line and the next, but not a string", () => {
  const source = [
    "// mutate-ignore: addSnapCost ignores a zero cost",
    "export const a = x > 1;",
    "export const b = y > 2; // mutate-ignore: equivalent",
    "export const c = z > 3;",
    'export const s = "mutate-ignore" && w;',
  ].join("\n");
  assert.deepEqual(findMutants(source).map((m) => m.line), [4, 5], "the annotated lines are gone, the string is not an annotation");
  assert.deepEqual(ignoredMutants(source).map((m) => [m.line, m.op]), [[2, ">"], [3, ">"]]);
  assert.equal(findMutants(source, { annotations: false }).length, 4, "annotations can be switched off");
  assert.deepEqual(findMutants(source, { max: 1 }).map((m) => m.line), [4], "max counts the mutants that will run");
});

test("changedLines reads the new-side ranges of a unified diff", () => {
  const diff = [
    "diff --git a/mod.mjs b/mod.mjs",
    "--- a/mod.mjs",
    "+++ b/mod.mjs",
    "@@ -1,2 +1,3 @@",
    "+added",
    "@@ -8 +9,0 @@",
    "-removed",
    "@@ -20,2 +21,2 @@",
    "diff --git a/other.mjs b/other.mjs",
    "--- a/other.mjs",
    "+++ b/other.mjs",
    "@@ -1 +1 @@",
  ].join("\n");
  assert.deepEqual([...changedLines(diff, "mod.mjs")], [1, 2, 3, 21, 22]);
  assert.deepEqual([...changedLines(diff, "/repo/src/mod.mjs")], [1, 2, 3, 21, 22], "an absolute path matches by suffix");
  assert.deepEqual([...changedLines(diff, "other.mjs")], [1], "another file's hunks do not leak in");
  assert.equal(changedLines(diff, "unmentioned.mjs"), undefined);
});

test("mutate with a diff only tries the changed lines", () => {
  const { dir, file } = fixture();
  const cmd = "cd " + JSON.stringify(dir) + " && node --test mod.test.mjs";
  // mod.mjs line 1 holds clamp's Math.min/Math.max, line 2 holds isPos's >.
  const first = mutate({ file, cmd, max: 10, diff: "--- a/mod.mjs\n+++ b/mod.mjs\n@@ -1 +1 @@\n" });
  assert.deepEqual(first.map((r) => [r.line, r.status]), [[1, "killed"], [1, "killed"]]);
  const second = mutate({ file, cmd, max: 10, diff: "--- a/mod.mjs\n+++ b/mod.mjs\n@@ -2 +2 @@\n" });
  assert.deepEqual(second.map((r) => [r.line, r.op, r.status]), [[2, ">", "survived"]], "isPos(0) is untested");
  const elsewhere = mutate({ file, cmd, max: 10, diff: "--- a/elsewhere.mjs\n+++ b/elsewhere.mjs\n@@ -1 +1 @@\n" });
  assert.equal(elsewhere.length, 0, "a file the diff does not mention has no mutants to try");
});

test("a failing baseline is refused instead of scoring every mutant killed", () => {
  const { file } = fixture();
  const before = fs.readFileSync(file, "utf8");
  assert.throws(() => mutate({ file, cmd: "echo broken suite && exit 1", max: 3 }), /already fails[\s\S]*broken suite/);
  assert.equal(fs.readFileSync(file, "utf8"), before, "the source is untouched");
  assert.ok(!fs.existsSync(`${file}.mutate-backup`));
});

test("coveredLines maps V8 block ranges to lines, honouring zero-count holes", () => {
  const source = "const a = 1;\nconst b = 2;\nconst c = 3;\n";
  const report = {
    result: [
      {
        url: "file:///repo/mod.mjs",
        functions: [
          {
            ranges: [
              { startOffset: 0, endOffset: source.length, count: 1 },
              { startOffset: 13, endOffset: 26, count: 0 },
            ],
          },
        ],
      },
      { url: "file:///other.mjs", functions: [{ ranges: [{ startOffset: 0, endOffset: 99, count: 1 }] }] },
    ],
  };
  assert.deepEqual([...coveredLines([report], "mod.mjs", source)].sort((a, b) => a - b), [1, 3]);
});

test("mutate reports a mutant on an uncovered line without running it", () => {
  const { dir, file } = fixture();
  const cmd = `cd ${JSON.stringify(dir)} && echo x >> runs.txt && node --test mod.test.mjs`;
  const results = mutate({ file, cmd, max: 10, covered: new Set([1]) });
  const uncovered = results.filter((r) => r.status === "uncovered");
  assert.ok(uncovered.length > 0);
  assert.ok(uncovered.every((r) => r.line === 2), "only the second line is outside coverage");
  assert.ok(results.filter((r) => r.line === 1).every((r) => r.status !== "uncovered"));
  const runs = fs.readFileSync(`${dir}/runs.txt`, "utf8").trim().split("\n").length;
  assert.equal(runs, 1 + results.filter((r) => r.line === 1).length, "the test command ran once per covered mutant plus the baseline");
});

test("the report excludes no-coverage mutants from the score", () => {
  const results = [
    { line: 1, op: "&&", to: "||", status: "killed", ms: 1 },
    { line: 2, op: ">", to: ">=", status: "uncovered", ms: 0 },
  ];
  const report = formatReport("m.ts", results, "a && b;\nc > d;\n");
  assert.match(report, /1 killed, 0 survived, 0 timeout, 1 no-coverage \(mutation score 100\.0%\)/);
  assert.match(report, /line 2 \(1\): NO-COVERAGE > -> >=/);
});

test("the min-score floor has teeth even in report mode", () => {
  const results = [
    { line: 1, op: "&&", to: "||", status: "killed" },
    { line: 2, op: ">", to: ">=", status: "survived" },
    { line: 3, op: "<", to: "<=", status: "timeout" },
    { line: 4, op: "+", to: "-", status: "uncovered" },
  ];
  assert.equal(mutationScore(results), 2 / 3, "a timeout is detected like a kill; no-coverage is not judged");
  assert.equal(exitCode(results), 1, "the survivor still fails the run");
  assert.equal(exitCode([{ line: 1, op: ">", to: ">=", status: "killed" }, { line: 2, op: "<", to: "<=", status: "timeout" }]), 0, "a timeout alone is detected, not a failure");
  assert.equal(exitCode(results, { noFail: true }), 0);
  assert.equal(exitCode(results, { noFail: true, minScore: 70 }), 1, "below the floor fails anyway");
  assert.equal(exitCode(results, { noFail: true, minScore: 50 }), 0);
  assert.equal(exitCode([{ line: 1, status: "killed" }], { minScore: 100 }), 0, "a perfect run passes a 100 floor");
});

test("the report ranks operators by survivors", () => {
  const source = "const a = x > 0;\nconst b = y && z;\nconst c = m > 1;\n";
  const results = [
    { line: 1, op: ">", to: ">=", status: "killed" },
    { line: 2, op: "&&", to: "||", status: "survived" },
    { line: 3, op: ">", to: ">=", status: "survived" },
    { line: 3, op: ">", to: "<", status: "timeout" },
    { line: 2, op: "&&", to: "||", status: "uncovered" },
  ];
  const report = formatReport("x.ts", results, source);
  const line = report.split("\n").find((l) => l.includes("by operator:"));
  assert.equal(line, "  by operator: > 1 survived of 3; && 1 survived of 1");
});

test("a kill that does not reproduce is reported as flaky, not killed", () => {
  const { dir, file } = fixture();
  // Baseline (run 1) passes; the first mutant (run 2) fails once and the retry
  // (run 3) passes: the test, not the mutant, decided the first failure.
  const cmd = `cd ${JSON.stringify(dir)} && n=$(cat count 2>/dev/null || echo 0); n=$((n+1)); echo $n > count; [ $n -ne 2 ]`;
  const results = mutate({ file, cmd, max: 1, retryKills: true });
  assert.equal(results[0].status, "flaky");
  assert.equal(mutationScore(results), 0, "a flaky kill is not evidence");
  assert.equal(exitCode(results), 1);
  const report = formatReport(file, results, fs.readFileSync(file, "utf8"));
  assert.match(report, /0 killed, 0 survived, 0 timeout, 1 flaky \(mutation score 0\.0%\)/);
  assert.match(report, /FLAKY Math\.min -> Math\.max/);
});

test("an incremental cache is keyed by the line's text and the test stamp", () => {
  const { dir, file } = fixture();
  const cacheFile = path.join(dir, "cache.json");
  const testFile = path.join(dir, "mod.test.mjs");
  const cmd = "cd " + JSON.stringify(dir) + " && node --test mod.test.mjs";
  const stamp = testStamp(cmd, { files: [testFile] });
  assert.notEqual(testStamp(cmd, { files: [testFile] }), stamp + "x");
  assert.equal(testStamp(cmd, { files: [testFile], extra: "abc" }), testStamp(cmd, { files: [testFile], extra: "abc" }), "the stamp is deterministic");
  assert.notEqual(testStamp(cmd, { files: [testFile], extra: "abc" }), stamp, "an extra stamp changes it");
  fs.appendFileSync(testFile, "// a changed test\n");
  assert.notEqual(testStamp(cmd, { files: [testFile] }), stamp, "the test content changes it");

  assert.deepEqual(loadCache(cacheFile, { file, stamp }).results, {}, "a missing cache is cold, not an error");
  fs.writeFileSync(cacheFile, "{not json");
  assert.deepEqual(loadCache(cacheFile, { file, stamp }).results, {}, "a torn cache is ignored");

  const results = mutate({ file, cmd, max: 10 });
  saveCache(cacheFile, { file, stamp, source: fs.readFileSync(file, "utf8"), results });
  const reloaded = loadCache(cacheFile, { file, stamp });
  assert.equal(Object.keys(reloaded.results).length, results.length);
  assert.deepEqual(loadCache(cacheFile, { file, stamp: "other" }).results, {}, "a changed stamp discards the cache");
  saveCache(cacheFile, { file, stamp, source: fs.readFileSync(file, "utf8").replace("x > 0", "x > 1"), results: [], previous: reloaded });
  assert.ok(Object.keys(loadCache(cacheFile, { file, stamp }).results).length < results.length, "an edited line's entries are dropped");
});

test("a second run reuses the cache instead of re-running every mutant", () => {
  const { dir, file } = fixture();
  const cacheFile = path.join(dir, "cache.json");
  const cmd = `cd ${JSON.stringify(dir)} && echo x >> runs.txt && node --test mod.test.mjs`;
  const stamp = testStamp(cmd, { files: [path.join(dir, "mod.test.mjs")] });
  const first = mutate({ file, cmd, max: 10, cache: loadCache(cacheFile, { file, stamp }) });
  saveCache(cacheFile, { file, stamp, source: fs.readFileSync(file, "utf8"), results: first });
  const runs = () => fs.readFileSync(`${dir}/runs.txt`, "utf8").trim().split("\n").length;
  assert.equal(runs(), 1 + first.length, "baseline plus one run per mutant");

  const second = mutate({ file, cmd, max: 10, cache: loadCache(cacheFile, { file, stamp }) });
  assert.deepEqual(second.map((r) => r.status), first.map((r) => r.status), "the same verdicts");
  assert.ok(second.every((r) => r.cached), "every mutant came from the cache");
  assert.equal(runs(), 2 + first.length, "only the baseline ran again");
  assert.match(formatReport(file, second, fs.readFileSync(file, "utf8")), /reused from the incremental cache: 3/);
});

test("a cache entry is not reused after the test file changes", () => {
  const { dir, file } = fixture();
  const cacheFile = path.join(dir, "cache.json");
  const testFile = path.join(dir, "mod.test.mjs");
  const cmd = "cd " + JSON.stringify(dir) + " && node --test mod.test.mjs";
  const stamp = testStamp(cmd, { files: [testFile] });
  const first = mutate({ file, cmd, max: 10, cache: loadCache(cacheFile, { file, stamp }) });
  saveCache(cacheFile, { file, stamp, source: fs.readFileSync(file, "utf8"), results: first });
  fs.appendFileSync(testFile, 'test("isPos(0)", () => assert.equal(isPos(0), false));\n');
  const nextStamp = testStamp(cmd, { files: [testFile] });
  assert.notEqual(nextStamp, stamp);
  const second = mutate({ file, cmd, max: 10, cache: loadCache(cacheFile, { file, stamp: nextStamp }) });
  assert.ok(second.every((r) => !r.cached), "a changed test invalidates every entry");
  assert.equal(second.find((r) => r.op === ">").status, "killed", "the new test kills the survivor");
});

test("a cached one-shot kill is not reused under --retry-kills", () => {
  const { dir, file } = fixture();
  const cacheFile = path.join(dir, "cache.json");
  const cmd = "cd " + JSON.stringify(dir) + " && node --test mod.test.mjs";
  const stamp = testStamp(cmd, { files: [path.join(dir, "mod.test.mjs")] });
  const first = mutate({ file, cmd, max: 10, cache: loadCache(cacheFile, { file, stamp }) });
  saveCache(cacheFile, { file, stamp, source: fs.readFileSync(file, "utf8"), results: first });
  const second = mutate({ file, cmd, max: 10, retryKills: true, cache: loadCache(cacheFile, { file, stamp }) });
  const killed = second.filter((r) => r.status === "killed");
  assert.ok(killed.length > 0 && killed.every((r) => !r.cached), "a kill must be re-proven by the retry");
  assert.ok(second.filter((r) => r.status !== "killed").every((r) => r.cached), "survivors are reused");
});

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// A small token alphabet that reaches code, comments, strings and every
// operator family, so the generator produces real mutants, not just text.
const TOKENS = ["a", "b", "x ", "0", "1", " ", "\n", "&&", "||", ">", "<", ">=", "==", "!=", "+", "-", "*", "/", "=", "=>", "Math.min(", "Math.max(", '"', "'", "//", "/*", "*/", "(", ")", ";"];

/**
 * Find the first failing case of `holds` over 300 generated token lists, then
 * shrink it by dropping tokens while it still fails (fast-check/Hypothesis
 * practice: report the smallest counterexample, not the first random one).
 */
function firstCounterexample(seed, holds) {
  const rnd = mulberry32(seed);
  const check = (tokens) => {
    try {
      holds(tokens.join(""));
      return true;
    } catch {
      return false;
    }
  };
  for (let round = 0; round < 300; round += 1) {
    let tokens = Array.from({ length: 1 + Math.floor(rnd() * 40) }, () => TOKENS[Math.floor(rnd() * TOKENS.length)]);
    if (check(tokens)) continue;
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = 0; i < tokens.length; i += 1) {
        const next = [...tokens.slice(0, i), ...tokens.slice(i + 1)];
        if (!check(next)) {
          tokens = next;
          changed = true;
          break;
        }
      }
    }
    return tokens.join("");
  }
  return undefined;
}

test("findMutants: every mutant changes exactly its span, on its line, and never a newline", () => {
  const counterexample = firstCounterexample(7, (source) => {
    const mutants = findMutants(source);
    assert.deepEqual(findMutants(source), mutants, "deterministic");
    for (const m of mutants) {
      const out = applyMutant(source, m);
      assert.equal(out.split("\n").length, source.split("\n").length, "a mutation never adds or removes a line");
      assert.equal(out.slice(0, m.index), source.slice(0, m.index), "the prefix is untouched");
      assert.equal(out.slice(m.index + m.to.length), source.slice(m.index + m.op.length), "only the span changed");
      assert.equal(m.line, source.slice(0, m.index).split("\n").length, "the line is the 1-based line of the span");
      assert.notEqual(m.op, m.to, "a mutant differs from the source");
      assert.ok(m.op.length > 0);
    }
  });
  assert.equal(counterexample, undefined, `counterexample: ${JSON.stringify(counterexample)}`);
});

test("codeMask covers the source one to one", () => {
  const counterexample = firstCounterexample(11, (source) => {
    assert.equal(codeMask(source).length, source.length, JSON.stringify(source));
  });
  assert.equal(counterexample, undefined, `counterexample: ${JSON.stringify(counterexample)}`);
});

test("the property shrinker reduces a failure to its cause", () => {
  // Machinery self-test: given a property that only fails on "&&", the shrinker
  // must return exactly "&&", not a 35-token random string that happens to hold it.
  const shrunk = firstCounterexample(3, (source) => assert.ok(!source.includes("&&"), JSON.stringify(source)));
  assert.equal(shrunk, "&&");
});

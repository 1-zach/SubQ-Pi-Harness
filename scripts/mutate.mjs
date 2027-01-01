#!/usr/bin/env node
// A tiny mutation gate: flip one operator at a time in a source file and rerun
// its test command. A mutant the tests still pass is a test that cannot fail,
// which coverage alone cannot show (Stryker's "mutation score", Google's
// practical mutation testing at scale). Zero dependencies, one process.
//
//   node scripts/mutate.mjs \
//     --file packages/subq-harness/src/runtime/context-edit.ts \
//     --test packages/subq-harness/test/context-edit.test.ts
//
//   --cmd <shell command>   what to run instead of `node --test <test>`
//   --max <n>              only the first n mutants (default 25, in file order)
//   --timeout <ms>         per-mutant timeout (default 120000)
//   --no-fail              exit 0 even when mutants survive (report mode)
//   --retry-kills          re-run a killed mutant once; if the command passes
//                          the second time the kill was a flaky test, not
//                          evidence, and is reported as flaky (opt-in: it
//                          doubles the cost of the killed mutants)
//   --min-score <pct>      exit 1 when the mutation score is below this floor
//                          (a ratchet for whole-file runs; overrides --no-fail)
//   --since <git-ref>      only mutants on lines changed since a ref (in-diff)
//   --diff <file|->        same, from a unified diff file or stdin
//   --coverage <dir>       run the test command once under NODE_V8_COVERAGE and
//                          report mutants on unreached lines as no-coverage
//   --incremental <file>   reuse results from an earlier run stored in <file>
//                          (Stryker's incremental mode): a mutant is identified
//                          by its line, operator, replacement and the line's
//                          text, and is reused only while the test command and
//                          the test files are unchanged. The stamp covers the
//                          command, the content of the --test file(s) and
//                          --stamp; pass --stamp (e.g. a commit sha) when the
//                          tests are a glob, a directory or named only in --cmd,
//                          since their content cannot be read then.
//   --stamp <value>        extra value mixed into the incremental cache's stamp
//
// In-diff mode is how mutation testing stays affordable on a big repo
// (cargo-mutants --in-diff, Stryker incremental): a whole file is often too
// many mutants for its test command, while the lines a change actually touched
// are the ones its tests should cover. A hunk's new-side range is the changed
// region, deletions included as the region they collapse.
//
// A mutant on a line carrying a `mutate-ignore: <reason>` comment (or on the
// line after one) is not tried: cargo-mutants and Stryker both need a way to
// exclude an equivalent mutant in the source, with the reason next to it
// instead of in a commit message. The run reports how many it skipped.
//
// The source is restored in a finally block, and a run that dies leaves a
// `<file>.mutate-backup` that the next run restores before doing anything.
// The test command must pass on the unmutated source first: a baseline that
// already fails would make every mutant look killed and report 100%.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Textual operators, longest first so `>` never pre-empts `>=`. */
export const OPERATORS = [
  ["===", "!=="],
  ["!==", "==="],
  ["&&", "||"],
  ["||", "&&"],
  [">=", ">"],
  ["<=", "<"],
  [">", ">="],
  ["<", "<="],
  ["Math.min", "Math.max"],
  ["Math.max", "Math.min"],
  ["return true", "return false"],
  ["return false", "return true"],
];

/** Which character positions are code (not a comment or a string literal). */
export function codeMask(text) {
  const mask = Array.from({ length: text.length }, () => true);
  let state = "code";
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (state === "code") {
      if (c === "/" && n === "/") { state = "line"; mask[i] = mask[i + 1] = false; i++; }
      else if (c === "/" && n === "*") { state = "block"; mask[i] = mask[i + 1] = false; i++; }
      else if (c === '"' || c === "'" || c === "`") { state = "string"; quote = c; mask[i] = false; }
    } else if (state === "line") {
      mask[i] = false;
      if (c === "\n") state = "code";
    } else if (state === "block") {
      mask[i] = false;
      if (c === "*" && n === "/") { mask[i + 1] = false; i++; state = "code"; }
    } else {
      mask[i] = false;
      if (c === "\\") { mask[i + 1] = false; i++; }
      else if (c === quote) state = "code";
    }
  }
  return mask;
}

/** Every mutant in `source`, in file order: {index, line, op, to}. */
/** Every operator mutant in the source, annotations and limit aside. */
function scanMutants(source, operators) {
  const mask = codeMask(source);
  const found = [];
  for (let i = 0; i < source.length; i++) {
    if (!mask[i]) continue;
    for (const [op, to] of operators) {
      // `=>` is an arrow, not a comparison: never mutate its `>`.
      if (op.startsWith(">") && source[i - 1] === "=") continue;
      if (source.startsWith(op, i) && mask[i + op.length - 1]) {
        found.push({ index: i, line: source.slice(0, i).split("\n").length, op, to });
        i += op.length - 1;
        break;
      }
    }
  }
  return found;
}

const ANNOTATION = "mutate-ignore";

/**
 * Line numbers an annotation covers: its own line, plus the next line when the
 * marker sits on a line of its own (an inline marker covers only its line).
 * The marker must be in a comment (a `//` or block comment), not in code or a
 * plain string.
 */
export function ignoreLines(source) {
  const mask = codeMask(source);
  const ignored = new Set();
  let offset = 0;
  source.split("\n").forEach((line, i) => {
    const at = line.indexOf(ANNOTATION);
    const before = at < 0 ? "" : line.slice(0, at);
    const comment = before.lastIndexOf("//") >= 0 || before.lastIndexOf("/*") > before.lastIndexOf("*/");
    if (at >= 0 && !mask[offset + at] && comment) {
      ignored.add(i + 1);
      const inline = [...before].some((_, j) => mask[offset + j]);
      if (!inline) ignored.add(i + 2);
    }
    offset += line.length + 1;
  });
  return ignored;
}

export function findMutants(source, { operators = OPERATORS, max = Infinity, annotations = true } = {}) {
  const ignored = annotations ? ignoreLines(source) : undefined;
  return scanMutants(source, operators).filter((m) => !ignored?.has(m.line)).slice(0, max);
}

/** The mutants an annotation suppressed, so a run can report them instead of hiding them. */
export function ignoredMutants(source, { operators = OPERATORS } = {}) {
  const ignored = ignoreLines(source);
  return scanMutants(source, operators).filter((m) => ignored.has(m.line));
}

export function applyMutant(source, mutant) {
  return source.slice(0, mutant.index) + mutant.to + source.slice(mutant.index + mutant.op.length);
}

/**
 * The test runner marks its children with NODE_TEST_CONTEXT, and a nested
 * `node --test` then silently skips every file and exits 0 - which would read
 * as a surviving mutant. Strip it so the child really runs.
 */
export function childEnv(env = process.env) {
  const out = { ...env };
  delete out.NODE_TEST_CONTEXT;
  delete out.NODE_TEST_WORKER_ID;
  return out;
}

/**
 * New-side line numbers a unified diff changes in `file`, or undefined when
 * the diff does not mention it. A `@@ -a,b +c,d @@` header marks c..c+d-1;
 * `d` omitted means one line and `+c,0` (a pure deletion) marks none. Paths
 * match by suffix so an absolute file path works against a repo-relative diff.
 */
export function changedLines(diff, file) {
  // Diffs always use "/", so a Windows path is compared with its separators turned.
  const wanted = file.split(path.sep).join("/").replace(/^\.\//, "");
  const changed = new Set();
  let current;
  let mentioned = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      const p = line.slice(4).trim().replace(/^[ab]\//, "");
      current = p === "/dev/null" ? undefined : p;
      if (current && (wanted === current || wanted.endsWith(`/${current}`))) mentioned = true;
      continue;
    }
    if (line.startsWith("--- ") || current === undefined) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk) continue;
    if (!(wanted === current || wanted.endsWith(`/${current}`))) continue;
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    for (let n = start; n < start + count; n++) changed.add(n);
  }
  return mentioned ? changed : undefined;
}

/**
 * Line numbers (1-based) that V8 coverage shows as executed in `file`.
 * NODE_V8_COVERAGE writes one JSON per process:
 * {result:[{url, functions:[{ranges:[{startOffset,endOffset,count}]}]}]}.
 * Ranges are block-granular and end-exclusive: an outer range with a count
 * and nested ranges with count 0, parents before children, so applying them
 * in order and letting a zero-count range remove lines is exact.
 */
export function coveredLines(reports, file, source) {
  // Coverage URLs always use "/", so a Windows path is compared with its separators turned.
  const wanted = String(file).split(path.sep).join("/").replace(/^\.\//, "");
  const lineStarts = [0];
  for (let i = 0; i < source.length; i++) if (source[i] === "\n") lineStarts.push(i + 1);
  const lineOf = (offset) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const covered = new Set();
  for (const report of reports) {
    for (const entry of report?.result ?? []) {
      const url = String(entry.url ?? "");
      if (!(url === wanted || url.endsWith(`/${wanted}`) || url.endsWith(wanted))) continue;
      for (const fn of entry.functions ?? []) {
        for (const range of fn.ranges ?? []) {
          const from = lineOf(Math.max(0, range.startOffset));
          const to = lineOf(Math.max(range.startOffset, range.endOffset - 1));
          for (let line = from; line <= to; line++) {
            if (range.count > 0) covered.add(line);
            else covered.delete(line);
          }
        }
      }
    }
  }
  return covered;
}

/** Every NODE_V8_COVERAGE JSON report in `dir`, ignoring a torn write. */
export function readCoverage(dir) {
  const reports = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    try {
      reports.push(JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")));
    } catch {
      // A process killed mid-write leaves a partial file; another has the data.
    }
  }
  return reports;
}

/**
 * Run every mutant against `cmd`, restoring the file after each one.
 * Returns [{...mutant, status: "killed"|"survived"|"timeout"|"uncovered", ms}].
 * `covered`, when given, is the set of lines some test executes: a mutant on
 * another line is reported "uncovered" and never run (Stryker's NoCoverage).
 * `cache`, when given, is a loaded incremental cache: a mutant whose entry is
 * there is reported with `cached: true` and never run. A cached kill is only
 * reused when it was itself retried under --retry-kills, since a one-shot kill
 * may have been a flaky test.
 */
export function mutate({ file, cmd, max = 25, timeout = 120_000, operators = OPERATORS, diff, covered, retryKills = false, cache }) {
  const backup = `${file}.mutate-backup`;
  if (fs.existsSync(backup)) {
    // A previous run died mid-mutant: put the source back before trusting it.
    fs.writeFileSync(file, fs.readFileSync(backup, "utf8"));
    fs.rmSync(backup);
    console.error(`mutate: restored ${file} from an interrupted run`);
  }
  const original = fs.readFileSync(file, "utf8");
  const srcLines = original.split("\n");
  const baseline = spawnSync("sh", ["-c", cmd], { encoding: "utf8", timeout, env: childEnv() });
  if (baseline.status !== 0) {
    const tail = `${baseline.stdout ?? ""}${baseline.stderr ?? ""}`.trim().split("\n").slice(-10).join("\n");
    throw new Error(`mutate: the test command already fails on the unmutated source, so every mutant would look killed:\n${tail}`);
  }
  const found = findMutants(original, { operators });
  let mutants;
  if (diff === undefined) {
    mutants = found.slice(0, max);
  } else {
    const lines = changedLines(diff, file);
    mutants = (lines ? found.filter((m) => lines.has(m.line)) : []).slice(0, max);
  }
  const results = [];
  try {
    for (const mutant of mutants) {
      if (covered && !covered.has(mutant.line)) {
        results.push({ ...mutant, status: "uncovered", ms: 0 });
        continue;
      }
      const key = mutantKey(mutant, (srcLines[mutant.line - 1] ?? "").trim());
      const hit = cache?.results?.[key];
      if (hit && (!retryKills || hit.status !== "killed" || hit.retried)) {
        results.push({ ...mutant, status: hit.status, ms: hit.ms ?? 0, retried: hit.retried === true, cached: true });
        continue;
      }
      fs.writeFileSync(backup, original);
      fs.writeFileSync(file, applyMutant(original, mutant));
      const started = Date.now();
      const r = spawnSync("sh", ["-c", cmd], { encoding: "utf8", timeout, env: childEnv() });
      const ms = Date.now() - started;
      const status = r.error?.code === "ETIMEDOUT" || r.signal === "SIGTERM" ? "timeout" : r.status === 0 ? "survived" : "killed";
      // A flaky test can fail on a mutant it never checked, so a kill is only
      // evidence if the same mutant still fails on a second run.
      let final = status;
      if (retryKills && status === "killed") {
        const again = spawnSync("sh", ["-c", cmd], { encoding: "utf8", timeout, env: childEnv() });
        if (again.status === 0) final = "flaky";
      }
      results.push({ ...mutant, status: final, ms, retried: retryKills && status === "killed" });
    }
  } finally {
    fs.writeFileSync(file, original);
    fs.rmSync(backup, { force: true });
  }
  return results;
}

/**
 * The mutation score: killed over every judged mutant. Timeouts and flaky
 * kills stay in the denominator (a hang or a test that failed by chance is not
 * evidence of good tests); no-coverage mutants cannot be judged at all, so
 * they leave it.
 */
export function mutationScore(results) {
  // Detected over judged. A timeout is detected (Stryker counts it in the
  // score, PIT treats TIMED_OUT as a kill, cargo-mutants does not call it
  // missed): the suite noticed the mutant by not finishing. No-coverage
  // mutants are not judged; a flaky result is not evidence either way but
  // stays in the denominator so it cannot inflate the score.
  const scored = results.filter((r) => r.status !== "uncovered");
  return scored.length ? scored.filter((r) => r.status === "killed" || r.status === "timeout").length / scored.length : 1;
}

/** CLI exit: a --min-score floor always applies; survivors fail unless --no-fail. */
export function exitCode(results, { noFail = false, minScore } = {}) {
  if (minScore !== undefined && mutationScore(results) * 100 < minScore) return 1;
  return results.some((r) => r.status !== "killed" && r.status !== "timeout" && r.status !== "uncovered") && !noFail ? 1 : 0;
}

/** A mutant's identity across runs: line, operator, replacement and the line's text. */
export function mutantKey(mutant, lineText = "") {
  return `${mutant.line}|${mutant.op}|${mutant.to}|${lineText}`;
}

/**
 * Fingerprint of what a cached result depends on: the test command, the
 * content of the test files that can be read, and an extra stamp (a commit, a
 * glob-expansion hash). Any change to it discards the whole cache: a result is
 * only evidence for the tests that produced it.
 */
export function testStamp(cmd, { files = [], extra } = {}) {
  const hash = createHash("sha256").update(cmd).update("\0");
  if (extra !== undefined) hash.update(String(extra)).update("\0");
  for (const f of [...files].sort()) {
    hash.update(f).update("\0");
    try {
      if (fs.statSync(f).isFile()) hash.update(fs.readFileSync(f));
    } catch {
      // a glob or a missing path: only its name is part of the stamp
    }
    hash.update("\0");
  }
  return hash.digest("hex");
}

export const CACHE_VERSION = 1;

/** Previous results for this file and stamp, or an empty cache. A torn or stale file is ignored. */
export function loadCache(cacheFile, { file, stamp }) {
  try {
    const data = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    if (data?.version === CACHE_VERSION && data.file === file && data.stamp === stamp && data.results && typeof data.results === "object") return data;
  } catch {
    // missing or malformed: a cold cache, not an error
  }
  return { version: CACHE_VERSION, file, stamp, results: {} };
}

/**
 * Merge this run's results into `previous` and write them back. A previous entry
 * is kept only while its source line still reads the same text (its key ends in
 * that text), so the file cannot grow entries that can never match again. Flaky
 * and no-coverage results are not stored: neither is evidence about the mutant.
 */
export function saveCache(cacheFile, { file, stamp, source, results, previous = {} }) {
  const lines = source.split("\n");
  const entries = {};
  for (const [key, value] of Object.entries(previous.results ?? {})) {
    const line = Number(key.slice(0, key.indexOf("|")));
    if (key.endsWith(`|${(lines[line - 1] ?? "").trim()}`)) entries[key] = value;
  }
  for (const r of results) {
    if (r.status === "uncovered" || r.status === "flaky") continue;
    entries[mutantKey(r, (lines[r.line - 1] ?? "").trim())] = { status: r.status, ms: r.ms ?? 0, retried: r.status === "killed" ? r.retried === true : false };
  }
  const tmp = `${cacheFile}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ version: CACHE_VERSION, file, stamp, results: entries })}\n`);
  fs.renameSync(tmp, cacheFile);
}

export function formatReport(file, results, source = "") {
  const killed = results.filter((r) => r.status === "killed").length;
  const survived = results.filter((r) => r.status === "survived").length;
  const timeout = results.filter((r) => r.status === "timeout").length;
  const flaky = results.filter((r) => r.status === "flaky").length;
  const uncovered = results.filter((r) => r.status === "uncovered").length;
  const score = mutationScore(results);
  const reused = results.filter((r) => r.cached).length;
  const lines = [`${file}: ${killed} killed, ${survived} survived, ${timeout} timeout${flaky ? `, ${flaky} flaky` : ""}${uncovered ? `, ${uncovered} no-coverage` : ""} (mutation score ${(score * 100).toFixed(1)}%)`];
  if (reused) lines.push(`  reused from the incremental cache: ${reused}`);
  // Per-operator counts guide selective mutation (PIT and the operator studies
  // rank operators by how many mutants they generate and how many survive):
  // an operator with no survivors is pulling its weight, one with many is
  // where the next tests should go.
  const byOp = new Map();
  for (const r of results) {
    const counts = byOp.get(r.op) ?? { killed: 0, survived: 0, timeout: 0 };
    if (r.status in counts) counts[r.status] += 1;
    byOp.set(r.op, counts);
  }
  const ops = [...byOp]
    .filter(([, c]) => c.killed + c.survived + c.timeout > 0)
    .sort((a, b) => b[1].survived - a[1].survived || b[1].killed - a[1].killed || a[0].localeCompare(b[0]));
  if (ops.length) lines.push(`  by operator: ${ops.map(([op, c]) => `${op} ${c.survived} survived of ${c.killed + c.survived + c.timeout}`).join("; ")}`);
  const survivors = results.filter((r) => r.status === "survived");
  const timeouts = results.filter((r) => r.status === "timeout");
  const flakyKills = results.filter((r) => r.status === "flaky");
  const noCoverage = results.filter((r) => r.status === "uncovered");
  if (survivors.length) {
    const byOp = new Map();
    for (const r of survivors) {
      const key = `${r.op} -> ${r.to}`;
      byOp.set(key, (byOp.get(key) ?? 0) + 1);
    }
    const ops = [...byOp].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k, n]) => (n > 1 ? `${k} x${n}` : k));
    lines.push(`  survived by operator: ${ops.join(", ")}`);
  }
  // Group by source line and show the line itself: a survivor is a question
  // about that line, and opening the file for every one is the slow part.
  const srcLines = source.split("\n");
  const byLine = new Map();
  for (const r of [...survivors, ...timeouts, ...flakyKills, ...noCoverage]) {
    if (!byLine.has(r.line)) byLine.set(r.line, []);
    byLine.get(r.line).push(r);
  }
  for (const line of [...byLine.keys()].sort((a, b) => a - b)) {
    const rs = byLine.get(line);
    const counts = new Map();
    for (const r of rs) {
      const prefix = r.status === "timeout" ? "TIMEOUT " : r.status === "flaky" ? "FLAKY " : r.status === "uncovered" ? "NO-COVERAGE " : "";
      const key = `${prefix}${r.op} -> ${r.to}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const ops = [...counts].map(([k, n]) => (n > 1 ? `${k} x${n}` : k)).join(", ");
    lines.push(`  line ${line} (${rs.length}): ${ops}`);
    const text = (srcLines[line - 1] ?? "").trim();
    if (text) lines.push(`      ${text}`);
  }
  return lines.join("\n");
}

function main(argv) {
  const arg = (name, fallback) => {
    const at = argv.indexOf(`--${name}`);
    return at >= 0 ? argv[at + 1] : fallback;
  };
  const file = arg("file");
  const test = arg("test");
  const cmd = arg("cmd", test ? `node --test ${test}` : null);
  if (!file || !cmd) {
    console.error("usage: mutate.mjs --file <source> (--test <test file> | --cmd <command>) [--max n] [--timeout ms] [--since <git-ref> | --diff <file|->] [--coverage <dir>] [--retry-kills] [--incremental <file> [--stamp <value>]] [--no-fail]");
    return 2;
  }
  if (!fs.existsSync(file)) {
    console.error(`mutate: no such file ${file}`);
    return 2;
  }
  const minScoreRaw = arg("min-score");
  const minScore = minScoreRaw === undefined ? undefined : Number(minScoreRaw);
  if (minScore !== undefined && !Number.isFinite(minScore)) {
    console.error("mutate: --min-score needs a number");
    return 2;
  }
  const since = arg("since");
  const diffFile = arg("diff");
  const retryKills = argv.includes("--retry-kills");
  const cacheFile = arg("incremental");
  const stampArg = arg("stamp");
  let cache;
  if (cacheFile !== undefined) {
    const testFiles = test ? [test] : [];
    const readable = testFiles.some((f) => {
      try {
        return fs.statSync(f).isFile();
      } catch {
        return false;
      }
    });
    if (!readable && stampArg === undefined) {
      console.error("mutate: --incremental cannot see the test content (no readable --test file), so pass --stamp (e.g. --stamp \"$(git rev-parse HEAD)\") or a changed test would reuse stale results");
      return 2;
    }
    cache = loadCache(cacheFile, { file, stamp: testStamp(cmd, { files: testFiles, extra: stampArg }) });
  }
  let diff;
  if (since !== undefined) {
    const r = spawnSync("git", ["-C", path.dirname(file), "diff", "-U0", since, "--", path.basename(file)], { encoding: "utf8" });
    if (r.status !== 0) {
      console.error(`mutate: git diff ${since} failed: ${(r.stderr ?? "").trim()}`);
      return 2;
    }
    diff = r.stdout;
  } else if (diffFile !== undefined) {
    diff = diffFile === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(diffFile, "utf8");
  }
  const annotated = ignoredMutants(fs.readFileSync(file, "utf8")).length;
  if (annotated) console.error(`mutate: ${annotated} mutant(s) carry a mutate-ignore annotation`);
  const coverageDir = arg("coverage");
  let covered;
  if (coverageDir !== undefined) {
    const dir = path.resolve(coverageDir);
    fs.mkdirSync(dir, { recursive: true });
    const r = spawnSync("sh", ["-c", cmd], { encoding: "utf8", timeout: Number(arg("timeout", 120_000)), env: { ...childEnv(), NODE_V8_COVERAGE: dir } });
    if (r.status !== 0) {
      console.error(`mutate: the coverage run of the test command failed (exit ${r.status}); fix that before mutating`);
      return 2;
    }
    covered = coveredLines(readCoverage(dir), file, fs.readFileSync(file, "utf8"));
    if (covered.size === 0) {
      console.error(`mutate: no coverage for ${file} under ${dir}; is the test command really running its tests?`);
      return 2;
    }
  }
  const results = mutate({ file, cmd, max: Number(arg("max", 25)), timeout: Number(arg("timeout", 120_000)), diff, covered, retryKills, cache });
  if (cacheFile !== undefined && results.length > 0) saveCache(cacheFile, { file, stamp: cache.stamp, source: fs.readFileSync(file, "utf8"), results, previous: cache });
  if (diff !== undefined && results.length === 0) {
    console.log(`${file}: no mutants on the changed lines`);
    return 0;
  }
  console.log(formatReport(file, results, fs.readFileSync(file, "utf8")));
  return exitCode(results, { noFail: argv.includes("--no-fail"), minScore });
}

if (process.argv[1]?.endsWith("mutate.mjs")) process.exit(main(process.argv.slice(2)));

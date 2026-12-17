#!/usr/bin/env node
// Per-file coverage ratchet for the harness suite.
//
// The gate's coverage floors are global (97% lines / 87% branches), so one
// strong module hides a weak one: a new file with no tests barely moves the
// average. Jest answers this with per-glob `coverageThreshold`, c8 with
// `--per-file`, and Sonar with a "new code coverage" gate. This is the same
// idea over Node's lcov output, with a committed baseline instead of a fixed
// floor so today's tree does not need a mass rewrite:
//
//   - a file may never drop below its baseline percentage (the ratchet),
//   - a file new to the report must clear --new-file-floor (new-code gate),
//   - every source file under the package's src/ must appear in the report at all
//     (a module no test loads is invisible to every percentage),
//   - a baseline file that vanished from the report fails unless exempted.
//
// Branch records are ignored on purpose: Node's lcov BRDA entries are keyed by
// function, not by branch site (measured: the untaken branch of an `if` was
// reported as taken, under the function's declaration line), so the global
// branch floor stays the gate for branches.
//
//   node scripts/coverage-ratchet.mjs <lcov> [--baseline <file>] [--package <dir>]
//                                     [--update] [--new-file-floor <pct>] [--root <dir>]
//
// Regenerate the baseline only after a complete run, and say why in the commit.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_PACKAGE = "packages/subq-harness";
export const DEFAULT_BASELINE = "packages/subq-harness/coverage-baseline.json";
export const DEFAULT_NEW_FILE_FLOOR = 80;

const SOURCE_EXT = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]);

/** The repo root this script lives in (scripts/ is directly under it). */
export function repoRoot(moduleUrl = import.meta.url) {
  return path.resolve(path.dirname(fileURLToPath(moduleUrl)), "..");
}

const toPosix = (p) => String(p).replace(/\\/g, "/");

/**
 * Line records from lcov text: Map<file, {hit, found}>.
 * DA lines are deduplicated by line number (the highest count wins), so a file
 * reported twice, or a checksum after the count, cannot inflate the totals.
 */
export function parseLcov(text) {
  const byFile = new Map();
  let current;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("SF:")) {
      current = byFile.get(line.slice(3)) ?? new Map();
      byFile.set(line.slice(3), current);
    } else if (line.startsWith("DA:") && current) {
      const [number, count] = line.slice(3).split(",");
      const n = Number(number);
      const c = Number(count);
      if (!Number.isInteger(n) || !Number.isFinite(c)) continue;
      current.set(n, Math.max(current.get(n) ?? 0, c));
    }
  }
  const out = new Map();
  for (const [file, lines] of byFile) {
    let hit = 0;
    for (const count of lines.values()) if (count > 0) hit += 1;
    out.set(file, { hit, found: lines.size });
  }
  return out;
}

/** A report path as a repo-relative path: `src/a.ts` and `pkg/src/a.ts` agree. */
export function normalizePath(file, pkg) {
  const clean = toPosix(file).replace(/^\.\//, "");
  const prefix = `${toPosix(pkg).replace(/\/$/, "")}/`;
  return clean.startsWith(prefix) ? clean : `${prefix}${clean}`;
}

/** Percent of executable lines hit; a file with no executable lines counts as full. */
export function percent({ hit, found }) {
  return found === 0 ? 100 : (100 * hit) / found;
}

const fmt = (pct) => `${pct.toFixed(2)}%`;

/** Every source file under dir, repo-relative and sorted. */
export function listSourceFiles(root, dir) {
  const abs = path.join(root, dir);
  if (!fs.existsSync(abs)) return [];
  const out = [];
  for (const entry of fs.readdirSync(abs, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (!SOURCE_EXT.has(path.extname(entry.name)) || entry.name.endsWith(".d.ts")) continue;
    out.push(toPosix(path.join(path.relative(root, entry.parentPath ?? entry.path), entry.name)));
  }
  return out.sort();
}

/**
 * Compare a coverage report against the baseline.
 * Returns { failures: [{kind, file, message}], notes: [string] }.
 */
export function compareCoverage({
  current,
  baseline,
  sourceFiles = [],
  exempt = {},
  newFileFloor = DEFAULT_NEW_FILE_FLOOR,
  exists = () => true,
}) {
  const failures = [];
  const notes = [];
  const recorded = baseline.files ?? {};
  for (const [file, now] of current) {
    const before = recorded[file];
    if (!before) {
      if (percent(now) < newFileFloor) {
        failures.push({ kind: "new", file, message: `${fmt(percent(now))} is below the new-file floor ${newFileFloor}%` });
      } else {
        notes.push(`new ${file} at ${fmt(percent(now))} (record it with --update)`);
      }
    } else if (percent(now) < percent(before) - 1e-9) {
      failures.push({ kind: "drop", file, message: `${fmt(percent(before))} -> ${fmt(percent(now))}` });
    }
  }
  const unloaded = new Set();
  for (const file of sourceFiles) {
    if (current.has(file) || exempt[file]) continue;
    unloaded.add(file);
    failures.push({ kind: "unloaded", file, message: "never loaded by the tests (no DA record in the report)" });
  }
  for (const file of Object.keys(recorded)) {
    if (current.has(file) || exempt[file] || unloaded.has(file)) continue;
    if (exists(file)) failures.push({ kind: "missing", file, message: "in the baseline but missing from the report" });
    else notes.push(`stale ${file} (file removed; --update drops it)`);
  }
  return { failures, notes };
}

/** One-line-per-finding report, then the verdict. */
export function formatReport(result, { files = 0, total = 100, baseline } = {}) {
  const lines = [`coverage ratchet: ${files} file(s), ${fmt(total)} lines${baseline ? ` (baseline ${baseline})` : ""}`];
  for (const note of result.notes) lines.push(`  note: ${note}`);
  for (const failure of result.failures) lines.push(`  FAIL ${failure.file}: ${failure.message}`);
  lines.push(result.failures.length === 0 ? "coverage ratchet: OK" : `coverage ratchet: FAILED (${result.failures.length})`);
  return lines.join("\n");
}

/** The baseline that records the current report, keeping exemptions. */
export function updateBaseline(baseline, current) {
  const files = {};
  for (const [file, { hit, found }] of [...current].sort(([a], [b]) => a.localeCompare(b))) files[file] = { hit, found };
  return { ...baseline, files };
}

/** Sum of the report's lines, for the header. */
export function totals(current) {
  let hit = 0;
  let found = 0;
  for (const file of current.values()) {
    hit += file.hit;
    found += file.found;
  }
  return { hit, found, percent: percent({ hit, found }) };
}

const USAGE =
  "usage: node scripts/coverage-ratchet.mjs <lcov> [--baseline <file>] [--package <dir>] [--update] [--new-file-floor <pct>] [--root <dir>]";

function main(argv) {
  let root = repoRoot();
  let lcovPath;
  let baselinePath = DEFAULT_BASELINE;
  let pkg = DEFAULT_PACKAGE;
  let update = false;
  let newFileFloor = DEFAULT_NEW_FILE_FLOOR;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") root = path.resolve(argv[++i]);
    else if (arg === "--baseline") baselinePath = argv[++i];
    else if (arg === "--package") pkg = argv[++i];
    else if (arg === "--new-file-floor") newFileFloor = Number(argv[++i]);
    else if (arg === "--update") update = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      return 0;
    } else if (arg.startsWith("--")) {
      console.error(`coverage ratchet: unknown option ${arg}\n${USAGE}`);
      return 2;
    } else if (lcovPath) {
      console.error(`coverage ratchet: unexpected argument ${arg}\n${USAGE}`);
      return 2;
    } else lcovPath = arg;
  }
  if (!lcovPath) {
    console.error(USAGE);
    return 2;
  }
  if (!Number.isFinite(newFileFloor) || newFileFloor < 0 || newFileFloor > 100) {
    console.error("coverage ratchet: --new-file-floor must be a percentage");
    return 2;
  }
  let text;
  try {
    text = fs.readFileSync(path.resolve(lcovPath), "utf8");
  } catch (error) {
    console.error(`coverage ratchet: cannot read ${lcovPath}: ${error.message}`);
    return 2;
  }
  const current = new Map();
  for (const [file, record] of parseLcov(text)) current.set(normalizePath(file, pkg), record);
  if (current.size === 0) {
    console.error(`coverage ratchet: no coverage records in ${lcovPath}`);
    return 2;
  }
  const resolvedBaseline = path.resolve(root, baselinePath);
  let baseline = {};
  if (fs.existsSync(resolvedBaseline)) {
    try {
      baseline = JSON.parse(fs.readFileSync(resolvedBaseline, "utf8"));
    } catch (error) {
      console.error(`coverage ratchet: cannot parse ${baselinePath}: ${error.message}`);
      return 2;
    }
  }
  if (update) {
    const next = updateBaseline(baseline, current);
    fs.writeFileSync(resolvedBaseline, `${JSON.stringify(next, null, 2)}\n`);
    const total = totals(current);
    console.log(`coverage ratchet: recorded ${current.size} file(s), ${fmt(total.percent)} lines -> ${baselinePath}`);
    for (const [file] of current) {
      if (percent(current.get(file)) < newFileFloor) console.log(`  warn: ${file} ${fmt(percent(current.get(file)))} is below the new-file floor ${newFileFloor}%`);
    }
    return 0;
  }
  const result = compareCoverage({
    current,
    baseline,
    sourceFiles: listSourceFiles(root, path.join(pkg, "src")),
    exempt: baseline.exempt ?? {},
    newFileFloor,
    exists: (file) => fs.existsSync(path.join(root, file)),
  });
  const total = totals(current);
  console.log(formatReport(result, { files: current.size, total: total.percent, baseline: fs.existsSync(resolvedBaseline) ? baselinePath : undefined }));
  return result.failures.length === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}

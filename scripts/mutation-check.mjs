#!/usr/bin/env node
// In-diff mutation check for CI: for every source file changed since a base,
// find its test file(s) by the repo's naming convention, mutate only the
// changed lines and fail when a mutant survives. A survivor on a line you
// touched means the change's tests cannot fail - the regression a coverage
// floor cannot see.
//
//   node scripts/mutation-check.mjs [--since <git-ref>] [--max-per-file <n>] [--no-fail]
//
// `--since` defaults to origin/main and the diff is taken from the merge-base,
// so unrelated commits on main do not count as changes. Files with no test are
// reported and skipped: a new module without a test is a separate gap.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { formatReport, mutate } from "./mutate.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Where a source tree keeps its tests. Longest source prefix wins. */
export const LAYOUT = [
  { source: "packages/subq-harness/src", test: "packages/subq-harness/test" },
  { source: "bin", test: "bin/test" },
  { source: "evals", test: "evals/test" },
  { source: "scripts", test: "scripts/test" },
  { source: "pots", test: "pots/test" },
  { source: "install", test: "install/test" },
];

const SOURCE_EXT = new Set([".ts", ".mjs", ".js"]);

/** The layout entry a repo-relative path belongs to, or undefined. */
export function layoutFor(file, layout = LAYOUT) {
  const best = layout
    .filter((l) => file === l.source || file.startsWith(`${l.source}/`))
    .sort((a, b) => b.source.length - a.source.length)[0];
  if (!best) return undefined;
  // A file already inside the test tree is not a source file.
  if (file.startsWith(`${best.test}/`)) return undefined;
  return best;
}

/** Changed repo-relative paths that are mutable source files. */
export function sourceFiles(changed, layout = LAYOUT) {
  return changed.filter((f) => SOURCE_EXT.has(path.extname(f)) && layoutFor(f, layout) !== undefined && !f.endsWith(".d.ts"));
}

/** Test files for a source file: `<base>.test.*` first, else `<base>-*.test.*`. */
export function testCandidates(root, file, layout = LAYOUT) {
  const entry = layoutFor(file, layout);
  if (!entry) return [];
  const base = path.basename(file, path.extname(file));
  const dir = path.join(root, entry.test);
  if (!fs.existsSync(dir)) return [];
  const all = fs.readdirSync(dir, { recursive: true }).map(String).filter((n) => /\.test\.[cm]?[jt]s$/.test(n));
  const exact = all.filter((n) => path.basename(n).startsWith(`${base}.test.`));
  const prefixed = all.filter((n) => path.basename(n).startsWith(`${base}-`) && n.includes(".test."));
  const picked = (exact.length ? exact : prefixed).sort();
  // Repo-relative with "/" on every OS, like the paths git reports.
  return picked.map((n) => path.posix.join(entry.test, n.split(path.sep).join("/")));
}

function git(root, args) {
  const r = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${(r.stderr ?? "").trim()}`);
  return r.stdout;
}

/**
 * Run the check. Returns {files, skipped, survivors, reports}: one entry per
 * changed source file, the ones with no test, every surviving mutant and the
 * human report lines per file.
 */
export function run({ root = ROOT, since = "origin/main", maxPerFile = 25, layout = LAYOUT } = {}) {
  const base = git(root, ["merge-base", since, "HEAD"]).trim();
  const changed = git(root, ["diff", "--name-only", base, "--"]).split("\n").filter(Boolean);
  const files = sourceFiles(changed, layout);
  const skipped = [];
  const survivors = [];
  const reports = [];
  for (const file of files) {
    const tests = testCandidates(root, file, layout);
    if (tests.length === 0) {
      skipped.push(file);
      continue;
    }
    const diff = git(root, ["diff", "-U0", base, "--", file]);
    const cmd = `node --test ${tests.map((t) => `"${path.join(root, t)}"`).join(" ")}`;
    const results = mutate({
      file: path.join(root, file),
      cmd,
      diff,
      max: maxPerFile,
      timeout: 120_000,
    });
    if (results.length === 0) continue;
    reports.push(formatReport(file, results, fs.readFileSync(path.join(root, file), "utf8")));
    survivors.push(...results.filter((r) => r.status === "survived").map((r) => ({ file, ...r })));
  }
  return { files, skipped, survivors, reports };
}

function main(argv) {
  const arg = (name, fallback) => {
    const at = argv.indexOf(`--${name}`);
    return at >= 0 ? argv[at + 1] : fallback;
  };
  const since = arg("since", "origin/main");
  let out;
  try {
    out = run({ since, maxPerFile: Number(arg("max-per-file", 25)) });
  } catch (error) {
    console.error(`mutation-check: ${error.message}`);
    return 2;
  }
  if (out.files.length === 0) {
    console.log(`mutation-check: no source files changed since ${since}`);
    return 0;
  }
  for (const report of out.reports) console.log(report);
  for (const file of out.skipped) console.log(`${file}: skipped (no test file found)`);
  console.log(`mutation-check: ${out.files.length} changed source file(s), ${out.survivors.length} surviving mutant(s)`);
  if (out.survivors.length && !argv.includes("--no-fail")) return 1;
  return 0;
}

if (process.argv[1]?.endsWith("mutation-check.mjs")) process.exit(main(process.argv.slice(2)));

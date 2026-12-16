#!/usr/bin/env node
// Report-only prose lint of tracked markdown with harper-cli (must be on PATH;
// CI installs it with scripts/ci/fetch-tool.mjs harper-cli). Always exits 0
// unless harper itself cannot run.
//
// Skipped: eval fixtures and the generated star-research shards (not prose we
// edit). Ignored rules: spell-check and the capitalization/split-word rules,
// which fire thousands of times on code identifiers, tool names and
// lower-case list items in these docs (7k of 7.2k lints on 2026-12-11).
// The remaining ~330 lints are style hints (en dashes, Oxford commas).
// To make it blocking later: fix or ignore the rest, then exit non-zero on count > 0.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";

const SKIP = [/^evals\/fixtures\//, /^docs\/research\/[^/]+\/stars\/shard-\d+\.md$/];
const IGNORE = [
  "SpellCheck",
  "SplitWords",
  "SentenceCapitalization",
  "UseTitleCase",
  "OrthographicConsistency",
  "LongSentences",
];

const files = execFileSync("git", ["ls-files", "*.md"], { encoding: "utf8" })
  .split("\n")
  .filter((f) => f && !SKIP.some((re) => re.test(f)));

const r = spawnSync(
  "harper-cli",
  ["lint", "--no-color", "--format", "compact", "--quiet", "--ignore", IGNORE.join(","), ...files],
  { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
);
if (r.error) {
  console.error(`docs-lint: cannot run harper-cli: ${r.error.message}`);
  process.exit(1);
}
const lints = r.stdout.split("\n").filter((l) => /^[^:]+:\d+:\d+: /.test(l));
process.stdout.write(r.stdout);
if (r.stderr) process.stderr.write(r.stderr);

const byRule = new Map();
for (const l of lints) {
  const rule = l.match(/^[^:]+:\d+:\d+: ([^:]+::[^:]+):/)?.[1] ?? "other";
  byRule.set(rule, (byRule.get(rule) ?? 0) + 1);
}
const lines = [
  `### Harper docs lint (report-only): ${lints.length} lint(s) in ${files.length} file(s)`,
  "",
  "| rule | count |",
  "|---|---|",
  ...[...byRule].sort((a, b) => b[1] - a[1]).map(([k, v]) => `| ${k} | ${v} |`),
];
console.log("\n" + lines.join("\n"));
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");

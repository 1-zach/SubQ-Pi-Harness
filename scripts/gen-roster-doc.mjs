#!/usr/bin/env node
// Generate docs/roster.md from the router roster (the RSI "docs generated from
// code" item). Run it after changing roster.ts; --check exits 1 when stale.
//
//   node scripts/gen-roster-doc.mjs           # write docs/roster.md
//   node scripts/gen-roster-doc.mjs --check   # fail if it is out of date
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { syncDoc } from "./lib/generated-doc.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const ROSTER_SOURCE = path.join(repo, "packages", "subq-harness", "src", "router", "roster.ts");
export const OUT = path.join(repo, "docs", "roster.md");

/** Pull DEFAULT_ROSTER's entries out of roster.ts (no TS import needed). */
export function parseRoster(source) {
  const start = source.indexOf("DEFAULT_ROSTER");
  const body = source.slice(start, source.indexOf("];", start));
  const entries = [];
  const entry = /\{\s*key:\s*"([^"]+)",\s*tier:\s*"([^"]+)",\s*provider:\s*"([^"]+)",\s*modelId:\s*"([^"]+)",\s*description:\s*"((?:[^"\\]|\\.)*)",\s*prior:\s*([\d.]+),/g;
  for (const m of body.matchAll(entry)) {
    entries.push({
      key: m[1],
      tier: m[2],
      provider: m[3],
      modelId: m[4],
      description: m[5].replace(/\\n/g, " ").replace(/\s+/g, " ").trim(),
      prior: Number(m[6]),
    });
  }
  return entries;
}

export function renderRoster(entries) {
  const lines = [
    "# Router roster",
    "",
    "Generated from `packages/subq-harness/src/router/roster.ts` by",
    "`scripts/gen-roster-doc.mjs` - edit the source, not this file.",
    "",
    `${entries.length} models, cheapest tier first. The prior is the router's starting`,
    "success probability before Snap scores the task.",
    "",
  ];
  for (const tier of ["cheap", "mid", "frontier"]) {
    const group = entries.filter((e) => e.tier === tier);
    if (group.length === 0) continue;
    lines.push(`## ${tier}`, "", "| key | model | prior | what it is for |", "|---|---|---|---|");
    for (const e of group) lines.push(`| \`${e.key}\` | \`${e.provider}/${e.modelId}\` | ${e.prior} | ${e.description.replace(/\|/g, "\\|")} |`);
    lines.push("");
  }
  return lines.join("\n");
}

function main() {
  const parsed = parseRoster(fs.readFileSync(ROSTER_SOURCE, "utf8"));
  if (parsed.length < 5) throw new Error(`parsed only ${parsed.length} roster entries`);
  process.exitCode = syncDoc({ file: OUT, text: renderRoster(parsed), check: process.argv.includes("--check"), label: "docs/roster.md" });
}


if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

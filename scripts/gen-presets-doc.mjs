#!/usr/bin/env node
// Generate docs/presets.md from the mode presets (the RSI "docs generated from
// code" item). Run after editing presets.ts; --check exits 1 when stale.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { syncDoc } from "./lib/generated-doc.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SOURCE = path.join(repo, "packages", "subq-harness", "src", "router", "presets.ts");
export const OUT = path.join(repo, "docs", "presets.md");

/** Read PRESETS (name, description, subqOnly, lock) and TIER3_CHOICES from source. */
export function parsePresets(source) {
  const lines = source.split("\n");
  const presets = [];
  for (let i = 0; i < lines.length; i++) {
    const name = /^\s*name:\s*"([^"]+)",\s*$/.exec(lines[i]);
    if (!name) continue;
    let description = "";
    let subqOnly = false;
    let lock = false;
    for (let j = i + 1; j < lines.length; j++) {
      if (/^\s*name:\s*"/.test(lines[j])) break;
      const d = /^\s*description:\s*"([^"]+)",?\s*$/.exec(lines[j]);
      if (d) description = d[1];
      if (/^\s*subqOnly:\s*true/.test(lines[j])) subqOnly = true;
      if (/^\s*lock:\s*true/.test(lines[j])) lock = true;
    }
    presets.push({ name: name[1], description, subqOnly, lock });
  }
  // [^}]* so a choice carrying extra fields (e.g. unavailable: true) is not
  // silently dropped from the generated doc.
  const tier3 = [...source.matchAll(/\{\s*key:\s*"([^"]+)",\s*label:\s*"([^"]+)"[^}]*\}/g)].map((m) => ({ key: m[1], label: m[2] }));
  return { presets, tier3 };
}

export function render({ presets, tier3 }) {
  return [
    "# Modes and presets",
    "",
    "Generated from `packages/subq-harness/src/router/presets.ts` by",
    "`scripts/gen-presets-doc.mjs` - edit the source, not this file.",
    "",
    "## Presets (`/harness-mode <preset>`)",
    "",
    "| preset | what it does | SubQ only | write-lock |",
    "|---|---|---|---|",
    ...presets.map((p) => `| \`${p.name}\` | ${p.description} | ${p.subqOnly ? "yes" : "-"} | ${p.lock ? "on" : "-"} |`),
    "",
    "## Frontier targets (`/tier3`)",
    "",
    "| key | label |",
    "|---|---|",
    ...tier3.map((t) => `| \`${t.key}\` | ${t.label} |`),
    "",
  ].join("\n");
}

function main() {
  const parsed = parsePresets(fs.readFileSync(SOURCE, "utf8"));
  if (parsed.presets.length < 3) throw new Error(`parsed only ${parsed.presets.length} presets`);
  process.exitCode = syncDoc({ file: OUT, text: render(parsed), check: process.argv.includes("--check"), label: "docs/presets.md" });
}


if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

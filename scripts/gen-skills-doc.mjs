#!/usr/bin/env node
// Generate docs/skills.md from the skills tree (the RSI "docs generated from
// code" item). Run after adding or renaming a skill; --check exits 1 when stale.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { syncDoc } from "./lib/generated-doc.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SOURCE = path.join(repo, "packages", "subq-harness", "skills");
export const OUT = path.join(repo, "docs", "skills.md");

/** The name and description of every skill, from the frontmatter of its SKILL.md. */
export function parseSkills(dir = SOURCE) {
  const skills = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(dir, entry.name, "SKILL.md");
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, "utf8");
    const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
    // A YAML value may continue on indented lines (a long description wrapped by hand or by a
    // formatter); they are joined, or the catalogue would show only the first line.
    const field = (key) => {
      const lines = block.split(/\r?\n/);
      const at = lines.findIndex((line) => line.startsWith(`${key}:`));
      if (at < 0) return undefined;
      const parts = [lines[at].slice(key.length + 1)];
      for (const line of lines.slice(at + 1)) {
        if (!/^\s+\S/.test(line)) break;
        parts.push(line);
      }
      return parts.join(" ").replace(/\s+/g, " ").trim().replace(/^["']|["']$/g, "");
    };
    skills.push({ dir: entry.name, name: field("name") ?? entry.name, description: field("description") ?? "" });
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

export function render(skills) {
  const rows = skills.map((s) => `| \`${s.name}\` | ${s.description.replace(/\|/g, "\\|")} |`);
  return [
    "# Skills",
    "",
    "Generated from `packages/subq-harness/skills/` by",
    "`scripts/gen-skills-doc.mjs` - edit the skills, not this file.",
    "",
    `${String(skills.length)} skills ship with the harness. Each is a directory with a SKILL.md the agent loads when it matches.`,
    "",
    "| skill | what it is for |",
    "|---|---|",
    ...rows,
    "",
    // Named and linked, never quoted: this material is CC BY-SA 4.0.
    "## CC BY-SA 4.0 skills (internal use only, never distribute)",
    "",
    "`skills-ccbysa/trailofbits/` holds twelve skills adapted from",
    "[trailofbits/skills](https://github.com/trailofbits/skills) under CC BY-SA 4.0.",
    "They are kept apart from everything else, are excluded from any npm package, and",
    "load only with `--extras trailofbits`. See that folder's README, NOTICE and",
    "LICENSE - this page never quotes them.",
    "",
  ].join("\n");
}

// Only when run as a script: importing this module (the tests do) must not
// write the doc and exit the test process before any test runs.
const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  const check = process.argv.includes("--check");
  const skills = parseSkills();
  if (skills.length === 0) {
    console.error("no skills found");
    process.exit(1);
  }
  process.exit(syncDoc({ file: OUT, text: render(skills), check, label: "docs/skills.md" }));
}

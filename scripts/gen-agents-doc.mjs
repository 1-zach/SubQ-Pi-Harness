#!/usr/bin/env node
// Generate docs/agents.md from the shipped agent definitions (the RSI "docs
// generated from code" item). Run after adding or changing one; --check exits 1
// when stale.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { syncDoc } from "./lib/generated-doc.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SOURCE = path.join(repo, "packages", "subq-harness", "agents");
export const OUT = path.join(repo, "docs", "agents.md");

/** The frontmatter fields the catalogue shows, per agent file, sorted by name. */
export function parseAgents(dir = SOURCE) {
  const agents = [];
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
    const text = fs.readFileSync(path.join(dir, file), "utf8");
    const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
    const field = (key) => new RegExp(`^${key}:\\s*(.+)$`, "m").exec(block)?.[1]?.trim().replace(/^["']|["']$/g, "");
    agents.push({
      file,
      name: field("name") ?? file.replace(/\.md$/, ""),
      display: field("display_name") ?? field("name") ?? file,
      description: field("description") ?? "",
      model: field("model") ?? "inherit",
      thinking: field("thinking") ?? "-",
      tools: field("tools") ?? "-",
      ...(/^permissions:\s*(.+)$/m.exec(block)?.[1] ? { permissions: /^permissions:\s*(.+)$/m.exec(block)[1].trim() } : {}),
    });
  }
  return agents;
}

export function render(agents) {
  const rows = agents.map(
    (a) =>
      `| \`${a.name}\` | ${a.display} | ${a.description.replace(/\|/g, "\\|")} | \`${a.model}\` | ${a.thinking} | ${a.permissions ?? "full"} | \`${a.tools}\` |`,
  );
  return [
    "# Shipped agents",
    "",
    "Generated from `packages/subq-harness/agents/` by",
    "`scripts/gen-agents-doc.mjs` - edit the agent files, not this file.",
    "",
    `${String(agents.length)} agent definitions ship with the harness. A pin of \`subq-router/auto\` means the router decides.`,
    "",
    "| agent | shown as | what it is for | model | thinking | permissions | tools |",
    "|---|---|---|---|---|---|---|",
    ...rows,
    "",
  ].join("\n");
}

// Only when run as a script: importing this module (the tests do) must not
// write the doc and exit the test process before any test runs.
const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  const check = process.argv.includes("--check");
  const agents = parseAgents();
  if (agents.length === 0) {
    console.error("no agents found");
    process.exit(1);
  }
  process.exit(syncDoc({ file: OUT, text: render(agents), check, label: "docs/agents.md" }));
}

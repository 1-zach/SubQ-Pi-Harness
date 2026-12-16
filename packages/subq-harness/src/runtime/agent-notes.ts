// Agent notes: .pi/notes/{todo,decisions,findings}.md re-injected after a
// compaction, so the things an agent must not lose are in the next request
// even though the summary may have dropped them. Opt-in (PI_SUBQ_NOTES=1),
// size-capped, and bounded per file so one huge note cannot flood the context.

import * as fs from "node:fs";
import * as path from "node:path";

export const NOTE_FILES = ["todo", "decisions", "findings"] as const;
export const NOTES_MARKER = "<!-- subq-notes -->";

export interface AgentNotes {
  /** The section to inject, or "" when there is nothing. */
  text: string;
  chars: number;
  included: string[];
  /** Files that existed but did not fit the budget. */
  skipped: string[];
}

/**
 * Read `.pi/notes/<name>.md` under `dir`. Each file keeps at most
 * `maxPerFile` characters and the section at most `maxTotal`; files are taken
 * in the fixed order todo, decisions, findings.
 */
export function readAgentNotes(dir: string, options: { maxPerFile?: number; maxTotal?: number } = {}): AgentNotes {
  const maxPerFile = Math.max(0, options.maxPerFile ?? 2_000);
  const maxTotal = Math.max(0, options.maxTotal ?? 6_000);
  const included: string[] = [];
  const skipped: string[] = [];
  const parts: string[] = [];
  let chars = 0;
  for (const name of NOTE_FILES) {
    const file = path.join(dir, ".pi", "notes", `${name}.md`);
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8").trim();
    } catch {
      continue; // not there
    }
    if (!text) continue;
    const budget = Math.min(maxPerFile, maxTotal - chars);
    if (budget <= 0) {
      skipped.push(`${name}.md`);
      continue;
    }
    const bounded = text.length > budget ? `${text.slice(0, Math.max(0, budget - 1))}…` : text;
    parts.push(`### ${name}.md\n${bounded}`);
    included.push(`${name}.md`);
    chars += bounded.length;
  }
  if (parts.length === 0) return { text: "", chars: 0, included, skipped };
  return { text: `## SESSION NOTES (re-injected after compaction)\n\n${parts.join("\n\n")}`, chars, included, skipped };
}

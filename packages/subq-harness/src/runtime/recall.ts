// Recall from spilled tool results: when a long session's old results were
// cleared or truncated, the full text is on disk (see spill.ts). This searches
// those files with a bounded answer, so an agent can get a fact back without
// re-running a command that may not be safe to repeat.

import * as fs from "node:fs";
import * as path from "node:path";

export interface RecallMatch {
  file: string;
  line: number;
  text: string;
}

export interface RecallResult {
  matches: RecallMatch[];
  filesScanned: number;
  filesMatched: number;
  /** True when a bound stopped the search early. */
  truncated: boolean;
}

export interface RecallOptions {
  /** Literal text, or a regular expression when `regex` is true. */
  query: string;
  regex?: boolean;
  /** Only this spill file (a basename from the marker). */
  handle?: string;
  maxFiles?: number;
  maxMatches?: number;
  /** Characters kept per matching line. */
  maxLineChars?: number;
}

const clamp = (value: number, lo: number, hi: number, fallback: number) => (Number.isFinite(value) ? Math.max(lo, Math.min(hi, value)) : fallback);

/** Newest-first spill files (the marker names them by basename). */
export function listSpills(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".log"))
      .sort()
      .reverse()
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

/**
 * Search the spill files in `dir`. Never escapes it: a handle is a basename in
 * that directory. Every bound is explicit in the result's `truncated` flag.
 */
export function recallFromSpills(dir: string, options: RecallOptions): RecallResult {
  const files = options.handle ? listSpills(dir).filter((f) => path.basename(f) === path.basename(options.handle!)) : listSpills(dir);
  return recallFromFiles(files, options);
}

/** The same bounded search over an explicit file list (spills, the router log, ...). */
export function recallFromFiles(files: readonly string[], options: RecallOptions): RecallResult {
  const maxFiles = clamp(options.maxFiles ?? 50, 1, 500, 50);
  const maxMatches = clamp(options.maxMatches ?? 20, 1, 200, 20);
  const maxLineChars = clamp(options.maxLineChars ?? 300, 40, 2_000, 300);
  const query = String(options.query ?? "");
  if (!query) throw new Error("recall needs a query");
  let test: (line: string) => boolean;
  if (options.regex) {
    const re = new RegExp(query, "i");
    test = (line) => re.test(line);
  } else {
    const needle = query.toLowerCase();
    test = (line) => line.toLowerCase().includes(needle);
  }
  const result: RecallResult = { matches: [], filesScanned: 0, filesMatched: 0, truncated: false };
  for (const file of files) {
    if (result.filesScanned >= maxFiles) {
      result.truncated = true;
      break;
    }
    result.filesScanned += 1;
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    let matchedFile = false;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (!test(line)) continue;
      matchedFile = true;
      if (result.matches.length >= maxMatches) {
        result.truncated = true;
        break;
      }
      result.matches.push({ file: path.basename(file), line: i + 1, text: line.length > maxLineChars ? `${line.slice(0, maxLineChars)}…` : line });
    }
    if (matchedFile) result.filesMatched += 1;
    if (result.matches.length >= maxMatches) {
      result.truncated = true;
      break;
    }
  }
  return result;
}

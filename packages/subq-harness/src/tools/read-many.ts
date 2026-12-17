// `read_many`: one call that reads several files (or a directory / glob) and
// returns numbered contents under a token cap, plus a manifest of what was
// skipped and why. The point is actions per call: the fleet study shows nearly
// every call re-reads ~1.1M tokens of context to do one small read.

import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "coverage", ".next", ".turbo", ".cache"]);
const MAX_ENTRIES = 50;
const MAX_TOKENS_CAP = 100_000;

export interface ReadEntry {
  path: string;
  text: string;
  lines: number;
  truncated: boolean;
}

export interface ReadManyResult {
  files: ReadEntry[];
  skipped: Array<{ path: string; reason: string }>;
  totalChars: number;
  truncated: boolean;
}

function globToRegex(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") {
        i++;
        re += "(?:.*/)?";
      } else re += ".*";
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

function walk(dir: string, root: string, out: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".")) walk(abs, root, out);
    } else if (entry.isFile()) out.push(path.relative(root, abs).split(path.sep).join("/"));
  }
}

/** Resolve entries (files, directories, globs) to sorted repo-relative paths. */
export function expandPaths(root: string, entries: readonly string[]): string[] {
  const found = new Set<string>();
  for (const raw of entries) {
    const entry = String(raw ?? "").trim();
    if (!entry) continue;
    const abs = path.resolve(root, entry);
    if (!abs.startsWith(path.resolve(root) + path.sep) && abs !== path.resolve(root)) continue; // never outside the tree
    let stat: fs.Stats | undefined;
    try {
      stat = fs.statSync(abs);
    } catch {
      stat = undefined;
    }
    if (stat?.isFile()) {
      found.add(path.relative(root, abs).split(path.sep).join("/"));
    } else if (stat?.isDirectory()) {
      const files: string[] = [];
      walk(abs, root, files);
      for (const f of files) found.add(f);
    } else if (/[*?]/.test(entry)) {
      const files: string[] = [];
      walk(root, root, files);
      const re = globToRegex(entry.replace(/\\/g, "/"));
      for (const f of files) if (re.test(f)) found.add(f);
    }
  }
  return [...found].sort();
}

const number = (text: string): string => text.split("\n").map((line, i) => `${String(i + 1).padStart(5)}\t${line}`).join("\n");

/** Read the resolved files under a character budget (maxTokens x 4). */
export function readMany(root: string, entries: readonly string[], options: { maxTokens?: number } = {}): ReadManyResult {
  const maxTokens = Math.max(1_000, Math.min(MAX_TOKENS_CAP, Math.floor(Number(options.maxTokens) || 25_000)));
  const maxChars = maxTokens * 4;
  const result: ReadManyResult = { files: [], skipped: [], totalChars: 0, truncated: false };
  for (const rel of expandPaths(root, entries)) {
    if (result.files.length >= MAX_ENTRIES) {
      result.skipped.push({ path: rel, reason: `more than ${MAX_ENTRIES} files` });
      result.truncated = true;
      continue;
    }
    const abs = path.join(root, rel);
    let size = 0;
    try {
      size = fs.statSync(abs).size;
    } catch {
      result.skipped.push({ path: rel, reason: "unreadable" });
      continue;
    }
    const remaining = maxChars - result.totalChars;
    if (remaining < 200) {
      result.skipped.push({ path: rel, reason: "token budget" });
      result.truncated = true;
      continue;
    }
    let buffer: Buffer;
    try {
      buffer = fs.readFileSync(abs);
    } catch {
      result.skipped.push({ path: rel, reason: "unreadable" });
      continue;
    }
    if (buffer.subarray(0, 8192).includes(0)) {
      result.skipped.push({ path: rel, reason: `binary (${size} bytes)` });
      continue;
    }
    const text = buffer.toString("utf8");
    let keep = Math.min(text.length, remaining);
    // Slice by UTF-16 unit, but never between a surrogate pair: half an emoji
    // is not a character, and the model would see a lone surrogate.
    const last = text.charCodeAt(keep - 1);
    if (keep < text.length && last >= 0xd800 && last <= 0xdbff) keep -= 1;
    const truncated = keep < text.length;
    const slice = truncated ? text.slice(0, keep) : text;
    result.files.push({ path: rel, text: slice, lines: slice.split("\n").length, truncated });
    result.totalChars += slice.length;
    if (truncated) result.truncated = true;
  }
  return result;
}

/** The text the model sees: numbered contents, then the manifest. */
export function renderReadMany(result: ReadManyResult): string {
  const parts = result.files.map((f) => `## ${f.path}${f.truncated ? " (truncated)" : ""}\n${number(f.text)}`);
  const manifest = result.skipped.length
    ? ["", "Skipped:", ...result.skipped.map((s) => `- ${s.path}: ${s.reason}`)]
    : [];
  return [...parts, ...manifest, "", `Read ${result.files.length} file(s), ~${Math.ceil(result.totalChars / 4)} tokens${result.truncated ? " (truncated)" : ""}.`].join("\n");
}

/** Register `read_many` (on by default; PI_SUBQ_READ_MANY=0 disables). */
export function registerReadManyTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "read_many",
    label: "Read many",
    description:
      "Read several files (paths, directories or globs) in ONE call: numbered contents under a token cap, plus a manifest of what was skipped and why. Prefer it over several small read calls.",
    parameters: Type.Object({
      paths: Type.Array(Type.String(), { description: "Files, directories or globs (relative to the working directory)." }),
      maxTokens: Type.Optional(Type.Number({ description: "Approximate cap on the returned text (default 25000, max 100000)." })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = readMany(ctx.cwd, params.paths.slice(0, MAX_ENTRIES), { maxTokens: params.maxTokens });
      return { content: [{ type: "text" as const, text: renderReadMany(result) }], details: { files: result.files.map((f) => f.path), skipped: result.skipped, totalChars: result.totalChars, truncated: result.truncated } };
    },
  });
}

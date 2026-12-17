#!/usr/bin/env node
// Check an audit note's claims against the repository it audits.
//
//   node scripts/check-audit-note.mjs <note.md> --root <dir> [--prefix <dir>]
//
// The bullets of "## Files read whole" are `- \`path\` (N) - ...`. Each path must exist under the root, and when a
// line count is written it must be the file's real count: a note that says (919) for a 900-line file is a claim
// nobody checked. A file named both as read and under "## Not read" is an error too. Exit 1 on an error, 0 when
// only warnings; a bullet without a count is a warning, not an error (older notes have none).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { lineCount } from "./audit-coverage.mjs";

function usage(message) {
  console.error(`${message}\nusage: node scripts/check-audit-note.mjs <note.md> --root <dir> [--prefix <dir>]`);
  process.exit(2);
}

/** The text of a `## <title>` section, up to the next `## ` heading, or null. */
export function noteSection(text, title) {
  const head = new RegExp(`^##\\s+${title}\\b.*$`, "im").exec(text);
  if (head === null) return null;
  const rest = text.slice(head.index + head[0].length);
  const end = rest.search(/^##\s/m);
  return end === -1 ? rest : rest.slice(0, end);
}

/**
 * Every problem of `text` read against `root`: `errors` are wrong claims (a missing file, a wrong line
 * count, a file both read and not read), `warnings` are weak claims (no count, listed twice, a base
 * name that the note's Not read section also names). `prefix` is where the note's paths start when it
 * writes them relative to the audited area rather than the repository root (e.g. packages/core/src).
 */
export function checkNote(text, root, prefix = "") {
  const errors = [];
  const warnings = [];
  const base = path.resolve(root);
  const area = prefix === "" ? base : path.resolve(base, prefix);
  const read = noteSection(text, "Files read whole");
  if (read === null) return { errors: ["no '## Files read whole' section"], warnings };
  const notRead = noteSection(text, "Not read") ?? "";
  const notReadNames = new Set([...notRead.matchAll(/`([^`]+)`/g)].map((match) => match[1]));
  const seen = new Set();
  for (const [, rel, count] of read.matchAll(/^-\s+`([^`]+)`(?:\s*\((\d+)\))?/gm)) {
    if (seen.has(rel)) warnings.push(`${rel}: listed twice`);
    seen.add(rel);
    const full = path.resolve(area, rel);
    if (!full.startsWith(`${base}${path.sep}`)) {
      errors.push(`${rel}: outside the root`);
      continue;
    }
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      errors.push(`${rel}: not under the root`);
      continue;
    }
    if (!stat.isFile()) {
      errors.push(`${rel}: not a file`);
      continue;
    }
    if (count === undefined) {
      warnings.push(`${rel}: no line count`);
    } else if (lineCount(full) !== Number(count)) {
      errors.push(`${rel}: note says ${count} lines, the file has ${lineCount(full)}`);
    }
    if (notReadNames.has(rel)) errors.push(`${rel}: named as read and under Not read`);
    else if (notReadNames.has(path.basename(rel))) warnings.push(`${rel}: its base name is under Not read`);
  }
  return { errors, warnings };
}

function main() {
  const argv = process.argv.slice(2);
  let root = null;
  let prefix = "";
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") {
      root = argv[++i];
      if (root === undefined) usage("--root needs a value");
    } else if (arg === "--prefix") {
      prefix = argv[++i];
      if (prefix === undefined) usage("--prefix needs a value");
    } else if (arg.startsWith("--")) {
      usage(`unknown option ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  const noteFile = positional[0];
  if (noteFile === undefined) usage("a note file is required");
  if (root === null) usage("--root is required");
  const { errors, warnings } = checkNote(fs.readFileSync(noteFile, "utf8"), root, prefix);
  for (const warning of warnings) console.log(`warning: ${warning}`);
  for (const error of errors) console.error(`error: ${error}`);
  if (errors.length > 0) process.exitCode = 1;
  else console.log(`${path.basename(noteFile)}: ${warnings.length} warning(s), no error`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

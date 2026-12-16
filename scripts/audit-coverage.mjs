#!/usr/bin/env node
// Which source files a docs/audit note has covered, and which it has not.
//
//   node scripts/audit-coverage.mjs <root>... [--notes <dir>] [--notes-prefix <p>] [--ext ts,js,mjs] [--json] [--quiet] [--stale]
//
// For each root it walks every file with one of the extensions and asks whether its BASE NAME appears in some note in
// the notes directory (a note names the files it read). That is the check an auditor would otherwise do by hand while auditing a repo
// file by file, so it is here instead: it says what is left to read, and it never fails - 0 always, whatever the count.
//
// With --stale it also names the files the notes talk about that no root still has - a note that drifted when a file was
// renamed or deleted. That is the other half of keeping an audit honest.
//
// The notes directory is <repo>/docs/audit unless --notes says otherwise, so it works for another repo's notes too.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");

export function walk(root, extensions, skip = new Set(["node_modules", ".git", "dist", ".wrangler", ".open-next", "runs"])) {
  const out = [];
  const visit = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) visit(full);
      } else if (entry.isFile() && extensions.some((e) => entry.name.endsWith(e))) {
        out.push(full);
      }
    }
  };
  visit(root);
  return out.sort();
}

export function notesText(dir, prefix = "") {
  let files;
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".md") && f.startsWith(prefix));
  } catch {
    return "";
  }
  return files.map((f) => fs.readFileSync(path.join(dir, f), "utf8")).join("\n");
}

/**
 * The file names a note mentions: anything that looks like a source file name. Heuristic on purpose - a glob like
 * `*.test.ts` or a package name like `postgres.js` can slip in, so a stale entry is something to look at, not a verdict.
 */
export function mentioned(notes) {
  const found = notes.match(/[A-Za-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|py|sh|sql|yml|yaml|gd)\b/g) ?? [];
  return [...new Set(found.filter((name) => !name.startsWith(".")))].sort();
}

/** The mentioned names no file under the roots has (a note that drifted). */
export function stale(roots, extensions, notes) {
  const have = new Set(roots.flatMap((root) => walk(root, extensions)).map((f) => path.basename(f)));
  return mentioned(notes).filter((name) => !have.has(name));
}

/** The files of `root` whose base name is not in the notes. */
export function uncovered(root, extensions, notes) {
  return walk(root, extensions).filter((file) => !notes.includes(path.basename(file)));
}

/**
 * The same coverage grouped by the first path segment under `root` (`.` for files at its top), with the most
 * uncovered first: on a 2,000-file repo the per-file list is a wall, and where the gap is is the question.
 */
export function byDirectory(root, extensions, notes) {
  const groups = new Map();
  for (const file of walk(root, extensions)) {
    const rel = path.relative(root, file);
    const key = rel.includes(path.sep) ? rel.split(path.sep)[0] : ".";
    const group = groups.get(key) ?? { dir: key, total: 0, covered: 0, uncovered: 0 };
    group.total += 1;
    if (notes.includes(path.basename(file))) group.covered += 1;
    else group.uncovered += 1;
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => b.uncovered - a.uncovered || a.dir.localeCompare(b.dir));
}

function main(argv) {
  const roots = [];
  let notesDir = path.join(repo, "docs", "audit");
  let extensions = [".ts", ".js", ".mjs"];
  let json = false;
  let quiet = false;
  let staleToo = false;
  let groupsToo = false;
  let prefix = "";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--notes") notesDir = path.resolve(argv[++i]);
    else if (arg === "--ext") extensions = argv[++i].split(",").map((e) => (e.startsWith(".") ? e : `.${e}`));
    else if (arg === "--json") json = true;
    else if (arg === "--quiet") quiet = true;
    else if (arg === "--stale") staleToo = true;
    else if (arg === "--groups") groupsToo = true;
    else if (arg === "--notes-prefix") prefix = argv[++i];
    else roots.push(path.resolve(arg));
  }
  if (!roots.length) roots.push(repo);
  const notes = notesText(notesDir, prefix);
  const report = roots.map((root) => {
    const all = walk(root, extensions);
    const left = uncovered(root, extensions, notes);
    return { root, total: all.length, covered: all.length - left.length, uncovered: left };
  });
  const grouped = groupsToo ? report.map((r) => ({ root: r.root, groups: byDirectory(r.root, extensions, notes) })) : [];
  const drifted = staleToo ? stale(roots, extensions, notes) : [];
  if (json) {
    if (!staleToo && !groupsToo) console.log(JSON.stringify(report, null, 2));
    else console.log(JSON.stringify({ roots: report, ...(staleToo ? { stale: drifted } : {}), ...(groupsToo ? { groups: grouped } : {}) }, null, 2));
    return;
  }
  for (const r of report) {
    console.log(`${r.root}: ${r.covered}/${r.total} covered by notes in ${notesDir}`);
    if (!quiet) for (const file of r.uncovered) console.log(`  not noted: ${path.relative(r.root, file)}`);
  }
  for (const g of grouped) {
    console.log(`by directory under ${g.root}:`);
    for (const row of g.groups) console.log(`  ${row.dir}: ${row.covered}/${row.total} covered (${row.uncovered} left)`);
  }
  if (staleToo) {
    console.log(`${drifted.length} name(s) in the notes that no file under the roots has`);
    for (const name of drifted) console.log(`  stale: ${name}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));

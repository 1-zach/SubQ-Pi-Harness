#!/usr/bin/env node
// Which source files a docs/audit note has covered, and which it has not.
//
//   node scripts/audit-coverage.mjs <root>... [--notes <dir>] [--notes-prefix <p>] [--ext ts,js,mjs] [--json] [--quiet] [--stale] [--groups] [--weak] [--next] [--unread <prefix>] [--baseline <file>] [--save-baseline <file>]
//
// For each root it walks every file with one of the extensions and asks whether its BASE NAME appears in some note in
// the notes directory (a note names the files it read). That is the check an auditor would otherwise do by hand while auditing a repo
// file by file, so it is here instead: it says what is left to read, and it never fails - 0 always, whatever the count.
// A name in a note's "## Not read" section does NOT count: that section exists to say the file was not read, and counting
// it made a note look like coverage it never had.
//
// With --weak it also names the covered files whose match is only a base name another file of the root
// shares and no note names a longer unique path for: a note that writes only `service.ts` may have meant
// another folder's service.ts, so those matches are worth re-reading before an area is called covered.
// The weak list uses the same text as `uncovered` (a note's Not read section does not count), and it is
// printed even with --quiet: asking for it is asking for the detail.
//
// With --next it ranks the unread files by directory on unread lines (the top 10), so the next audit slice is
// the biggest read left rather than a guess: the per-file list says what is left, this says where to start.
// With --unread <prefix> it lists the unread files under that path prefix with their line counts (heaviest first),
// which is how a slice is picked without cross-checking the folder by hand; an empty prefix lists every root's.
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
 * A note's text without its "## Not read" sections (a section runs to the next `## ` heading). Names there are not
 * coverage - the section says they were not read - so `uncovered` and `byDirectory` are given this, while `stale` keeps
 * the full text (a file named only as not-read can still have drifted).
 */
export function withoutNotRead(notes) {
  const kept = [];
  let skipping = false;
  for (const line of notes.split("\n")) {
    if (/^#{1,2}\s/.test(line)) skipping = /^##\s+Not read\b/i.test(line);
    if (!skipping) kept.push(line);
  }
  return kept.join("\n");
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

/** `file` relative to `root` with `/` separators on every OS, so output, baselines and prefixes read the same on Windows. */
export function relPosix(root, file) {
  return path.relative(root, file).split(path.sep).join("/");
}

/** The files of `root` whose base name is not in the notes. */
export function uncovered(root, extensions, notes) {
  return walk(root, extensions).filter((file) => !notes.includes(path.basename(file)));
}

/**
 * The covered files whose match is only a base name that more than one file of `root` shares:
 * a note naming only `service.ts` may have meant another folder's file. A file stops being weak
 * once a note names its shortest trailing path that no other file of the root shares (e.g.
 * `identity/shared/index.ts` when two folders have a `shared/index.ts`).
 */
export function weakCovered(root, extensions, notes) {
  const files = walk(root, extensions);
  const counts = suffixCounts(files, root);
  return files
    .filter((file) => {
      const rel = relPosix(root, file);
      const base = path.basename(file);
      if (!notes.includes(base)) return false;
      const unique = shortestUniqueSuffix(rel, counts);
      // With no longer suffix to offer (a shallow root) a shared base name stays a weak match.
      if (unique === base) return (counts.get(base) ?? 0) > 1;
      return !notes.includes(unique);
    })
    .map((file) => relPosix(root, file));
}

/** Every trailing path segment of every file, counted, so a shared name can be told from a unique one. */
function suffixCounts(files, root) {
  const counts = new Map();
  for (const file of files) {
    const parts = relPosix(root, file).split("/");
    for (let n = 1; n <= parts.length; n += 1) {
      const suffix = parts.slice(-n).join("/");
      counts.set(suffix, (counts.get(suffix) ?? 0) + 1);
    }
  }
  return counts;
}

/** The shortest trailing segment of `rel` (at least one) that only this file has. */
function shortestUniqueSuffix(rel, counts) {
  const parts = rel.split("/");
  for (let n = 1; n <= parts.length; n += 1) {
    const suffix = parts.slice(-n).join("/");
    if (counts.get(suffix) === 1) return suffix;
  }
  return rel;
}

/**
 * The same coverage grouped by the first path segment under `root` (`.` for files at its top), with the most
 * uncovered first: on a 2,000-file repo the per-file list is a wall, and where the gap is is the question.
 */
export function byDirectory(root, extensions, notes) {
  const groups = new Map();
  for (const file of walk(root, extensions)) {
    const rel = relPosix(root, file);
    const key = rel.includes("/") ? rel.split("/")[0] : ".";
    const group = groups.get(key) ?? { dir: key, total: 0, covered: 0, uncovered: 0 };
    group.total += 1;
    if (notes.includes(path.basename(file))) group.covered += 1;
    else group.uncovered += 1;
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => b.uncovered - a.uncovered || a.dir.localeCompare(b.dir));
}

/** The lines of a text file, counting a last line without a newline. A file that cannot be read is 0. */
export function lineCount(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return 0;
  }
  if (text.length === 0) return 0;
  const breaks = text.split("\n").length - 1;
  return text.endsWith("\n") ? breaks : breaks + 1;
}

/**
 * The unread files grouped by their own directory (relative to `root`), heaviest first by unread lines: the
 * per-file list says what is left, this says which folder to read next. `limit` slices at most (10 by default).
 */
export function nextSlices(root, extensions, notes, limit = 10) {
  const groups = new Map();
  for (const file of uncovered(root, extensions, notes)) {
    const dir = path.posix.dirname(relPosix(root, file)) || ".";
    const group = groups.get(dir) ?? { dir, files: 0, lines: 0 };
    group.files += 1;
    group.lines += lineCount(file);
    groups.set(dir, group);
  }
  return [...groups.values()]
    .sort((a, b) => b.lines - a.lines || b.files - a.files || a.dir.localeCompare(b.dir))
    .slice(0, limit);
}

/**
 * The unread files under a path `prefix`, relative and with their line counts, heaviest first: a slice is
 * picked from this list (the prefix names the folder). An empty prefix lists every unread file of the root.
 */
export function unreadFiles(root, extensions, notes, prefix = "") {
  const p = prefix.replace(/\/+$/, "");
  const keep = (file) => p === "" || file === p || file.startsWith(`${p}/`);
  return uncovered(root, extensions, notes)
    .map((file) => ({
      file: relPosix(root, file),
      lines: lineCount(file),
    }))
    .filter((entry) => keep(entry.file))
    .sort((a, b) => b.lines - a.lines || a.file.localeCompare(b.file));
}

/** The covered files of `root`, relative and sorted: the set a baseline records. */
export function coveredPaths(root, extensions, notes) {
  return walk(root, extensions)
    .filter((file) => notes.includes(path.basename(file)))
    .map((file) => relPosix(root, file))
    .sort();
}

/**
 * What changed since a baseline (an array of relative covered paths): files newly covered and files the
 * baseline had that no note names any more - the second list is how a note lost to an overwrite shows up.
 */
export function baselineDiff(root, extensions, notes, baseline) {
  const now = new Set(coveredPaths(root, extensions, notes));
  const before = new Set(baseline);
  return {
    added: [...now].filter((file) => !before.has(file)).sort(),
    removed: [...before].filter((file) => !now.has(file)).sort(),
  };
}

function main(argv) {
  const roots = [];
  let notesDir = path.join(repo, "docs", "audit");
  let extensions = [".ts", ".js", ".mjs"];
  let json = false;
  let quiet = false;
  let staleToo = false;
  let groupsToo = false;
  let weakToo = false;
  let nextToo = false;
  let unreadPrefix = null;
  let baselineFile = null;
  let saveBaselineFile = null;
  let prefix = "";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--notes") notesDir = path.resolve(argv[++i]);
    else if (arg === "--ext") extensions = argv[++i].split(",").map((e) => (e.startsWith(".") ? e : `.${e}`));
    else if (arg === "--json") json = true;
    else if (arg === "--quiet") quiet = true;
    else if (arg === "--stale") staleToo = true;
    else if (arg === "--groups") groupsToo = true;
    else if (arg === "--weak") weakToo = true;
    else if (arg === "--next") nextToo = true;
    else if (arg === "--unread") unreadPrefix = argv[++i] ?? "";
    else if (arg === "--baseline") baselineFile = path.resolve(argv[++i]);
    else if (arg === "--save-baseline") saveBaselineFile = path.resolve(argv[++i]);
    else if (arg === "--notes-prefix") prefix = argv[++i];
    else roots.push(path.resolve(arg));
  }
  if (!roots.length) roots.push(repo);
  const notes = notesText(notesDir, prefix);
  const coverage = withoutNotRead(notes);
  const report = roots.map((root) => {
    const all = walk(root, extensions);
    const left = uncovered(root, extensions, coverage);
    return { root, total: all.length, covered: all.length - left.length, uncovered: left };
  });
  const grouped = groupsToo ? report.map((r) => ({ root: r.root, groups: byDirectory(r.root, extensions, coverage) })) : [];
  const drifted = staleToo ? stale(roots, extensions, notes) : [];
  const weak = weakToo ? report.map((r) => ({ root: r.root, files: weakCovered(r.root, extensions, coverage) })) : [];
  const next = nextToo ? report.map((r) => ({ root: r.root, slices: nextSlices(r.root, extensions, coverage) })) : [];
  const unread = unreadPrefix !== null ? report.map((r) => ({ root: r.root, files: unreadFiles(r.root, extensions, coverage, unreadPrefix) })) : [];
  let saved = null;
  if (saveBaselineFile !== null) {
    saved = Object.fromEntries(roots.map((root) => [root, coveredPaths(root, extensions, coverage)]));
    fs.mkdirSync(path.dirname(saveBaselineFile), { recursive: true });
    fs.writeFileSync(saveBaselineFile, `${JSON.stringify(saved, null, 2)}\n`);
  }
  let baseline = null;
  if (baselineFile !== null) {
    const read = JSON.parse(fs.readFileSync(baselineFile, "utf8"));
    baseline = roots.map((root) => {
      const before = Array.isArray(read) ? read : (read[root] ?? []);
      return { root, ...baselineDiff(root, extensions, coverage, before) };
    });
  }
  if (json) {
    if (!staleToo && !groupsToo && !weakToo && !nextToo && unreadPrefix === null && baseline === null) console.log(JSON.stringify(report, null, 2));
    else console.log(JSON.stringify({ roots: report, ...(staleToo ? { stale: drifted } : {}), ...(groupsToo ? { groups: grouped } : {}), ...(weakToo ? { weak } : {}), ...(nextToo ? { next } : {}), ...(unreadPrefix !== null ? { unread } : {}), ...(baseline !== null ? { baseline } : {}) }, null, 2));
    return;
  }
  for (const r of report) {
    console.log(`${r.root}: ${r.covered}/${r.total} covered by notes in ${notesDir}`);
    if (!quiet) for (const file of r.uncovered) console.log(`  not noted: ${relPosix(r.root, file)}`);
  }
  for (const g of grouped) {
    console.log(`by directory under ${g.root}:`);
    for (const row of g.groups) console.log(`  ${row.dir}: ${row.covered}/${row.total} covered (${row.uncovered} left)`);
  }
  if (weakToo) {
    for (const w of weak) {
      console.log(`weak (shared base name) under ${w.root}: ${w.files.length}`);
      for (const file of w.files) console.log(`  weak: ${file}`);
    }
  }
  if (nextToo) {
    for (const n of next) {
      console.log(`next by unread lines under ${n.root}:`);
      for (const row of n.slices) console.log(`  ${row.lines} lines in ${row.files} file(s): ${row.dir}`);
    }
  }
  if (unreadPrefix !== null) {
    for (const u of unread) {
      const total = u.files.reduce((n, f) => n + f.lines, 0);
      console.log(`unread under ${u.root}${unreadPrefix ? `/${unreadPrefix.replace(/\/+$/, "")}` : ""}: ${u.files.length} file(s), ${total} lines`);
      for (const f of u.files) console.log(`  ${String(f.lines).padStart(6)}  ${f.file}`);
    }
  }
  if (baseline !== null) {
    for (const b of baseline) {
      console.log(`baseline under ${b.root}: ${b.added.length} new, ${b.removed.length} gone`);
      for (const file of b.added) console.log(`  new: ${file}`);
      for (const file of b.removed) console.log(`  gone: ${file}`);
    }
  }
  if (staleToo) {
    console.log(`${drifted.length} name(s) in the notes that no file under the roots has`);
    for (const name of drifted) console.log(`  stale: ${name}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));

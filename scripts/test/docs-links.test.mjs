// node --test scripts/test/*.test.mjs
// Documentation drift guard: every relative link in README.md and docs/ must
// resolve to a real file. Markdown links rot silently when files are renamed.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// Generated or scratch trees have no stable links to check.
const SKIP = new Set(["node_modules", ".git", "_workspace", "runs", "skills", "dist"]);

function markdownFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...markdownFiles(p));
    else if (p.endsWith(".md")) out.push(p);
  }
  return out;
}

test("every relative link in the repo's markdown resolves", () => {
  // Every markdown file in the repo, not only README and docs/: an agent note
  // in AGENTS.md or a package README rots exactly the same way.
  const files = markdownFiles(repo);
  assert.ok(files.length >= 10, `found only ${files.length} markdown files; the walker is broken`);
  const broken = [];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const link = m[1];
      if (/^(?:https?:|mailto:|#)/.test(link)) continue;
      const target = link.split("#")[0];
      if (!target) continue;
      if (!fs.existsSync(path.resolve(path.dirname(file), target))) broken.push(`${path.relative(repo, file)}: ${link}`);
    }
  }
  assert.deepEqual(broken, [], "broken relative links");
});

test("every in-page anchor of the overview resolves", () => {
  const page = fs.readFileSync(path.join(repo, "docs", "harness-overview.html"), "utf8");
  const ids = new Set([...page.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
  const anchors = [...new Set([...page.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]))];
  assert.ok(anchors.length >= 5, `found only ${anchors.length} anchors; the walker is broken`);
  assert.deepEqual(anchors.filter((a) => !ids.has(a)), [], "an href=#anchor with no matching id");
});

// Two headings with the same text in one file make an anchor ambiguous (the
// second silently wins the link), so each heading is checked once per file.
// The Trail of Bits skills (packages/subq-harness/skills-ccbysa) are upstream text kept verbatim:
// their repeated headings are theirs, not ours to rewrite. Their links are checked above.
const CCSBYSA = path.join("packages", "subq-harness", "skills-ccbysa");

test("every markdown heading is unique within its file", () => {
  const problems = [];
  for (const file of markdownFiles(repo)) {
    if (path.relative(repo, file).startsWith(CCSBYSA)) continue;
    const seen = new Map();
    for (const m of fs.readFileSync(file, "utf8").matchAll(/^(#{1,6})\s+(.+?)\s*$/gm)) {
      const heading = m[2];
      const line = m.index !== undefined ? fs.readFileSync(file, "utf8").slice(0, m.index).split("\n").length : 0;
      if (seen.has(heading)) problems.push(`${path.relative(repo, file)}: "${heading}" twice (lines ${seen.get(heading)} and ${line})`);
      else seen.set(heading, line);
    }
  }
  assert.deepEqual(problems, []);
});

// A link to file.md#anchor is only useful if the anchor exists: a heading's
// GitHub-style slug, or an explicit id/name in the file. Renamed headings used
// to leave these dead while the file link still resolved.
test("every markdown anchor link points at a real heading or id", () => {
  const slug = (text) =>
    text
      .toLowerCase()
      .replace(/[`*_]/g, "")
      .replace(/[^\p{L}\p{N}\s-]/gu, "")
      .trim()
      .replace(/\s+/g, "-");
  const problems = [];
  for (const file of markdownFiles(repo)) {
    const text = fs.readFileSync(file, "utf8");
    for (const m of text.matchAll(/\]\(([^)\s#]+)#([^)\s]+)\)/g)) {
      const target = path.resolve(path.dirname(file), m[1]);
      if (!fs.existsSync(target) || !target.endsWith(".md")) continue;
      const body = fs.readFileSync(target, "utf8");
      const anchors = new Set([
        ...[...body.matchAll(/^#{1,6}\s+(.+?)\s*$/gm)].map((h) => slug(h[1])),
        ...[...body.matchAll(/\b(?:id|name)="([^"]+)"/g)].map((a) => a[1]),
      ]);
      if (!anchors.has(m[2])) problems.push(`${path.relative(repo, file)}: ${m[1]}#${m[2]}`);
    }
  }
  assert.deepEqual(problems, []);
});

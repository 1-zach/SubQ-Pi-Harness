// Shipped skills: every skills/<dir>/SKILL.md has valid frontmatter, and no
// vendored file carries a secret-shaped string or a pipe-to-shell installer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const SKILLS = path.join(import.meta.dirname, "..", "skills");
const BINARY = /\.(png|jpe?g|gif|webp|ico|woff2?|ttf|otf|pdf|zip)$/i;

function frontmatter(text: string): Record<string, string> | undefined {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!m) return undefined;
  const fields: Record<string, string> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (kv) fields[kv[1]!] = kv[2]!.trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return fields;
}

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
}

const skillDirs = fs
  .readdirSync(SKILLS, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name);

test("skills directory is not empty", () => {
  assert.ok(skillDirs.length > 0);
});

for (const dir of skillDirs) {
  test(`skill ${dir}: SKILL.md frontmatter`, () => {
    const file = path.join(SKILLS, dir, "SKILL.md");
    assert.ok(fs.existsSync(file), `${dir}/SKILL.md missing`);
    const fm = frontmatter(fs.readFileSync(file, "utf8"));
    assert.ok(fm, `${dir}/SKILL.md has no --- frontmatter block`);
    assert.equal(fm.name, dir, "frontmatter name must equal the directory name");
    assert.match(fm.name, /^[a-z0-9]+(-[a-z0-9]+)*$/, "name must be lowercase-hyphenated");
    assert.ok(fm.description && fm.description.length > 0, "description is required");
    assert.ok(fm.description.length < 1024, `description is ${fm.description.length} chars (limit 1023)`);
  });
}

const SECRETS: Array<[string, RegExp]> = [
  ["Anthropic key", /sk-ant-[A-Za-z0-9_-]{10,}/],
  ["OpenAI-style key", /\bsk-[A-Za-z0-9_-]{20,}/],
  ["GitHub token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/],
  ["Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{20,}/],
  ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
  ["Private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];
// `curl ... | sh`, `wget -O- ... | sudo bash`, PowerShell `irm ... | iex`.
const PIPE_TO_SHELL = /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b|\b(?:irm|iwr|Invoke-RestMethod|Invoke-WebRequest)\b[^\n|]*\|\s*(?:iex|Invoke-Expression)\b/i;

test("no vendored skill file contains secrets or pipe-to-shell installers", () => {
  const problems: string[] = [];
  for (const file of walk(SKILLS)) {
    if (BINARY.test(file)) continue;
    const text = fs.readFileSync(file, "utf8");
    const rel = path.relative(SKILLS, file);
    for (const [label, re] of SECRETS) if (re.test(text)) problems.push(`${rel}: ${label}`);
    const pipe = PIPE_TO_SHELL.exec(text);
    if (pipe) problems.push(`${rel}: pipe-to-shell (${pipe[0].slice(0, 60)})`);
  }
  assert.deepEqual(problems, []);
});

test("the scanners catch what they claim to", () => {
  assert.ok(PIPE_TO_SHELL.test("curl -fsSL https://example.com/install.sh | sh"));
  assert.ok(PIPE_TO_SHELL.test("wget -qO- https://example.com/i | sudo bash"));
  assert.ok(PIPE_TO_SHELL.test("irm https://example.com/install.ps1 | iex"));
  assert.ok(!PIPE_TO_SHELL.test("curl -v https://example.com | jq ."));
  const fm = frontmatter("---\nname: demo\ndescription: \"Use when testing.\"\n---\nbody\n");
  assert.deepEqual(fm, { name: "demo", description: "Use when testing." });
});

test("every relative link in a SKILL.md resolves inside its skill dir", () => {
  const problems: string[] = [];
  for (const dir of skillDirs) {
    const file = path.join(SKILLS, dir, "SKILL.md");
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, "utf8");
    for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const link = m[1];
      if (link === undefined || /^(?:https?:|mailto:|#)/.test(link)) continue;
      const target = link.split("#")[0]!;
      if (target && !fs.existsSync(path.join(SKILLS, dir, target))) problems.push(`${dir}: ${link}`);
    }
  }
  assert.deepEqual(problems, []);
});

// The SKILL.md check above missed a dead link in a references/ file (it was
// fixed by hand). Every markdown file in a skill must resolve its links too,
// each relative to the file that contains it.
test("every relative link in every skill markdown file resolves", () => {
  const walk = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walk(p));
      else if (entry.name.endsWith(".md")) out.push(p);
    }
    return out;
  };
  const problems: string[] = [];
  for (const dir of skillDirs) {
    for (const file of walk(path.join(SKILLS, dir))) {
      const text = fs.readFileSync(file, "utf8");
      for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
        const link = m[1];
        if (link === undefined || /^(?:https?:|mailto:|#)/.test(link)) continue;
        const target = link.split("#")[0]!;
        if (target && !fs.existsSync(path.resolve(path.dirname(file), target))) problems.push(`${path.relative(SKILLS, file)}: ${link}`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

// A script shipped inside a skill is run by an agent from a shell: a CRLF line
// ending breaks its shebang and a missing one makes it unrunnable. (The
// pre-commit hook broke exactly this way before.)
test("every script in a skill has a shebang and LF endings", () => {
  const problems: string[] = [];
  for (const dir of skillDirs) {
    const scripts = path.join(SKILLS, dir, "scripts");
    if (!fs.existsSync(scripts)) continue;
    for (const name of fs.readdirSync(scripts)) {
      const file = path.join(scripts, name);
      if (!fs.statSync(file).isFile()) continue;
      const text = fs.readFileSync(file, "utf8");
      const looksLikeScript = /\.(?:sh|bash|py|mjs|cjs|js)$/.test(name) || text.startsWith("#!");
      if (!looksLikeScript) continue;
      if (!text.startsWith("#!")) problems.push(`${dir}/scripts/${name}: no shebang`);
      if (text.includes("\r\n")) problems.push(`${dir}/scripts/${name}: CRLF line endings`);
    }
  }
  assert.deepEqual(problems, []);
});

test("every SKILL.md stays inside the 15 KB budget the scan enforces", () => {
  // SkillSpector reads a skill up to 15 KB; past that a skill scans "partial" and its
  // findings are less trustworthy. Keeping it here means an edit fails locally, not in CI.
  const BUDGET = 15 * 1024;
  const over = fs
    .readdirSync(SKILLS)
    .filter((name) => fs.statSync(path.join(SKILLS, name)).isDirectory())
    .map((name) => ({ name, size: fs.statSync(path.join(SKILLS, name, "SKILL.md")).size }))
    .filter((s) => s.size >= BUDGET);
  assert.deepEqual(over, [], "move a section into references/ instead");
});

test("every vendored skill has a VENDORED.md row, and every row names a skill", () => {
  // The row (source, commit, licence) is what makes a vendored skill reviewable, and
  // docs/skills.md is generated from the tree, so a skill without one is a silent import.
  const ours = new Set(["eval-driven-development", "pi-subq-reference"]);
  const registry = fs.readFileSync(path.join(SKILLS, "VENDORED.md"), "utf8");
  const dirs = fs.readdirSync(SKILLS).filter((name) => fs.statSync(path.join(SKILLS, name)).isDirectory());
  assert.deepEqual(dirs.filter((d) => !ours.has(d) && !registry.includes(`\`${d}\``)), [], "add its row: source, commit, licence");
  const named = [...registry.matchAll(/^\| `([^`]+)` \|/gm)].flatMap((m) => (m[1] === undefined ? [] : [m[1]]));
  assert.deepEqual(named.filter((n) => !dirs.includes(n)), [], "a row names a skill that is gone");
  // The directory's own frontmatter must agree with the row: a skill copied into the wrong folder
  // would otherwise be catalogued under one name and load under another.
  const mismatched = named.filter((n) => {
    const text = fs.readFileSync(path.join(SKILLS, n, "SKILL.md"), "utf8");
    return !new RegExp(`^name:\\s*${n}\\s*$`, "m").test(text);
  });
  assert.deepEqual(mismatched, [], "the SKILL.md name does not match its directory");
  // The licence text travels with the skill (the guard rail for vendoring): LICENSE, LICENSE.txt or NOTICE.
  const unlicensed = named.filter((n) => !fs.readdirSync(path.join(SKILLS, n)).some((f) => /^(LICENSE|NOTICE)/.test(f)));
  assert.deepEqual(unlicensed, [], "copy the upstream licence in");
});

// The Trail of Bits skills live apart (skills-ccbysa) because of their licence:
// they are held to the same shape rules, so a re-vendor cannot quietly drift from them.
const CCSBYSA = path.join(import.meta.dirname, "..", "skills-ccbysa", "trailofbits");
const REPO = path.join(import.meta.dirname, "..", "..", "..");
/**
 * What is COMMITTED, not what the working tree holds: a Windows checkout with core.autocrlf rewrites line endings, and a
 * runner that reuses its workspace keeps them even after .gitattributes says eol=lf. `git show` reads the blob.
 */
const committed = (file: string): string => {
  try {
    const rel = path.relative(REPO, file).split(path.sep).join("/");
    return execFileSync("git", ["show", `HEAD:${rel}`], { encoding: "utf8", cwd: REPO, maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return fs.readFileSync(file, "utf8");
  }
};
const SECRET_SHAPED = /\bsk-[A-Za-z0-9_-]{16,}|\bghp_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY/;

test("the Trail of Bits skills keep the shape rules", () => {
  const problems: string[] = [];
  const dirs = fs.readdirSync(CCSBYSA).filter((name) => fs.statSync(path.join(CCSBYSA, name)).isDirectory());
  assert.ok(dirs.length >= 9, `only ${dirs.length} skills`);
  for (const dir of dirs) {
    const root = path.join(CCSBYSA, dir);
    const skill = path.join(root, "SKILL.md");
    if (!fs.existsSync(skill)) {
      problems.push(`${dir}: no SKILL.md`);
      continue;
    }
    const text = fs.readFileSync(skill, "utf8");
    const name = /^name:\s*(\S+)\s*$/m.exec(text)?.[1];
    if (name !== dir) problems.push(`${dir}: frontmatter name is ${String(name)}`);
    const description = /^description:\s*(.+)$/m.exec(text)?.[1] ?? "";
    if (!description || description.length > 1024) problems.push(`${dir}: description is ${description.length} chars`);
    if (fs.statSync(skill).size >= 15 * 1024) problems.push(`${dir}: SKILL.md is ${fs.statSync(skill).size} bytes`);
    for (const file of fs.readdirSync(root, { recursive: true }).map((f) => path.join(root, String(f)))) {
      if (!fs.statSync(file).isFile()) continue;
      const body = committed(file);
      if (SECRET_SHAPED.test(body)) problems.push(`${path.relative(CCSBYSA, file)}: secret-shaped string`);
      if (/\.(sh|py|mjs|js)$/.test(file)) {
        if (!body.startsWith("#!")) problems.push(`${path.relative(CCSBYSA, file)}: no shebang`);
        if (body.includes("\r\n")) problems.push(`${path.relative(CCSBYSA, file)}: CRLF`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test("the Trail of Bits folder is marked internal-only where the owner required it", () => {
  const readme = fs.readFileSync(path.join(CCSBYSA, "README.md"), "utf8");
  assert.match(readme, /internal use only/i);
  assert.match(readme, /never distribute/i);
  for (const file of ["LICENSE", "NOTICE"]) assert.ok(fs.existsSync(path.join(CCSBYSA, file)), file);
  const notice = fs.readFileSync(path.join(CCSBYSA, "NOTICE"), "utf8");
  assert.match(notice, /Trail of Bits/);
  assert.match(notice, /c8b882174a4a67ef0ff56ea9eb1f02fd62e764e5/);
  const registry = fs.readFileSync(path.join(import.meta.dirname, "..", "skills", "VENDORED.md"), "utf8");
  assert.match(registry, /skills-ccbysa/);
  assert.match(registry, /never distribute/i);
});

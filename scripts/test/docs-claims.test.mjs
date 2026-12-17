// node --test scripts/test/*.test.mjs
// Documentation drift guard (claims): every SUBQ_*/PI_* environment variable and
// every `subqHarness.<key>` mentioned in our own docs must exist in the code.
// The integration research docs are snapshots of third-party tools, so they are
// excluded; this covers README, evals/README and docs/.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DOCS = [
  "README.md",
  "evals/README.md",
  "docs/box-bootstrap.md",
  "docs/desktop-setup.md",
  "docs/harness-modes.md",
  "docs/harness-overview.html",
  "docs/pots-runbook.md",
  // Our own skills are docs too (vendored ones describe other tools).
  "packages/subq-harness/skills/pi-subq-reference/SKILL.md",
  "packages/subq-harness/skills/eval-driven-development/SKILL.md",
];
const CODE_DIRS = ["packages/subq-harness/src", "bin", "install", "config", "scripts", "evals/lib"];

function codeText(dir) {
  let text = "";
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!["node_modules", "skills"].includes(entry.name)) text += codeText(p);
    } else if (/\.(ts|mjs|sh|json)$/.test(p)) text += fs.readFileSync(p, "utf8");
  }
  return text;
}

test("every env var and subqHarness key in our docs exists in the code", () => {
  const code = CODE_DIRS.map((d) => codeText(path.join(repo, d))).join("\n");
  const envs = new Set();
  const keys = new Set();
  for (const rel of DOCS) {
    const text = fs.readFileSync(path.join(repo, rel), "utf8");
    for (const m of text.matchAll(/\b((?:SUBQ|PI)_[A-Z0-9_]+)\b/g)) envs.add(m[1]);
    for (const m of text.matchAll(/subqHarness\.([A-Za-z][A-Za-z0-9]*)/g)) keys.add(m[1]);
  }
  // Non-vacuous: the docs really do mention these.
  assert.ok(envs.size >= 8, `only ${envs.size} env vars found`);
  // Docs mostly show settings as JSON snippets, so only a few are dotted references.
  assert.ok(keys.size >= 1, `only ${keys.size} settings keys found`);
  assert.deepEqual([...envs].filter((e) => !code.includes(e)), [], "env vars in docs but not in code");
  assert.deepEqual([...keys].filter((k) => !code.includes(k)), [], "settings keys in docs but not in code");
});

// The preset table in the modes doc must list exactly the presets the code has:
// a renamed or dropped preset should not linger in the prose (nor a new one be
// missing from it).
test("the modes doc lists every execution preset, and no other", async () => {
  const source = fs.readFileSync(path.join(repo, "packages/subq-harness/src/router/presets.ts"), "utf8");
  const inCode = [...source.matchAll(/^\s*name:\s*"([a-z_]+)"/gm)].map((m) => m[1]).sort();
  assert.ok(inCode.length >= 5, `only ${inCode.length} presets found in code`);
  const doc = fs.readFileSync(path.join(repo, "docs/harness-modes.md"), "utf8");
  const inDoc = [...doc.matchAll(/^\|\s*`([a-z_]+)`\s*\|/gm)].map((m) => m[1]).sort();
  assert.deepEqual(inDoc, inCode);
});

// The eval CLI's flags are documented in evals/README.md. A flag that was
// renamed or removed should not linger there (and a documented one should
// exist), the same drift guard the env vars get. Only the CLI's own flags are
// considered: the README also mentions Pi's flags (--skill, --no-mcp, ...).
test("every eval flag in the CLI is documented in the README", () => {
  const cli = fs.readFileSync(path.join(repo, "bin/pi-eval.mjs"), "utf8");
  const readme = fs.readFileSync(path.join(repo, "evals/README.md"), "utf8");
  const names = new Set([
    ...[...cli.matchAll(/args\["([a-z-]+)"\]/g)].map((m) => m[1]),
    ...[...cli.matchAll(/args\.([a-zA-Z]+)/g)].map((m) => m[1]),
  ]);
  const own = new Set([...names].map((name) => `--${name}`));
  assert.ok(own.size >= 10, `only ${own.size} flags found in the CLI`);
  const undocumented = [...own].filter((flag) => !readme.includes(flag));
  assert.deepEqual(undocumented, [], "CLI flags missing from evals/README.md");
});

// The permission values an agent definition may declare are documented in
// docs/PERMISSIONS.md; a third value added to the code should not be silent.
test("every agent permission value is documented", () => {
  const code = fs.readFileSync(path.join(repo, "packages/subq-harness/src/runtime/agents.ts"), "utf8");
  const line = code.split("\n").find((l) => l.includes('declared === "read-only"'));
  assert.ok(line, "the permission comparison moved - update this test");
  const values = [...line.matchAll(/"([a-z-]+)"/g)].map((m) => m[1]);
  assert.ok(values.length >= 2, `only ${values.length} values found`);
  const doc = fs.readFileSync(path.join(repo, "docs/PERMISSIONS.md"), "utf8");
  assert.deepEqual(values.filter((v) => !doc.includes(v)), []);
});

// A path named in a doc that no longer exists is how a README rots. Only
// repo-relative paths under a known directory are checked (backticked), so
// placeholders and vendor paths are left alone.
test("every repo path named in the docs exists", () => {
  // Only this repo's own code trees: docs/ often quotes other repos' paths.
  const DIRS = "(?:packages|bin|scripts|install|evals|pots|config)";
  const LOCAL_DOCS = DOCS;
  // Paths that are created at install/run time, not committed.
  const RUNTIME = new Set(["install/current-version"]);
  const missing = [];
  for (const rel of LOCAL_DOCS) {
    const text = fs.readFileSync(path.join(repo, rel), "utf8");
    for (const m of text.matchAll(new RegExp("`(" + DIRS + "/[\\w./-]+)`", "g"))) {
      const token = m[1];
      if (token.includes("*") || token.includes("<") || token.endsWith("/") || RUNTIME.has(token)) continue;
      if (!fs.existsSync(path.join(repo, token))) missing.push(`${rel}: ${token}`);
    }
  }
  assert.deepEqual(missing, []);
});

// AGENTS.md tells the next agent what the gate is: its code blocks must not
// drift from the verify list the agent actually runs.
test("the gate commands in AGENTS.md exist in the verify list", () => {
  const agents = fs.readFileSync(path.join(repo, "AGENTS.md"), "utf8");
  const settings = JSON.parse(fs.readFileSync(path.join(repo, ".pi", "settings.json"), "utf8"));
  const verify = (settings.subqHarness?.verify ?? []).join("\n");
  const commands = [...agents.matchAll(/^\s{4}(node|npx)\s+(.+)$/gm)].map((m) => `${m[1]} ${m[2]}`.trim());
  assert.ok(commands.length >= 5, `only ${commands.length} gate commands found in AGENTS.md`);
  const missing = commands.filter((command) => !verify.includes(command));
  assert.deepEqual(missing, [], "AGENTS.md names a gate command the verify list does not have");
});

// A suite without a committed baseline cannot use --gate at all, and a stale
// baseline for a deleted suite is dead weight: keep the two lists equal.
test("every committed eval baseline is a run summary", () => {
  // pi-eval's loadSummary refuses anything without a models object, so a
  // malformed baseline would only fail at --gate time.
  const dir = path.join(repo, "evals/baselines");
  const problems = [];
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".json"))) {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || typeof parsed.models !== "object" || parsed.models === null) {
      problems.push(file);
    }
  }
  assert.deepEqual(problems, []);
});

test("every eval suite has a baseline, and every baseline a suite", () => {
  // A judge-graded suite is reported apart and never gates: it has no baseline.
  const suites = fs
    .readdirSync(path.join(repo, "evals/suites"))
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.replace(/\.json$/, ""))
    .filter((name) => !JSON.parse(fs.readFileSync(path.join(repo, "evals/suites", `${name}.json`), "utf8")).judgeOnly)
    .sort();
  const baselines = fs.readdirSync(path.join(repo, "evals/baselines")).filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, "")).sort();
  assert.ok(suites.length >= 3, `only ${suites.length} suites`);
  assert.deepEqual(baselines, suites);
});

// Every mode the type allows must be documented in the modes doc.
test("every harness mode name is in the modes doc", () => {
  const source = fs.readFileSync(path.join(repo, "packages/subq-harness/src/router/mode.ts"), "utf8");
  const names = /export type ModeName = ([^;]+);/.exec(source)?.[1].match(/"([a-z-]+)"/g)?.map((q) => q.replace(/"/g, "")) ?? [];
  assert.ok(names.length >= 4, `only ${names.length} mode names found`);
  const doc = fs.readFileSync(path.join(repo, "docs/harness-modes.md"), "utf8");
  assert.deepEqual(names.filter((n) => !doc.includes(n)), []);
});

// The evals README describes the lib layout; a new lib file must be named there.
test("every evals/lib file is described in the evals README", () => {
  const files = fs.readdirSync(path.join(repo, "evals/lib")).filter((f) => f.endsWith(".mjs")).sort();
  assert.ok(files.length >= 8, `only ${files.length} lib files`);
  const readme = fs.readFileSync(path.join(repo, "evals/README.md"), "utf8");
  assert.deepEqual(files.filter((f) => !readme.includes(`lib/${f}`)), []);
});

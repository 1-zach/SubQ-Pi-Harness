// node --test scripts/test/*.test.mjs
// A duplicate job key made ci.yml invalid, so every run after it had zero jobs
// and nothing was tested while the checks looked merely "queued". This parses
// the jobs: section of every workflow and checks for duplicate names and for a
// job body that actually has runs-on and steps.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const WORKFLOWS = path.join(repo, ".github", "workflows");
// Read once and guarded: an empty or renamed directory must not make the loops below pass vacuously.
const WORKFLOW_FILES = fs.readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f));
assert.ok(WORKFLOW_FILES.length > 0, "no workflow files found");

function jobBlocks(text) {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  if (start < 0) return null;
  const jobs = [];
  let current = null;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\S/.test(line)) break; // the next top-level key ends jobs:
    const key = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (key) {
      current = { name: key[1], body: [] };
      jobs.push(current);
      continue;
    }
    if (current) current.body.push(line);
  }
  return jobs;
}

test("workflow jobs are unique and each has runs-on and steps", () => {
  const files = WORKFLOW_FILES;
  assert.ok(files.length >= 3, `found ${files.length} workflows`);
  const problems = [];
  for (const file of files) {
    const jobs = jobBlocks(fs.readFileSync(path.join(WORKFLOWS, file), "utf8"));
    if (!jobs) {
      problems.push(`${file}: no jobs: section`);
      continue;
    }
    const seen = new Set();
    for (const job of jobs) {
      if (seen.has(job.name)) problems.push(`${file}: duplicate job '${job.name}'`);
      seen.add(job.name);
      const body = job.body.join("\n");
      if (!/runs-on:/.test(body)) problems.push(`${file}: job '${job.name}' has no runs-on`);
      if (!/steps:/.test(body)) problems.push(`${file}: job '${job.name}' has no steps`);
    }
  }
  assert.deepEqual(problems, []);
});

// The next ways a workflow can look fine and test nothing: a top-level key
// written twice (the second silently wins), an action tracking a moving
// branch, or a run: step naming a script that no longer exists.
function topLevelKeys(text) {
  return text
    .split("\n")
    .map((l) => /^([A-Za-z0-9_-]+):/.exec(l))
    .filter((m) => m !== null)
    .map((m) => m[1]);
}

test("workflow top-level keys are unique", () => {
  const problems = [];
  for (const file of WORKFLOW_FILES) {
    const keys = topLevelKeys(fs.readFileSync(path.join(WORKFLOWS, file), "utf8"));
    const seen = new Set();
    for (const key of keys) {
      if (seen.has(key)) problems.push(`${file}: duplicate top-level key '${key}'`);
      seen.add(key);
    }
  }
  assert.deepEqual(problems, []);
});

test("every action is pinned to a version, not a moving branch", () => {
  const problems = [];
  for (const file of WORKFLOW_FILES) {
    const text = fs.readFileSync(path.join(WORKFLOWS, file), "utf8");
    for (const m of text.matchAll(/^\s*uses:\s*(\S+)\s*$/gm)) {
      const ref = m[1];
      if (ref.startsWith("./")) continue; // a local action
      if (!/@/.test(ref)) problems.push(`${file}: uses '${ref}' has no ref`);
      else if (/@(main|master|HEAD)$/.test(ref)) problems.push(`${file}: uses '${ref}' tracks a branch`);
    }
  }
  assert.deepEqual(problems, []);
});

test("every node script named in a run: step exists", () => {
  const problems = [];
  for (const file of WORKFLOW_FILES) {
    const text = fs.readFileSync(path.join(WORKFLOWS, file), "utf8");
    for (const m of text.matchAll(/\bnode\s+((?:scripts|bin|tools|install|pots|evals)\/[^\s;|&"']+)/g)) {
      if (!fs.existsSync(path.join(repo, m[1]))) problems.push(`${file}: run names missing ${m[1]}`);
    }
  }
  assert.deepEqual(problems, []);
});

// A job that needs a job renamed or deleted elsewhere never runs, and GitHub
// reports the workflow as invalid rather than running the rest.
function needsProblems(file, text) {
  const problems = [];
  const jobs = jobBlocks(text) ?? [];
  const names = new Set(jobs.map((job) => job.name));
  for (const job of jobs) {
    for (const line of job.body) {
      const m = /^\s+needs:\s*(.+)$/.exec(line);
      if (!m) continue;
      const refs = m[1].replace(/[[\]]/g, "").split(",").map((r) => r.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
      for (const ref of refs) if (!names.has(ref)) problems.push(`${file}: job '${job.name}' needs unknown '${ref}'`);
    }
  }
  return problems;
}

test("every needs: names a job in the same workflow", () => {
  const problems = [];
  for (const file of WORKFLOW_FILES) {
    problems.push(...needsProblems(file, fs.readFileSync(path.join(WORKFLOWS, file), "utf8")));
  }
  assert.deepEqual(problems, []);
});

test("the needs check catches a renamed or deleted job", () => {
  const bad = ["jobs:", "  a:", "    runs-on: x", "    needs: [b]", "    steps:", "      - run: true", "  c:", "    runs-on: x", "    needs: a", "    steps:", "      - run: true"].join("\n");
  assert.deepEqual(needsProblems("bad.yml", bad), ["bad.yml: job 'a' needs unknown 'b'"]);
});

// skills-scan passes `-o <dir>` (not a SARIF path) to skillevaluator, so the
// output dir must exist before the tool writes into it - the script does make
// it. A flag typo there would silently turn the scan into a no-op, so the
// exact invocation is pinned.
test("the skills scan writes into a directory it created, with the pinned tools", () => {
  const script = fs.readFileSync(path.join(repo, "scripts/ci/skills-scan.mjs"), "utf8");
  assert.match(script, /fs\.mkdirSync\(outDir, \{ recursive: true \}\)/, "the output dir is created");
  assert.match(script, /"--tiers", "1", "--skip", "secrets"/, "tier 1 only, secrets skipped (gitleaks is absent)");
  assert.match(script, /skillevaluator==1\.4\.0/, "the evaluator pin");
  assert.match(script, /SkillSpector\.git@[0-9a-f]{40}/, "the spector pin is a commit, never HEAD");
});

// A new ignorePatterns entry could silently stop linting a source tree. Only
// the known non-source ones are allowed.
test("the oxlint config ignores nothing but known non-source paths", () => {
  const config = JSON.parse(fs.readFileSync(path.join(repo, ".oxlintrc.json"), "utf8"));
  const allowed = ["packages/subq-harness/skills/**", "node_modules/**", "evals/runs/**", "**/*.d.ts"];
  const extra = (config.ignorePatterns ?? []).filter((p) => !allowed.includes(p));
  assert.deepEqual(extra, [], "an unexpected ignorePatterns entry");
  // And no rule is switched off any more (a reasoned inline disable is fine).
  assert.deepEqual(Object.entries(config.rules ?? {}).filter(([, v]) => v === "off"), []);
});

// The line endings .gitattributes promises must be what the files have:
// a CRLF in a .sh breaks its shebang, and a LF-only .ps1 is fine but not the
// promise. Checked on the files that are actually scripts.
test("the committed scripts have the line endings .gitattributes promises", () => {
  const attrs = fs.readFileSync(path.join(repo, ".gitattributes"), "utf8");
  const eolFor = (file) => {
    const rows = attrs.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    const match = rows.map((l) => l.split(/\s+/)).reverse().find(([pattern]) => {
      const re = new RegExp(`^${pattern.replace(/\./g, "\\.").replace(/\*\*/g, ".*").replace(/\*/g, "[^/]*")}$`);
      return re.test(file);
    });
    return match?.find((t) => t.startsWith("eol="))?.slice(4);
  };
  const files = ["install/install.sh", ".githooks/pre-commit", "pots/install-pots.sh", "install/install.ps1", "pots/install-pots.ps1"];
  const problems = [];
  for (const file of files) {
    const full = path.join(repo, file);
    if (!fs.existsSync(full)) continue;
    const text = fs.readFileSync(full, "utf8");
    const promised = eolFor(file);
    if (promised === "lf" && text.includes("\r\n")) problems.push(`${file}: promised lf, has CRLF`);
    if (promised === "crlf" && !text.includes("\r\n")) problems.push(`${file}: promised crlf, has none`);
  }
  assert.deepEqual(problems, []);
});

// A cancelled run on main leaves the default branch with no verdict at all (seen 2026-12-15: every head of main showed
// "cancelled" while landings went in every few minutes). The concurrency group may still cancel on a branch or a PR, so the
// condition must name main explicitly - a plain `true` here would silently undo that.
test("ci never cancels a run on main", () => {
  const text = fs.readFileSync(path.join(WORKFLOWS, "ci.yml"), "utf8");
  const line = text.split("\n").find((l) => /^\s*cancel-in-progress:/.test(l));
  assert.ok(line, "ci.yml has a cancel-in-progress setting");
  const value = line.replace(/^\s*cancel-in-progress:\s*/, "").trim();
  assert.notEqual(value, "true", "cancel-in-progress must not cancel a run on main");
  assert.match(value, /github\.ref\s*!=\s*'refs\/heads\/main'/, `unexpected cancel-in-progress: ${value}`);
});

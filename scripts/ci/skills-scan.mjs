#!/usr/bin/env node
// Static skill checks for packages/subq-harness/skills, no LLM and no API key.
//
//   node scripts/ci/skills-scan.mjs install
//   node scripts/ci/skills-scan.mjs skillspector   [outDir]
//   node scripts/ci/skills-scan.mjs skillevaluator [outDir]
//
// skillspector: one recursive `scan --no-llm --format sarif` over the skills
//   directory. SARIF is taken from stdout because `--output` is refused on
//   Windows ("Safe file output is unsupported on this platform").
// skillevaluator: `validate <skill> --tiers 1 --skip secrets` per skill. Tier 1
//   is local; tiers 2-3 send skill text to a model provider, so never add them
//   here. `secrets` is skipped because it needs gitleaks; scripts/scan-secrets.mjs
//   and the weekly trivy secret scan cover that.
// install: `uv tool install --python 3.13` both tools at the pins below (uv
//   must be on PATH; CI fetches it with fetch-tool.mjs uv), then append
//   UV_TOOL_BIN_DIR to GITHUB_PATH. The scan modes expect both on PATH.
// Exits 1 if any scan fails; reports land in outDir (default _workspace/skills-scan).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SKILLS = "packages/subq-harness/skills";
// SkillSpector is pinned to the commit of tag v2.13.9 (never HEAD);
// SkillEvaluator to its PyPI release. Bump both deliberately.
const SKILLSPECTOR = "skillspector @ git+https://github.com/NVIDIA/SkillSpector.git@9af01233e8f77a83c230829787e243e56d5c24e7";
const SKILLEVALUATOR = "skillevaluator==1.4.0";

function skillDirs(root = SKILLS) {
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(root, e.name, "SKILL.md")))
    .map((e) => path.join(root, e.name))
    .sort();
}

function run(cmd, args, opts = {}) {
  console.log(`$ ${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts });
  if (r.error) throw r.error;
  return r;
}

function summary(lines) {
  const text = lines.join("\n") + "\n";
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
}

function install() {
  for (const spec of [SKILLSPECTOR, SKILLEVALUATOR]) {
    const r = run("uv", ["tool", "install", "--python", "3.13", spec], { stdio: "inherit" });
    if (r.status !== 0) return false;
  }
  const bin = process.env.UV_TOOL_BIN_DIR;
  if (process.env.GITHUB_PATH && bin) fs.appendFileSync(process.env.GITHUB_PATH, path.resolve(bin) + os.EOL);
  return true;
}

const BASELINE = path.join("scripts", "ci", "skills-scan-baseline.json");

/** Stable identity of a SARIF result: rule, level, file and line. */
function fingerprint(res) {
  const loc = res.locations?.[0]?.physicalLocation ?? {};
  return createHash("sha256")
    .update(`${res.ruleId}|${res.level}|${loc.artifactLocation?.uri ?? ""}|${loc.region?.startLine ?? ""}`)
    .digest("hex")
    .slice(0, 16);
}

function readBaseline() {
  try {
    return new Set(JSON.parse(fs.readFileSync(BASELINE, "utf8")).fingerprints ?? []);
  } catch {
    return undefined;
  }
}

function skillspector(outDir) {
  const r = run("skillspector", ["scan", SKILLS, "--recursive", "--no-llm", "--format", "sarif"], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const sarifPath = path.join(outDir, "skillspector.sarif");
  fs.writeFileSync(sarifPath, r.stdout);
  const rows = [];
  try {
    for (const runObj of JSON.parse(r.stdout).runs ?? [])
      for (const res of runObj.results ?? [])
        rows.push(`| ${res.ruleId} | ${res.level} | ${res.locations?.[0]?.physicalLocation?.artifactLocation?.uri ?? ""} | ${(res.message?.text ?? "").slice(0, 80)} |`);
  } catch {
    rows.push("| - | - | - | SARIF did not parse |");
  }
  // With a baseline, only findings it does not know about count as failures.
  const baseline = readBaseline();
  let fresh = 0;
  if (baseline) {
    try {
      fresh = (JSON.parse(r.stdout).runs ?? []).flatMap((x) => x.results ?? []).filter((x) => !baseline.has(fingerprint(x))).length;
    } catch {
      fresh = -1;
    }
  }
  summary([
    `### SkillSpector (--no-llm): exit ${r.status}, ${rows.length} finding(s)${baseline ? `, ${fresh} new` : ""}`,
    "",
    "| rule | level | file | message |",
    "|---|---|---|---|",
    ...rows,
  ]);
  if (baseline) return fresh === 0;
  return r.status === 0;
}

function skillevaluator(outDir) {
  const lines = ["### SkillEvaluator tier 1", "", "| skill | result |", "|---|---|"];
  let ok = true;
  for (const dir of skillDirs()) {
    const name = path.basename(dir);
    const r = run(
      "skillevaluator",
      ["validate", dir, "--tiers", "1", "--skip", "secrets", "-r", "cli,sarif", "-o", path.join(outDir, name)],
      { stdio: "inherit" },
    );
    lines.push(`| ${name} | ${r.status === 0 ? "pass" : `FAIL (exit ${r.status})`} |`);
    if (r.status !== 0) ok = false;
  }
  summary(lines);
  return ok;
}

/** Deliberate: record every current SkillSpector finding so only new ones fail. */
function skillspectorBaseline() {
  const r = run("skillspector", ["scan", SKILLS, "--recursive", "--no-llm", "--format", "sarif"], { stdio: ["ignore", "pipe", "inherit"] });
  const all = (JSON.parse(r.stdout).runs ?? []).flatMap((x) => x.results ?? []);
  const fingerprints = [...new Set(all.map(fingerprint))].sort();
  fs.writeFileSync(BASELINE, `${JSON.stringify({ note: "Known SkillSpector findings, reviewed 2026-12-13. Regenerate deliberately, never to make a red scan pass.", fingerprints }, null, 2)}\n`);
  console.log(`wrote ${BASELINE} (${fingerprints.length} fingerprints for ${all.length} findings)`);
  return true;
}

const [tool, outDir = path.join("_workspace", "skills-scan")] = process.argv.slice(2);
const tools = { skillspector, skillevaluator, "skillspector-baseline": skillspectorBaseline };
if (tool === "install") process.exit(install() ? 0 : 1);
if (!tools[tool]) {
  console.error("usage: skills-scan.mjs install|skillspector|skillevaluator|skillspector-baseline [outDir]");
  process.exit(2);
}
fs.mkdirSync(outDir, { recursive: true });
process.exit(tools[tool](outDir) ? 0 : 1);

#!/usr/bin/env node
// Turn an extracted LoCoBench release into a small committed fixture.
// LoCoBench is Apache-2.0: https://github.com/SalesforceAIResearch/LoCoBench
//
//   curl -sSL -o /tmp/locobench-data.zip https://huggingface.co/datasets/jasonqiu/LoCoBench/resolve/main/data.zip
//   unzip -q /tmp/locobench-data.zip -d /tmp/locobench
//   node scripts/import-locobench.mjs --input /tmp/locobench/data --out evals/fixtures/datasets/locobench-small.json
//
// The default picks are three small projects in three languages, one task each:
// the fixture is a sample, not the benchmark. Each scenario keeps the project's
// files verbatim (repo-relative paths), the task prompt, its rubric criteria and
// the reference answer (for the judge only, never the model).
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_TASKS = [
  "go_blockchain_nft_easy_035_code_comprehension_expert_01",
  "javascript_api_rest_easy_078_bug_investigation_easy_01",
  "typescript_ml_computer_vision_easy_018_security_analysis_medium_01",
];

function walk(dir, base = dir, out = {}) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, base, out);
    else if (entry.isFile()) {
      const buf = fs.readFileSync(full);
      if (buf.includes(0)) continue; // binary: the fixture keeps source text only
      out[path.relative(base, full).split(path.sep).join("/")] = buf.toString("utf8");
    }
  }
  return out;
}

/** One scenario: the project's files plus the task and its rubric. */
export function pickScenario(dataDir, taskId) {
  const scenarioFile = path.join(dataDir, "output", "scenarios", `${taskId}.json`);
  if (!fs.existsSync(scenarioFile)) throw new Error(`no scenario ${taskId}`);
  const scenario = JSON.parse(fs.readFileSync(scenarioFile, "utf8"));
  const generated = path.join(dataDir, "generated");
  const project = fs
    .readdirSync(generated, { withFileTypes: true })
    .filter((e) => e.isDirectory() && taskId.startsWith(`${e.name}_`))
    .map((e) => e.name)
    .sort((a, b) => b.length - a.length)[0];
  if (!project) throw new Error(`no generated project for ${taskId}`);
  const projectDir = path.join(generated, project);
  const roots = fs.readdirSync(projectDir, { withFileTypes: true }).filter((e) => e.isDirectory());
  if (roots.length !== 1) throw new Error(`${project}: expected one project root, found ${roots.map((e) => e.name).join(", ")}`);
  const meta = JSON.parse(fs.readFileSync(path.join(projectDir, "project_metadata.json"), "utf8"));
  const files = walk(path.join(projectDir, roots[0].name));
  if (!Object.keys(files).length) throw new Error(`${project}: no text files`);
  if (!scenario.task_prompt?.trim()) throw new Error(`${taskId}: no task prompt`);
  const criteria = (Array.isArray(scenario.evaluation_criteria) ? scenario.evaluation_criteria : []).map(String).filter(Boolean);
  if (!criteria.length) throw new Error(`${taskId}: no evaluation criteria`);
  return {
    id: taskId,
    project,
    language: meta.specification?.language ?? project.split("_")[0],
    category: scenario.task_category,
    difficulty: scenario.difficulty,
    title: scenario.title,
    contextLength: scenario.metadata?.context_length ?? scenario.context_length,
    prompt: scenario.task_prompt.trim(),
    criteria,
    reference: String(scenario.ground_truth ?? "").trim(),
    files,
  };
}

export function buildFixture(dataDir, tasks = DEFAULT_TASKS) {
  return {
    source: "LoCoBench (SalesforceAIResearch/LoCoBench), Apache-2.0",
    dataset: "https://huggingface.co/datasets/jasonqiu/LoCoBench",
    note: "A small sample of projects, one task each. Files are verbatim; paths are repo-relative.",
    scenarios: tasks.map((id) => pickScenario(dataDir, id)),
  };
}

function main(argv) {
  const arg = (name, fallback) => {
    const at = argv.indexOf(`--${name}`);
    return at >= 0 ? argv[at + 1] : fallback;
  };
  const input = arg("input");
  const out = arg("out");
  if (!input || !out) {
    console.error("usage: import-locobench.mjs --input <extracted data dir> --out <fixture.json> [--task <scenario id>]...");
    return 2;
  }
  const tasks = [];
  for (let i = 0; i < argv.length; i++) if (argv[i] === "--task" && argv[i + 1]) tasks.push(argv[i + 1]);
  const fixture = buildFixture(input, tasks.length ? tasks : DEFAULT_TASKS);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(fixture, null, 1)}\n`);
  const files = fixture.scenarios.reduce((n, s) => n + Object.keys(s.files).length, 0);
  console.log(`${out}: ${fixture.scenarios.length} scenarios, ${files} files`);
  return 0;
}

if (process.argv[1]?.endsWith("import-locobench.mjs")) process.exit(main(process.argv.slice(2)));

// The LoCoBench importer: a tiny fake release proves the flattening, the
// verbatim files and the failure on a task that has no generated project.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { buildFixture, pickScenario } from "../import-locobench.mjs";

function fakeRelease() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "locobench-"));
  const data = path.join(dir, "data");
  const scenario = {
    task_category: "bug_investigation",
    difficulty: "easy",
    title: "A fake task",
    task_prompt: "Find the bug.\n",
    evaluation_criteria: ["Names the file.", "Explains the cause."],
    ground_truth: "The reference answer.",
    metadata: { context_length: 1234 },
  };
  fs.mkdirSync(path.join(data, "output", "scenarios"), { recursive: true });
  fs.writeFileSync(path.join(data, "output", "scenarios", "go_fake_app_easy_001_bug_investigation_easy_01.json"), JSON.stringify(scenario));
  // A scenario whose project was not generated: the importer must refuse it.
  fs.writeFileSync(path.join(data, "output", "scenarios", "go_orphan_app_easy_002_bug_investigation_easy_01.json"), JSON.stringify(scenario));
  const project = path.join(data, "generated", "go_fake_app_easy_001");
  fs.mkdirSync(path.join(project, "fakeapp", "src"), { recursive: true });
  fs.writeFileSync(path.join(project, "project_metadata.json"), JSON.stringify({ specification: { language: "go" } }));
  fs.writeFileSync(path.join(project, "fakeapp", "src", "main.go"), "package main\n");
  fs.writeFileSync(path.join(project, "fakeapp", "README.md"), "# Fake\n");
  fs.writeFileSync(path.join(project, "fakeapp", "logo.bin"), Buffer.from([0, 1, 2, 3]));
  return data;
}

test("pickScenario flattens the project root and keeps text files verbatim", () => {
  const data = fakeRelease();
  const s = pickScenario(data, "go_fake_app_easy_001_bug_investigation_easy_01");
  assert.equal(s.language, "go");
  assert.equal(s.category, "bug_investigation");
  assert.equal(s.contextLength, 1234);
  assert.deepEqual(Object.keys(s.files).sort(), ["README.md", "src/main.go"]);
  assert.equal(s.files["src/main.go"], "package main\n");
  assert.deepEqual(s.criteria, ["Names the file.", "Explains the cause."]);
  assert.equal(s.reference, "The reference answer.");
});

test("pickScenario refuses a task with no scenario or no generated project", () => {
  const data = fakeRelease();
  assert.throws(() => pickScenario(data, "go_missing_easy_999_bug_investigation_easy_01"), /no scenario/);
  assert.throws(() => pickScenario(data, "go_orphan_app_easy_002_bug_investigation_easy_01"), /no generated project/);
});

test("buildFixture keeps the source attribution and one entry per task", () => {
  const data = fakeRelease();
  const fixture = buildFixture(data, ["go_fake_app_easy_001_bug_investigation_easy_01"]);
  assert.match(fixture.source, /LoCoBench/);
  assert.match(fixture.source, /Apache-2\.0/);
  assert.equal(fixture.scenarios.length, 1);
});

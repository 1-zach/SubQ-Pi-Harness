// Lookup order for agent definitions: directory priority first, then a stable
// file order inside one directory (readdir order is not guaranteed).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { findAgentModel, findAgentPermission, listAgentPins } from "../src/runtime/agents.ts";

function dirs(t: any) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-lookup-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, "project", ".pi", "agents");
  const global = path.join(root, "global", "agents");
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(global, { recursive: true });
  return { project, global };
}

test("the project directory wins over the global one", (t) => {
  const { project, global } = dirs(t);
  fs.writeFileSync(path.join(global, "coder.md"), "---\nname: coder\nmodel: global/model\n---\n");
  fs.writeFileSync(path.join(project, "coder.md"), "---\nname: coder\nmodel: project/model\n---\n");
  assert.equal(findAgentModel("coder", [project, global])?.model, "project/model");
});

test("two definitions in one directory resolve by file name, not readdir order", (t) => {
  const { project } = dirs(t);
  fs.writeFileSync(path.join(project, "b.md"), "---\nname: same\nmodel: b/model\n---\n");
  fs.writeFileSync(path.join(project, "a.md"), "---\nname: same\nmodel: a/model\n---\n");
  for (let i = 0; i < 3; i++) assert.equal(findAgentModel("SAME", [project])?.model, "a/model");
});

test("frontmatter tolerates a BOM and YAML comments, and keeps a quoted #", (t) => {
  const { project } = dirs(t);
  fs.writeFileSync(path.join(project, "a.md"), "\uFEFF---\nname: a\nmodel: subq/x # pinned\n---\n");
  fs.writeFileSync(path.join(project, "b.md"), '---\nname: b\nmodel: "subq/y" # pinned\ndescription: "the #1 tool"\n---\n');
  assert.equal(findAgentModel("a", [project])?.model, "subq/x");
  assert.equal(findAgentModel("b", [project])?.model, "subq/y");
});

test("permissions and ask lists are parsed, unknown permissions ignored", (t) => {
  const { project } = dirs(t);
  fs.writeFileSync(path.join(project, "reviewer.md"), "---\nname: reviewer\npermissions: read-only\nask: bash, write\n---\n");
  fs.writeFileSync(path.join(project, "weird.md"), "---\nname: weird\npermissions: superuser\n---\n");
  assert.deepEqual(findAgentPermission("reviewer", [project])?.permission, "read-only");
  assert.deepEqual(findAgentPermission("reviewer", [project])?.ask, ["bash", "write"]);
  assert.equal(findAgentPermission("weird", [project])?.permission, undefined);
});

test("listAgentPins keeps the highest-priority entry per name", (t) => {
  const { project, global } = dirs(t);
  fs.writeFileSync(path.join(global, "x.md"), "---\nname: x\nmodel: global/model\n---\n");
  fs.writeFileSync(path.join(project, "x.md"), "---\nname: x\nmodel: project/model\n---\n");
  fs.writeFileSync(path.join(project, "y.md"), "---\nname: y\n---\n");
  const pins = listAgentPins([project, global]);
  assert.equal(pins.find((p) => p.name === "x")?.model, "project/model");
  assert.equal(pins.filter((p) => p.name === "x").length, 1);
  assert.equal(pins.find((p) => p.name === "y")?.model, undefined);
});

// The shipped agent roster is configuration the router relies on: a typo in
// `model`, `thinking` or `tools` silently changes what a subagent can do.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const DIR = fileURLToPath(new URL("../agents/", import.meta.url));
const BUILTIN_TOOLS = new Set(["read", "write", "edit", "bash", "grep", "find", "ls"]);
const THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function frontmatter(text: string): Record<string, string> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  assert.ok(m, "the agent file starts with frontmatter");
  const out: Record<string, string> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]!] = kv[2]!.trim();
  }
  return out;
}

const files = fs.readdirSync(DIR).filter((f) => f.endsWith(".md")).sort();

test("there is a shipped roster", () => {
  assert.ok(files.length >= 5, `found ${files.length} agent definitions`);
});

for (const file of files) {
  test(`agent ${file} is well formed`, () => {
    const fm = frontmatter(fs.readFileSync(DIR + file, "utf8"));
    assert.equal(fm.name, file.replace(/\.md$/, ""), "name matches the file");
    assert.ok(fm.description && fm.description.length > 10, "has a description");
    assert.match(fm.model ?? "", /^[a-z0-9-]+\/[A-Za-z0-9._-]+$/, "model is provider/modelId");
    assert.ok(THINKING.has(fm.thinking ?? ""), `thinking '${fm.thinking}' is a Pi level`);
    const tools = (fm.tools ?? "").split(",").map((t) => t.trim()).filter(Boolean);
    assert.ok(tools.length > 0, "declares its tools");
    for (const tool of tools) assert.ok(BUILTIN_TOOLS.has(tool), `unknown tool '${tool}'`);
  });
}

test("the reviewer is declared read-only, so the harness can enforce it", () => {
  const fm = frontmatter(fs.readFileSync(fileURLToPath(new URL("../agents/reviewer.md", import.meta.url)), "utf8"));
  assert.equal(fm.permissions, "read-only");
  const tools = (fm.tools ?? "").split(",").map((t) => t.trim());
  assert.ok(!tools.includes("write") && !tools.includes("edit"), "no direct write tools");
});

test("agentDirs is the lookup order and listAgentPins reads each definition", async () => {
  const { agentDirs, listAgentPins } = await import("../src/runtime/agents.ts");
  const dirs = agentDirs("/proj", "/agent", "/pkg");
  // path.join, so the expected strings have the platform's separator (this failed only on the Windows runner).
  const at = (...parts: string[]) => path.join(...parts);
  // The package dir comes back as it was given, so it keeps its own spelling.
  assert.deepEqual(dirs, [at("/proj", ".pi", "agents"), at("/proj", ".agents", "agents"), at("/agent", "agents"), "/pkg"], "the project wins, the package is last");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pins-"));
  try {
    const project = path.join(root, "proj");
    fs.mkdirSync(path.join(project, ".pi", "agents"), { recursive: true });
    fs.writeFileSync(path.join(project, ".pi", "agents", "reviewer.md"), "---\nname: reviewer\nmodel: subq/savant\n---\n");
    fs.writeFileSync(path.join(project, ".pi", "agents", "coder.md"), "---\nname: coder\nmodel: inherit\n---\n");
    fs.writeFileSync(path.join(project, ".pi", "agents", "notes.txt"), "not an agent\n");
    const pins = listAgentPins(agentDirs(project, path.join(root, "agent"), path.join(root, "pkg")));
    const byName = Object.fromEntries(pins.map((pin) => [pin.name, pin.model]));
    assert.deepEqual(byName, { reviewer: "subq/savant", coder: undefined }, "inherit means no pin, and only .md files count");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

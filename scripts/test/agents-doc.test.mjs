// node --test scripts/test/*.test.mjs
// docs/agents.md is generated; this fails when it is not regenerated.
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { OUT, SOURCE, parseAgents, render } from "../gen-agents-doc.mjs";

test("docs/agents.md matches the agent definitions", () => {
  const agents = parseAgents(SOURCE);
  assert.ok(agents.length >= 5, `parsed ${agents.length} agents`);
  assert.ok(agents.every((a) => a.description.length > 0), "every agent has a description");
  assert.equal(fs.readFileSync(OUT, "utf8"), render(agents), "run node scripts/gen-agents-doc.mjs");
});

test("gen-agents-doc.mjs runs as a CLI (--check)", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const r = spawnSync(process.execPath, [path.join(here, "..", "gen-agents-doc.mjs"), "--check"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});

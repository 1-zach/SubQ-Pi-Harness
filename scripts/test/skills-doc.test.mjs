// node --test scripts/test/*.test.mjs
// docs/skills.md is generated; this fails when it is not regenerated.
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { OUT, SOURCE, parseSkills, render } from "../gen-skills-doc.mjs";

test("docs/skills.md matches the skills tree", () => {
  const skills = parseSkills(SOURCE);
  assert.ok(skills.length >= 15, `parsed ${skills.length} skills`);
  assert.ok(skills.every((s) => s.description.length > 0), "every skill has a description");
  assert.equal(fs.readFileSync(OUT, "utf8"), render(skills), "run node scripts/gen-skills-doc.mjs");
});

test("gen-skills-doc.mjs runs as a CLI (--check)", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const r = spawnSync(process.execPath, [path.join(here, "..", "gen-skills-doc.mjs"), "--check"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});

test("a description continued on indented lines is joined, not cut", () => {
  // A hand-wrapped YAML value: the catalogue must show all of it.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skills-multi-"));
  try {
    fs.mkdirSync(path.join(dir, "wrapped"));
    fs.writeFileSync(
      path.join(dir, "wrapped", "SKILL.md"),
      ["---", "name: wrapped", "description: first line", "  and the rest of it", "  even more", "---", "", "# Body"].join("\n"),
    );
    const [skill] = parseSkills(dir);
    assert.equal(skill.description, "first line and the rest of it even more");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

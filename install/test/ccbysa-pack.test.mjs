// node --test install/test/*.test.mjs
// The Trail of Bits skills (skills-ccbysa) are internal use only: no npm package may carry them.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const pkgDir = path.join(repo, "packages", "subq-harness");

test("npm pack leaves the Trail of Bits skills out", () => {
  // The real packer, not a reading of the config: the folder must not reach a tarball by any path.
  // On Windows npm is npm.cmd, and a .cmd needs a shell to be spawned (Node refuses otherwise since 2024).
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const out = execFileSync(npm, ["pack", "--dry-run", "--json"], { cwd: pkgDir, encoding: "utf8", shell: process.platform === "win32" });
  const [packed] = JSON.parse(out);
  const files = packed.files.map((f) => f.path);
  assert.ok(files.length > 10, `only ${files.length} files packed; the packer is broken`);
  assert.deepEqual(files.filter((f) => f.startsWith("skills-ccbysa")), [], "the skills-ccbysa folder is in the package");
  // And the ordinary skills still are, so the exclusion is not hiding everything.
  assert.ok(files.some((f) => f.startsWith("skills/")), "the ordinary skills are packed");
});

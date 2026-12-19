// The README, docs/pots-runbook.md and docs/box-bootstrap.md tell people to run these two scripts
// directly (`install/install.sh --profile cli`, `./pots/install-pots.sh ...`), and setup prints the
// same commands as hints. A direct run needs the executable bit in git; without it a fresh clone
// answers "Permission denied". The other tests start the scripts with `bash <file>`, so they never
// noticed. This one checks the mode of the committed file, which is what a new checkout gets.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPTS = ["install/install.sh", "pots/install-pots.sh"];

function committedMode(file) {
  // safe.directory: a checkout owned by another user (a container, a shared runner) would otherwise make git refuse and the test skip.
  const r = spawnSync("git", ["-c", "safe.directory=*", "ls-tree", "HEAD", "--", file], { cwd: REPO, encoding: "utf8", windowsHide: true });
  if (r.error || r.status !== 0 || !r.stdout.trim()) return null; // not a git checkout (a ZIP download), or git is missing
  return r.stdout.trim().split(/\s+/)[0];
}

for (const file of SCRIPTS) {
  const mode = committedMode(file);
  test(`${file} is executable in git, so the documented direct run works on a fresh clone`, { skip: mode === null ? "not a git checkout" : false }, () => {
    assert.equal(mode, "100755", `run: git update-index --chmod=+x ${file}`);
  });
}

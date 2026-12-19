// One gate for the whole bug class: every CLI entry point must reject an
// unknown flag instead of silently ignoring it. Three separate scripts had
// that bug on 2026-12-15 (snap-triage, pi-eval, hermes-dispatch), so the class,
// not just the instances, is pinned here.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, "..", "..");
const BOGUS = "--definitely-not-a-flag";

const NODE_CLIS = [
  "bin/pi-eval.mjs",
  "bin/pi-rpc-worker.mjs",
  "bin/fleet-loop.mjs",
  "install/merge-config.mjs",
  "install/setup.mjs",
  "install/antigravity.mjs",
  "pots/scripts/snap-triage.mjs",
];

for (const cli of NODE_CLIS) {
  test(`${cli} rejects an unknown flag`, () => {
    const r = spawnSync(process.execPath, [path.join(REPO, cli), BOGUS], { encoding: "utf8", windowsHide: true });
    assert.notEqual(r.status, 0, `${cli} exited 0 with ${BOGUS}: ${r.stdout}${r.stderr}`);
  });
}

const hasBash = spawnSync("bash", ["-c", "exit 0"], { windowsHide: true }).status === 0;
const skip = process.platform === "win32" ? "POSIX shell entry points" : hasBash ? false : "bash not available";

test("install.sh rejects an unknown flag", { skip }, () => {
  const r = spawnSync("bash", [path.join(REPO, "install/install.sh"), BOGUS], { encoding: "utf8", windowsHide: true });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown option/);
});

test("hermes dispatch rejects an unknown mode and extra arguments", { skip }, () => {
  const script = path.join(REPO, "bin/pi-hermes-dispatch.sh");
  const badMode = spawnSync("bash", [script, "task-1", "fancy", "2.00", "prompt"], { encoding: "utf8", windowsHide: true });
  assert.equal(badMode.status, 2);
  assert.match(badMode.stderr, /mode must be monorepo or standard/);
  const extra = spawnSync("bash", [script, "task-1", "standard", "2.00", "prompt", "5", "60", "surprise"], { encoding: "utf8", windowsHide: true });
  assert.equal(extra.status, 2);
  assert.match(extra.stderr, /too many arguments/);
});

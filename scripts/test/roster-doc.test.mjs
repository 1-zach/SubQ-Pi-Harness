// node --test scripts/test/*.test.mjs
// docs/roster.md is generated; this fails when it is not regenerated.
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { OUT, ROSTER_SOURCE, parseRoster, renderRoster } from "../gen-roster-doc.mjs";

test("docs/roster.md matches the router roster", () => {
  const entries = parseRoster(fs.readFileSync(ROSTER_SOURCE, "utf8"));
  assert.ok(entries.length >= 5, `parsed ${entries.length} entries`);
  assert.equal(fs.readFileSync(OUT, "utf8"), renderRoster(entries), "run node scripts/gen-roster-doc.mjs");
});

test("gen-roster-doc.mjs runs as a CLI (--check)", () => {
  // Import-level tests once missed a broken main(); run the real entry point.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const r = spawnSync(process.execPath, [path.join(here, "..", "gen-roster-doc.mjs"), "--check"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});

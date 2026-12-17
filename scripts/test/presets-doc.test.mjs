// node --test scripts/test/*.test.mjs
// docs/presets.md is generated; this fails when it is not regenerated.
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { OUT, SOURCE, parsePresets, render } from "../gen-presets-doc.mjs";

test("docs/presets.md matches the preset source", () => {
  const parsed = parsePresets(fs.readFileSync(SOURCE, "utf8"));
  assert.ok(parsed.presets.length >= 3, `parsed ${parsed.presets.length} presets`);
  assert.ok(parsed.tier3.length >= 3, `parsed ${parsed.tier3.length} frontier targets`);
  assert.equal(fs.readFileSync(OUT, "utf8"), render(parsed), "run node scripts/gen-presets-doc.mjs");
});

test("gen-presets-doc.mjs runs as a CLI (--check)", () => {
  // Import-level tests once missed a broken main(); run the real entry point.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const r = spawnSync(process.execPath, [path.join(here, "..", "gen-presets-doc.mjs"), "--check"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});

test("a frontier target with extra fields is still rendered", () => {
  // The doc dropped ergo silently when its entry gained `unavailable: true`:
  // the entry regex must not care about fields after key and label.
  const parsed = parsePresets('export const TIER3_CHOICES = [\n  { key: "ergo", label: "Ergo", unavailable: true },\n];');
  assert.deepEqual(parsed.tier3, [{ key: "ergo", label: "Ergo" }]);
});

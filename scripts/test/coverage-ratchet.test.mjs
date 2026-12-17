// node --test scripts/test/*.test.mjs
// The per-file coverage ratchet: lcov parsing, the comparison rules, and the
// CLI round trip (--update then a clean run).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  compareCoverage,
  formatReport,
  normalizePath,
  parseLcov,
  percent,
  totals,
  updateBaseline,
} from "../coverage-ratchet.mjs";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "coverage-ratchet.mjs");

const record = (file, lines) => `SF:${file}\n${lines.map((count, i) => `DA:${i + 1},${count}`).join("\n")}\nend_of_record\n`;

test("parseLcov counts executable lines hit, merging repeated files", () => {
  const lcov = `${record("a.ts", [1, 0, 2])}${record("b.ts", [0])}SF:a.ts\nDA:2,5\nend_of_record\n`;
  const parsed = parseLcov(lcov);
  assert.deepEqual(parsed.get("a.ts"), { hit: 3, found: 3 }); // line 2 stays one line, count 5
  assert.deepEqual(parsed.get("b.ts"), { hit: 0, found: 1 });
  assert.equal(parsed.size, 2);
});

test("parseLcov tolerates CRLF, checksums and junk records", () => {
  const lcov = "SF:a.ts\r\nDA:1,1,checksum\r\nDA:x,1\r\nDA:2,0\r\nBRDA:1,0,0,1\r\nend_of_record\r\n";
  assert.deepEqual(parseLcov(lcov).get("a.ts"), { hit: 1, found: 2 });
  assert.equal(parseLcov("garbage").size, 0);
});

test("normalizePath makes report paths repo-relative and idempotent", () => {
  assert.equal(normalizePath("src/a.ts", "packages/p"), "packages/p/src/a.ts");
  assert.equal(normalizePath("./src/a.ts", "packages/p"), "packages/p/src/a.ts");
  assert.equal(normalizePath("packages/p/src/a.ts", "packages/p"), "packages/p/src/a.ts");
  assert.equal(normalizePath("src\\a.ts", "packages/p"), "packages/p/src/a.ts");
});

test("percent treats a file with no executable lines as full", () => {
  assert.equal(percent({ hit: 1, found: 4 }), 25);
  assert.equal(percent({ hit: 0, found: 0 }), 100);
  assert.deepEqual(totals(new Map([["a", { hit: 1, found: 2 }], ["b", { hit: 1, found: 2 }]])), { hit: 2, found: 4, percent: 50 });
});

test("compareCoverage fails a drop but passes an equal or higher file", () => {
  const baseline = { files: { "p/src/a.ts": { hit: 10, found: 10 } } };
  const same = compareCoverage({ current: new Map([["p/src/a.ts", { hit: 10, found: 10 }]]), baseline });
  assert.deepEqual(same.failures, []);
  const better = compareCoverage({ current: new Map([["p/src/a.ts", { hit: 10, found: 10 }]]), baseline, newFileFloor: 0 });
  assert.deepEqual(better.failures, []);
  const worse = compareCoverage({ current: new Map([["p/src/a.ts", { hit: 9, found: 10 }]]), baseline });
  assert.equal(worse.failures.length, 1);
  assert.equal(worse.failures[0].kind, "drop");
  assert.match(worse.failures[0].message, /100\.00% -> 90\.00%/);
});

test("compareCoverage gates new files on the floor", () => {
  const current = new Map([["p/src/new.ts", { hit: 4, found: 10 }]]);
  const below = compareCoverage({ current, baseline: {}, newFileFloor: 80 });
  assert.equal(below.failures[0].kind, "new");
  const above = compareCoverage({ current: new Map([["p/src/new.ts", { hit: 9, found: 10 }]]), baseline: {}, newFileFloor: 80 });
  assert.deepEqual(above.failures, []);
  assert.match(above.notes[0], /record it with --update/);
});

test("compareCoverage fails a source file no test loads, unless exempt", () => {
  const current = new Map([["p/src/a.ts", { hit: 1, found: 1 }]]);
  const sourceFiles = ["p/src/a.ts", "p/src/never.ts"];
  const failed = compareCoverage({ current, baseline: {}, sourceFiles });
  assert.equal(failed.failures.length, 1);
  assert.equal(failed.failures[0].file, "p/src/never.ts");
  assert.equal(failed.failures[0].kind, "unloaded");
  const exempt = compareCoverage({ current, baseline: {}, sourceFiles, exempt: { "p/src/never.ts": "platform only" } });
  assert.deepEqual(exempt.failures, []);
});

test("compareCoverage distinguishes a missing file from a stale entry", () => {
  const baseline = { files: { "p/src/gone.ts": { hit: 1, found: 1 }, "p/src/here.ts": { hit: 1, found: 1 } } };
  const current = new Map();
  const result = compareCoverage({ current, baseline, exists: (file) => file.endsWith("here.ts") });
  assert.deepEqual(result.failures.map((f) => [f.kind, f.file]), [["missing", "p/src/here.ts"]]);
  assert.match(result.notes[0], /stale p\/src\/gone\.ts/);
});

test("updateBaseline records the report sorted and keeps exemptions", () => {
  const current = new Map([["p/src/b.ts", { hit: 1, found: 2 }], ["p/src/a.ts", { hit: 2, found: 2 }]]);
  const next = updateBaseline({ exempt: { "p/src/x.ts": "why" } }, current);
  assert.deepEqual(Object.keys(next.files), ["p/src/a.ts", "p/src/b.ts"]);
  assert.deepEqual(next.exempt, { "p/src/x.ts": "why" });
  assert.deepEqual(next.files["p/src/b.ts"], { hit: 1, found: 2 });
});

test("formatReport names every failure and the verdict", () => {
  const text = formatReport(
    { failures: [{ kind: "drop", file: "a.ts", message: "90.00% -> 80.00%" }], notes: ["new b.ts at 95.00%"] },
    { files: 2, total: 85, baseline: "base.json" },
  );
  assert.match(text, /2 file\(s\), 85\.00% lines \(baseline base\.json\)/);
  assert.match(text, /note: new b\.ts/);
  assert.match(text, /FAIL a\.ts: 90\.00% -> 80\.00%/);
  assert.match(text, /FAILED \(1\)/);
});

test("CLI: --update records, then the same report passes and a drop fails", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coverage-ratchet-"));
  try {
    fs.mkdirSync(path.join(dir, "pkg", "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "pkg", "src", "a.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(dir, "pkg", "src", "empty.ts"), "export type T = 1;\n");
    const lcov = path.join(dir, "lcov.info");
    fs.writeFileSync(lcov, record("src/a.ts", [1, 0]) + record("src/empty.ts", []));
    const run = (...args) =>
      spawnSync(process.execPath, [SCRIPT, lcov, "--root", dir, "--package", "pkg", "--baseline", "base.json", ...args], { encoding: "utf8" });

    const first = run();
    assert.equal(first.status, 1, first.stdout + first.stderr); // new a.ts at 50% < floor 80
    assert.match(first.stdout, /below the new-file floor/);

    const updated = run("--update", "--new-file-floor", "0");
    assert.equal(updated.status, 0, updated.stderr);
    assert.match(updated.stdout, /recorded 2 file\(s\)/);

    const clean = run();
    assert.equal(clean.status, 0, clean.stdout + clean.stderr);
    assert.match(clean.stdout, /coverage ratchet: OK/);

    fs.writeFileSync(lcov, record("src/a.ts", [0, 0]) + record("src/empty.ts", []));
    const dropped = run();
    assert.equal(dropped.status, 1);
    assert.match(dropped.stdout, /FAIL pkg\/src\/a\.ts: 50\.00% -> 0\.00%/);

    fs.writeFileSync(lcov, record("src/empty.ts", []));
    const unloaded = run();
    assert.equal(unloaded.status, 1);
    assert.match(unloaded.stdout, /FAIL pkg\/src\/a\.ts: never loaded/);

    const usage = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
    assert.equal(usage.status, 2);
    const bad = spawnSync(process.execPath, [SCRIPT, path.join(dir, "nope.info")], { encoding: "utf8" });
    assert.equal(bad.status, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

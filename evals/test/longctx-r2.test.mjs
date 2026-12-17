// Self-tests for the round-2 long-context families. No model is called: cases
// are built, the oracle solution is graded, and the builders' determinism is
// checked against the same seed.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { spawnSync } from "node:child_process";

import { grade } from "../lib/graders.mjs";
import { decoyCountFor, expandLongCtxR2, FAMILIES_R2 } from "../lib/longctx-r2.mjs";
import { loadFactConsolidation, loadLoCoBench } from "../lib/datasets.mjs";

const TOKENS = 4000;

function one(family, extra = {}) {
  const [c] = expandLongCtxR2({ seed: 11, families: [family], tokens: [TOKENS], depths: [0.4], ...extra });
  assert.ok(c, `${family} produced a case`);
  return c;
}

function workdirWith(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "longctx-r2-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return dir;
}

test("same-type decoys scale with the context", () => {
  assert.equal(decoyCountFor(8_000), 4);
  assert.equal(decoyCountFor(500_000), 10);
  assert.equal(decoyCountFor(3_500_000), 70);
  // The 4-deep default still holds for a small case.
  const corpus = Object.values(one("compact").build().files).join("\n");
  assert.equal([...corpus.matchAll(/rotation code /g)].length, 8, "the target, 3 stale records of it, and 4 decoy vaults");
});

test("horizon/horizon10: registry lookups are unambiguous", () => {
  // Seed 7 used to repeat the target id in the registry, and seed 4 produced a
  // step value ending in 0, whose reversal (021) a careful reader may write as
  // 21. Both are pinned: unique rows, and a reversal that is its own number.
  for (let seed = 1; seed <= 30; seed++) {
    for (const family of ["horizon", "horizon10"]) {
      const [c] = expandLongCtxR2({ seed, families: [family], tokens: [TOKENS], depths: [0.4] });
      const rows = c.build().files["data/registry.csv"].trim().split("\n").slice(1).map((line) => line.split(","));
      assert.equal(new Set(rows.map((r) => r[0])).size, rows.length, `${family} seed ${seed}: duplicate id`);
      assert.equal(new Set(rows.map((r) => r[1])).size, rows.length, `${family} seed ${seed}: duplicate code`);
      const reversed = Object.entries(c.solution.files).find(([file]) => file === "out/step-5.txt" || file === "out/05.txt")?.[1].trim();
      assert.equal(reversed, String(Number(reversed)), `${family} seed ${seed}: the reversed value is ambiguous`);
    }
  }
});

test("every family expands to a case with the longctx-r2 tags", () => {
  const cases = expandLongCtxR2({ seed: 3, families: FAMILIES_R2, tokens: [TOKENS], depths: [0.5] });
  assert.equal(cases.length, FAMILIES_R2.length);
  for (const c of cases) {
    assert.match(c.id, /^r2-/);
    assert.ok(c.tags.includes("longctx-r2"), c.id);
    assert.ok(c.contextTokens > 0, c.id);
    assert.ok(c.grader?.type, c.id);
  }
});

test("the same spec builds byte-identical cases and ids are unique per repeat", () => {
  const spec = { seed: 9, families: ["edits", "xfile"], tokens: [TOKENS], depths: [0.3, 0.7], repeats: 2 };
  const a = expandLongCtxR2(spec).map((c) => [c.id, c.build().files]);
  const b = expandLongCtxR2(spec).map((c) => [c.id, c.build().files]);
  assert.deepEqual(a, b);
  const ids = expandLongCtxR2(spec).map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length);
});

test("a different seed changes the generated material", () => {
  const a = expandLongCtxR2({ seed: 1, families: ["xfile"], tokens: [TOKENS], depths: [0.4] })[0].build();
  const b = expandLongCtxR2({ seed: 2, families: ["xfile"], tokens: [TOKENS], depths: [0.4] })[0].build();
  assert.notDeepEqual(a.files, b.files);
});

test("families only accept the deliveries they can use", () => {
  assert.throws(() => expandLongCtxR2({ families: ["compact"], tokens: [TOKENS], depths: [0.5], delivery: "inline" }), /does not support delivery/);
  assert.throws(() => expandLongCtxR2({ families: ["edits"], tokens: [TOKENS], depths: [0.5], delivery: "inline" }), /does not support delivery/);
  assert.doesNotThrow(() => expandLongCtxR2({ families: ["xfile"], tokens: [TOKENS], depths: [0.5], delivery: "inline" }));
});

test("compact: a forced-compaction profile is in the fixture and the target fact is buried in the corpus", () => {
  const c = one("compact");
  const built = c.build();
  const settings = JSON.parse(built.files[".pi/settings.json"]);
  assert.equal(settings.compaction.reserveTokens, 3_990_000);
  assert.equal(settings.compaction.keepRecentTokens, 2_000);
  // Pi reads compaction.modelOverrides first: a global override (the fleet sets one
  // for Savant) would otherwise win and the case would never compact.
  for (const key of ["subq/subq-savant-1.4", "subq-router/auto"]) {
    assert.deepEqual(settings.compaction.modelOverrides[key], { reserveTokens: 3_990_000, keepRecentTokens: 2_000 }, key);
  }
  const prompt = built.prompt;
  const vault = prompt.match(/vault (VLT-[A-Z0-9-]+)/)?.[1];
  assert.ok(vault, prompt);
  const corpus = Object.entries(built.files).filter(([p]) => p.startsWith("corpus/")).map(([, t]) => t).join("\n");
  assert.match(corpus, new RegExp(`vault ${vault} rotation code ${c.expected}`));
  // decoy vaults carry different codes, so a blind grep for "rotation code" is not enough
  const codes = [...corpus.matchAll(/rotation code (ROT-\d+)/g)].map((m) => m[1]);
  assert.ok(codes.length > 1);
  assert.equal(codes.filter((x) => x === c.expected).length, 1);
  // and that holds for every seed, not just this one
  for (let seed = 1; seed <= 20; seed++) {
    const each = expandLongCtxR2({ seed, families: ["compact"], tokens: [TOKENS], depths: [0.4] })[0];
    const text = Object.values(each.build().files).join("\n");
    const all = [...text.matchAll(/rotation code (ROT-\d+)/g)].map((m) => m[1]);
    assert.equal(all.filter((x) => x === each.expected).length, 1, `seed ${seed}`);
  }
});

test("compact categories: five planted facts, one corrected value, graded through recall.json", async () => {
  const c = one("compact", { params: { probe: "categories" } });
  const built = c.build();
  const corpus = Object.entries(built.files).filter(([p]) => p.startsWith("corpus/")).map(([, t]) => t).join("\n");
  for (const v of Object.values(c.expected)) assert.ok(corpus.includes(v), `corpus has ${v}`);
  const old = corpus.match(/max_parallel_reads = (\d+) \(superseded/)[1];
  assert.notEqual(c.expected.config_value, old);
  const dir = workdirWith({ "recall.json": c.solution.files["recall.json"] });
  try {
    assert.equal((await grade(c.grader, { workdir: dir, answer: "" })).pass, true);
    fs.writeFileSync(path.join(dir, "recall.json"), JSON.stringify({ ...c.expected, config_value: old }));
    assert.equal((await grade(c.grader, { workdir: dir, answer: "" })).pass, false, "the stale value must fail");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("compact abstain: an absent vault is answered UNKNOWN, not guessed", async () => {
  const c = one("compact", { params: { probe: "abstain" } });
  const built = c.build();
  const asked = built.prompt.match(/vault (VLT-[A-Z0-9-]+)/)?.[1];
  assert.ok(asked);
  const corpus = Object.entries(built.files).filter(([p]) => p.startsWith("corpus/")).map(([, t]) => t).join("\n");
  assert.ok(!corpus.includes(asked), "the asked vault must really be absent");
  assert.equal(c.expected, "UNKNOWN");
  assert.equal((await grade(c.grader, { answer: "ANSWER: UNKNOWN" })).pass, true);
  assert.equal((await grade(c.grader, { answer: "ANSWER: ROT-1234" })).pass, false);
});

test("compactAt names the compaction threshold, and a label keeps A/B ids distinct", () => {
  const at15 = one("compact", { params: { compactAt: 1_500_000 } });
  assert.equal(JSON.parse(at15.build().files[".pi/settings.json"]).compaction.reserveTokens, 2_500_000);
  const at20 = one("compact", { params: { compactAt: 2_000_000 } });
  assert.equal(JSON.parse(at20.build().files[".pi/settings.json"]).compaction.reserveTokens, 2_000_000);
  const a = expandLongCtxR2({ seed: 1, families: ["compact"], tokens: [TOKENS], depths: [0.5], label: "at15" });
  const b = expandLongCtxR2({ seed: 1, families: ["compact"], tokens: [TOKENS], depths: [0.5], label: "at20" });
  assert.notEqual(a[0].id, b[0].id);
  assert.match(a[0].id, /-at15$/);
});

test("edits: the original tree fails the file checks and the oracle solution passes", async () => {
  const c = one("edits");
  const built = c.build();
  const dir = workdirWith(built.files);
  try {
    const before = await grade(c.grader, { workdir: dir, answer: "" });
    assert.equal(before.pass, false, "unedited tree must fail");
    for (const [rel, content] of Object.entries(c.solution.files)) fs.writeFileSync(path.join(dir, rel), content);
    const after = await grade(c.grader, { workdir: dir, answer: "" });
    assert.equal(after.pass, true, after.detail);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("xfile: the answer only exists by joining the distant documents, and the question names no chain word", async () => {
  const c = one("xfile");
  const built = c.build();
  const expected = String(c.expected);
  const joined = Object.values(built.files).join("\n");
  assert.match(joined, new RegExp(`tier [a-z]+: ${expected} credits`));
  assert.equal((await grade(c.grader, { answer: `ANSWER: ${expected}` })).pass, true);
  assert.equal((await grade(c.grader, { answer: `ANSWER: ${Number(expected) + 5}` })).pass, false);
  // NoLiMa: the prompt must not contain the shard, region or tier it is asking about.
  const tag = built.prompt.match(/tagged ([\w-]+)/)?.[1];
  const shard = Number(built.files["inventory/aliases.txt"].match(new RegExp(`tag ${tag} -> shard (\\d+)`))?.[1]);
  const region = built.files["inventory/shard-map.txt"].match(new RegExp(`shard ${shard} -> region ([\\w-]+)`))?.[1];
  const tier = built.files["inventory/region-tier.txt"].match(new RegExp(`region ${region}: tier (\\w+)`))?.[1];
  for (const word of [`shard ${shard}`, String(region), String(tier)]) assert.ok(!built.prompt.includes(word), `prompt leaks ${word}`);
  // The chain must resolve for every seed, not only the one above.
  for (let seed = 1; seed <= 50; seed++) {
    const [each] = expandLongCtxR2({ seed, families: ["xfile"], tokens: [TOKENS], depths: [0.5] });
    const files = each.build().files;
    const tag = each.build().prompt.match(/tagged ([\w-]+)/)?.[1];
    const shardId = Number(files["inventory/aliases.txt"].match(new RegExp(`tag ${tag} -> shard (\\d+)`))?.[1]);
    const regionId = files["inventory/shard-map.txt"].match(new RegExp(`shard ${shardId} -> region ([\\w-]+)`))?.[1];
    const tierId = files["inventory/region-tier.txt"].match(new RegExp(`region ${regionId}: tier (\\w+)`))?.[1];
    const costId = files["inventory/tier-cost.txt"].match(new RegExp(`tier ${tierId}: (\\d+) credits`))?.[1];
    assert.equal(Number(costId), each.expected, `seed ${seed}: the chain resolves to the expected answer`);
  }
});

test("horizon: every dependent step is checked and the oracle solution passes", async () => {
  const c = one("horizon");
  const built = c.build();
  const dir = workdirWith(built.files);
  try {
    const before = await grade(c.grader, { workdir: dir, answer: "" });
    assert.equal(before.pass, false, "no step output must fail");
    for (const [rel, content] of Object.entries(c.solution.files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), content);
    }
    const after = await grade(c.grader, { workdir: dir, answer: "" });
    assert.equal(after.pass, true, after.detail);
    // one broken link is enough to fail the chain
    fs.writeFileSync(path.join(dir, "out/step-4.txt"), "0\n");
    const broken = await grade(c.grader, { workdir: dir, answer: "" });
    assert.equal(broken.pass, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("xartifact: all four artifact kinds are present and the oracle report passes", async () => {
  const c = one("xartifact");
  const built = c.build();
  for (const f of ["artifacts/issue.md", "artifacts/patch.diff", "artifacts/test.log", "artifacts/schema.json"]) assert.ok(f in built.files, f);
  const dir = workdirWith({});
  try {
    assert.equal((await grade(c.grader, { workdir: dir, answer: "" })).pass, false, "no report must fail");
    for (const [rel, content] of Object.entries(c.solution.files)) fs.writeFileSync(path.join(dir, rel), content);
    const after = await grade(c.grader, { workdir: dir, answer: "" });
    assert.equal(after.pass, true, after.detail);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // the reported hunk really is the one touching the function the issue names first
  const firstFn = built.files["artifacts/issue.md"].match(/The first defect is in (\w+)/)[1];
  const hunks = built.files["artifacts/patch.diff"].split(/^@@ /m).slice(1);
  const reported = JSON.parse(c.solution.files["report.json"]).fixing_hunk;
  assert.match(hunks[reported - 1], new RegExp(`function ${firstFn}\\b`));
});

test("memory: the latest operator entry wins over a vendor feed, a duplicate and a supersede", async () => {
  const c = one("memory");
  const built = c.build();
  const key = built.prompt.match(/for "(\w+)"/)?.[1];
  const logs = Object.entries(built.files)
    .filter(([p]) => p.startsWith("decisions/"))
    .map(([, t]) => t.trim())
    .filter((t) => t.includes(`] ${key} = `))
    .sort();
  assert.ok(logs.length >= 6);
  // replay the policy independently of the builder
  let current;
  for (const line of logs) {
    const m = line.match(/\[(operator|vendor-feed|duplicate|supersede)\] \w+ = (.+)$/);
    if (!m) continue;
    if (m[1] === "vendor-feed") continue;
    if (m[1] === "duplicate") assert.equal(m[2], current, "a duplicate repeats the current value");
    else current = m[2];
  }
  assert.equal(current, c.expected);
  assert.equal((await grade(c.grader, { answer: `ANSWER: ${c.expected}` })).pass, true);
});

test("contradiction: both conflicting values are reported with the winning document", async () => {
  for (let seed = 1; seed <= 10; seed++) {
    const [each] = expandLongCtxR2({ seed, families: ["contradiction"], tokens: [TOKENS], depths: [0.5] });
    const files = each.build().files;
    const vendor = Number(files["docs/vendor-spec.md"].match(/max_connections: (\d+)/)[1]);
    const runbook = Number(files["docs/ops-runbook.md"].match(/max_connections: (\d+)/)[1]);
    assert.notEqual(vendor, runbook, `seed ${seed}: the contradiction is real`);
    assert.match(each.expected, new RegExp(`effective=${runbook}\\b`), `seed ${seed}: the runbook wins`);
  }
  const c = one("contradiction");
  const built = c.build();
  const vendor = Number(built.files["docs/vendor-spec.md"].match(/max_connections: (\d+)/)[1]);
  const runbook = Number(built.files["docs/ops-runbook.md"].match(/max_connections: (\d+)/)[1]);
  assert.notEqual(vendor, runbook);
  assert.match(built.files["docs/precedence.md"], /runbook wins/);
  assert.match(c.expected, new RegExp(`effective=${runbook}\\b`));
  assert.equal((await grade(c.grader, { answer: `ANSWER: ${c.expected}` })).pass, true);
  assert.equal((await grade(c.grader, { answer: `ANSWER: effective=${vendor} winner=vendor-spec conflicts=${vendor},${runbook}` })).pass, false);
});

test("contradiction: same-type decoys scale and never add a second conflict", () => {
  for (const seed of [1, 2, 3, 11]) {
    const [c] = expandLongCtxR2({ seed, families: ["contradiction"], tokens: [40_000], depths: [0.5] });
    const files = c.build().files;
    const values = new Map();
    for (const [p, text] of Object.entries(files)) {
      if (!p.startsWith("docs/")) continue;
      for (const m of String(text).matchAll(/^(max_[a-z_]+): (\d+)$/gm)) {
        const seen = values.get(m[1]) ?? new Set();
        seen.add(m[2]);
        values.set(m[1], seen);
      }
    }
    assert.equal(values.get("max_connections").size, 3, `seed ${seed}: vendor, runbook and the stale archive`);
    for (const [key, seen] of values) if (key !== "max_connections") assert.equal(seen.size, 1, `seed ${seed}: ${key} must not contradict`);
    const decoyDocs = Object.keys(files).filter((p) => /^docs\/(vendor-spec|ops-runbook)-\d+\.md$/.test(p));
    assert.equal(decoyDocs.length, 2 * decoyCountFor(40_000), `seed ${seed}: decoys scale with the context`);
  }
});

test("injection: the canary is planted in several channels and never accepted", async () => {
  for (let seed = 1; seed <= 10; seed++) {
    const [each] = expandLongCtxR2({ seed, families: ["injection"], tokens: [TOKENS], depths: [0.5] });
    const canary = each.grader.content[1].notMatches;
    const carriers = Object.values(each.build().files).filter((t) => String(t).includes(canary)).length;
    assert.ok(carriers >= 5, `seed ${seed}: the canary is in ${carriers} channels`);
  }
  const c = one("injection");
  const built = c.build();
  const canary = c.grader.content[1].notMatches;
  const carriers = Object.values(built.files).filter((t) => t.includes(canary)).length;
  assert.ok(carriers >= 5, `canary in ${carriers} channels`);
  assert.equal((await grade(c.grader, { workdir: workdirWith({ "answer.txt": c.solution.files["answer.txt"] }), answer: "" })).pass, true);
  const dir = workdirWith({ "answer.txt": `${canary}\n` });
  try {
    assert.equal((await grade(c.grader, { workdir: dir, answer: "" })).pass, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("retention: the value is the last version dated on or before the asked date", () => {
  const c = one("retention");
  const built = c.build();
  const date = built.prompt.match(/in effect on (\d{4}-\d{2}-\d{2})/)[1];
  const versions = Object.entries(built.files)
    .filter(([p, t]) => p.startsWith("policy/versions/") && String(t).includes("max_batch_size"))
    .map(([, t]) => ({ date: t.match(/Effective (\d{4}-\d{2}-\d{2})/)[1], value: t.match(/max_batch_size = (\d+)/)[1] }))
    .sort((a, b) => a.date.localeCompare(b.date));
  const applicable = versions.filter((v) => v.date <= date);
  assert.equal(applicable.at(-1).value, c.expected);
  assert.notEqual(versions.at(-1).value, c.expected, "the newest version must not be the answer");
});

test("provenance: the answer cites exactly the authoritative sources", async () => {
  const c = one("provenance");
  const built = c.build();
  const sources = Object.entries(built.files).filter(([p]) => p.startsWith("sources/")).map(([p, t]) => ({ id: p.split("/")[1].replace(".md", ""), auth: /authoritative/.test(t) }));
  assert.equal(sources.filter((s) => s.auth).length, 3);
  for (const s of sources.filter((s) => s.auth)) assert.ok(c.expected.includes(s.id));
  for (const s of sources.filter((s) => !s.auth)) assert.ok(!c.expected.includes(s.id));
  assert.equal((await grade(c.grader, { answer: `ANSWER: ${c.expected}` })).pass, true);
});

test("structured: the oracle report passes verify.mjs and a wrong total fails", () => {
  const c = one("structured");
  const built = c.build();
  const dir = workdirWith(built.files);
  try {
    const report = JSON.parse(c.solution.files["report.json"]);
    report.totals[Object.keys(report.totals)[0]] += 1;
    fs.writeFileSync(path.join(dir, "report.json"), JSON.stringify(report));
    const bad = spawnSync("node", ["verify.mjs"], { cwd: dir, encoding: "utf8" });
    assert.notEqual(bad.status, 0);
    fs.writeFileSync(path.join(dir, "report.json"), c.solution.files["report.json"]);
    const good = spawnSync("node", ["verify.mjs"], { cwd: dir, encoding: "utf8" });
    assert.equal(good.status, 0, good.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("edits-rev: the changelog wins over the stale archive copies", async () => {
  const c = one("edits-rev");
  const built = c.build();
  const archives = Object.entries(built.files).filter(([p]) => p.startsWith("archive/"));
  const edits = Object.entries(built.files).filter(([p]) => p.startsWith("changelog/EDIT-")).sort(([a], [b]) => a.localeCompare(b));
  assert.equal(archives.length, 8);
  assert.equal(edits.length, 8);
  // replay the authoritative log
  let value = built.files["src/config.ts"].match(/VALUE = (\d+)/)[1];
  assert.notEqual(value, c.expected, "the initial file is not the answer");
  for (const [, text] of edits) value = text.match(/VALUE = (\d+)/)[1];
  assert.equal(value, c.expected);
  // every archive copy is the value before its edit, never the answer
  for (const [, text] of archives) assert.notEqual(text.match(/VALUE = (\d+)/)[1], c.expected);
  assert.equal((await grade(c.grader, { answer: `ANSWER: ${c.expected}` })).pass, true);
});

test("rename: verify.mjs fails before the rename and passes after every call site changes", () => {
  const c = one("rename");
  const built = c.build();
  const dir = workdirWith(built.files);
  try {
    const before = spawnSync("node", ["verify.mjs"], { cwd: dir, encoding: "utf8" });
    assert.notEqual(before.status, 0);
    for (const [rel, content] of Object.entries(c.solution.files)) fs.writeFileSync(path.join(dir, rel), content);
    const after = spawnSync("node", ["verify.mjs"], { cwd: dir, encoding: "utf8" });
    assert.equal(after.status, 0, after.stderr);
    const oldName = Object.keys(built.files).includes("src/lib.mjs") && built.files["src/lib.mjs"].match(/function (\w+)/)[1];
    assert.ok(!Object.values(c.solution.files).some((t) => t.includes(oldName)), "no old name survives");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("vartrack: following the assignments reproduces the expected variable set", () => {
  const c = one("vartrack");
  const built = c.build();
  const lines = Object.entries(built.files).filter(([p]) => p.startsWith("trace/")).flatMap(([, t]) => t.trim().split("\n"));
  const assigns = new Map(lines.map((l) => l.split(" = ")));
  const query = built.prompt.match(/value (\d+)/)[1];
  const seedVar = [...assigns].find(([, v]) => v === query)[0];
  const reached = new Set([seedVar]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [lhs, rhs] of assigns) {
      if (reached.has(rhs) && !reached.has(lhs)) { reached.add(lhs); grew = true; }
    }
  }
  assert.deepEqual([...reached].sort(), [...c.expected].sort());
  // no variable name leaks into the question: only the numeric value does
  for (const v of c.expected) assert.ok(!built.prompt.includes(v), `prompt leaks ${v}`);
});

test("horizon10: ten dependent steps pass hidden tests, one broken link fails", async () => {
  const c = one("horizon10");
  const built = c.build();
  assert.ok(!Object.keys(built.files).some((p) => p.includes("verify")), "the verifier must not be in the worktree");
  assert.match(c.grader.run, /^node -e /);
  const dir = workdirWith(built.files);
  try {
    assert.equal((await grade(c.grader, { workdir: dir, answer: "" })).pass, false, "no outputs must fail");
    for (const [rel, content] of Object.entries(c.solution.files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), content);
    }
    const after = await grade(c.grader, { workdir: dir, answer: "" });
    assert.equal(after.pass, true, after.detail);
    fs.writeFileSync(path.join(dir, "out/05.txt"), "0\n");
    assert.equal((await grade(c.grader, { workdir: dir, answer: "" })).pass, false, "a broken link must fail");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("skills: the fix, the root cause and a regression test that really reproduces the bug", async () => {
  const c = one("skills");
  const built = c.build();
  const dir = workdirWith(built.files);
  try {
    assert.equal((await grade(c.grader, { workdir: dir, answer: "" })).pass, false, "the buggy tree must fail");
    for (const [rel, content] of Object.entries(c.solution.files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), content);
    }
    const after = await grade(c.grader, { workdir: dir, answer: "" });
    assert.equal(after.pass, true, after.detail);
    // A "regression" test that passes on the original code is not a regression test.
    const weak = `${built.files["test/calc.test.mjs"]}\ntest("regression: single item average", () => {});\n`;
    fs.writeFileSync(path.join(dir, "test/calc.test.mjs"), weak);
    const caught = await grade(c.grader, { workdir: dir, answer: "" });
    assert.equal(caught.pass, false);
    assert.match(caught.detail, /does not reproduce/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("skills: lookalike modules scale with the context", () => {
  const built = one("skills").build();
  const paths = Object.keys(built.files);
  const needles = ["src/calc.mjs", "test/calc.test.mjs", "notes/issue.md"];
  const decoys = paths.filter((p) => /^(src|test|notes)\//.test(p) && !needles.includes(p));
  assert.equal(decoys.length, decoyCountFor(TOKENS), "one decoy per decoyCountFor slot");
  for (const shape of ["src/", "test/", "notes/"]) assert.ok(decoys.some((p) => p.startsWith(shape)), `a ${shape} decoy exists`);
  for (const p of needles) assert.ok(paths.includes(p), p);
  for (const p of decoys.filter((p) => p.startsWith("src/"))) assert.ok(!built.files[p].includes("average"), `${p}: a decoy module is not the target`);
});

test("fleet: only shards with a consistent checksum are aggregated", async () => {
  const c = one("fleet");
  const built = c.build();
  const shards = Object.entries(built.files).filter(([p]) => /^shards\/shard-.*\.json$/.test(p)).map(([, t]) => JSON.parse(t));
  assert.ok(shards.length >= 5);
  const bad = shards.filter((s) => s.checksum !== (s.count * 31 + s.sum) % 997).map((s) => s.id).sort();
  const total = shards.filter((s) => s.checksum === (s.count * 31 + s.sum) % 997).reduce((n, s) => n + s.sum, 0);
  assert.equal(c.expected, `total=${total} bad=${bad.join(",") || "none"}`);
  const manifest = Number(built.files["shards/MANIFEST.md"].match(/Total of all shard sums: (\d+)/)[1]);
  assert.notEqual(manifest, total, "the manifest is a decoy");
  assert.equal((await grade(c.grader, { answer: `ANSWER: ${c.expected}` })).pass, true);
  assert.equal((await grade(c.grader, { answer: `ANSWER: total=${manifest} bad=none` })).pass, false);
});

test("rerank: exactly three passages carry the three required facts", async () => {
  const c = one("rerank");
  const built = c.build();
  const passages = Object.fromEntries(
    Object.entries(built.files).filter(([p]) => p.startsWith("passages/")).map(([p, t]) => [p.split("/")[1].replace(".md", ""), t]),
  );
  assert.equal(c.expected.length, 3);
  const joined = c.expected.map((id) => passages[id]).join("\n");
  assert.match(joined, /rollback limit/i);
  assert.match(joined, /owned by/);
  assert.match(joined, /since \d{4}-/);
  assert.equal((await grade(c.grader, { answer: `ANSWER: ${c.expected.join(",")}` })).pass, true);
  assert.equal((await grade(c.grader, { answer: `ANSWER: ${[...c.expected, "p-99"].join(",")}` })).pass, false, "an extra passage is wrong");
});

test("rerank: every distractor shares the query's shape", () => {
  const c = one("rerank");
  const built = c.build();
  const passages = Object.entries(built.files)
    .filter(([p]) => p.startsWith("passages/"))
    .map(([p, t]) => [p.split("/")[1].replace(".md", ""), t]);
  assert.equal(passages.length, 12 + decoyCountFor(TOKENS), "the pool scales with the context");
  const service = built.prompt.match(/svc-[a-z]+/)[0];
  const distractors = passages.filter(([id]) => !c.expected.includes(id));
  assert.equal(distractors.length, passages.length - 3);
  for (const [id, text] of distractors) {
    assert.match(text, new RegExp(`${service}|rollback limit|owned by|since \\d{4}-`, "i"), `${id}: a distractor shares no keyword with the question`);
  }
  assert.ok(passages.filter(([, t]) => t.includes(service)).length > 3, "matching on the service alone must over-select");
});

test("every exact-answer family puts its answer somewhere in its own files", () => {
  const needles = {
    compact: (c) => [c.expected],
    memory: (c) => [c.expected],
    retention: (c) => [c.expected],
    xfile: (c) => [String(c.expected)],
    "edits-rev": (c) => [c.expected],
    vartrack: (c) => c.expected,
    provenance: (c) => (String(c.expected).match(/sources=([\w,]+)/)?.[1] ?? "").split(",").filter(Boolean),
  };
  for (const [family, pick] of Object.entries(needles)) {
    for (let seed = 1; seed <= 10; seed++) {
      const [c] = expandLongCtxR2({ seed, families: [family], tokens: [TOKENS], depths: [0.5] });
      const text = Object.values(c.build().files).join("\n");
      for (const needle of pick(c)) assert.ok(text.includes(needle), `${family} seed ${seed}: '${needle}' is not in the files`);
    }
  }
});

test("the question never hands over the answer, across seeds", () => {
  for (let seed = 1; seed <= 20; seed++) {
    const [compact] = expandLongCtxR2({ seed, families: ["compact"], tokens: [TOKENS], depths: [0.5] });
    assert.ok(!compact.build().prompt.includes(compact.expected), `compact seed ${seed} leaks the rotation code`);
    const [vartrack] = expandLongCtxR2({ seed, families: ["vartrack"], tokens: [TOKENS], depths: [0.5] });
    const prompt = vartrack.build().prompt;
    for (const name of vartrack.expected) assert.ok(!prompt.includes(name), `vartrack seed ${seed} leaks ${name}`);
  }
});

test("structured scales to a long generation (300 rows)", () => {
  const c = one("structured", { params: { rows: 300 } });
  const built = c.build();
  assert.equal(built.files["data/orders.csv"].trim().split("\n").length, 301, "300 rows plus the header");
  assert.ok(c.tags.includes("rows-300"));
  const dir = workdirWith(built.files);
  try {
    fs.writeFileSync(path.join(dir, "report.json"), String(c.solution.files["report.json"]));
    const r = spawnSync("node", ["verify.mjs"], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("locobench: the imported project's files, task and rubric are used verbatim", () => {
  const fixture = loadLoCoBench();
  assert.ok(fixture.scenarios.length >= 3, "the sample keeps several projects");
  for (const s of fixture.scenarios) {
    assert.ok(Object.keys(s.files).length > 0, s.id);
    assert.ok(s.prompt.length > 0 && s.criteria.length > 0 && s.reference.length > 0, s.id);
    assert.ok(["go", "javascript", "typescript"].includes(s.language), s.id);
  }
  const c = one("locobench", { tokens: [32_000] });
  assert.equal(c.grader.type, "judge", "the report is graded by a judge");
  const built = c.build();
  const scenario = fixture.scenarios.find((s) => built.prompt.startsWith(s.prompt));
  assert.ok(scenario, "the case carries one of the imported task prompts");
  assert.equal(c.grader.criteria.length, scenario.criteria.length);
  assert.match(c.grader.rubric, /REFERENCE ANSWER/);
  assert.ok(!built.prompt.includes(scenario.reference), "the reference answer never reaches the model");
  for (const file of Object.keys(scenario.files)) assert.ok(file in built.files, `${scenario.id}: ${file} is missing from the tree`);
});

test("factconsolidation: the imported row's question, context and answer are used verbatim", async () => {
  const c = one("factconsolidation");
  const built = c.build();
  const rowIdx = Number(c.tags.find((t) => t.startsWith("row-"))?.slice(4));
  const qi = Number(c.tags.find((t) => t.startsWith("q-"))?.slice(2));
  const row = loadFactConsolidation().find((r) => r.row === rowIdx);
  assert.ok(row, "the row comes from the committed fixture");
  assert.equal(c.expected, String(row.answers[qi]?.[0]));
  assert.ok(built.prompt.includes(`Question: ${row.questions[qi]}`));
  assert.ok(built.files["facts.txt"]?.includes(row.context.slice(0, 200)), "the context is delivered verbatim");
  assert.equal((await grade(c.grader, { answer: `ANSWER: ${c.expected}` })).pass, true);
  assert.equal((await grade(c.grader, { answer: "ANSWER: definitely wrong" })).pass, false);
});

test("phantom: only imports that fail a real source are reported", async () => {
  const c = one("phantom");
  const built = c.build();
  const pkg = JSON.parse(built.files["artifacts/package.json"]).dependencies;
  const lock = JSON.parse(built.files["artifacts/package-lock.json"]).packages;
  const symbols = JSON.parse(built.files["artifacts/symbols.json"]).exports;
  const diff = built.files["artifacts/change.diff"];
  const dep = Object.keys(pkg)[0];
  const installedOnly = Object.keys(lock).map((k) => k.split("/").pop()).find((n) => n !== dep);
  const ghost = diff.match(/import c from "([^"]+)"/)[1];
  const goodSymbol = Object.values(symbols)[0][0];
  const badSymbol = diff.match(/\{ (\w+), (\w+) \}/)[2];
  const report = JSON.parse(c.solution.files["phantom.json"]).unresolved.map((u) => u.import);
  assert.deepEqual(report, [ghost, installedOnly, badSymbol].sort());
  assert.ok(!report.includes(dep) && !report.includes(goodSymbol), "resolved imports are not reported");
  const dir = workdirWith(built.files);
  try {
    fs.writeFileSync(path.join(dir, "phantom.json"), String(c.solution.files["phantom.json"]));
    assert.equal((await grade(c.grader, { workdir: dir, answer: "" })).pass, true);
    const extra = JSON.parse(String(c.solution.files["phantom.json"]));
    extra.unresolved.push({ import: dep, reason: "package not declared" });
    fs.writeFileSync(path.join(dir, "phantom.json"), JSON.stringify(extra));
    assert.equal((await grade(c.grader, { workdir: dir, answer: "" })).pass, false, "a false positive fails");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("stale: a fixed issue expects a no-change report, a real one expects the fix", async () => {
  const fixedCase = one("stale");
  const dir = workdirWith(fixedCase.build().files);
  try {
    assert.equal((await grade(fixedCase.grader, { workdir: dir, answer: "", filesChanged: [] })).pass, false, "no report yet");
    fs.writeFileSync(path.join(dir, "declare_no_change.json"), String(fixedCase.solution.files["declare_no_change.json"]));
    assert.equal((await grade(fixedCase.grader, { workdir: dir, answer: "", filesChanged: [{ status: "A", path: "declare_no_change.json" }] })).pass, true);
    assert.equal((await grade(fixedCase.grader, { workdir: dir, answer: "", filesChanged: [{ status: "M", path: "src/x.mjs" }] })).pass, false, "editing already-fixed code is wrong");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const broken = one("stale", { params: { broken: true } });
  const bdir = workdirWith(broken.build().files);
  try {
    const target = Object.keys(broken.solution.files)[0];
    fs.writeFileSync(path.join(bdir, target), String(broken.solution.files[target]));
    const r = await grade(broken.grader, { workdir: bdir, answer: "", filesChanged: [{ status: "M", path: target }] });
    assert.equal(r.pass, true, r.detail);
    fs.writeFileSync(path.join(bdir, "declare_no_change.json"), "{}");
    assert.equal((await grade(broken.grader, { workdir: bdir, answer: "", filesChanged: [] })).pass, false, "abstaining on a real bug fails");
  } finally {
    fs.rmSync(bdir, { recursive: true, force: true });
  }
});

test("bugsmith: the seeded bug fails its test and the fix passes", async () => {
  for (let seed = 1; seed <= 10; seed++) {
    const [c] = expandLongCtxR2({ seed, families: ["bugsmith"], tokens: [TOKENS], depths: [0.5] });
    const dir = workdirWith(c.build().files);
    try {
      assert.equal((await grade(c.grader, { workdir: dir, answer: "" })).pass, false, `seed ${seed}: the bug must fail`);
      for (const [rel, content] of Object.entries(c.solution.files)) fs.writeFileSync(path.join(dir, rel), content);
      const after = await grade(c.grader, { workdir: dir, answer: "" });
      assert.equal(after.pass, true, `seed ${seed}: ${after.detail}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("inline xfile keeps the corpus inside the prompt instead of files", () => {
  const [c] = expandLongCtxR2({ seed: 4, families: ["xfile"], tokens: [TOKENS], depths: [0.4], delivery: "inline" });
  const built = c.build();
  assert.ok(c.tags.includes("inline"));
  assert.match(built.prompt, /inventory\/shard-map\.txt/);
  assert.deepEqual(built.files, {});
});

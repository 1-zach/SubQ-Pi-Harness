import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { listSpills, recallFromFiles, recallFromSpills } from "../src/runtime/recall.ts";
import { registerRecallTool } from "../src/tools/recall.ts";

function dir(t: any) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "recall-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

test("a literal search is case-insensitive and reports file and line", (t) => {
  const d = dir(t);
  fs.writeFileSync(path.join(d, "1-bash-a.log"), "alpha\nSUBQ key here\n");
  fs.writeFileSync(path.join(d, "2-read-b.log"), "nothing\nsubq again\n");
  const out = recallFromSpills(d, { query: "subq" });
  assert.equal(out.matches.length, 2);
  assert.deepEqual(out.matches.map((m) => `${m.file}:${m.line}`), ["2-read-b.log:2", "1-bash-a.log:2"], "newest spill first");
  assert.equal(out.filesMatched, 2);
});

test("a regex search works, and bad regexes throw", (t) => {
  const d = dir(t);
  fs.writeFileSync(path.join(d, "1-a.log"), "rot-1234\nrot-99\n");
  assert.equal(recallFromSpills(d, { query: "rot-\\d{4}", regex: true }).matches.length, 1);
  assert.throws(() => recallFromSpills(d, { query: "(", regex: true }));
  assert.throws(() => recallFromSpills(d, { query: "" }));
});

test("a handle selects one file and cannot escape the directory", (t) => {
  const d = dir(t);
  fs.writeFileSync(path.join(d, "1-a.log"), "needle\n");
  fs.writeFileSync(path.join(d, "2-b.log"), "needle\n");
  assert.equal(recallFromSpills(d, { query: "needle", handle: "2-b.log" }).matches.length, 1);
  assert.equal(recallFromSpills(d, { query: "needle", handle: "../../etc/passwd" }).matches.length, 0, "basename only, nothing outside");
});

test("every bound is visible: matches are capped and truncated is set", (t) => {
  const d = dir(t);
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(d, `${i}-a.log`), "hit\nhit\n");
  const out = recallFromSpills(d, { query: "hit", maxMatches: 3, maxFiles: 2 });
  assert.equal(out.matches.length, 3);
  assert.equal(out.truncated, true);
  assert.equal(listSpills(d).length, 5);
  assert.equal(recallFromSpills(path.join(d, "missing"), { query: "x" }).matches.length, 0);
});

test("the recall tool returns bounded matches from the agent's spill dir", async (t) => {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "recall-tool-"));
  t.after(() => fs.rmSync(agentDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(agentDir, "state", "tool-results"), { recursive: true });
  fs.writeFileSync(path.join(agentDir, "state", "tool-results", "1-a.log"), "line one\nneedle here\n");
  let def: any;
  registerRecallTool({ registerTool: (d: any) => (def = d) } as any, agentDir);
  const out = await def.execute("c1", { query: "needle" }, undefined, undefined, {});
  assert.match(out.content[0].text, /1-a\.log:2: needle here/);
  assert.equal(out.details.matches.length, 1);
  const none = await def.execute("c2", { query: "absent" }, undefined, undefined, {});
  assert.match(none.content[0].text, /no match/);
});

test("the search also runs over an explicit file list (the router log)", (t) => {
  const d = dir(t);
  const log = path.join(d, "subq-router.jsonl");
  fs.writeFileSync(log, '{"reason":"user","pick":"savant"}\n{"reason":"retry","pick":"glm"}\n');
  const out = recallFromFiles([log], { query: "retry" });
  assert.equal(out.matches.length, 1);
  assert.match(out.matches[0]!.text, /glm/);
  assert.equal(recallFromFiles([path.join(d, "missing.jsonl")], { query: "x" }).matches.length, 0);
});

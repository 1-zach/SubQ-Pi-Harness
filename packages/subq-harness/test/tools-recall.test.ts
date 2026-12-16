import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerRecallTool } from "../src/tools/recall.ts";

/** The tool's one text block, or "" (the test asserts on it either way). */
const textOf = (out: { content: { text: string }[] }): string => out.content[0]?.text ?? "";

type Tool = { execute: (id: string, params: Record<string, unknown>) => Promise<{ content: { text: string }[]; details: unknown }> };

/** Registers the tool on a fake API and returns it, so execute() can be driven directly. */
function recallTool(agentDir: string): Tool {
  const captured: Tool[] = [];
  const pi = {
    registerTool: (definition: unknown) => {
      captured.push(definition as Tool);
    },
  } as unknown as ExtensionAPI;
  registerRecallTool(pi, agentDir);
  assert.equal(captured.length, 1, "the tool was registered once");
  return captured[0]!;
}

/** A fresh agent dir with two spill files, newest last by name. */
function withSpills(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recall-test-"));
  const spills = path.join(dir, "state", "tool-results");
  fs.mkdirSync(spills, { recursive: true });
  fs.writeFileSync(path.join(spills, "a.log"), ["first line", "the needle is here", "third line"].join("\n"));
  fs.writeFileSync(path.join(spills, "b.log"), ["nothing", "NEEDLE again, in capitals", "x".repeat(400)].join("\n"));
  return dir;
}

test("recall finds a literal match case-insensitively, with its file and line", async () => {
  const tool = recallTool(withSpills());
  const out = await tool.execute("call-1", { query: "needle" });
  assert.match(textOf(out), /2 match\(es\) in 2\/2 file\(s\)/);
  assert.match(textOf(out), /a\.log:2: the needle is here/);
  assert.match(textOf(out), /b\.log:2: NEEDLE again, in capitals/);
});

test("recall says so when nothing matches, and how many files it read", async () => {
  const tool = recallTool(withSpills());
  const out = await tool.execute("call-2", { query: "surely-not-there" });
  assert.equal(textOf(out), "no match (2 file(s) scanned)");
});

test("recall takes a regular expression, a handle, and a match cap", async () => {
  const dir = withSpills();
  const tool = recallTool(dir);
  assert.match(textOf(await tool.execute("call-3", { query: "nee+dle", regex: true })), /2 match\(es\)/);
  assert.match(textOf(await tool.execute("call-4", { query: "needle", handle: "b.log" })), /1 match\(es\) in 1\/1 file\(s\)/);
  const capped = await tool.execute("call-5", { query: "needle", maxMatches: 1 });
  assert.match(textOf(capped), /1 match\(es\).*\(truncated\)/);
});

test("recall cuts a long matching line and scans no files when there are none", async () => {
  const tool = recallTool(withSpills());
  const long = await tool.execute("call-6", { query: "xxxx" });
  assert.match(textOf(long), /…$/);
  const empty = recallTool(fs.mkdtempSync(path.join(os.tmpdir(), "recall-empty-")));
  assert.equal(textOf(await empty.execute("call-7", { query: "anything" })), "no match (0 file(s) scanned)");
});

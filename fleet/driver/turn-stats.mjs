#!/usr/bin/env node
// turn-stats.mjs <out.jsonl> <byte-offset>
// Summarises one agent turn: everything the Pi RPC agent wrote to out.jsonl after <byte-offset>.
// Prints one line of key=value pairs for loop.sh:
//   settled=0|1   the agent emitted agent_settled (the turn is over)
//   ok=N err=N    assistant messages that ended normally / with an error (429s, rejected requests)
//   tools=N       tool calls made in the turn
//   compaction=0|1  a compaction ran during the turn
//   degenerate=0|1  the model wrote tool calls as plain text (e.g. "<invoke name=") and made no real call
//   err429=N      errors whose message starts with 429
//   ctxk=N        context (input + cacheRead, in K tokens) of the turn's last successful call
// Streams the file from the offset, so a multi-GB out.jsonl costs only the turn's bytes.
import fs from "node:fs";

const DEGENERATE = /<invoke name=|<parameter name=|<\|[A-Za-z]+\|/;

export function statsFromLines(lines) {
  const s = { settled: 0, ok: 0, err: 0, err429: 0, tools: 0, compaction: 0, degenerate: 0, ctxk: 0 };
  let textCalls = 0;
  for (const line of lines) {
    if (!line) continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if (j.type === "agent_settled") s.settled = 1;
    if (typeof j.type === "string" && j.type.startsWith("compaction_")) s.compaction = 1;
    if (j.type !== "message_end" || j.message?.role !== "assistant") continue;
    const m = j.message;
    if (m.stopReason === "error") {
      s.err++;
      if (/^429/.test(String(m.errorMessage || ""))) s.err429++;
      continue;
    }
    s.ok++;
    const u = m.usage || {};
    const ctx = (u.input || 0) + (u.cacheRead || 0);
    if (ctx > 0) s.ctxk = Math.round(ctx / 1000);
    const parts = Array.isArray(m.content) ? m.content : [];
    s.tools += parts.filter((p) => p.type === "toolCall").length;
    const text = parts.filter((p) => p.type === "text").map((p) => p.text).join("\n");
    if (DEGENERATE.test(text)) textCalls++;
  }
  s.degenerate = textCalls > 0 && s.tools === 0 ? 1 : 0;
  return s;
}

export function format(s) {
  return Object.entries(s).map(([k, v]) => `${k}=${v}`).join(" ");
}

async function main() {
  const [file, offArg] = process.argv.slice(2);
  const start = Math.max(0, Number(offArg) || 0);
  let size = 0;
  try { size = fs.statSync(file).size; } catch { console.log(format(statsFromLines([]))); return; }
  if (start >= size) { console.log(format(statsFromLines([]))); return; }
  const chunks = [];
  await new Promise((resolve, reject) => {
    fs.createReadStream(file, { start, encoding: "utf8" })
      .on("data", (c) => chunks.push(c)).on("end", resolve).on("error", reject);
  });
  console.log(format(statsFromLines(chunks.join("").split("\n"))));
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("turn-stats.mjs")) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}

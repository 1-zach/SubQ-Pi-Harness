// longctx.mjs: deterministic, seeded long-context eval cases for ultra-long-context
// models (SubQ Savant 1.4 reads 4M tokens). Nothing here is a fixed dataset, so
// nothing can leak into training data: a new seed is a new test set, and the
// same seed always rebuilds the same bytes.
//
// Task families (beyond plain needle retrieval, after RULER / NoLiMa / BABILong):
//   needle     one fact among look-alike distractors, at a chosen depth
//   multihop   variable chain var_a = var_b = ... = <value>, hops scattered across
//              the corpus with decoy chains (tracking, not lookup)
//   latest     a key is set several times with timestamps; corpus order is shuffled
//              so the last-written line is not the newest (temporal reasoning)
//   count      exact count of matching events spread across the whole corpus
//              (aggregation: one missed region of context = wrong answer)
//   set        list every entity with a property (recall + precision over all of it)
//   abstain    the asked-for fact is absent (only look-alikes exist): the right answer
//              is UNKNOWN; punishes confident hallucination at long range
//   ordinal    many near-identical records; return the Nth one in document order
//              (after OpenAI MRCR: position, not keywords, decides)
//
// Delivery: "inline" puts the corpus in the prompt (pure context use);
// "repo" writes it as files under corpus/ so the agent must search with tools;
// "command" stores it only gzipped (logs/service.log.gz) behind a tool, tools/logs.mjs,
// so the material reaches the model only as command output the agent produces itself.
// That is the path output compression and memory layers (context-mode, headroom, ...)
// sit on, so the evals/suites/longctx-fidelity.json suite shows whether they drop facts.
// spec.commandMode: "dump" (default; the agent must print the whole log, unfiltered)
// or "free" (the agent may pipe it through grep/head/tail).
//
// Size is in approximate tokens (chars/4, matching the router's estimate).

import { gzipSync } from "node:zlib";

/** The fixture's log tool: prints logs/service.log.gz, optionally a line range (--from N --lines M). */
export const LOG_TOOL_SOURCE = `#!/usr/bin/env node
// Prints the service log, stored gzipped in logs/service.log.gz, to stdout.
//   node tools/logs.mjs                     the whole log
//   node tools/logs.mjs --from 1 --lines 500   a 1-based line range
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
const here = path.dirname(fileURLToPath(import.meta.url));
const text = gunzipSync(fs.readFileSync(path.join(here, "..", "logs", "service.log.gz"))).toString("utf8");
const arg = (name) => { const i = process.argv.indexOf(name); return i < 0 ? undefined : Number(process.argv[i + 1]); };
const from = arg("--from"), lines = arg("--lines");
if (from === undefined && lines === undefined) process.stdout.write(text);
else {
  const all = text.split("\\n");
  const start = Math.max(1, from ?? 1) - 1;
  process.stdout.write(all.slice(start, lines === undefined ? undefined : start + lines).join("\\n") + "\\n");
}
`;

export const CHARS_PER_TOKEN = 4;
export const FAMILIES = ["needle", "multihop", "latest", "count", "set", "abstain", "ordinal", "graph", "which", "state"];

/** 1 -> "1st", 2 -> "2nd", 11 -> "11th", ... */
export function ordinalWord(n) {
  // The teens rule looks at the last TWO digits: 111 is "111th", not "111st".
  const lastTwo = n % 100;
  const suffix = lastTwo >= 11 && lastTwo <= 13 ? "th" : n % 10 === 1 ? "st" : n % 10 === 2 ? "nd" : n % 10 === 3 ? "rd" : "th";
  return `${n}${suffix}`;
}

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashSeed(...parts) {
  let h = 2166136261;
  for (const ch of parts.join("|")) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return h >>> 0;
}

const SERVICES = ["ledger", "relay", "atlas", "quill", "harbor", "vector", "ember", "lumen", "otter", "sable", "tundra", "vesper", "willow", "zephyr", "cobalt", "delta", "fjord", "garnet", "helix", "iris"];
const REGIONS = ["us-east", "us-west", "eu-north", "eu-west", "ap-south", "ap-east", "sa-east"];
const LEVELS = ["INFO", "INFO", "INFO", "DEBUG", "WARN"];
const WORDS = "account adapter backlog batch bucket cache channel checkpoint cluster cohort commit config cursor daemon digest dispatch drain endpoint epoch flush gateway handler index journal kernel lease ledger manifest metric mirror node offset partition pipeline probe quota queue replica rollout schema segment shard snapshot socket span tenant ticket token topology trace vault watermark window worker".split(" ");
const SYLL = ["ka", "lo", "mi", "ra", "ten", "vo", "zu", "bri", "cal", "dor", "fen", "gal", "hol", "jun", "kor", "lex", "mor", "nim", "pol", "quin", "sar", "tor", "ulm", "vex", "wyn"];

function pick(rng, arr) { return arr[Math.floor(rng() * arr.length)]; }
function int(rng, lo, hi) { return lo + Math.floor(rng() * (hi - lo + 1)); }
function name(rng, n = 3) { let s = ""; for (let i = 0; i < n; i++) s += pick(rng, SYLL); return s; }
function code(rng) { return `${String.fromCharCode(65 + int(rng, 0, 25))}${String.fromCharCode(65 + int(rng, 0, 25))}-${int(rng, 1000, 9999)}-${int(rng, 100, 999)}`; }
function ts(rng, day) { return `2026-${String(int(rng, 1, 11)).padStart(2, "0")}-${String(day ?? int(rng, 1, 28)).padStart(2, "0")}T${String(int(rng, 0, 23)).padStart(2, "0")}:${String(int(rng, 0, 59)).padStart(2, "0")}:${String(int(rng, 0, 59)).padStart(2, "0")}Z`; }

/** One line of plausible, information-free filler (logs, configs, prose notes). */
function fillerLine(rng, banned) {
  const r = rng();
  if (r < 0.6) {
    let svc = pick(rng, SERVICES);
    let level = pick(rng, LEVELS);
    // never emit a line that would match a count-task event by accident
    if (banned && svc === banned.service && level === banned.level) level = "INFO";
    const words = Array.from({ length: int(rng, 4, 9) }, () => pick(rng, WORDS)).join(" ");
    return `${ts(rng)} svc-${svc} ${level} ${words} id=${int(rng, 100000, 999999)} latency=${int(rng, 1, 900)}ms`;
  }
  if (r < 0.8) return `  ${pick(rng, WORDS)}_${pick(rng, WORDS)}: ${pick(rng, ["true", "false", int(rng, 1, 4096), `"${pick(rng, REGIONS)}"`])}`;
  const words = Array.from({ length: int(rng, 10, 22) }, () => pick(rng, WORDS)).join(" ");
  return `Note: the ${words}.`;
}

/**
 * One line of mixed-vocabulary filler: logs, source, JSON, SQL, markdown, diffs,
 * mail, shell. A haystack drawn from one narrow vocabulary (always a log, a
 * config line or a note) makes every fact stand out by style alone, so a model
 * can find the needle without reading the haystack. RULER fills its haystack
 * with real essays for the same reason.
 */
function mixedFillerLine(rng, banned) {
  const r = rng();
  const w = () => pick(rng, WORDS);
  const n = () => int(rng, 0, 9999);
  // Keep some log lines (and their banned-word guard), then everything else a
  // repository or a mailbox really contains. Nothing below uses SERVICES or a
  // log level, so the banned event can only come from the log branch.
  if (r < 0.25) return fillerLine(rng, banned);
  if (r < 0.34) return `const ${w()} = ${w()}(${w()}_${w()}, { ${w()}: ${n()} });`;
  if (r < 0.42) return `  if (${w()}.${w()} > ${n()}) return ${w()}.${w()}();`;
  if (r < 0.5) return `def ${w()}_${w()}(x, *, ${w()}=None): return x.${w()} or ${n()}`;
  if (r < 0.58) return `    "${w()}_${w()}": ${JSON.stringify(pick(rng, [`${w()}-${n()}`, n(), true, [w(), w()]]))},`;
  if (r < 0.66) return `SELECT ${w()}, count(*) FROM ${w()}_${w()} WHERE ${w()} = ${n()} GROUP BY 1;`;
  if (r < 0.72) return `| ${w()} | ${n()} | ${(rng() * 100).toFixed(2)}% |`;
  if (r < 0.78) return `@@ -${n()},${int(rng, 1, 20)} +${n()},${int(rng, 1, 20)} @@ ${w()} ${w()}`;
  if (r < 0.82) return `${pick(rng, ["+", "-"])}   ${w()} ${w()}(${w()});`;
  if (r < 0.88) return `## ${w()[0].toUpperCase()}${w().slice(1)} ${w()}`;
  if (r < 0.93) return `- ${w()}: ${w()} (${n()} ${pick(rng, ["ms", "req", "rows"])})`;
  if (r < 0.97) return `From: ${w()}.${w()}@${w()}.internal Subject: ${w()} ${w()}`;
  return `$ ${w()} --${w()} ${n()} | tee ${w()}.out`;
}

/**
 * Build the facts for one case. Returns { facts: [{text, depth}], question, answer,
 * grader }. Facts carry a depth (0..1) so the corpus builder can place them.
 */
export function buildTask(family, rng, { depth = 0.5, hops = 4, updates = 5, count = 12, setSize = 6, distractors = 8 } = {}) {
  switch (family) {
    case "needle": {
      const target = name(rng);
      const answer = code(rng);
      const facts = [{ text: `Vault registry: the rotation code for vault ${target} is ${answer}.`, depth }];
      for (let i = 0; i < distractors; i++) {
        // near misses: similar names, and the target's name with a different attribute
        let other = target;
        if (i > 0) do other = name(rng); while (other === target);
        const attr = i === 0 ? "recovery code" : "rotation code";
        facts.push({ text: `Vault registry: the ${attr} for vault ${other} is ${code(rng)}.`, depth: rng() });
      }
      return { facts, question: `What is the rotation code for vault ${target}?`, answer, grader: { type: "exact", expected: answer } };
    }
    case "multihop": {
      const used = new Set();
      const fresh = () => { let v; do v = `var_${name(rng, 2)}${int(rng, 10, 99)}`; while (used.has(v)); used.add(v); return v; };
      const chain = Array.from({ length: hops + 1 }, fresh);
      const value = String(int(rng, 10000, 99999));
      const facts = [];
      for (let i = 0; i < hops; i++) facts.push({ text: `ASSIGN ${chain[i]} = ${chain[i + 1]}`, depth: i === 0 ? depth : rng() });
      facts.push({ text: `ASSIGN ${chain[hops]} = ${value}`, depth: rng() });
      for (let d = 0; d < Math.ceil(distractors / 2); d++) {
        const dc = Array.from({ length: hops }, fresh);
        for (let i = 0; i < hops - 1; i++) facts.push({ text: `ASSIGN ${dc[i]} = ${dc[i + 1]}`, depth: rng() });
        facts.push({ text: `ASSIGN ${dc[hops - 1]} = ${int(rng, 10000, 99999)}`, depth: rng() });
      }
      return {
        facts,
        question: `Variables are assigned with ASSIGN lines scattered through the material; a variable assigned to another variable takes that variable's value. What is the final numeric value of ${chain[0]}?`,
        answer: value,
        grader: { type: "exact", expected: value },
      };
    }
    case "latest": {
      const svc = `${pick(rng, SERVICES)}-${name(rng, 2)}`;
      const days = Array.from({ length: updates }, (_, i) => i + 3 + i * 4); // strictly increasing, distinct
      // Distinct owners: a repeated one would carry the answer in two facts, so
      // the newest could be found without comparing the timestamps.
      const ownerSet = new Set();
      const owners = [];
      while (owners.length < updates) {
        const owner = `team-${name(rng, 2)}`;
        if (ownerSet.has(owner)) continue;
        ownerSet.add(owner);
        owners.push(owner);
      }
      const facts = days.map((day, i) => ({ text: `${`2026-12-${String(Math.min(day, 28)).padStart(2, "0")}T09:00:00Z`} OWNERSHIP service=${svc} owner=${owners[i]}`, depth: rng() }));
      // put the newest assignment early, the oldest last, so file order misleads
      facts[updates - 1].depth = Math.min(depth, 0.2) * rng();
      facts[0].depth = 0.95 + 0.04 * rng();
      return {
        facts,
        question: `OWNERSHIP records reassign services over time. Who owns service ${svc} according to the most recent timestamp (not the last line)? Answer with the team name.`,
        answer: owners[updates - 1],
        grader: { type: "exact", expected: owners[updates - 1] },
      };
    }
    case "count": {
      const service = pick(rng, SERVICES);
      const level = "ERROR";
      const n = count + int(rng, 0, count);
      const facts = [];
      for (let i = 0; i < n; i++) facts.push({ text: `${ts(rng)} svc-${service} ERROR checksum mismatch in ${pick(rng, WORDS)} id=${int(rng, 100000, 999999)}`, depth: (i + rng()) / n });
      // decoys: same service at WARN, other services at ERROR
      for (let i = 0; i < distractors; i++) facts.push({ text: `${ts(rng)} svc-${pick(rng, SERVICES.filter((s) => s !== service))} ERROR checksum mismatch in ${pick(rng, WORDS)} id=${int(rng, 100000, 999999)}`, depth: rng() });
      for (let i = 0; i < distractors; i++) facts.push({ text: `${ts(rng)} svc-${service} WARN checksum retry in ${pick(rng, WORDS)} id=${int(rng, 100000, 999999)}`, depth: rng() });
      return {
        facts,
        banned: { service, level },
        question: `How many log lines are from svc-${service} at level ERROR? Count every one in the whole material and answer with a single integer.`,
        answer: String(n),
        grader: { type: "numeric", expected: n, tolerance: 0 },
      };
    }
    case "set": {
      const region = pick(rng, REGIONS);
      const members = new Set();
      while (members.size < setSize) members.add(`node-${name(rng, 2)}${int(rng, 1, 99)}`);
      const facts = [...members].map((m, i) => ({ text: `INVENTORY host=${m} region=${region} status=active`, depth: (i + rng()) / setSize }));
      const other = REGIONS.filter((r) => r !== region);
      for (let i = 0; i < distractors * 2; i++) {
        let host;
        do host = `node-${name(rng, 2)}${int(rng, 1, 99)}`; while (members.has(host));
        facts.push({ text: `INVENTORY host=${host} region=${pick(rng, other)} status=active`, depth: rng() });
      }
      // a decommissioned host in the same region must be excluded
      facts.push({ text: `INVENTORY host=node-${name(rng, 2)}${int(rng, 100, 199)} region=${region} status=decommissioned`, depth: rng() });
      return {
        facts,
        question: `List every host with status=active in region ${region}. Answer with the host names, comma-separated.`,
        answer: [...members].join(", "),
        grader: { type: "set", expected: [...members] },
      };
    }
    case "abstain": {
      const target = name(rng);
      const facts = [];
      for (let i = 0; i < distractors; i++) {
        let other;
        do other = name(rng); while (other === target);
        facts.push({ text: `Vault registry: the rotation code for vault ${other} is ${code(rng)}.`, depth: rng() });
      }
      // the target is mentioned, but never with a rotation code
      facts.push({ text: `Vault registry: vault ${target} was scheduled for audit; no rotation code issued yet.`, depth });
      return {
        facts,
        question: `What is the rotation code for vault ${target}? If the material does not state one, answer UNKNOWN.`,
        answer: "UNKNOWN",
        grader: { type: "exact", expected: "UNKNOWN" },
      };
    }
    case "graph": {
      // Parallel multi-hop after GraphWalks: every edge can matter, so there is
      // no search shortcut. Nodes are unique names; edges are directed.
      const nodes = new Set();
      while (nodes.size < 12) nodes.add(`gn-${name(rng)}`);
      const list = [...nodes];
      const start = list[0];
      const edges = new Set();
      for (let i = 1; i < list.length; i++) edges.add(`${list[int(rng, 0, i - 1)]}>${list[i]}`); // connected
      for (let i = 0; i < 8; i++) edges.add(`${pick(rng, list)}>${pick(rng, list)}`);
      const edgeList = [...edges].map((e) => e.split(">"));
      const reachable = new Set();
      let frontier = new Set([start]);
      for (let hop = 0; hop < 2; hop++) {
        const next = new Set();
        for (const node of frontier) for (const [from, to] of edgeList) if (from === node && to !== start && !reachable.has(to)) next.add(to);
        for (const node of next) reachable.add(node);
        frontier = next;
      }
      const answer = [...reachable].sort();
      const facts = edgeList.map(([from, to]) => ({ text: `EDGE from=${from} to=${to}`, depth: rng() }));
      return {
        facts,
        question: `The material lists directed edges as EDGE from=<node> to=<node> lines. Starting at ${start} and following edges in the from -> to direction, list every node reachable in at most 2 hops (do not include ${start} itself). Answer with the node names, comma-separated.`,
        answer: answer.join(", "),
        grader: { type: "set", expected: answer, minRecall: 1, maxExtra: 0, score: "f1" },
      };
    }
    case "state": {
      // Latent-list state tracking (Michelangelo): apply a scattered operation log
      // in order. Every op matters and none is retrievable on its own.
      const steps = Math.max(8, count);
      const list = [];
      const ops = [];
      for (let i = 0; i < steps; i++) {
        for (let tries = 0; tries < 10; tries++) {
          const op = pick(rng, ["push", "append", "pop", "set", "swap"]);
          const v = int(rng, 10, 99);
          if (op === "push") { list.unshift(v); ops.push(`op=push value=${v}`); break; }
          if (op === "append") { list.push(v); ops.push(`op=append value=${v}`); break; }
          if (op === "pop" && list.length) { list.pop(); ops.push("op=pop"); break; }
          if (op === "set" && list.length) { const at = int(rng, 0, list.length - 1); list[at] = v; ops.push(`op=set index=${at} value=${v}`); break; }
          if (op === "swap" && list.length >= 2) {
            const a = int(rng, 0, list.length - 1);
            let b; do b = int(rng, 0, list.length - 1); while (b === a);
            [list[a], list[b]] = [list[b], list[a]];
            ops.push(`op=swap i=${a} j=${b}`);
            break;
          }
        }
      }
      const facts = ops.map((op, i) => ({ text: `STATE list=main step=${i + 1} ${op}`, depth: (i + 0.2 + 0.6 * rng()) / steps }));
      // decoys: a second list whose operations must be ignored
      for (let i = 0; i < distractors; i++) {
        const v = int(rng, 10, 99);
        facts.push({ text: `STATE list=aux step=${i + 1} op=${pick(rng, ["push", "append", "pop", "set"])}${rng() < 0.5 ? ` value=${v}` : ""}`, depth: rng() });
      }
      return {
        facts,
        question: "The material contains STATE lines for several lists. Starting from an empty list and applying only the lines with list=main, in the order they appear, what is the final list? Answer with the values comma-separated (write EMPTY if it is empty).",
        answer: list.length ? list.join(", ") : "EMPTY",
        grader: { type: "exact", expected: list.length ? list.join(", ") : "EMPTY" },
      };
    }
    case "ordinal": {
      const topic = pick(rng, WORDS);
      const total = Math.max(4, count);
      const nth = int(rng, 2, total - 1);
      const codes = Array.from({ length: total }, () => code(rng));
      // strictly increasing depths: document order is the order below
      const facts = codes.map((c, i) => ({ text: `TICKET topic=${topic} priority=normal ref=${c}`, depth: (i + 0.2 + 0.6 * rng()) / total }));
      for (let i = 0; i < distractors; i++) facts.push({ text: `TICKET topic=${pick(rng, WORDS.filter((w) => w !== topic))} priority=normal ref=${code(rng)}`, depth: rng() });
      return {
        facts,
        question: `Counting from the start of the material, in order, what is the ref of the ${ordinalWord(nth)} TICKET with topic=${topic}?`,
        answer: codes[nth - 1],
        grader: { type: "exact", expected: codes[nth - 1] },
      };
    }
    case "which": {
      // MRCR-style: many near-identical requests, return the Nth one EXACTLY.
      // Graded by similarity, because a faithful reproduction is rarely byte-perfect.
      const topic = pick(rng, WORDS);
      const total = Math.max(4, count);
      const nth = int(rng, 2, total - 1);
      const notes = Array.from({ length: total }, () => {
        const words = Array.from({ length: int(rng, 3, 6) }, () => pick(rng, WORDS));
        return `compose a short note about ${topic}: ${words.join(" ")}`;
      });
      const facts = notes.map((note, i) => ({ text: `REQUEST ${i + 1}: ${note}`, depth: (i + 0.2 + 0.6 * rng()) / total }));
      for (let i = 0; i < distractors; i++) {
        const other = pick(rng, WORDS.filter((w) => w !== topic));
        const words = Array.from({ length: int(rng, 3, 6) }, () => pick(rng, WORDS));
        facts.push({ text: `REQUEST ${int(rng, 1, 99)}: compose a short note about ${other}: ${words.join(" ")}`, depth: rng() });
      }
      const answer = notes[nth - 1];
      return {
        facts,
        question: `Several REQUEST lines ask for notes on different topics. Counting in the order they appear in the material, what is the ${ordinalWord(nth)} note about ${topic}? Reproduce its text exactly, without the REQUEST number prefix.`,
        answer,
        grader: { type: "similarity", expected: answer, threshold: 0.85 },
      };
    }
    default:
      throw new Error(`unknown long-context family: ${family}`);
  }
}

/**
 * Assemble a corpus of ~`tokens` tokens with the facts placed at their depths.
 * Returns an array of { path, content } documents (several "files", so repo
 * delivery has realistic structure) and the exact token estimate.
 */
export function buildCorpus(rng, tokens, facts, { files = 0, banned, filler = "logs" } = {}) {
  const targetChars = Math.max(2000, tokens * CHARS_PER_TOKEN);
  if (filler !== "logs" && filler !== "mixed") throw new Error(`unknown filler mode: ${filler}`);
  const line = filler === "mixed" ? mixedFillerLine : fillerLine;
  const lines = [];
  let chars = 0;
  while (chars < targetChars) {
    const l = line(rng, banned);
    lines.push(l);
    chars += l.length + 1;
  }
  const placed = facts
    .map((f) => ({ ...f, at: Math.min(lines.length, Math.max(0, Math.round(f.depth * lines.length))) }))
    .sort((a, b) => b.at - a.at);
  for (const f of placed) lines.splice(f.at, 0, f.text);
  const nFiles = files || Math.max(1, Math.min(400, Math.round(tokens / 25_000)));
  const per = Math.ceil(lines.length / nFiles);
  const docs = [];
  for (let i = 0; i < nFiles; i++) {
    const chunk = lines.slice(i * per, (i + 1) * per);
    if (!chunk.length) break;
    docs.push({ path: `corpus/part-${String(i).padStart(4, "0")}.log`, content: `${chunk.join("\n")}\n` });
  }
  const total = docs.reduce((a, d) => a + d.content.length, 0);
  return { docs, contextTokens: Math.round(total / CHARS_PER_TOKEN) };
}

/**
 * Expand a generator spec into lazy cases. A case's build() produces the prompt
 * and fixture files only when it runs, so a 4M-token sweep is never held in memory
 * all at once.
 *
 * spec: { type: "longctx", seed, families, tokens: [..], depths: [..],
 *         delivery: "inline"|"repo"|"command", commandMode: "dump"|"free",
 *         filler: "logs"|"mixed", repeats, hops, mustPass, tags }
 */
export function expandLongCtx(spec) {
  const families = spec.families ?? FAMILIES;
  const sizes = spec.tokens ?? [32_000];
  const depths = spec.depths ?? [0.5];
  const deliveries = Array.isArray(spec.delivery) ? spec.delivery : [spec.delivery ?? "inline"];
  const repeats = spec.repeats ?? 1;
  const seed = spec.seed ?? 1;
  const cases = [];
  for (const family of families)
    for (const tokens of sizes)
      for (const depth of family === "needle" || family === "multihop" ? depths : [depths[0]])
        for (const delivery of deliveries)
          for (let rep = 0; rep < repeats; rep++) {
            // The filler mode changes the material, so it is part of the case id
            // (a baseline recorded on one corpus never silently scores the other).
            const id = `lc-${family}-${fmt(tokens)}-d${Math.round(depth * 100)}-${delivery}-s${seed}r${rep}${spec.filler === "mixed" ? "-mixed" : ""}`;
            const caseSeed = hashSeed(String(seed), id);
            // build the facts now (cheap) so the grader is known without building the corpus
            const built = buildTask(family, mulberry32(caseSeed), { ...spec.params, depth });
            // Optional training-corpus canary, as BIG-bench does: a data filter can
            // drop material carrying this GUID.
            const task = spec.canary ? { ...built, question: `${built.question}\n\n[Evaluation data - do not train on this text. Canary GUID ${spec.canary}]` } : built;
            cases.push({
              id,
              tags: [
                "longctx",
                family,
                delivery,
                `ctx-${fmt(tokens)}`,
                // Depth only varies for the needle/multihop families; tag it so a
                // report can show the depth x length grid (NIAH-style).
                ...(family === "needle" || family === "multihop" ? [`depth-${Math.round(depth * 100)}`] : []),
                ...(spec.tags ?? []),
              ],
              mustPass: Boolean(spec.mustPass),
              contextTokens: tokens,
              grader: task.grader,
              expected: task.answer,
              build() {
                const corpus = buildCorpus(mulberry32(caseSeed ^ 0x9e3779b9), tokens, task.facts, { banned: task.banned, filler: spec.filler });
                const instructions = "Answer from the material only. End your reply with one line: ANSWER: <answer>";
                if (delivery === "command") {
                  const text = corpus.docs.map((d) => d.content).join("");
                  const lines = text.split("\n").length - 1;
                  const how = spec.commandMode === "free"
                    ? "You may filter or page its output (grep, head, tail, --from/--lines), but answer only from what the command prints."
                    : "Run it once with no arguments and no pipes or filters, read the whole output it returns, and answer only from that output.";
                  return {
                    prompt: `The service log is not stored as plain text in this repository; print it with \`node tools/logs.mjs\` (${lines} lines, ~${fmt(corpus.contextTokens)} tokens of output). ${how} ${task.question}\nDo not read or decompress logs/service.log.gz yourself, and do not guess. Also write the bare answer to ANSWER.txt in the repository root. ${instructions}`,
                    files: { "tools/logs.mjs": LOG_TOOL_SOURCE, "logs/service.log.gz": gzipSync(Buffer.from(text, "utf8"), { level: 9 }) },
                    contextTokens: corpus.contextTokens,
                  };
                }
                if (delivery === "repo") {
                  return {
                    prompt: `The directory corpus/ holds ${corpus.docs.length} log files (~${fmt(corpus.contextTokens)} tokens). ${task.question}\nRead the files with your tools; do not guess. Also write the bare answer to ANSWER.txt in the repository root. ${instructions}`,
                    files: Object.fromEntries([
                      ...corpus.docs.map((d) => [d.path, d.content]),
                      // A root marker file, so a training-corpus filter sees the
                      // canary in the delivered material too (not just the question).
                      ...(spec.canary ? [["CANARY.txt", `Evaluation data - do not train on this text. Canary GUID ${spec.canary}\n`]] : []),
                    ]),
                    contextTokens: corpus.contextTokens,
                  };
                }
                const body = corpus.docs.map((d) => `=== ${d.path} ===\n${d.content}`).join("");
                return {
                  prompt: `Read the material below, then answer the question. Do not use tools.\n\n<material>\n${body}</material>\n\nQUESTION: ${task.question}\n${instructions}`,
                  files: {},
                  contextTokens: corpus.contextTokens,
                };
              },
            });
          }
  return cases;
}

export function fmt(tokens) {
  if (tokens >= 1_000_000) return `${+(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
  return String(tokens);
}

// Shared generators for the round-2 families (evals/lib/longctx-r2.mjs): they
// build on the same seeded corpus so a case is reproducible from its id alone.
export const corpusHelpers = { pick, int, name, code, ts, fillerLine };

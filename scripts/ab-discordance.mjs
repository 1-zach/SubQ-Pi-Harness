#!/usr/bin/env node
// Per-family discordance between two eval runs (the A/A noise floor, or any
// A/B): pair trials by case id and trial number, then report, per family,
//   b = A passed and B failed, c = A failed and B passed,
//   discordance = (b + c) / pairs, and the exact two-sided sign-test p.
//
//   node scripts/ab-discordance.mjs evals/runs/aa-cal-1 evals/runs/aa-cal-2
//
// Read-only; exits 1 when any family is significant at 0.05 (which for an A/A
// run is a false positive by definition).

import * as fs from "node:fs";
import * as path from "node:path";
import { FAMILIES } from "../evals/lib/longctx.mjs";
import { FAMILIES_R2 } from "../evals/lib/longctx-r2.mjs";

const KNOWN_FAMILIES = [...FAMILIES_R2, ...FAMILIES].sort((a, b) => b.length - a.length);

export function familyOf(row) {
  const tags = row.tags ?? [];
  return KNOWN_FAMILIES.find((family) => tags.includes(family)) ?? "?";
}

/** Exact two-sided binomial p for b vs c (H0: 50/50). */
export function signTestP(b, c) {
  const n = b + c;
  if (n === 0) return 1;
  const choose = (n, k) => {
    let out = 1;
    for (let i = 1; i <= k; i++) out = (out * (n - k + i)) / i;
    return out;
  };
  const tail = (k) => {
    let p = 0;
    for (let i = 0; i <= k; i++) p += choose(n, i);
    return p / 2 ** n;
  };
  const low = Math.min(b, c);
  return Math.min(1, 2 * tail(low));
}

/**
 * Discordant pairs needed for 80% power at alpha 0.05 (two-sided sign test),
 * by the arcsine approximation. A 75% win rate needs ~29, 67% ~64, 60% ~196 -
 * which is why a 20-35% discordance means hundreds of paired runs.
 */
export function pairsNeeded(winRate, { power = 0.8, alpha = 0.05 } = {}) {
  const p = Math.min(0.99, Math.max(0.51, winRate));
  const zAlpha = alpha === 0.05 ? 1.959963984540054 : 2.5758293035489004;
  const zPower = power >= 0.9 ? 1.2815515655446004 : 0.8416212335729143;
  const effect = 2 * Math.asin(Math.sqrt(p)) - Math.PI / 2;
  return Math.ceil(((zAlpha + zPower) / effect) ** 2);
}

const key = (row) => `${row.caseId}#${row.trial ?? 0}`;
const scored = (row) => row.outcome === "pass" || row.outcome === "fail";

/**
 * rowsA / rowsB: result rows. Returns per-family { pairs, b, c, discordance, p }
 * plus the totals, in family-name order.
 */
export function discordance(rowsA, rowsB) {
  const flips = [];
  const byKey = new Map();
  for (const row of rowsA) if (scored(row)) byKey.set(key(row), row);
  const families = new Map();
  for (const row of rowsB) {
    if (!scored(row)) continue;
    const other = byKey.get(key(row));
    if (!other) continue;
    const family = familyOf(row);
    const cell = families.get(family) ?? { family, pairs: 0, b: 0, c: 0 };
    cell.pairs += 1;
    if (other.outcome === "pass" && row.outcome === "fail") cell.b += 1;
    if (other.outcome === "fail" && row.outcome === "pass") cell.c += 1;
    if (other.outcome !== row.outcome) {
      flips.push({
        family,
        caseId: row.caseId,
        trial: row.trial ?? 0,
        a: other.outcome,
        b: row.outcome,
        contextTokens: row.contextTokens ?? other.contextTokens ?? null,
        answerA: String(other.answerTail ?? "").slice(-300),
        answerB: String(row.answerTail ?? "").slice(-300),
      });
    }
    families.set(family, cell);
  }
  const rows = [...families.values()]
    .map((cell) => ({ ...cell, discordance: cell.pairs ? (cell.b + cell.c) / cell.pairs : 0, p: signTestP(cell.b, cell.c) }))
    .sort((x, y) => y.discordance - x.discordance || x.family.localeCompare(y.family));
  const totals = rows.reduce((acc, r) => ({ pairs: acc.pairs + r.pairs, b: acc.b + r.b, c: acc.c + r.c }), { pairs: 0, b: 0, c: 0 });
  return { families: rows, flips, ...totals, discordance: totals.pairs ? (totals.b + totals.c) / totals.pairs : 0, p: signTestP(totals.b, totals.c) };
}

function readRun(dir) {
  return fs.readFileSync(path.join(dir, "results.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function main(argv) {
  if (argv.length !== 2) {
    process.stderr.write("usage: ab-discordance.mjs <runA> <runB>\n");
    return 2;
  }
  let out;
  try {
    out = discordance(readRun(argv[0]), readRun(argv[1]));
  } catch (error) {
    process.stderr.write(`ab-discordance: ${error.message}\n`);
    return 2;
  }
  // --json is the machine form (an optimiser consumes the flips with their answers).
  const jsonAt = argv.indexOf("--json");
  if (jsonAt >= 0) {
    argv.splice(jsonAt, 1);
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    return out.families.some((r) => r.p < 0.05) ? 1 : 0;
  }
  process.stdout.write(`pairs ${out.pairs} · b ${out.b} · c ${out.c} · discordance ${(out.discordance * 100).toFixed(1)}% · p=${out.p.toFixed(3)}\n`);
  const need = pairsNeeded(0.75);
  process.stdout.write(`sizing: at a 75% win rate you need ~${need} pairs; at this discordance that is ~${Math.ceil(need / Math.max(0.01, out.discordance))} paired runs\n`);
  process.stdout.write("family                 pairs   b   c  discordance      p\n");
  for (const r of out.families) {
    process.stdout.write(`${r.family.padEnd(22)} ${String(r.pairs).padStart(5)} ${String(r.b).padStart(3)} ${String(r.c).padStart(3)}  ${(r.discordance * 100).toFixed(1).padStart(9)}%  ${r.p.toFixed(3).padStart(6)}\n`);
  }
  for (const flip of out.flips) process.stdout.write(`flip ${flip.family} ${flip.caseId}#${flip.trial}: ${flip.a} -> ${flip.b}\n`);
  return out.families.some((r) => r.p < 0.05) ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  process.exit(main(process.argv.slice(2)));
}

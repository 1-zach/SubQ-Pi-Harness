// ---------------------------------------------------------------------------
// Shared router health across the Pi processes on one machine.
//
// Cooldowns lived only in process memory, so a restarted session (or a Pots
// routine next to an interactive one) immediately re-tried a model that had
// just been rate-limited. This keeps them in one JSON file next to the other
// harness state, written atomically and merged (never shortened) on read.
// ---------------------------------------------------------------------------

import * as fs from "node:fs";
import * as path from "node:path";
import { pruneCooldowns, type CooldownMap, type CooldownRecord } from "./failover.ts";

/** Merge two cooldown maps, keeping the later end (and its kind) per key. */
export function mergeHealth(current: CooldownMap, incoming: CooldownMap | undefined): CooldownMap {
  const out: CooldownMap = { ...current };
  for (const [key, value] of Object.entries(incoming ?? {})) {
    if (!out[key] || out[key].until < value.until) out[key] = value;
  }
  return out;
}

/** A record is trusted only if every field pruning and ranking read is there. */
function isCooldownRecord(value: unknown): value is CooldownRecord {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return typeof r.until === "number" && Number.isFinite(r.until) && typeof r.strikes === "number" && typeof r.kind === "string";
}

/**
 * Read the shared file, dropping expired or malformed records. A missing or
 * corrupt file reads as {}. One bad entry (a null, a string) must not throw away
 * every good cooldown with it.
 */
export function loadHealth(file: string, now: number): CooldownMap {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const valid: CooldownMap = {};
    for (const [key, value] of Object.entries(raw)) if (isCooldownRecord(value)) valid[key] = value;
    return pruneCooldowns(valid, now);
  } catch {
    return {};
  }
}

/** Write the shared file atomically (temp + rename). Best effort: never breaks a turn. */
export function saveHealth(file: string, health: CooldownMap, now: number): void {
  try {
    // Another process may have learned a cooldown since this one loaded the
    // file: merge (never shorten) instead of overwriting its record.
    const pruned = pruneCooldowns(mergeHealth(loadHealth(file, now), health), now);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    // Private: it is agent state (the mode applies at creation, and the rename
    // keeps it).
    fs.writeFileSync(tmp, `${JSON.stringify(pruned)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    // state persistence is best effort
  }
}

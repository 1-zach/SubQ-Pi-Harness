import { readSettingsObject, writeSettingsObject } from "../config.ts";
// ---------------------------------------------------------------------------
// Harness modes: which models the harness may spend money on.
//
//   auto                     full roster, cost-aware failover
//   subq-only                SubQ models only (Savant for chat; Snap still used)
//   providers a,b            allow-list of providers
//   pin provider/model       exactly one model, no failover
//
// A mode can expire (`until`, a local date, inclusive). The effective mode is
// the session mode if set and unexpired, else the saved mode if unexpired,
// else auto. Pure apart from settings file I/O.
// ---------------------------------------------------------------------------

import * as fs from "node:fs";

export type ModeName = "auto" | "subq-only" | "providers" | "pin";

export interface ModeSpec {
  name: ModeName;
  /** For "providers". */
  providers?: string[];
  /** For "pin": "provider/modelId". */
  pin?: string;
  /** Local date YYYY-MM-DD; the mode lasts through the end of that day. */
  until?: string;
}

export const AUTO: ModeSpec = { name: "auto" };

export interface ParsedModeCommand {
  show?: boolean;
  spec?: ModeSpec;
  save: boolean;
  error?: string;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** True for a real local calendar date written as YYYY-MM-DD (rejects 2026-13-01 and 2026-02-31). */
export function isValidLocalDate(value: string): boolean {
  if (!DATE.test(value)) return false;
  const [y = NaN, m = NaN, d = NaN] = value.split("-").map(Number);
  const date = new Date(y, m - 1, d);
  return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d;
}

/** Parse `/harness-mode` arguments. */
export function parseModeArgs(args: string): ParsedModeCommand {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  let save = false;
  let until: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === undefined) continue;
    if (t === "--save") save = true;
    else if (t === "--until" || t.startsWith("--until=")) {
      const value = t.includes("=") ? t.split("=")[1] : tokens[++i];
      if (!value || !isValidLocalDate(value)) {
        return { save, error: "--until needs a date as YYYY-MM-DD" };
      }
      until = value;
    } else rest.push(t);
  }
  const [name, arg] = rest;
  if (!name) return { show: true, save };
  // A stray token used to be dropped; a typo must be an error instead.
  if (rest.length > 2) return { save, error: `Unexpected argument '${rest[2]}' - pass one mode at a time.` };
  const lower = name.toLowerCase();
  if (arg && lower !== "providers" && lower !== "pin") {
    return { save, error: `Unexpected argument '${arg}' - ${lower} takes no argument.` };
  }
  let spec: ModeSpec;
  if (lower === "auto") spec = { name: "auto" };
  else if (lower === "subq-only" || lower === "subq") spec = { name: "subq-only" };
  else if (lower === "providers") {
    const providers = (arg ?? "").split(",").map((p) => p.trim()).filter(Boolean);
    if (providers.length === 0) return { save, error: "Usage: /harness-mode providers <provider,provider,...>" };
    spec = { name: "providers", providers };
  } else if (lower === "pin") {
    if (!arg || !arg.includes("/")) return { save, error: "Usage: /harness-mode pin <provider>/<modelId>" };
    spec = { name: "pin", pin: arg };
  } else {
    return { save, error: `Unknown mode '${name}'. Use auto, subq-only, providers <list>, or pin <provider/model>.` };
  }
  if (until) {
    if (spec.name === "auto") return { save, error: "auto never expires; --until applies to restricted modes" };
    spec.until = until;
  }
  return { spec, save };
}

/** Epoch ms of the end of a local calendar day (exclusive bound: next midnight). */
export function endOfLocalDay(date: string): number {
  const [y = NaN, m = NaN, d = NaN] = date.split("-").map(Number);
  return new Date(y, m - 1, d + 1, 0, 0, 0, 0).getTime();
}

export function isExpired(spec: ModeSpec | undefined, now: number): boolean {
  return Boolean(spec?.until && now >= endOfLocalDay(spec.until));
}

export function effectiveMode(session: ModeSpec | undefined, saved: ModeSpec | undefined, now: number): ModeSpec {
  if (session && !isExpired(session, now)) return session;
  if (saved && !isExpired(saved, now)) return saved;
  return AUTO;
}

/** Whether a physical model may be used under a mode. */
export function isModelAllowed(spec: ModeSpec, provider: string, modelId: string): boolean {
  switch (spec.name) {
    case "auto":
      return true;
    case "subq-only":
      return provider === "subq";
    case "providers":
      return (spec.providers ?? []).includes(provider);
    case "pin":
      return spec.pin === `${provider}/${modelId}`;
  }
}

export function describeMode(spec: ModeSpec): string {
  const base =
    spec.name === "providers"
      ? `providers ${(spec.providers ?? []).join(",")}`
      : spec.name === "pin"
        ? `pin ${spec.pin}`
        : spec.name;
  return spec.until ? `${base} until ${spec.until}` : base;
}

/** Short form for the status line, e.g. "subq-only→12/13". */
export function shortMode(spec: ModeSpec): string {
  const name = spec.name === "pin" ? `pin:${spec.pin?.split("/").pop()}` : spec.name === "providers" ? `only:${(spec.providers ?? []).join("+")}` : spec.name;
  if (!spec.until) return name;
  const [, m, d] = spec.until.split("-");
  return `${name}→${Number(m)}/${Number(d)}`;
}

export function validateModeSpec(raw: unknown): ModeSpec | undefined {
  if (typeof raw === "string") return parseModeArgs(raw).spec;
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const parts = [String(r.name ?? "")];
  if (r.name === "providers" && Array.isArray(r.providers)) parts.push(r.providers.join(","));
  if (r.name === "pin" && typeof r.pin === "string") parts.push(r.pin);
  if (typeof r.until === "string") parts.push("--until", r.until);
  return parseModeArgs(parts.join(" ")).spec;
}

export function readSavedMode(settingsFile: string): ModeSpec | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsFile, "utf8")) as { subqHarness?: { mode?: unknown } };
    return validateModeSpec(parsed.subqHarness?.mode);
  } catch {
    return undefined;
  }
}

/** Persist (or clear, with undefined) the saved mode, keeping every other setting. */
export function writeSavedMode(settingsFile: string, spec: ModeSpec | undefined): void {
  const raw = readSettingsObject(settingsFile);
  const harness = { ...raw.subqHarness };
  if (!spec || spec.name === "auto") delete harness.mode;
  else harness.mode = spec;
  raw.subqHarness = harness;
  writeSettingsObject(settingsFile, raw);
}

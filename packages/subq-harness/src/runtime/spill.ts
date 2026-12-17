// ---------------------------------------------------------------------------
// Private spill files for oversized tool results.
//
// Tool output can quote source code, URLs with tokens, or private data, so a
// spill must not be world-readable: the directory is 0700 and each file 0600
// (Pydantic's spill store and the DeepSeek harness both describe their spills
// as private, session-scoped files). Bounded to the newest SPILL_KEEP files.
//
// Idempotent per tool result: the context hook runs before EVERY model call
// and an oversized result stays in context, so the same call id and text must
// map to the same file. A fresh file per call changed the marker's path on
// every call (the provider's prompt cache broke at that message each time) and
// piled up duplicates until retention deleted files the agent had already been
// pointed at.
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export const SPILL_KEEP = 200;

/**
 * Write `text` into `dir` and return the file path (undefined if it cannot).
 * The name is `<now>-<tool>-<call id>-<text hash>.log`; when a file for the
 * same tool, call id and text already exists, its path is returned and
 * nothing is written, so the handle is stable across calls.
 */
export function spillToDir(
  dir: string,
  text: string,
  meta: { toolName?: string; toolCallId?: string } = {},
  now = Date.now(),
): string | undefined {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // mode only applies when the directory is created; an existing one may be
    // looser (a previous version, another tool), and a spill can hold a token.
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // best effort: Windows has no POSIX mode
    }
    const safe = (v: unknown) => String(v ?? "x").replace(/[^\w.-]/g, "_").slice(0, 40);
    // The timestamp prefix stays (retention and recall order by name); the
    // hash makes the rest of the name unique to this result's exact text.
    const digest = createHash("sha256").update(text).digest("hex").slice(0, 16);
    const suffix = `-${safe(meta.toolName)}-${safe(meta.toolCallId)}-${digest}.log`;
    const existing = fs.readdirSync(dir).find((f) => f.endsWith(suffix));
    if (existing) return path.join(dir, existing);
    const file = path.join(dir, `${now}${suffix}`);
    fs.writeFileSync(file, text, { mode: 0o600, flag: "wx" });
    // Keep the newest SPILL_KEEP files (names sort by their timestamp prefix).
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".log")).sort();
    let excess = Math.max(0, files.length - SPILL_KEEP);
    for (const old of files) {
      if (excess <= 0) break;
      const abs = path.join(dir, old);
      // A clock that went backwards can sort the new spill as the oldest; it is
      // still the one file retention must never delete.
      if (abs === file) continue;
      fs.rmSync(abs, { force: true });
      excess -= 1;
    }
    return file;
  } catch {
    return undefined;
  }
}

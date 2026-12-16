// ---------------------------------------------------------------------------
// Private spill files for oversized tool results.
//
// Tool output can quote source code, URLs with tokens, or private data, so a
// spill must not be world-readable: the directory is 0700 and each file 0600
// (Pydantic's spill store and the DeepSeek harness both describe their spills
// as private, session-scoped files). Bounded to the newest SPILL_KEEP files.
// ---------------------------------------------------------------------------

import * as fs from "node:fs";
import * as path from "node:path";

export const SPILL_KEEP = 200;

/** Write `text` into `dir` and return the file path (undefined if it cannot). */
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
    const stem = `${now}-${safe(meta.toolName)}-${safe(meta.toolCallId)}`;
    // Two spills in the same millisecond with the same ids must not overwrite
    // each other: the second gets a suffix.
    let file = path.join(dir, `${stem}.log`);
    for (let n = 2; fs.existsSync(file); n++) file = path.join(dir, `${stem}-${String(n)}.log`);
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

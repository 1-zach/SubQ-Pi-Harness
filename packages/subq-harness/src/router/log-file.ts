// ---------------------------------------------------------------------------
// Bounded append-only log.
//
// The router's decision log is written on every routing decision and nothing
// ever removed it, so it grew forever (11 MB on this box after a few days).
// This is logrotate's simplest policy in code: rotate at a size cap and keep
// one backup (<file>.1).
// ---------------------------------------------------------------------------

import * as fs from "node:fs";
import * as path from "node:path";

export const DEFAULT_LOG_MAX_BYTES = 10 * 1024 * 1024;

/**
 * Append one line to `file`, rotating to `${file}.1` first when it would pass
 * `maxBytes`. Pass `size` (the last returned value) to avoid a stat per line.
 * Returns the new size. Throws only on real write errors.
 */
export function appendWithRotation(file: string, line: string, options: { maxBytes?: number; size?: number } = {}): number {
  const maxBytes = options.maxBytes ?? DEFAULT_LOG_MAX_BYTES;
  let size = options.size;
  if (size === undefined) {
    try {
      size = fs.statSync(file).size;
    } catch {
      size = 0;
    }
  }
  // The cap and the stat above are bytes; a multibyte line must count as its
  // UTF-8 length or the file can pass the cap while looking under it.
  const lineBytes = Buffer.byteLength(line, "utf8");
  // A non-positive cap would rotate on every line and overwrite the one backup,
  // losing everything but the last line: it means "no cap".
  if (maxBytes > 0 && size > 0 && size + lineBytes > maxBytes) {
    try {
      fs.renameSync(file, `${file}.1`);
    } catch {
      // Another process may be rotating at the same moment: keep appending.
    }
    size = 0;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Created private: the log lives in the agent dir and can quote provider
  // errors and model keys. The mode only applies when the file is created.
  fs.appendFileSync(file, line, { mode: 0o600 });
  return size + lineBytes;
}

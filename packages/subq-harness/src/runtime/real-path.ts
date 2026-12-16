// One security primitive for every path policy (the write-lock and the
// sandbox): what matters is the file the OS will touch, not the spelling.

import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Resolve `value` with symlinks followed, falling back to the deepest existing
 * ancestor (so a not-yet-created file still resolves through a linked parent).
 */
export function realPath(value: string): string {
  const abs = path.resolve(value);
  try {
    return fs.realpathSync(abs);
  } catch {
    try {
      return path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs));
    } catch {
      return abs;
    }
  }
}

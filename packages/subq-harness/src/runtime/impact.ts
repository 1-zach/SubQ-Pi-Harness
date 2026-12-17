// Test-impact auto-run (Part C item 6, first slice): after an edit, find the
// tests that import the edited module and run only those, returning a compact
// delta. Opt-in and bounded - the mapping is a heuristic, so it is a hint, not
// a gate.

import * as fs from "node:fs";
import * as path from "node:path";

const TEST_FILE = /\.(?:test|spec)\.(?:ts|tsx|mjs|js|jsx)$/;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "coverage", ".pi"]);

export interface SourceFile {
  path: string;
  text: string;
}

const normalize = (p: string): string => p.split(path.sep).join("/").replace(/^\.\//, "");

/** Every test file under root (bounded), as repo-relative paths with text. */
export function listTests(root: string, limit = 5_000): SourceFile[] {
  const out: SourceFile[] = [];
  const walk = (dir: string): void => {
    if (out.length >= limit) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".")) walk(abs);
      } else if (TEST_FILE.test(entry.name)) {
        try {
          out.push({ path: normalize(path.relative(root, abs)), text: fs.readFileSync(abs, "utf8") });
        } catch {
          // unreadable: not a test we can run
        }
        if (out.length >= limit) return;
      }
    }
  };
  walk(root);
  return out;
}

/**
 * Test files that plausibly cover `edited`: they import it by a relative
 * specifier that resolves to it, or they are `<name>.test.*` for `<name>.*`.
 * Pure, so the heuristic is testable without a filesystem.
 */
export function affectedTests(edited: string, tests: readonly SourceFile[], options: { max?: number } = {}): string[] {
  const target = normalize(edited);
  const targetBase = target.replace(/\.(?:ts|tsx|mjs|js|jsx)$/, "");
  const found = new Set<string>();
  for (const test of tests) {
    if (test.path === target) continue;
    const dir = path.posix.dirname(test.path);
    for (const m of test.text.matchAll(/from\s+["'](\.[^"']+)["']|import\s*\(\s*["'](\.[^"']+)["']\s*\)/g)) {
      const spec = m[1] ?? m[2];
      if (!spec) continue;
      const resolved = normalize(path.posix.normalize(path.posix.join(dir, spec))).replace(/\.(?:ts|tsx|mjs|js|jsx)$/, "");
      if (resolved === targetBase) {
        found.add(test.path);
        break;
      }
    }
    if (!found.has(test.path) && test.path.replace(TEST_FILE, "") === targetBase) found.add(test.path);
    if (found.size >= (options.max ?? 10)) break;
  }
  return [...found].sort();
}

export interface ImpactResult {
  files: string[];
  code: number | null;
  tail: string;
}

/** Run `command <files>` for the affected tests. Returns undefined when none. */
export function runImpact(options: {
  root: string;
  edited: string;
  command: string;
  tests?: SourceFile[];
  timeoutMs?: number;
  exec?: (command: string, cwd: string, timeoutMs: number) => { status: number | null; stdout: string; stderr: string };
}): ImpactResult | undefined {
  const files = affectedTests(options.edited, options.tests ?? listTests(options.root));
  if (files.length === 0 || !options.command.trim()) return undefined;
  const exec = options.exec;
  if (!exec) return { files, code: null, tail: "no runner in this environment" };
  const r = exec(`${options.command} ${files.map((f) => `"${f}"`).join(" ")}`, options.root, options.timeoutMs ?? 5 * 60_000);
  const output = `${r.stdout}\n${r.stderr}`.trim();
  return { files, code: r.status, tail: output.slice(-1_200) };
}

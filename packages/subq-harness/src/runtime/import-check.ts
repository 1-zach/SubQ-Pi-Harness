// Phantom-import check (Part C item 4, inform form): after an edit, do the
// imports in the file resolve? A bare module must be declared (or installed);
// a relative one must exist with a known extension. Opt-in, never blocks.

import * as fs from "node:fs";
import * as path from "node:path";

const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".mjs", ".cjs", ".js", ".jsx", ".json"];
const INDEX = ["index.ts", "index.tsx", "index.mjs", "index.js"];

/** Every module specifier the file imports (static, side-effect or dynamic). */
export function importSpecifiers(text: string): string[] {
  const found = new Set<string>();
  const source = String(text ?? "");
  // \b, not a line anchor: two imports on one line are both real.
  for (const m of source.matchAll(/\b(?:import|export)\b[^;\n]*?\bfrom\s*["']([^"']+)["']/g)) found.add(m[1]!);
  for (const m of source.matchAll(/\bimport\s*["']([^"']+)["']/g)) found.add(m[1]!);
  for (const m of source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) found.add(m[1]!);
  return [...found];
}

/** "@scope/pkg/sub/path" -> "@scope/pkg", "pkg/sub" -> "pkg". */
export function packageName(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? specifier);
}

export interface ImportCheckOptions {
  /** Declared dependency names (package.json dependencies + devDependencies). */
  declared: ReadonlySet<string>;
  /** Does a path exist (a file or a directory)? */
  exists: (absolutePath: string) => boolean;
}

/**
 * Specifiers that do not resolve: a relative import with no file (trying the
 * usual extensions and index files), or a bare package that is not declared.
 * Node builtins are always fine.
 */
export function unresolvedImports(file: string, text: string, options: ImportCheckOptions): string[] {
  const dir = path.dirname(path.resolve(file));
  const bad: string[] = [];
  for (const specifier of importSpecifiers(text)) {
    // path.isAbsolute also covers a drive path ("C:/x") on Windows, where startsWith("/") does not.
    if (specifier.startsWith(".") || path.isAbsolute(specifier)) {
      const base = path.resolve(dir, specifier);
      const candidates = [base, ...EXTENSIONS.map((ext) => base + ext), ...INDEX.map((name) => path.join(base, name))];
      if (!candidates.some(options.exists)) bad.push(specifier);
    } else if (!specifier.startsWith("node:") && !options.declared.has(packageName(specifier))) {
      bad.push(specifier);
    }
  }
  return bad;
}

/** The one-line note appended to a tool result ("" when everything resolves). */
export function importNote(root: string, file: string, text: string): string {
  const declared = new Set<string>();
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    for (const key of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      for (const name of Object.keys(pkg?.[key] ?? {})) declared.add(name);
    }
  } catch {
    // no manifest: every bare import is suspect, which is the honest answer
  }
  const exists = (p: string) => {
    try {
      fs.statSync(p);
      return true;
    } catch {
      return false;
    }
  };
  const bad = unresolvedImports(path.resolve(root, file), text, { declared, exists });
  // Declared but absent from node_modules is the other half of a phantom: the
  // manifest promises a package the tree does not have.
  const notInstalled = [...declared].filter((name) => !exists(path.join(root, "node_modules", name)));
  return [
    bad.length ? `UNRESOLVED IMPORTS: ${bad.join(", ")}` : "",
    notInstalled.length ? `DECLARED BUT NOT INSTALLED: ${notInstalled.join(", ")}` : "",
  ].filter(Boolean).join("\n");
}

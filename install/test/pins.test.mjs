// node --test install/test/*.test.mjs
// Every package the installer puts in the default settings must be pinned.
// An unpinned npm: entry means the next registry publish reaches every box
// on its next install, and an unpinned git: entry means a branch's head does.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const fragment = JSON.parse(fs.readFileSync(path.join(repo, "config", "settings.fragment.json"), "utf8"));

const source = (entry) => (typeof entry === "string" ? entry : entry?.source ?? "");

/** True when the spec names a version (npm:) or a ref (git:). */
export function isPinned(spec) {
  if (spec.startsWith("npm:")) {
    const rest = spec.slice(4);
    const at = rest.startsWith("@") ? rest.indexOf("@", 1) : rest.indexOf("@");
    return at > 0 && at < rest.length - 1;
  }
  if (spec.startsWith("git:")) return /@[^/]+$/.test(spec);
  // A local path needs no pin; an unknown scheme (https:, github:) must be
  // rejected - it could follow a branch head while looking pinned.
  return spec.startsWith("/") || spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("file:");
}

test("every default package is pinned", () => {
  const entries = [...(fragment.packages ?? []), ...(fragment.packagesUi ?? [])];
  assert.ok(entries.length >= 8, `only ${entries.length} default entries`);
  const unpinned = entries.map(source).filter((s) => s && !s.includes("{{") && !isPinned(s));
  assert.deepEqual(unpinned, [], "pin it with @version (npm) or @ref (git)");
});

test("every opt-in extra is pinned too", () => {
  const all = Object.values(fragment.packagesExtras ?? {}).flat();
  assert.ok(all.length >= 3);
  assert.deepEqual(all.map(source).filter((s) => !isPinned(s)), []);
});

test("isPinned tells the difference", () => {
  assert.equal(isPinned("npm:pi-lsp@0.1.9"), true);
  assert.equal(isPinned("npm:@tintinweb/pi-subagents@0.26.3"), true);
  assert.equal(isPinned("npm:pi-lsp"), false);
  assert.equal(isPinned("npm:@tintinweb/pi-subagents"), false);
  assert.equal(isPinned("git:github.com/o/r@v1.2.3"), true);
  assert.equal(isPinned("git:github.com/o/r"), false);
  assert.equal(isPinned("/home/me/work/repo"), true);
  assert.equal(isPinned("./local-pkg"), true);
  assert.equal(isPinned("https://example.com/pkg.tgz"), false, "a URL could be a moving branch");
  assert.equal(isPinned("github:o/r"), false, "an unknown scheme is not a pin");
});

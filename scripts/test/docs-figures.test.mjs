// node --test scripts/test/*.test.mjs
// docs/harness-overview.html is the page a human reads first, so its figures
// must come from the repo, not from memory (a stale "18.4K" was found there).
// Only figures that are DERIVED from code/config are checked here.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

test("the overview's code-derived figures match the repo", () => {
  const page = fs.readFileSync(path.join(repo, "docs", "harness-overview.html"), "utf8");

  // Roster size, counted from DEFAULT_ROSTER itself.
  const roster = fs.readFileSync(path.join(repo, "packages", "subq-harness", "src", "router", "roster.ts"), "utf8");
  const start = roster.indexOf("DEFAULT_ROSTER");
  const body = roster.slice(start, roster.indexOf("];", start));
  const models = (body.match(/provider:\s*"[^"]+",\s*modelId:/g) ?? []).length;
  assert.ok(models >= 5, `parsed only ${models} roster models`);
  assert.match(page, new RegExp(`<b>${models}</b><span>roster models`), `the page must say ${models} roster models`);

  // Session cap and the subq-only window, from the shipped settings fragment.
  const fragment = JSON.parse(fs.readFileSync(path.join(repo, "config", "settings.fragment.json"), "utf8"));
  const cap = fragment.subqHarness.budgetUsd;
  assert.match(page, new RegExp(`<b>\\$${cap}</b><span>session cap`), `the page must say $${cap}`);

  // The advertised context window comes from the virtual model declaration.
  const register = fs.readFileSync(path.join(repo, "packages", "subq-harness", "src", "router", "register.ts"), "utf8");
  const window = Number(/contextWindow:\s*([\d_]+)/.exec(register)[1].replace(/_/g, ""));
  const windowLabel = `${+(window / 1_000_000).toFixed(2)}M`;
  assert.match(page, new RegExp(`\\b${windowLabel.replace(".", "\\.")}\\b`), `the page must mention the ${windowLabel} window`);

  // The page advertises the price-override window only while it is open; an
  // expired one must be gone (the date passing is not a code change).
  const until = new Date(`${fragment.subqHarness.priceOverrides[0].until}T00:00:00Z`);
  const label = until.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  const modeUntil = new RegExp(`mode until ${label}, then auto`);
  if (until.getTime() > Date.now()) assert.match(page, modeUntil, `the page must say ${label}`);
  else assert.doesNotMatch(page, modeUntil, `${label} has passed, so the page must not advertise it`);
});

// A doc that says "Generated from X by Y - edit the source, not this file"
// must have both X and Y on disk, and some test must name the doc (otherwise
// nothing notices when it goes stale).
test("every generated doc names a real source and generator, and has a freshness test", () => {
  const docsDir = path.join(repo, "docs");
  const tests = fs
    .readdirSync(path.join(repo, "scripts/test"))
    .filter((f) => f.endsWith(".test.mjs"))
    .map((f) => fs.readFileSync(path.join(repo, "scripts/test", f), "utf8"))
    .join("\n");
  const generated = [];
  for (const file of fs.readdirSync(docsDir).filter((f) => f.endsWith(".md"))) {
    const head = fs.readFileSync(path.join(docsDir, file), "utf8").split("\n").slice(0, 6).join("\n");
    const m = /^Generated from `([^`]+)` by\s*$/m.test(head) ? /^Generated from `([^`]+)` by\s*\n?`?([^`\s]+)`?/m.exec(head) : null;
    if (m) generated.push({ file, source: m[1], generator: m[2] });
  }
  assert.ok(generated.length >= 2, `only ${generated.length} generated docs found`);
  const problems = [];
  for (const g of generated) {
    if (!fs.existsSync(path.join(repo, g.source))) problems.push(`${g.file}: source ${g.source} missing`);
    if (!fs.existsSync(path.join(repo, g.generator))) problems.push(`${g.file}: generator ${g.generator} missing`);
    if (!tests.includes(g.file)) problems.push(`${g.file}: no test names it`);
    // A generated doc nobody links is one nobody reads: README is the index.
    if (!fs.readFileSync(path.join(repo, "README.md"), "utf8").includes(`docs/${g.file}`)) problems.push(`${g.file}: README does not link it`);
  }
  assert.deepEqual(problems, []);
});

// A generator nobody tests is a generator nobody notices breaking: every
// scripts/gen-*.mjs must be named by some test in scripts/test.
test("every doc generator has a test", () => {
  const tests = fs
    .readdirSync(path.join(repo, "scripts/test"))
    .filter((f) => f.endsWith(".test.mjs"))
    .map((f) => fs.readFileSync(path.join(repo, "scripts/test", f), "utf8"))
    .join("\n");
  const generators = fs.readdirSync(path.join(repo, "scripts")).filter((f) => /^gen-.*\.mjs$/.test(f));
  assert.ok(generators.length >= 2, `found ${generators.length} generators`);
  assert.deepEqual(generators.filter((g) => !tests.includes(g)), []);
});

// Every generator's own --check must pass, not only the ones a test imports:
// a broken main() once went unnoticed because only the functions were tested.
test("every doc generator's --check passes", () => {
  const generators = fs.readdirSync(path.join(repo, "scripts")).filter((f) => /^gen-.*\.mjs$/.test(f));
  assert.ok(generators.length >= 2);
  for (const g of generators) {
    const r = spawnSync(process.execPath, [path.join(repo, "scripts", g), "--check"], { encoding: "utf8" });
    assert.equal(r.status, 0, `${g} --check: ${r.stderr}`);
  }
});

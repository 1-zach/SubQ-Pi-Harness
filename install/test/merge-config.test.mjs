import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { extrasPackages, linkSkill, mergeAgentsMd, mergeMcp, packageKey, parseArgs, run, skillsExtras } from "../merge-config.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const harness = path.join(repo, "packages", "subq-harness");

function seedAgentDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-"));
  fs.writeFileSync(
    path.join(dir, "settings.json"),
    JSON.stringify({
      packages: ["npm:pi-mcp-adapter", "npm:pi-subagents", "npm:pi-messenger", "npm:pi-agent-browser-native", "..\\..\\Documents\\my-project\\pi-local-ext"],
      extensions: ["-builtin:mcp", "./extensions/limit-commands.ts"],
      theme: "dark",
      subqHarness: { budgetUsd: 20, mode: { name: "subq-only", until: "2026-12-13" } },
    }),
  );
  fs.writeFileSync(path.join(dir, "models.json"), JSON.stringify({ providers: { mine: { baseUrl: "http://x", models: [{ id: "m1" }] }, subq: { baseUrl: "https://old", models: [{ id: "custom-subq" }] } } }));
  fs.writeFileSync(path.join(dir, "mcp.json"), JSON.stringify({ mcpServers: { notion: { url: "https://my-own-notion" }, local: { command: "x" } } }));
  fs.writeFileSync(path.join(dir, "AGENTS.md"), "# My rules\n\nBe kind.\n");
  fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify({ subq: { type: "api_key", key: "do-not-touch" } }));
  return dir;
}

test("first run merges without losing user config; second run changes nothing", () => {
  const dir = seedAgentDir();
  try {
    const auth = fs.readFileSync(path.join(dir, "auth.json"), "utf8");
    const first = run({ agentDir: dir, profile: "cli", role: "dev" });
    assert.ok(first.written);
    assert.ok(first.backupDir && fs.existsSync(path.join(first.backupDir, "settings.json")), "backups written");

    const s = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8"));
    const keys = s.packages.map((p) => packageKey(p, dir));
    assert.ok(!keys.includes("npm:pi-subagents") && !keys.includes("npm:pi-messenger"), "retired packages removed");
    assert.ok(s.packages.includes("npm:pi-agent-browser-native@0.9.23"), "pin applied in place");
    assert.ok(s.packages.includes("..\\..\\Documents\\my-project\\pi-local-ext"), "machine-local package kept");
    assert.ok(s.packages.includes(harness), "harness package added from this clone");
    assert.ok(keys.includes("npm:pi-anywhere"), "cli profile includes UI packages");
    assert.deepEqual(s.extensions, ["-builtin:mcp"]);
    assert.equal(s.defaultProvider, "subq-router");
    assert.equal(s.theme, "dark", "unknown keys kept");
    assert.equal(s.subqHarness.budgetUsd, 20, "existing cap kept");
    assert.deepEqual(s.subqHarness.mode, { name: "subq-only", until: "2026-12-13" }, "mode untouched");
    assert.ok(Array.isArray(s.subqHarness.priceOverrides), "missing harness keys filled");

    const m = JSON.parse(fs.readFileSync(path.join(dir, "models.json"), "utf8"));
    assert.ok(m.providers.mine, "unknown provider kept");
    assert.ok(m.providers.subq.models.some((x) => x.id === "custom-subq"), "unknown model kept");
    assert.ok(m.providers.subq.models.some((x) => x.id === "subq-savant-1.4"));
    assert.equal(m.providers.subq.apiKey, "$SUBQ_API_KEY", "env reference, never a literal key");

    const mcp = JSON.parse(fs.readFileSync(path.join(dir, "mcp.json"), "utf8"));
    assert.equal(mcp.mcpServers.notion.url, "https://my-own-notion", "existing server never overwritten");
    assert.ok(mcp.mcpServers.local && mcp.mcpServers.playwright);

    const agents = fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8");
    assert.match(agents, /^# My rules/);
    assert.match(agents, /subq-harness:begin/);
    assert.ok(fs.existsSync(path.join(dir, "extensions", "usage-footer.ts")));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "state", "machine-role.json"), "utf8")), { role: "dev" });
    assert.equal(fs.readFileSync(path.join(dir, "auth.json"), "utf8"), auth, "auth.json untouched");

    const second = run({ agentDir: dir, profile: "cli", role: "dev" });
    assert.deepEqual(second.changes, [], "idempotent");
    assert.equal(second.written, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed write rolls back the files already written", () => {
  const dir = seedAgentDir();
  try {
    const settingsBefore = fs.readFileSync(path.join(dir, "settings.json"), "utf8");
    const agentsBefore = fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8");
    // A plain file where a directory must be created makes a later write fail.
    fs.writeFileSync(path.join(dir, "extensions"), "not a directory");
    assert.throws(() => run({ agentDir: dir, profile: "cli", role: "dev" }));
    assert.equal(fs.readFileSync(path.join(dir, "settings.json"), "utf8"), settingsBefore, "no half-applied config");
    assert.equal(fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8"), agentsBefore, "earlier writes restored");
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes(".tmp-")), [], "no temp files left");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("dry run writes nothing; pots profile skips UI packages", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-"));
  try {
    const dry = run({ agentDir: dir, profile: "pots", dryRun: true });
    assert.ok(dry.changes.includes("create settings.json"));
    assert.deepEqual(fs.readdirSync(dir), [], "nothing written");
    run({ agentDir: dir, profile: "pots", role: "pots" });
    const s = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8"));
    assert.ok(!s.packages.some((p) => packageKey(p, dir).includes("pi-anywhere")) && !s.packages.some((p) => packageKey(p, dir).includes("@thinkrail/pi-visualize")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a fresh agent dir is created from the templates, then is idempotent", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-fresh-"));
  try {
    const first = run({ agentDir: dir, profile: "cli", role: "dev" });
    assert.ok(first.written);
    assert.equal(first.backupDir, undefined, "nothing to back up on a fresh install");
    for (const rel of ["settings.json", "models.json", "mcp.json", "AGENTS.md", path.join("extensions", "usage-footer.ts"), path.join("state", "machine-role.json")]) {
      assert.ok(fs.existsSync(path.join(dir, rel)), `${rel} created`);
    }
    const s = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8"));
    assert.equal(s.defaultProvider, "subq-router");
    assert.equal(s.defaultModel, "auto");
    assert.ok(s.packages.includes(harness), "harness package added");
    assert.ok(Array.isArray(s.subqHarness.priceOverrides), "harness defaults filled");
    assert.equal(fs.existsSync(path.join(dir, "auth.json")), false, "auth.json is never created");

    const second = run({ agentDir: dir, profile: "cli", role: "dev" });
    assert.deepEqual(second.changes, [], "idempotent on a fresh install");
    assert.equal(second.written, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a template with a literal secret aborts the install", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-"));
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), "cfg-"));
  try {
    fs.writeFileSync(path.join(cfg, "AGENTS.md"), "x");
    fs.writeFileSync(path.join(cfg, "models.json"), JSON.stringify({ providers: { p: { apiKey: "sk-ant-api03-ABCDEFGHIJKLMNOPQRST" } } }));
    assert.throws(() => run({ agentDir: dir, profile: "cli", configDir: cfg }), /looks like a secret/);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(cfg, { recursive: true, force: true });
  }
});

test("AGENTS.md block is replaced between markers, not duplicated", () => {
  const block = "<!-- subq-harness:begin -->\nnew\n<!-- subq-harness:end -->";
  const once = mergeAgentsMd("top\n\n<!-- subq-harness:begin -->\nold\n<!-- subq-harness:end -->\n\nbottom\n", block);
  assert.equal(once, "top\n\n<!-- subq-harness:begin -->\nnew\n<!-- subq-harness:end -->\n\nbottom\n");
  assert.equal(mergeAgentsMd(once, block), once);
});

test("package identity ignores version pins and refs", () => {
  assert.equal(packageKey("npm:pi-lsp@0.1.9", "/x"), "npm:pi-lsp");
  assert.equal(packageKey("npm:@tintinweb/pi-subagents@0.26.3", "/x"), "npm:@tintinweb/pi-subagents");
  assert.equal(packageKey({ source: "git:github.com/a/b@v1" }, "/x"), "git:github.com/a/b");
});

test("the fleet compaction decision for subq-savant-1.4 is applied and cannot be reverted by a refresh", () => {
  const fragment = JSON.parse(fs.readFileSync(path.join(repo, "config", "settings.fragment.json"), "utf8"));
  assert.deepEqual(fragment.compaction.modelOverrides["subq/subq-savant-1.4"], {
    reserveTokens: 2000000,
    keepRecentTokens: 200000,
  });

  // A stale value left by an older install is overwritten, not preserved.
  const dir = seedAgentDir();
  try {
    const file = path.join(dir, "settings.json");
    const seeded = JSON.parse(fs.readFileSync(file, "utf8"));
    seeded.compaction = { modelOverrides: { "subq/subq-savant-1.4": { reserveTokens: 1000000, keepRecentTokens: 100000 } } };
    fs.writeFileSync(file, JSON.stringify(seeded));
    run({ agentDir: dir, profile: "cli", role: "dev" });
    const s = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(s.compaction.modelOverrides["subq/subq-savant-1.4"], { reserveTokens: 2000000, keepRecentTokens: 200000 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("--extras parses a comma list, trims and de-duplicates; a missing value is an error", () => {
  assert.deepEqual(parseArgs([]).extras, []);
  assert.deepEqual(parseArgs(["--extras", "pstack, context-mode,pstack"]).extras, ["pstack", "context-mode"]);
  assert.deepEqual(parseArgs(["--extras", "a", "--extras", "b"]).extras, ["a", "b"]);
  assert.throws(() => parseArgs(["--extras"]), /--extras needs/);
  assert.throws(() => parseArgs(["--extras", "--dry-run"]), /--extras needs/);
  assert.throws(() => parseArgs(["--extras", ""]), /--extras needs/, "an empty list is not a list");
});

test("a flag that takes a value refuses to fall through when the value is missing (E-8)", () => {
  // `--agent-dir` with no value used to target the LIVE agent directory.
  for (const flag of ["--agent-dir", "--profile", "--role", "--config-dir"]) {
    assert.throws(() => parseArgs([flag]), new RegExp(`${flag} needs a value`), flag);
    assert.throws(() => parseArgs([flag, ""]), new RegExp(`${flag} needs a value`), flag);
    assert.throws(() => parseArgs([flag, "--dry-run"]), new RegExp(`${flag} needs a value`), flag);
  }
  assert.equal(parseArgs(["--agent-dir", "/tmp/a"]).agentDir, "/tmp/a");
});

test("every packagesExtras group is pinned and is never part of the default packages", () => {
  const fragment = JSON.parse(fs.readFileSync(path.join(repo, "config", "settings.fragment.json"), "utf8"));
  const groups = fragment.packagesExtras;
  assert.deepEqual(Object.keys(groups).sort(), ["compound-engineering", "context-mode", "github-tools", "pi-lens", "plannotator", "ponytail", "pstack"]);
  const defaults = new Set([...fragment.packages, ...fragment.packagesUi].map((p) => packageKey(p, "/x")));
  for (const [name, entries] of Object.entries(groups)) {
    assert.ok(entries.length > 0, `${name} is not empty`);
    for (const e of entries) {
      const src = typeof e === "string" ? e : e.source;
      assert.match(src, /^(npm:(@[^/]+\/)?[^@]+@\d|git:github\.com\/[^@]+@.+)/, `${name}: ${src} is pinned`);
      assert.ok(!defaults.has(packageKey(e, "/x")), `${name} is opt-in only`);
    }
  }
  const pstack = groups.pstack[0];
  assert.deepEqual([pstack.extensions, pstack.prompts], [[], []], "pstack is skills-only");
  assert.equal(pstack.skills, undefined, "pstack keeps its skills");
});

test("unknown --extras names fail before anything is written", () => {
  const dir = seedAgentDir();
  try {
    const before = fs.readFileSync(path.join(dir, "settings.json"), "utf8");
    assert.throws(() => run({ agentDir: dir, profile: "cli", extras: ["context-mode", "nope"] }), /Unknown --extras group\(s\): nope\. Known groups: .*context-mode/);
    assert.equal(fs.readFileSync(path.join(dir, "settings.json"), "utf8"), before);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f === "backups"), [], "no backups taken");
    assert.throws(() => extrasPackages({}, ["x"]), /Known groups: \(none\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("--extras merges the groups, is idempotent, and a re-run without the flag keeps them", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-extras-"));
  const read = () => JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8"));
  try {
    run({ agentDir: dir, profile: "cli" });
    const plain = read();
    assert.ok(!plain.packages.some((p) => packageKey(p, dir) === "npm:context-mode"), "extras are not installed by default");
    assert.equal(plain.packagesExtras, undefined, "group table is not copied into settings");

    const dry = run({ agentDir: dir, profile: "cli", extras: ["context-mode"], dryRun: true });
    assert.deepEqual(dry.changes, ["update settings.json"]);
    assert.deepEqual(read(), plain, "dry run writes nothing");

    const first = run({ agentDir: dir, profile: "cli", extras: ["context-mode", "pstack"] });
    assert.deepEqual(first.changes, ["update settings.json"]);
    const withExtras = read();
    assert.ok(withExtras.packages.includes("npm:context-mode@2.2.14"));
    const pstack = withExtras.packages.find((p) => packageKey(p, dir) === "git:github.com/michael-denyer/pstack-claude");
    assert.deepEqual(pstack.extensions, [], "skills-only filter kept");
    assert.equal(withExtras.packages.length, plain.packages.length + 2, "only the two groups were added");

    assert.deepEqual(run({ agentDir: dir, profile: "cli", extras: ["context-mode", "pstack"] }).changes, [], "idempotent with the flag");
    assert.deepEqual(run({ agentDir: dir, profile: "cli" }).changes, [], "a re-run without the flag removes nothing");
    assert.deepEqual(read(), withExtras);
    assert.deepEqual(run({ agentDir: dir, profile: "pots" }).changes, [], "nor does a pots re-run");

    // A pin bump in the template replaces the installed extra in place only when the group is requested again.
    const s = read();
    s.packages = s.packages.map((p) => (p === "npm:context-mode@2.2.14" ? "npm:context-mode@2.0.0" : p));
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify(s, null, 2) + "\n");
    assert.deepEqual(run({ agentDir: dir, profile: "cli" }).changes, [], "user's own version of an extra is left alone");
    run({ agentDir: dir, profile: "cli", extras: ["context-mode"] });
    const bumped = read().packages.filter((p) => packageKey(p, dir) === "npm:context-mode");
    assert.deepEqual(bumped, ["npm:context-mode@2.2.14"], "replaced in place, not duplicated");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp.json: codegraph is on and pinned; servers needing a host install, a local server or a key ship disabled", () => {
  const { mcpServers } = JSON.parse(fs.readFileSync(path.join(repo, "config", "mcp.json"), "utf8"));
  const cg = mcpServers.codegraph;
  assert.notEqual(cg.enabled, false);
  assert.equal(cg.command, "npx");
  assert.ok(cg.args.some((a) => /^@colbymchenry\/codegraph@\d+\.\d+\.\d+$/.test(a)), "pinned version");
  assert.ok(cg.args.includes("--no-telemetry") && !cg.args.includes("install"));
  for (const name of ["code-review-graph", "codebase-memory", "headroom", "xerj", "scrapling", "ai-memory", "hindsight"]) {
    assert.equal(mcpServers[name]?.enabled, false, `${name} is disabled by default`);
    assert.ok(mcpServers[name].description.length > 40, `${name} says how to enable it`);
  }
});

test("a non-object or malformed settings.json is refused with the file named", () => {
  for (const [text, pattern] of [
    ["[]", /settings\.json must contain a JSON object/],
    ["{ not json", /settings\.json is not valid JSON/],
    ['"just a string"', /settings\.json must contain a JSON object/],
  ]) {
    const dir = seedAgentDir();
    try {
      fs.writeFileSync(path.join(dir, "settings.json"), text);
      assert.throws(() => run({ agentDir: dir, profile: "cli", role: "dev" }), pattern);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("a hand-edited packages string is kept as one entry instead of crashing", () => {
  const dir = seedAgentDir();
  try {
    const file = path.join(dir, "settings.json");
    const s = JSON.parse(fs.readFileSync(file, "utf8"));
    s.packages = "npm:my-single-package";
    fs.writeFileSync(file, JSON.stringify(s));
    run({ agentDir: dir, profile: "cli", role: "dev" });
    const after = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.ok(Array.isArray(after.packages));
    assert.ok(after.packages.includes("npm:my-single-package"), "the string became a one-item list");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AGENTS.md with a lone marker is still idempotent", () => {
  const block = "<!-- subq-harness:begin -->\nnew\n<!-- subq-harness:end -->";
  const once = mergeAgentsMd("top\n\n<!-- subq-harness:begin -->\nold\n", block);
  assert.equal(mergeAgentsMd(once, block), once, "a second run changes nothing");
});

test("--help is recognised (and never touches the agent dir)", () => {
  assert.equal(parseArgs(["--help"]).help, true);
  assert.equal(parseArgs(["-h"]).help, true);
  assert.equal(parseArgs(["--dry-run"]).help, undefined);
});

test("mcp merge keeps existing servers and carries the template's other keys", () => {
  const current = { mcpServers: { mine: { url: "https://mine" } } };
  const template = { $schema: "https://pi.dev/schemas/mcp.schema.json", mcpServers: { added: { command: "x" } } };
  const merged = mergeMcp(current, template);
  assert.deepEqual(merged.mcpServers, { mine: { url: "https://mine" }, added: { command: "x" } }, "existing kept, missing added");
  assert.equal(merged.$schema, "https://pi.dev/schemas/mcp.schema.json");
  assert.equal(mergeMcp({ $schema: "mine" }, template).$schema, "mine", "never overrides an existing value");
});

test("the heavy MCP servers are deferred by default (prompt cost, not capability)", () => {
  const template = JSON.parse(fs.readFileSync(path.join(repo, "config", "mcp.json"), "utf8"));
  for (const name of ["playwright", "chrome-devtools"]) { // computer is box-local
    assert.equal(template.mcpServers[name].exposure, "deferred", `${name} stays reachable through tool_search`);
  }
});

test("the MCP pin rewrite only touches real package specs", () => {
  const cur = (args) => ({ mcpServers: { s: { command: "x", args } } });
  const tpl = (args) => ({ mcpServers: { s: { command: "x", args } } });
  const argsOf = (m) => m.mcpServers.s.args;
  assert.deepEqual(argsOf(mergeMcp(cur(["-v", "/data@latest"]), tpl(["-v", "/data@1.0:/container"]))), ["-v", "/data@latest"], "a volume path is not a package");
  assert.deepEqual(argsOf(mergeMcp(cur(["pkg@latest"]), tpl(["pkg@1.0.0@latest"]))), ["pkg@latest"], "a version with an @ is not a pin");
  assert.deepEqual(argsOf(mergeMcp(cur(["@scope/pkg@latest"]), tpl(["@scope/pkg@1.2.3"]))), ["@scope/pkg@1.2.3"], "scoped packages still pin");
  assert.deepEqual(argsOf(mergeMcp(cur(["-y", "@playwright/mcp@latest", "--caps"]), tpl(["-y", "@playwright/mcp@0.0.87"]))), ["-y", "@playwright/mcp@0.0.87", "--caps"], "the real case still works");
});

// The fragment is what every box installs: each package entry must be a shape
// the merge understands, or a fresh box silently gets a broken install.
test("every package in the settings fragment has a resolvable shape", () => {
  const fragment = JSON.parse(fs.readFileSync(path.join(repo, "config", "settings.fragment.json"), "utf8"));
  const good = (entry) =>
    typeof entry === "string" ? /^(?:npm:|git:)[\w./@:-]+$/.test(entry) || entry.includes("HARNESS_PACKAGE") : entry !== null && typeof entry === "object" && typeof entry.source === "string";
  const all = [fragment.packages ?? [], fragment.packagesUi ?? [], ...Object.values(fragment.packagesExtras ?? {})].flat();
  assert.ok(all.length >= 5, `only ${all.length} package entries`);
  assert.deepEqual(all.filter((entry) => !good(entry)), []);
  // And the harness itself is in the default packages (it is what installs).
  assert.ok((fragment.packages ?? []).some((entry) => String(entry).includes("HARNESS_PACKAGE") || String(entry).includes("subq-harness")));
});

test("the MCP fields the fleet owns converge, and a box-local server is untouched", () => {
  const template = {
    mcpServers: {
      // The template declares both fields.
      shipped: { url: "https://shipped", exposure: "deferred", enabled: false },
      // It declares none: whatever the box chose stays.
      plain: { url: "https://plain" },
    },
  };
  const current = {
    mcpServers: {
      shipped: { url: "https://shipped", exposure: "eager", enabled: true, extra: "kept" },
      plain: { url: "https://plain", exposure: "eager" },
      // Not in the template: never touched, whatever it holds.
      mine: { url: "https://mine", exposure: "eager", enabled: true },
    },
  };
  const merged = mergeMcp(current, template);
  assert.equal(merged.mcpServers.shipped.exposure, "deferred", "the template's exposure wins");
  assert.equal(merged.mcpServers.shipped.enabled, false, "and its enabled");
  assert.equal(merged.mcpServers.shipped.extra, "kept", "other fields are the box's");
  assert.equal(merged.mcpServers.plain.exposure, "eager", "an undeclared field is left alone");
  assert.deepEqual(merged.mcpServers.mine, { url: "https://mine", exposure: "eager", enabled: true }, "a server the template does not name is untouched");
  // Converged once, it is stable: a second run changes nothing.
  assert.deepEqual(mergeMcp(merged, template), merged);
});

test("the Trail of Bits skills are opt-in, linked only when asked for", () => {
  const fragment = JSON.parse(fs.readFileSync(path.join(repo, "config", "settings.fragment.json"), "utf8"));
  assert.deepEqual(skillsExtras(fragment), [], "nothing by default");
  assert.deepEqual(skillsExtras(fragment, ["trailofbits"]), [{ name: "trailofbits", rel: "skills-ccbysa/trailofbits" }]);
  assert.ok(fs.existsSync(path.join(repo, "packages", "subq-harness", "skills-ccbysa", "trailofbits", "README.md")), "the folder exists");
  // An unknown name is still an error, whichever group it might have been in.
  assert.throws(() => extrasPackages(fragment, ["nope"]), /Unknown --extras group/);

  const dir = seedAgentDir();
  try {
    const off = run({ agentDir: dir, profile: "cli", role: "dev" });
    assert.ok(off.written);
    assert.equal(fs.existsSync(path.join(dir, "skills", "trailofbits")), false, "not linked without the flag");

    const on = run({ agentDir: dir, profile: "cli", role: "dev", extras: ["trailofbits"] });
    assert.ok(on.changes.includes(`link ${path.join("skills", "trailofbits")}`), on.changes.join("\n"));
    const link = path.join(dir, "skills", "trailofbits");
    const stat = fs.lstatSync(link);
    assert.ok(stat.isSymbolicLink() || stat.isDirectory(), "a link, or a copy on a box that cannot link");
    assert.ok(fs.existsSync(path.join(link, "audit-context-building", "SKILL.md")));

    // Idempotent: a second run with the flag finds it already right.
    const again = run({ agentDir: dir, profile: "cli", role: "dev", extras: ["trailofbits"] });
    assert.ok(!again.changes.some((c) => c.startsWith("link")), "no link change on a second run");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("linkSkill never touches a real folder, and replaces its own stale link", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "link-"));
  try {
    const harness = path.join(base, "harness");
    const target = path.join(harness, "skills-ccbysa", "trailofbits");
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "README.md"), "x");
    const agentDir = path.join(base, "agent");

    assert.equal(linkSkill(agentDir, harness, { name: "trailofbits", rel: path.join("skills-ccbysa", "trailofbits") }), "linked");
    assert.equal(linkSkill(agentDir, harness, { name: "trailofbits", rel: path.join("skills-ccbysa", "trailofbits") }), "kept");

    // A real folder of the box's own is never replaced.
    const other = path.join(base, "agent2");
    fs.mkdirSync(path.join(other, "skills", "trailofbits"), { recursive: true });
    fs.writeFileSync(path.join(other, "skills", "trailofbits", "mine.txt"), "mine");
    assert.equal(linkSkill(other, harness, { name: "trailofbits", rel: path.join("skills-ccbysa", "trailofbits") }), "kept");
    assert.ok(fs.existsSync(path.join(other, "skills", "trailofbits", "mine.txt")), "the box's folder is untouched");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("a byte-order mark at the start of a config file is ignored, and a broken models.json or mcp.json is refused with the file named", () => {
  // PowerShell 5.1's Set-Content -Encoding UTF8 and some editors write a BOM. JSON.parse chokes on it.
  const dir = seedAgentDir();
  try {
    for (const file of ["settings.json", "models.json", "mcp.json"]) {
      const target = path.join(dir, file);
      fs.writeFileSync(target, `\uFEFF${fs.readFileSync(target, "utf8")}`);
    }
    const first = run({ agentDir: dir, profile: "cli", role: "dev" });
    assert.ok(first.written, "a BOM does not stop the merge");
    assert.equal(run({ agentDir: dir, profile: "cli", role: "dev" }).written, false, "and the next run changes nothing");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  for (const [file, pattern] of [
    ["models.json", /models\.json is not valid JSON/],
    ["mcp.json", /mcp\.json is not valid JSON/],
  ]) {
    const broken = seedAgentDir();
    try {
      fs.writeFileSync(path.join(broken, file), "{ not json");
      assert.throws(() => run({ agentDir: broken, profile: "cli", role: "dev" }), pattern);
    } finally {
      fs.rmSync(broken, { recursive: true, force: true });
    }
  }
});

test("an empty config file is the same as a missing one, and a machine-role.json with a byte-order mark still counts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-"));
  try {
    // A file left empty by a crash or created with `touch`: nothing in it to keep, nothing to refuse.
    fs.writeFileSync(path.join(dir, "settings.json"), "");
    fs.writeFileSync(path.join(dir, "models.json"), "  \n");
    fs.writeFileSync(path.join(dir, "mcp.json"), "\uFEFF");
    const first = run({ agentDir: dir, profile: "cli", role: "dev" });
    assert.ok(first.written, "an empty file does not stop the merge");
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8")).defaultProvider, "subq-router");

    // PowerShell 5.1 writes a BOM into a file it creates with -Encoding UTF8. The role in it is still the role.
    const roleFile = path.join(dir, "state", "machine-role.json");
    fs.writeFileSync(roleFile, `\uFEFF${fs.readFileSync(roleFile, "utf8")}`);
    const again = run({ agentDir: dir, profile: "cli", role: "dev" });
    assert.equal(again.written, false, "the next run changes nothing");
    assert.deepEqual(again.changes ?? [], []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

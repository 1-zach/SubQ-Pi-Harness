#!/usr/bin/env node
// ---------------------------------------------------------------------------
// Merge this repo's config templates into a Pi agent directory, safely.
//
//   node install/merge-config.mjs [--agent-dir <dir>] [--profile cli|pots]
//                                 [--role dev|cli|pots] [--extras a,b] [--dry-run]
//
// - Idempotent: a second run reports 0 changes.
// - Non-destructive: unknown settings, packages (e.g. machine-local ones),
//   providers, models and MCP servers are kept; existing extensions are never
//   overwritten; your harness mode/preset/tier3 and any existing budget or
//   price overrides are never touched. The template does own a few values and
//   re-applies them on every run: the default provider/model/thinking level,
//   cache warming, retry, notices and compaction overrides, the fields of the
//   providers and the models it ships, and `enabled`/`exposure` of every MCP
//   server it ships (a server you switched on is switched off again).
// - Opt-in package groups (settings.fragment.json "packagesExtras") are added
//   only with --extras; a later run without the flag leaves them in place
//   (like packagesUi under the pots profile). Unknown group names are an error.
// - Retired entries listed in config/settings.remove.json are removed.
// - Every changed file is backed up to <agent-dir>/backups/harness-install-<ts>/.
// - Never writes secrets: templates reference env vars ($SUBQ_API_KEY,
//   ${GITHUB_MCP_TOKEN}); a template that contains a literal key aborts.
// - Never touches auth.json.
// Dependency-free (Node built-ins only).
// ---------------------------------------------------------------------------

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const SECRET = /\bsk-[A-Za-z0-9_-]{16,}|\bsk-ant-[A-Za-z0-9_-]{10,}|\bghp_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bxox[abp]-[A-Za-z0-9-]{10,}|\bAIza[0-9A-Za-z_-]{20,}|\bAKIA[0-9A-Z]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY/;

export function parseArgs(argv) {
  const opts = { profile: "cli", dryRun: false, extras: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    // A flag that takes a value must get one: `--agent-dir` with nothing after it
    // used to fall through to the LIVE agent directory.
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v === "" || v.startsWith("--")) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--agent-dir") opts.agentDir = value();
    else if (a === "--profile") opts.profile = value();
    else if (a === "--role") opts.role = value();
    else if (a === "--config-dir") opts.configDir = value();
    else if (a === "--extras") {
      const v = argv[++i];
      // An empty value is as useless as a missing one: it would silently install no group.
      if (v === undefined || v === "" || v.startsWith("--")) throw new Error("--extras needs a comma-separated list of group names");
      for (const name of v.split(",").map((x) => x.trim()).filter(Boolean)) if (!opts.extras.includes(name)) opts.extras.push(name);
    } else if (a === "--dry-run") opts.dryRun = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  if (!["cli", "pots"].includes(opts.profile)) throw new Error("--profile must be cli or pots");
  if (opts.role && !["dev", "cli", "pots"].includes(opts.role)) throw new Error("--role must be dev, cli or pots");
  return opts;
}

const readJson = (file, fallback) => {
  try {
    // A byte-order mark (PowerShell 5.1 and some Windows editors add one) is not part of the JSON.
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return fallback;
  }
};
const stable = (v) => JSON.stringify(v, null, 2) + "\n";

/** Identity of a package source, ignoring version pins and refs. */
export function packageKey(entry, agentDir) {
  const src = typeof entry === "string" ? entry : entry?.source ?? "";
  if (src.startsWith("npm:")) {
    const spec = src.slice(4);
    const at = spec.startsWith("@") ? spec.indexOf("@", 1) : spec.indexOf("@");
    return "npm:" + (at > 0 ? spec.slice(0, at) : spec);
  }
  if (src.startsWith("git:")) return "git:" + src.slice(4).replace(/@[^/]*$/, "");
  const abs = path.resolve(agentDir, src);
  return "path:" + (process.platform === "win32" ? abs.toLowerCase() : abs);
}

/** Package entries for the requested opt-in groups; unknown names throw. */
export function extrasPackages(fragment, names = []) {
  const groups = fragment.packagesExtras ?? {};
  const skills = fragment.skillsExtras ?? {};
  const unknown = names.filter((n) => !Object.hasOwn(groups, n) && !Object.hasOwn(skills, n));
  if (unknown.length) {
    const known = [...Object.keys(groups), ...Object.keys(skills)].join(", ") || "(none)";
    throw new Error(`Unknown --extras group(s): ${unknown.join(", ")}. Known groups: ${known}`);
  }
  return names.flatMap((n) => (Object.hasOwn(groups, n) ? groups[n] : []));
}

/**
 * Skill folders an extras group adds, as { name, rel } (rel under packages/subq-harness): the Trail of Bits
 * skills, which are never in a default skill path. They are linked into the agent's skills directory, so the
 * one copy stays in the harness package.
 */
export function skillsExtras(fragment, names = []) {
  const groups = fragment.skillsExtras ?? {};
  return names.flatMap((n) => (Object.hasOwn(groups, n) ? [{ name: n, rel: groups[n] }] : []));
}

/** What linking one extras skill folder would do: create it, replace our own stale link, or keep what is there. */
export function skillLinkAction(agentDir, harnessPackage, { name, rel }) {
  const target = path.join(harnessPackage, rel);
  const link = path.join(agentDir, "skills", name);
  let existing = null;
  try {
    existing = fs.readlinkSync(link);
  } catch {
    // Not a link (or nothing there).
  }
  if (existing !== null) return path.resolve(path.dirname(link), existing) === target ? "kept" : "replace";
  return fs.existsSync(link) ? "kept" : "create"; // a real folder is the box's own choice
}

/** Links one extras skill folder into the agent's skills directory; a real directory there is never touched. */
export function linkSkill(agentDir, harnessPackage, { name, rel }) {
  const target = path.join(harnessPackage, rel);
  const link = path.join(agentDir, "skills", name);
  const action = skillLinkAction(agentDir, harnessPackage, { name, rel });
  if (action === "kept") return "kept";
  fs.mkdirSync(path.dirname(link), { recursive: true });
  if (action === "replace") fs.unlinkSync(link);
  try {
    fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    return "linked";
  } catch {
    // A Windows box without the privilege to make a link gets a copy; the licence obligations travel with it.
    fs.cpSync(target, link, { recursive: true });
    return "copied";
  }
}

export function mergeSettings(current, fragment, remove, { agentDir, harnessPackage, profile, extras = [] }) {
  const next = structuredClone(current ?? {});
  const removeKeys = new Set((remove.packages ?? []).map((p) => packageKey(p, agentDir)));
  const wanted = [
    ...(fragment.packages ?? []),
    ...(profile === "cli" ? fragment.packagesUi ?? [] : []),
    ...extrasPackages(fragment, extras),
  ].map((p) =>
    p === "{{HARNESS_PACKAGE}}" ? harnessPackage : p,
  );

  // packages: drop retired, replace template-managed entries in place (pins and
  // filters are authoritative), append missing ones, keep everything else
  // (including extras added by an earlier --extras run).
  // A hand-edited settings.json may hold a bare string where a list belongs.
  const asList = (v) => (Array.isArray(v) ? v : typeof v === "string" && v ? [v] : []);
  const packages = asList(next.packages).filter((p) => !removeKeys.has(packageKey(p, agentDir)));
  for (const w of wanted) {
    const key = packageKey(w, agentDir);
    const i = packages.findIndex((p) => packageKey(p, agentDir) === key);
    if (i >= 0) packages[i] = w;
    else packages.push(w);
  }
  next.packages = packages;

  const removeExt = new Set(remove.extensions ?? []);
  const extensions = asList(next.extensions).filter((e) => !removeExt.has(e));
  for (const e of fragment.extensions ?? []) if (!extensions.includes(e)) extensions.push(e);
  next.extensions = extensions;

  for (const key of ["defaultProvider", "defaultModel", "defaultThinkingLevel", "cacheWarming"]) {
    if (fragment[key] !== undefined) next[key] = fragment[key];
  }
  for (const key of ["retry", "notices"]) {
    if (fragment[key]) next[key] = { ...next[key], ...fragment[key] };
  }
  if (fragment.compaction?.modelOverrides) {
    next.compaction = { ...next.compaction };
    next.compaction.modelOverrides = { ...next.compaction.modelOverrides, ...fragment.compaction.modelOverrides };
  }
  if (fragment.subqHarness) {
    // Only fill what is missing: never override a user's cap, overrides, mode, preset or tier3.
    const h = { ...next.subqHarness };
    for (const [k, v] of Object.entries(fragment.subqHarness)) if (h[k] === undefined) h[k] = v;
    next.subqHarness = h;
  }
  return next;
}

export function mergeModels(current, template) {
  const next = structuredClone(current ?? {});
  if (template.$schema) next.$schema = template.$schema;
  next.providers = { ...next.providers };
  for (const [id, tp] of Object.entries(template.providers ?? {})) {
    const cp = next.providers[id];
    if (!cp) {
      next.providers[id] = structuredClone(tp);
      continue;
    }
    const merged = { ...cp, ...Object.fromEntries(Object.entries(tp).filter(([k]) => k !== "models")) };
    const models = [...(cp.models ?? [])];
    for (const tm of tp.models ?? []) {
      const i = models.findIndex((m) => m.id === tm.id);
      if (i >= 0) models[i] = structuredClone(tm);
      else models.push(structuredClone(tm));
    }
    merged.models = models;
    next.providers[id] = merged;
  }
  return next;
}

export function mergeMcp(current, template) {
  const next = structuredClone(current ?? {});
  next.mcpServers = { ...next.mcpServers };
  // Move a box from `pkg@latest` to the template's pin, but never touch any
  // other version it chose itself.
  // Only a real npm package spec is a package: `-v /data@latest` or a URL must
  // never be rewritten, and a pin version cannot itself contain an `@`.
  const PKG = String.raw`@[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*|[A-Za-z0-9][A-Za-z0-9._-]*`;
  const PIN_RE = new RegExp(`^(${PKG})@(\\d[^\\s@]*)$`);
  const LATEST_RE = new RegExp(`^(${PKG})@latest$`);
  const pinLatest = (currentArgs, templateArgs) => {
    if (!Array.isArray(currentArgs) || !Array.isArray(templateArgs)) return currentArgs;
    const pins = new Map();
    for (const arg of templateArgs) {
      const m = PIN_RE.exec(arg);
      if (m) pins.set(m[1], arg);
    }
    return currentArgs.map((arg) => {
      const m = LATEST_RE.exec(arg);
      return m && pins.has(m[1]) ? pins.get(m[1]) : arg;
    });
  };
  for (const [name, server] of Object.entries(template.mcpServers ?? {})) {
    if (!(name in next.mcpServers)) {
      next.mcpServers[name] = structuredClone(server);
      continue;
    }
    const current = next.mcpServers[name];
    if (!current || typeof current !== "object" || Array.isArray(current)) continue;
    let merged = current;
    if (Array.isArray(current.args)) {
      const args = pinLatest(current.args, server.args);
      if (JSON.stringify(args) !== JSON.stringify(current.args)) merged = { ...merged, args };
    }
    // The fleet owns these two fields for a server it ships: a box's local value is a default, not an
    // override. A field the template does not declare is left as the box has it, and a server the
    // template does not name is never touched (the loop is over the template's servers).
    for (const field of ["exposure", "enabled"]) {
      if (field in server && merged[field] !== server[field]) merged = { ...merged, [field]: server[field] };
    }
    if (merged !== current) next.mcpServers[name] = merged;
  }
  // Other top-level keys (the $schema hint, protocol) are defaults, never overrides.
  for (const [key, value] of Object.entries(template)) {
    if (key !== "mcpServers" && !(key in next)) next[key] = structuredClone(value);
  }
  return next;
}

const BEGIN = "<!-- subq-harness:begin -->";
const END = "<!-- subq-harness:end -->";

export function mergeAgentsMd(current, block) {
  const b = block.trim();
  if (!current) return b + "\n";
  // Already present (also covers a lone or reversed marker, which the replace below cannot fix).
  if (current.includes(b)) return current;
  const start = current.indexOf(BEGIN);
  const end = current.indexOf(END);
  if (start >= 0 && end > start) return current.slice(0, start) + b + current.slice(end + END.length);
  return current.replace(/\s*$/, "\n\n") + b + "\n";
}

export function run(opts) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repo = path.resolve(here, "..");
  const configDir = opts.configDir ?? path.join(repo, "config");
  const agentDir = path.resolve(opts.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent"));
  const harnessPackage = path.join(repo, "packages", "subq-harness");

  // Refuse templates that carry a literal secret.
  for (const f of fs.readdirSync(configDir, { recursive: true })) {
    const p = path.join(configDir, String(f));
    if (fs.statSync(p).isFile() && SECRET.test(fs.readFileSync(p, "utf8"))) throw new Error(`Template ${p} contains what looks like a secret; refusing to install.`);
  }

  const fragment = readJson(path.join(configDir, "settings.fragment.json"), {});
  delete fragment["//"];
  const remove = readJson(path.join(configDir, "settings.remove.json"), {});
  extrasPackages(fragment, opts.extras ?? []); // fail on unknown names before planning anything

  const plans = [];
  const plan = (rel, before, after) => {
    if (before !== after) plans.push({ rel, before, after });
  };
  const fileText = (rel) => {
    try {
      return fs.readFileSync(path.join(agentDir, rel), "utf8");
    } catch {
      return undefined;
    }
  };

  const settingsText = fileText("settings.json");
  const parseObject = (text, file) => {
    // A byte-order mark (some Windows editors and PowerShell 5.1's -Encoding UTF8 add one) is not part of the JSON.
    const json = text?.replace(/^\uFEFF/, "");
    if (!json?.trim()) return {}; // a missing or empty file holds nothing yet
    let value;
    try {
      value = JSON.parse(json);
    } catch (error) {
      throw new Error(`${file} is not valid JSON: ${error.message}`, { cause: error });
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${file} must contain a JSON object`);
    return value;
  };
  const currentSettings = parseObject(settingsText, "settings.json");
  const settings = mergeSettings(currentSettings, fragment, remove, { agentDir, harnessPackage, profile: opts.profile, extras: opts.extras ?? [] });
  plan("settings.json", settingsText, settingsText && stable(currentSettings) === stable(settings) ? settingsText : stable(settings));

  const modelsText = fileText("models.json");
  const currentModels = parseObject(modelsText, "models.json");
  const models = mergeModels(currentModels, readJson(path.join(configDir, "models.json"), {}));
  plan("models.json", modelsText, modelsText && stable(currentModels) === stable(models) ? modelsText : stable(models));

  const mcpText = fileText("mcp.json");
  const currentMcp = parseObject(mcpText, "mcp.json");
  const mcp = mergeMcp(currentMcp, readJson(path.join(configDir, "mcp.json"), {}));
  plan("mcp.json", mcpText, mcpText && stable(currentMcp) === stable(mcp) ? mcpText : stable(mcp));

  const agentsText = fileText("AGENTS.md");
  plan("AGENTS.md", agentsText, mergeAgentsMd(agentsText, fs.readFileSync(path.join(configDir, "AGENTS.md"), "utf8")));

  const extDir = path.join(configDir, "extensions");
  if (fs.existsSync(extDir)) {
    for (const f of fs.readdirSync(extDir)) {
      const rel = path.join("extensions", f);
      if (fileText(rel) === undefined) plan(rel, undefined, fs.readFileSync(path.join(extDir, f), "utf8"));
    }
  }

  if (opts.role) {
    const rel = path.join("state", "machine-role.json");
    const current = fileText(rel);
    const desired = stable({ role: opts.role });
    if (!current || readJson(path.join(agentDir, rel), {}).role !== opts.role) plan(rel, current, desired);
  }

  const report = plans.map((p) => `${p.before === undefined ? "create" : "update"} ${p.rel}`);
  // The opt-in skills are linked in, not written: one copy stays in the harness package.
  const skillLinks = skillsExtras(fragment, opts.extras ?? []);
  for (const l of skillLinks) if (skillLinkAction(agentDir, harnessPackage, l) !== "kept") report.push(`link ${path.join("skills", l.name)}`);
  if (opts.dryRun) return { agentDir, changes: report, written: false };
  if (plans.length === 0 && skillLinks.length === 0) return { agentDir, changes: report, written: false };

  const backupDir = path.join(agentDir, "backups", `harness-install-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  const written = [];
  for (const p of plans) {
    const target = path.join(agentDir, p.rel);
    if (p.before !== undefined) {
      fs.mkdirSync(path.dirname(path.join(backupDir, p.rel)), { recursive: true });
      fs.writeFileSync(path.join(backupDir, p.rel), p.before);
    }
    // Write through a temp file and rename, so a crash never truncates a config;
    // on any failure restore the files this run already changed.
    const tmp = `${target}.tmp-${process.pid}`;
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(tmp, p.after);
      fs.renameSync(tmp, target);
      written.push({ target, before: p.before });
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      for (const w of written.toReversed()) {
        try {
          if (w.before === undefined) fs.rmSync(w.target, { force: true });
          else fs.writeFileSync(w.target, w.before);
        } catch { /* best effort */ }
      }
      throw error;
    }
  }
  for (const l of skillLinks) linkSkill(agentDir, harnessPackage, l);
  return { agentDir, changes: report, written: true, backupDir: plans.some((p) => p.before !== undefined) ? backupDir : undefined };
}

const USAGE = `Usage: node install/merge-config.mjs [options]
  --profile cli|pots     which package profile to install (default cli)
  --role dev|cli|pots    the machine role
  --extras a,b           optional package groups (see config/settings.fragment.json)
  --agent-dir <dir>      target agent directory (default ~/.pi/agent)
  --config-dir <dir>     template directory (default <repo>/config)
  --dry-run              show what would change, write nothing
  --help, -h             this text
Merges config/ templates into the agent directory.`;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(USAGE);
      process.exit(0);
    }
    const result = run(opts);
    if (result.changes.length === 0) console.log(`No changes: ${result.agentDir} is up to date.`);
    else {
      console.log(`${result.written ? "Applied" : "Would apply"} ${result.changes.length} change(s) in ${result.agentDir}:`);
      for (const c of result.changes) console.log(`  ${c}`);
      if (result.backupDir) console.log(`Backups: ${result.backupDir}`);
    }
  } catch (error) {
    console.error(`merge-config: ${error.message}`);
    process.exit(1);
  }
}

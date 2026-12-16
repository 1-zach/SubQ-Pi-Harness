import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { loadHarnessSettings, parseBudget, readHarnessBlocks, readHarnessSettingsFile, readHarnessSettingsFileWithError, resolveConfig, writeSettingsObject } from "../src/config.ts";

const base = { flags: {}, env: {}, project: {}, global: {} };

test("an explicit --budget-usd equal to the old default is honored", () => {
  const r = resolveConfig({ ...base, flags: { budgetUsd: "5" }, global: { budgetUsd: 50 } });
  assert.equal(r.budgetCapUsd, 5);
  assert.equal(r.sources.budget, "flag");
});

test("precedence is flag > env > project > global > default", () => {
  assert.equal(resolveConfig({ ...base, env: { PI_BUDGET_USD: "7" }, project: { budgetUsd: 9 }, global: { budgetUsd: 50 } }).budgetCapUsd, 7);
  assert.equal(resolveConfig({ ...base, project: { budgetUsd: 9 }, global: { budgetUsd: 50 } }).budgetCapUsd, 9);
  assert.equal(resolveConfig({ ...base, global: { budgetUsd: 50 } }).budgetCapUsd, 50);
  const d = resolveConfig(base);
  assert.equal(d.budgetCapUsd, 5);
  assert.equal(d.sources.budget, "default");
});

test("an explicit lock flag beats settings in both directions", () => {
  assert.equal(resolveConfig({ ...base, flags: { orchestratorLock: true }, global: { orchestratorLock: false } }).orchestratorLock, true);
  assert.equal(resolveConfig({ ...base, flags: { orchestratorLock: false }, project: { orchestratorLock: true } }).orchestratorLock, false);
  assert.equal(resolveConfig({ ...base, project: { orchestratorLock: true } }).orchestratorLock, true);
  assert.equal(resolveConfig(base).orchestratorLock, false);
});

test("budget 0 / off means uncapped; turns 0 means unlimited", () => {
  assert.equal(parseBudget("off"), Infinity);
  assert.equal(parseBudget(0), Infinity);
  assert.equal(parseBudget("$12.5"), 12.5);
  assert.equal(parseBudget("abc"), undefined);
  assert.equal(resolveConfig({ ...base, global: { budgetUsd: 0 } }).budgetCapUsd, Infinity);
  assert.equal(resolveConfig({ ...base, flags: { maxSessionTurns: "0" }, global: { maxSessionTurns: 40 } }).maxTurns, Infinity);
  assert.equal(resolveConfig({ ...base, global: { maxSessionTurns: 40 } }).maxTurns, 40);
  assert.equal(resolveConfig(base).maxTurns, Infinity);
});

test("a trusted project's raw block wins for fields the typed settings do not model", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-raw-"));
  try {
    const global = path.join(dir, "global.json");
    const project = path.join(dir, "project.json");
    fs.writeFileSync(global, JSON.stringify({ subqHarness: { sandbox: "off", pruneToolResults: true } }));
    fs.writeFileSync(project, JSON.stringify({ subqHarness: { sandbox: "bwrap", pruneToolResults: false } }));
    assert.deepEqual(readHarnessBlocks(global, project), { sandbox: "bwrap", pruneToolResults: false });
    assert.deepEqual(readHarnessBlocks(global), { sandbox: "off", pruneToolResults: true }, "an untrusted project is not read");
    fs.writeFileSync(project, "{ broken");
    assert.deepEqual(readHarnessBlocks(global, project), { sandbox: "off", pruneToolResults: true }, "a broken project file falls back");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a present but broken settings file is reported, not silently ignored", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-cfg-"));
  try {
    const file = path.join(dir, "settings.json");
    assert.deepEqual(readHarnessSettingsFileWithError(path.join(dir, "missing.json")), { settings: {} }, "absent is not an error");
    fs.writeFileSync(file, JSON.stringify({ subqHarness: { budgetUsd: 12 } }));
    assert.deepEqual(readHarnessSettingsFileWithError(file), { settings: { budgetUsd: 12 } });
    fs.writeFileSync(file, "{ not json");
    const broken = readHarnessSettingsFileWithError(file);
    assert.deepEqual(broken.settings, {});
    assert.match(String(broken.error), /not valid JSON/);
    const loaded = loadHarnessSettings(dir, dir, true);
    assert.equal(loaded.problems.length, 1, "loadHarnessSettings surfaces it");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("readHarnessSettingsFile keeps only valid values and survives bad files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-cfg-"));
  try {
    const file = path.join(dir, "settings.json");
    fs.writeFileSync(file, JSON.stringify({ subqHarness: { budgetUsd: -1, maxSessionTurns: 30, orchestratorLock: "yes" } }));
    assert.deepEqual(readHarnessSettingsFile(file), { maxSessionTurns: 30 });
    fs.writeFileSync(file, "{ not json");
    assert.deepEqual(readHarnessSettingsFile(file), {});
    assert.deepEqual(readHarnessSettingsFile(path.join(dir, "missing.json")), {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("riskAllow comes from env or GLOBAL settings only; a project file cannot relax the gate", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { readHarnessSettingsFile } = await import("../src/config.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "riskallow-"));
  const file = path.join(dir, "settings.json");
  fs.writeFileSync(file, JSON.stringify({ subqHarness: { riskAllow: ["push to main/master", "force push"] } }));
  const parsed = readHarnessSettingsFile(file);
  assert.deepEqual(parsed.riskAllow, ["push to main/master"]);
  const base = { flags: {}, env: {} as NodeJS.ProcessEnv };
  assert.deepEqual(resolveConfig({ ...base, project: {}, global: {} }).riskAllow, []);
  const g = resolveConfig({ ...base, project: {}, global: parsed });
  assert.deepEqual(g.riskAllow, ["push to main/master"]);
  assert.equal(g.sources.riskAllow, "global");
  const p = resolveConfig({ ...base, project: { riskAllow: ["push to main/master"] }, global: {} });
  assert.deepEqual(p.riskAllow, []);
  assert.equal(p.sources.riskAllow, "default");
  const e = resolveConfig({ flags: {}, env: { SUBQ_RISK_ALLOW: "merges a pull request" } as NodeJS.ProcessEnv, project: {}, global: parsed });
  assert.deepEqual(e.riskAllow, ["merges a pull request"]);
  assert.equal(e.sources.riskAllow, "env");
});

test("confirmTimeoutMs: default 10 min, env > project > global, and 0 is never infinite", () => {
  const d = resolveConfig(base);
  assert.equal(d.confirmTimeoutMs, 10 * 60_000);
  assert.equal(d.sources.confirmTimeout, "default");

  assert.equal(resolveConfig({ ...base, env: { SUBQ_CONFIRM_TIMEOUT_MS: "5000" }, project: { confirmTimeoutMs: 7000 }, global: { confirmTimeoutMs: 9000 } }).confirmTimeoutMs, 5000);
  assert.equal(resolveConfig({ ...base, project: { confirmTimeoutMs: 7000 }, global: { confirmTimeoutMs: 9000 } }).confirmTimeoutMs, 7000);
  assert.equal(resolveConfig({ ...base, global: { confirmTimeoutMs: 9000 } }).confirmTimeoutMs, 9000);

  // 0 would mean "no timeout" in createConfirmQueue: it must fall back, never disable the bound.
  assert.equal(resolveConfig({ ...base, env: { SUBQ_CONFIRM_TIMEOUT_MS: "0" } }).confirmTimeoutMs, 10 * 60_000);
  assert.equal(resolveConfig({ ...base, global: { confirmTimeoutMs: 0 } }).confirmTimeoutMs, 10 * 60_000);
  assert.equal(resolveConfig({ ...base, env: { SUBQ_CONFIRM_TIMEOUT_MS: "-5" } }).confirmTimeoutMs, 10 * 60_000);
  assert.equal(resolveConfig({ ...base, env: { SUBQ_CONFIRM_TIMEOUT_MS: "abc" } }).confirmTimeoutMs, 10 * 60_000);
});

test("readHarnessSettingsFile keeps a valid confirmTimeoutMs and drops an invalid one", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-cfg-"));
  try {
    const file = path.join(dir, "settings.json");
    fs.writeFileSync(file, JSON.stringify({ subqHarness: { confirmTimeoutMs: 45000 } }));
    assert.deepEqual(readHarnessSettingsFile(file), { confirmTimeoutMs: 45000 });
    fs.writeFileSync(file, JSON.stringify({ subqHarness: { confirmTimeoutMs: 0 } }));
    assert.deepEqual(readHarnessSettingsFile(file), {});
    fs.writeFileSync(file, JSON.stringify({ subqHarness: { confirmTimeoutMs: "soon" } }));
    assert.deepEqual(readHarnessSettingsFile(file), {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an explicitly empty SUBQ_RISK_ALLOW clears the global allow-list", () => {
  const r = resolveConfig({ ...base, env: { SUBQ_RISK_ALLOW: "" }, global: { riskAllow: ["push to main/master"] } });
  assert.deepEqual(r.riskAllow, [], "an empty env var means no relaxations");
  assert.equal(r.sources.riskAllow, "env");
  assert.deepEqual(resolveConfig({ ...base, global: { riskAllow: ["push to main/master"] } }).riskAllow, ["push to main/master"]);
});

test("writeSettingsObject never truncates the file it replaces", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-"));
  const file = path.join(dir, "s.json");
  fs.writeFileSync(file, '{"a":1}\n');
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.throws(() => writeSettingsObject(file, circular));
  assert.equal(fs.readFileSync(file, "utf8"), '{"a":1}\n', "the original survives a failed write");
  writeSettingsObject(file, { b: 2 });
  assert.equal(fs.readFileSync(file, "utf8"), '{\n  "b": 2\n}\n');
  assert.deepEqual(fs.readdirSync(dir), ["s.json"], "no temp file is left behind");
});

// The small parsers the config depends on, which no test named directly.
test("parseTurns, parseBool and parseBudget accept only what they mean", async () => {
  const { parseBool, parseBudget, parseTurns } = await import("../src/config.ts");
  assert.equal(parseTurns("5"), 5);
  assert.equal(parseTurns(2.9), 2, "a turn count is whole");
  assert.equal(parseTurns(0), Number.POSITIVE_INFINITY, "0 means unlimited");
  for (const bad of ["x", -1, Number.NaN, undefined]) assert.equal(parseTurns(bad), undefined, String(bad));
  assert.equal(parseBool("yes"), true);
  assert.equal(parseBool("OFF"), false);
  assert.equal(parseBool("maybe"), undefined);
  assert.equal(parseBudget("$25"), 25);
  assert.equal(parseBudget("off"), Number.POSITIVE_INFINITY);
  assert.equal(parseBudget(-2), undefined);
});

test("isValidLocalDate and validateModeSpec refuse what the doc says they refuse", async () => {
  const { isValidLocalDate, validateModeSpec } = await import("../src/router/mode.ts");
  assert.equal(isValidLocalDate("2026-12-13"), true);
  assert.equal(isValidLocalDate("2028-02-29"), true, "a leap day is real");
  for (const bad of ["2026-13-01", "2026-02-31", "2027-02-29", "2026-1-3", "x"]) assert.equal(isValidLocalDate(bad), false, bad);
  assert.deepEqual(validateModeSpec({ name: "pin", pin: "subq/subq-savant-1.4" }), { name: "pin", pin: "subq/subq-savant-1.4" });
  assert.equal(validateModeSpec({ name: "pin" }), undefined, "a pin without a model is not a mode");
});

test("the package manager comes from the lockfile", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-"));
  const { packageManager } = await import("../src/verify-core.ts");
  assert.equal(packageManager(dir), "npm", "nothing means npm");
  // package.json's own packageManager field wins over a stray lockfile.
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ packageManager: "yarn@4.1.0" }));
  fs.writeFileSync(path.join(dir, "pnpm-lock.yaml"), "");
  assert.equal(packageManager(dir), "yarn", "the declaration wins");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ packageManager: "unknown@1" }));
  assert.equal(packageManager(dir), "pnpm", "an unknown declaration is ignored");
  fs.rmSync(path.join(dir, "package.json"));
  fs.rmSync(path.join(dir, "pnpm-lock.yaml"));
  const cases: Array<[string, string]> = [["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["bun.lockb", "bun"]];
  for (const [file, want] of cases) {
    fs.writeFileSync(path.join(dir, file), "");
    assert.equal(packageManager(dir), want, file);
    fs.rmSync(path.join(dir, file));
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test("readSettingsObject tolerates a missing, corrupt or non-object file", async () => {
  const { readSettingsObject } = await import("../src/config.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "settings-"));
  try {
    const file = path.join(dir, "settings.json");
    assert.deepEqual(readSettingsObject(file), {}, "missing");
    for (const text of ["{not json", "[]", "null", '"x"']) {
      fs.writeFileSync(file, text);
      assert.deepEqual(readSettingsObject(file), {}, text);
    }
    fs.writeFileSync(file, '{"subqHarness":{"budgetUsd":3}}');
    assert.deepEqual(readSettingsObject(file), { subqHarness: { budgetUsd: 3 } });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a project's settings are read only when the project is trusted", async () => {
  const { loadHarnessSettings } = await import("../src/config.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trust-"));
  try {
    const agentDir = path.join(dir, "agent");
    const cwd = path.join(dir, "project");
    fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, "settings.json"), '{"subqHarness":{"budgetUsd":5}}');
    fs.writeFileSync(path.join(cwd, ".pi", "settings.json"), '{"subqHarness":{"budgetUsd":50,"riskAllow":["sudo"]}}');
    const untrusted = loadHarnessSettings(agentDir, cwd, false);
    assert.deepEqual(untrusted, { global: { budgetUsd: 5 }, project: {}, problems: [] }, "an untrusted project cannot relax the gate");
    const trusted = loadHarnessSettings(agentDir, cwd, true);
    assert.equal(trusted.project.budgetUsd, 50);
    // An unknown label is dropped (only the known, never-forbidden ones survive).
    assert.deepEqual(trusted.project.riskAllow, [], "['sudo'] is not an allow-able rule label");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

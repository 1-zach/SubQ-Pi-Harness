// install/setup.mjs: the guided setup. Every run here uses a temp agent dir,
// scripted answers and a fake fetch, so nothing reaches a real provider and no
// key is real. The keys below are made-up strings that no secret scanner matches.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkKey, isInside, keyProblem, keySource, KEY_PROVIDERS, parseArgs, parseBudget, setup, SetupCancelled, verifyRequest } from "../setup.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SETUP = path.resolve(here, "..", "setup.mjs");
const SUBQ_KEY = "test-subq-key-0001";
const INFRA_KEY = "test-infra-key-0002";

function tempAgentDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "setup-agent-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Answers in order; asks past the end cancel, like a closed terminal. */
function scriptedIo(answers) {
  const queue = [...answers];
  const out = [];
  const prompts = [];
  const next = (q, secret) => {
    prompts.push({ q, secret });
    out.push(q);
    if (!queue.length) return Promise.reject(new SetupCancelled());
    return Promise.resolve(String(queue.shift()).trim());
  };
  return {
    io: { say: (s) => out.push(s), ask: (q) => next(q, false), askSecret: (q) => next(q, true), close() {} },
    output: () => out.join("\n"),
    prompts,
    left: () => queue.length,
  };
}

const noPi = { hasPi: () => false, run: () => ({ status: 0 }) };
const fetchStatus = (status) => async () => ({ status });

// profile, dev?, extras, budget, subq key, anthropic choice, deepinfra key, deepseek key, go ahead
const FIRST_RUN = ["", "n", "", "25", SUBQ_KEY, "3", INFRA_KEY, "", "y"];

test("a first run asks for everything, saves the keys privately and never prints them", async (t) => {
  const agentDir = tempAgentDir(t);
  const s = scriptedIo(FIRST_RUN);
  const r = await setup({ agentDir, verify: true }, { io: s.io, env: {}, fetchImpl: fetchStatus(200), ...noPi });
  assert.equal(r.written, true);
  assert.equal(s.left(), 0, "every answer was used");

  const auth = JSON.parse(fs.readFileSync(path.join(agentDir, "auth.json"), "utf8"));
  assert.deepEqual(auth, { subq: { type: "api_key", key: SUBQ_KEY }, deepinfra: { type: "api_key", key: INFRA_KEY } });
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(agentDir, "auth.json")).mode & 0o777, 0o600);

  const settings = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"));
  assert.equal(settings.subqHarness.budgetUsd, 25);
  assert.equal(settings.defaultProvider, "subq-router", "the templates were merged");
  assert.ok(fs.existsSync(path.join(agentDir, "models.json")));
  assert.equal(JSON.parse(fs.readFileSync(path.join(agentDir, "state", "machine-role.json"), "utf8")).role, "cli");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(agentDir, "state", "setup.json"), "utf8")), { profile: "cli", extras: [] });

  const out = s.output();
  assert.ok(!out.includes(SUBQ_KEY) && !out.includes(INFRA_KEY), "no key in the output");
  assert.deepEqual(s.prompts.filter((p) => p.secret).map((p) => p.q.split(" ")[0]), ["SubQ", "DeepInfra", "DeepSeek"], "keys are read as secrets");
});

test("a re-run keeps saved keys and answers, and with the same answers changes nothing", async (t) => {
  const agentDir = tempAgentDir(t);
  await setup({ agentDir, verify: false }, { io: scriptedIo(FIRST_RUN).io, env: {}, ...noPi });
  const before = Object.fromEntries(["auth.json", "settings.json", "models.json", "state/setup.json"].map((f) => [f, fs.readFileSync(path.join(agentDir, f), "utf8")]));

  // Enter for every question: keep profile, role, extras, budget; don't replace the SubQ or DeepInfra key;
  // Anthropic and DeepSeek are still unset, so they are asked again (skip both).
  const s = scriptedIo(["", "", "", "", "", "3", "", ""]);
  const r = await setup({ agentDir, verify: false }, { io: s.io, env: {}, ...noPi });
  assert.equal(s.left(), 0);
  assert.deepEqual(r.changes, []);
  assert.match(s.output(), /Spend cap .*\[25\]/, "the earlier budget is the default");
  assert.match(s.output(), /SubQ key is already saved/);
  for (const [f, text] of Object.entries(before)) assert.equal(fs.readFileSync(path.join(agentDir, f), "utf8"), text, `${f} unchanged`);
});

test("replacing a key keeps the other entries in auth.json and backs the old file up privately", async (t) => {
  const agentDir = tempAgentDir(t);
  fs.writeFileSync(path.join(agentDir, "auth.json"), JSON.stringify({ subq: { type: "api_key", key: "test-old-subq-key" }, anthropic: { type: "oauth", refresh: "r", access: "a", expires: 1 } }));
  // keep profile/role/extras/budget, replace SubQ: yes + new key, keep the Claude sign-in, skip DeepInfra and DeepSeek
  const s = scriptedIo(["", "", "", "", "y", SUBQ_KEY, "", "", "", "y"]);
  await setup({ agentDir, verify: false }, { io: s.io, env: {}, ...noPi });
  const auth = JSON.parse(fs.readFileSync(path.join(agentDir, "auth.json"), "utf8"));
  assert.equal(auth.subq.key, SUBQ_KEY);
  assert.equal(auth.anthropic.type, "oauth", "the Claude sign-in is untouched");
  assert.match(s.output(), /A Claude sign-in is already saved/);
  const backups = fs.readdirSync(path.join(agentDir, "backups")).filter((d) => d.startsWith("harness-setup-"));
  assert.equal(backups.length, 1);
  const old = path.join(agentDir, "backups", backups[0], "auth.json");
  assert.equal(JSON.parse(fs.readFileSync(old, "utf8")).subq.key, "test-old-subq-key");
  if (process.platform !== "win32") assert.equal(fs.statSync(old).mode & 0o777, 0o600);
});

test("a refused key is asked again; an unconfirmed one is kept with a note", async (t) => {
  const agentDir = tempAgentDir(t);
  const statuses = [401, 500];
  const fetchImpl = async () => ({ status: statuses.shift() });
  const s = scriptedIo(["", "", "", "", "test-wrong-key-999", SUBQ_KEY, "3", "", "", "y"]);
  await setup({ agentDir, verify: true }, { io: s.io, env: {}, fetchImpl, ...noPi });
  assert.match(s.output(), /SubQ refused that key \(HTTP 401\)/);
  assert.match(s.output(), /Couldn't confirm the key with SubQ \(HTTP 500\)/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(agentDir, "auth.json"), "utf8")).subq.key, SUBQ_KEY);
});

test("a value Pi would run as a command is never saved", async (t) => {
  const agentDir = tempAgentDir(t);
  const s = scriptedIo(["", "", "", "", "!cat-the-secrets-file", SUBQ_KEY, "3", "", "", "y"]);
  await setup({ agentDir, verify: false }, { io: s.io, env: {}, ...noPi });
  assert.match(s.output(), /starts with ! or \$/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(agentDir, "auth.json"), "utf8")).subq.key, SUBQ_KEY);
});

test("keys already in the environment are not asked for and not copied to auth.json", async (t) => {
  const agentDir = tempAgentDir(t);
  const env = { SUBQ_API_KEY: SUBQ_KEY, ANTHROPIC_API_KEY: "test-anthropic-key", DEEPINFRA_API_KEY: INFRA_KEY };
  const s = scriptedIo(["", "", "", "", "", "y"]); // profile, dev, extras, budget, DeepSeek skip, go
  await setup({ agentDir, verify: false }, { io: s.io, env, ...noPi });
  assert.equal(s.left(), 0);
  assert.match(s.output(), /Using SUBQ_API_KEY from your environment/);
  assert.equal(fs.existsSync(path.join(agentDir, "auth.json")), false);
});

test("choosing the Claude sign-in runs pi login after the config is written", async (t) => {
  const agentDir = tempAgentDir(t);
  const calls = [];
  const runCmd = (cmd, args, o) => {
    calls.push([cmd, ...args, o?.interactive ? "(interactive)" : ""].join(" ").trim());
    return { status: 0 };
  };
  const s = scriptedIo(["", "", "", "", SUBQ_KEY, "1", "", "", "y"]);
  await setup({ agentDir, verify: false }, { io: s.io, env: {}, hasPi: () => true, run: runCmd });
  assert.deepEqual(calls, ["pi --list-models", "pi login anthropic (interactive)"]);
  assert.doesNotMatch(s.output(), /Sign in to Claude: pi login anthropic/, "a finished sign-in is not left on the to-do list");
});

test("the dev role turns on the git hooks", async (t) => {
  const agentDir = tempAgentDir(t);
  const calls = [];
  const s = scriptedIo(["", "y", "", "", SUBQ_KEY, "3", "", "", "y"]);
  await setup({ agentDir, verify: false }, { io: s.io, env: {}, hasPi: () => false, run: (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    return { status: 0 };
  } });
  assert.ok(calls.some((c) => /^git -C .* config core\.hooksPath \.githooks$/.test(c)));
  assert.equal(JSON.parse(fs.readFileSync(path.join(agentDir, "state", "machine-role.json"), "utf8")).role, "dev");
});

test("answering no at the end, or closing the input, writes nothing", async (t) => {
  for (const answers of [["", "", "", "", SUBQ_KEY, "3", "", "", "n"], ["", "", ""]]) {
    const agentDir = tempAgentDir(t);
    await assert.rejects(setup({ agentDir, verify: false }, { io: scriptedIo(answers).io, env: {}, ...noPi }), SetupCancelled);
    assert.deepEqual(fs.readdirSync(agentDir), []);
  }
});

test("--dry-run and --non-interactive", async (t) => {
  const agentDir = tempAgentDir(t);
  const dry = await setup({ agentDir, nonInteractive: true, dryRun: true, verify: false }, { io: scriptedIo([]).io, env: { SUBQ_API_KEY: SUBQ_KEY }, ...noPi });
  assert.equal(dry.written, false);
  assert.ok(dry.changes.some((c) => c.includes("settings.json")));
  assert.deepEqual(fs.readdirSync(agentDir), []);

  await assert.rejects(setup({ agentDir, nonInteractive: true, verify: false }, { io: scriptedIo([]).io, env: {}, ...noPi }), /SubQ API key is required/);
  assert.deepEqual(fs.readdirSync(agentDir), [], "a missing key fails before anything is written");

  const r = await setup({ agentDir, nonInteractive: true, verify: false, profile: "cli", extras: ["context-mode"], budgetUsd: 0 }, { io: scriptedIo([]).io, env: { SUBQ_API_KEY: SUBQ_KEY }, ...noPi });
  assert.equal(r.written, true);
  const settings = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"));
  assert.equal(settings.subqHarness.budgetUsd, 0);
  assert.ok(settings.packages.includes("npm:context-mode@2.2.14"));
  assert.equal(fs.existsSync(path.join(agentDir, "auth.json")), false, "non-interactive saves no keys");
});

test("refuses an agent dir inside the repository, a broken auth.json and an unknown extras group", async (t) => {
  const repo = path.resolve(here, "..", "..");
  await assert.rejects(setup({ agentDir: path.join(repo, "agent-tmp"), nonInteractive: true }, { io: scriptedIo([]).io, env: { SUBQ_API_KEY: SUBQ_KEY }, ...noPi }), /inside this repository/);
  assert.equal(fs.existsSync(path.join(repo, "agent-tmp")), false);

  const agentDir = tempAgentDir(t);
  fs.writeFileSync(path.join(agentDir, "auth.json"), "{not json");
  await assert.rejects(setup({ agentDir, nonInteractive: true }, { io: scriptedIo([]).io, env: { SUBQ_API_KEY: SUBQ_KEY }, ...noPi }), /auth\.json is not a valid JSON object/);
  assert.equal(fs.readFileSync(path.join(agentDir, "auth.json"), "utf8"), "{not json");

  const fresh = tempAgentDir(t);
  await assert.rejects(setup({ agentDir: fresh, nonInteractive: true, extras: ["nope"] }, { io: scriptedIo([]).io, env: { SUBQ_API_KEY: SUBQ_KEY }, ...noPi }), /Unknown --extras group/);
});

test("parseArgs, parseBudget, keyProblem, isInside, keySource", () => {
  assert.throws(() => parseArgs(["--nope"]), /Unknown option/);
  assert.throws(() => parseArgs(["--profile"]), /needs a value/);
  assert.throws(() => parseArgs(["--profile", "x"]), /cli or pots/);
  assert.throws(() => parseArgs(["--role", "boss"]), /dev, cli or pots/);
  assert.throws(() => parseArgs(["--budget-usd", "-5"]), /0 or more/);
  assert.deepEqual(parseArgs(["-y", "--no-verify", "--extras", "a, b", "--budget-usd", "$12.5"]), { dryRun: false, nonInteractive: true, verify: false, extras: ["a", "b"], budgetUsd: 12.5 });
  assert.equal(parseBudget("off"), 0);
  assert.equal(parseBudget("abc"), null);
  assert.equal(keyProblem(""), "nothing was entered");
  assert.match(keyProblem("has space x"), /space/);
  assert.match(keyProblem("$SUBQ_API_KEY"), /starts with/);
  assert.match(keyProblem("short"), /too short/);
  assert.equal(keyProblem(SUBQ_KEY), null);
  assert.ok(isInside("/a/b/c", "/a/b") && isInside("/a/b", "/a/b") && !isInside("/a/bc", "/a/b") && !isInside("/x", "/a/b"));
  const anthropic = KEY_PROVIDERS.find((p) => p.id === "anthropic");
  assert.equal(keySource(anthropic, { env: { ANTHROPIC_OAUTH_TOKEN: "t" }, auth: {} }), "env");
  assert.equal(keySource(anthropic, { env: {}, auth: { anthropic: { type: "oauth" } } }), "auth.json");
  assert.equal(keySource(anthropic, { env: { ANTHROPIC_API_KEY: "  " }, auth: {} }), null);
});

test("checkKey asks the provider's own models endpoint and reads only the status", async () => {
  const models = { providers: { subq: { baseUrl: "https://api.example.test/v1/" } } };
  assert.deepEqual(verifyRequest("subq", "k", models), { url: "https://api.example.test/v1/models", headers: { Authorization: "Bearer k" } });
  assert.equal(verifyRequest("anthropic", "k", models).headers["x-api-key"], "k");
  assert.equal(verifyRequest("nobody", "k", models), null);
  assert.equal((await checkKey("subq", "k", { modelsTemplate: models, fetchImpl: fetchStatus(204) })).result, "ok");
  assert.equal((await checkKey("subq", "k", { modelsTemplate: models, fetchImpl: fetchStatus(403) })).result, "rejected");
  assert.equal((await checkKey("subq", "k", { modelsTemplate: models, fetchImpl: fetchStatus(404) })).result, "unknown");
  const offline = await checkKey("subq", "k", { modelsTemplate: models, fetchImpl: async () => { throw new TypeError("fetch failed"); } });
  assert.deepEqual(offline, { result: "unknown", detail: "no answer" });
  assert.equal((await checkKey("nobody", "k", { modelsTemplate: models })).result, "unknown");
});

// The real entry point with answers piped in: the shape a user sees, minus the terminal.
test("the CLI reads piped answers, keeps the key out of its output, and rejects unknown flags", { skip: process.platform === "win32" ? "uses a POSIX stub for pi" : false }, (t) => {
  const agentDir = tempAgentDir(t);
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "setup-bin-"));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  fs.writeFileSync(path.join(bin, "pi"), "#!/bin/sh\nexit 1\n");
  fs.chmodSync(path.join(bin, "pi"), 0o755);
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  for (const k of KEY_PROVIDERS) delete env[k.env];
  delete env.ANTHROPIC_OAUTH_TOKEN;
  delete env.PI_CODING_AGENT_DIR;

  const r = spawnSync(process.execPath, [SETUP, "--agent-dir", agentDir, "--no-verify"], { input: FIRST_RUN.join("\n") + "\n", env, encoding: "utf8", windowsHide: true });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(!(r.stdout + r.stderr).includes(SUBQ_KEY), "no key in the output");
  assert.match(r.stdout, /Setup is done/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(agentDir, "auth.json"), "utf8")).subq.key, SUBQ_KEY);

  const cancelled = spawnSync(process.execPath, [SETUP, "--agent-dir", tempAgentDir(t)], { input: "\n", env, encoding: "utf8", windowsHide: true });
  assert.equal(cancelled.status, 130, cancelled.stdout + cancelled.stderr);
  assert.match(cancelled.stderr, /nothing was changed/);

  const bad = spawnSync(process.execPath, [SETUP, "--nope"], { encoding: "utf8", windowsHide: true });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /Unknown option/);
});

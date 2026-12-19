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
import { checkKey, isInside, keyProblem, keySource, KEY_PROVIDERS, nodeProblem, parseArgs, parseBudget, piInstallCommand, potsKitCommand, profilePutsOnPath, REPO, setup as runSetup, SetupCancelled, verifyRequest, wrapText } from "../setup.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SETUP = path.resolve(here, "..", "setup.mjs");
// How setup writes a path in a command the person copies: in quotes when it has a space in it.
const quoted = (p) => (/\s/.test(p) ? `"${p}"` : p);
/** The command that runs setup again, as the to-do list shows it: the script by its full path, since a new terminal opens in the home folder. */
const rerunCommand = (agentDir) => `node ${quoted(SETUP)}${agentDir ? ` --agent-dir ${quoted(agentDir)}` : ""}`;
const SUBQ_KEY = "test-subq-key-0001";
const INFRA_KEY = "test-infra-key-0002";

// Setup keeps Pots away from the root account, so a test that ran as root (a CI container, a fresh VM) would
// skip the Pots question and shift every scripted answer. Every run here is a standard user unless a test says otherwise.
// Whether a new terminal finds pi depends on the shell profiles of whoever runs the tests, so it is settled here too.
const setup = (opts, deps = {}) => runSetup(opts, { isRoot: false, onShellPath: () => true, ...deps });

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

// Pi is "installed" and every command "works": no installer runs and no Pi question is asked.
const noPi = { hasPi: () => true, run: () => ({ status: 0 }) };
const fetchStatus = (status) => async () => ({ status });
// Long messages are wrapped at spaces, so a phrase can span two lines; compare it with the line breaks folded.
const flat = (text) => text.replace(/\s*\n\s*/g, " ");
const linesOf = (text) => text.split("\n");

// Pots on?, dev?, extras, budget, subq key, anthropic choice, deepinfra key, deepseek key, go ahead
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
  const s = scriptedIo(["", "", "", "", "", "y"]); // Pots, dev, extras, budget, DeepSeek skip, go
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
  await setup({ agentDir, verify: false }, { io: s.io, env: {}, hasPi: () => true, run: (cmd, args) => {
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
  assert.equal(parseArgs(["--pots"]).profile, "pots");
  assert.equal(parseArgs(["--no-pots"]).profile, "cli");
  assert.equal(parseArgs(["--pots", "--profile", "pots"]).profile, "pots");
  assert.throws(() => parseArgs(["--pots", "--no-pots"]), /can't both/);
  assert.throws(() => parseArgs(["--pots", "--profile", "cli"]), /conflicts/);
  assert.throws(() => parseArgs(["--pots", "--role", "dev"]), /never run on a development machine/);
  assert.equal(parseArgs(["--install-pi"]).installPi, true);
  assert.equal(parseArgs(["--no-install-pi"]).installPi, false);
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

/** A command runner that records calls; `status(cmd, args)` decides each exit status (default 0), `more(cmd, args)` adds to the result (stderr, error). */
function recorder(status = () => 0, more = () => ({})) {
  const calls = [];
  const run = (cmd, args, o = {}) => {
    calls.push({ line: [cmd, ...args].join(" "), interactive: Boolean(o.interactive), env: o.env, shell: o.shell, capture: o.capture });
    return { status: status(cmd, args), ...more(cmd, args) };
  };
  return { calls, run, lines: () => calls.map((c) => c.line) };
}

test("a missing Pi is installed with Pi's own installer after the config and keys are saved", async (t) => {
  const agentDir = tempAgentDir(t);
  const launcher = path.join(agentDir, "bin", "pi");
  let installed = false;
  let keysSavedFirst = false;
  const r = recorder((cmd) => {
    if (cmd === "sh") {
      keysSavedFirst = fs.existsSync(path.join(agentDir, "auth.json")) && fs.existsSync(path.join(agentDir, "settings.json"));
      installed = true;
    }
    return 0;
  });
  let closed = false;
  const s = scriptedIo(["", ...FIRST_RUN]); // Enter: yes, install Pi
  s.io.close = () => (closed = true);
  await setup({ agentDir, verify: false }, { io: s.io, env: {}, platform: "linux", run: r.run, findPi: () => (installed ? launcher : null) });
  const install = r.calls.find((c) => c.line.startsWith("sh "));
  assert.match(install.line, /^sh -c .*curl -fsSL https:\/\/pi\.dev\/install\.sh -o "\$tmp"/);
  assert.doesNotMatch(install.line, /install\.sh \| sh/, "the download is never piped into sh: a failed download would look like a finished install");
  assert.ok(install.interactive, "the installer gets the terminal");
  assert.ok(keysSavedFirst, "config and keys are written before the installer runs");
  assert.ok(closed, "setup stops reading the terminal before handing it over");
  assert.ok(r.lines().includes(`${launcher} --list-models`), "the new Pi is found even though PATH is unchanged");
  assert.match(s.output(), /Setup will:[\s\S]*install Pi with Pi's official installer/);
  assert.match(s.output(), /Open a new terminal so the pi command is on your PATH/);
  assert.ok(linesOf(s.output()).includes(`    ${quoted(launcher)}`), "until then this terminal can run the launcher by its full path, which sits on a line of its own");
  assert.match(s.output(), /To start Pi, open a new terminal in your project folder and run:\s+pi\n/);
  assert.doesNotMatch(s.output(), /&& pi/, "Windows PowerShell 5.1 has no &&");
  const shown = linesOf(s.output());
  const at = shown.indexOf("Pi loads the harness from this folder, so keep it where it is:");
  assert.ok(at > -1 && shown[at + 1] === `    ${REPO}`, "moving the clone silently drops the router, so say where Pi finds it, with the path on a line of its own");
  assert.match(s.output(), /Setup is done\./, "a finished install is not reported as a problem");
  assert.ok(!s.prompts.some((p) => p.q.length > 60 && /Install Pi/.test(p.q)), "the Pi question is short enough not to wrap mid-sentence");
});

test("saying no to installing Pi saves the config and leaves Pi on the to-do list", async (t) => {
  const agentDir = tempAgentDir(t);
  const r = recorder();
  const s = scriptedIo(["n", ...FIRST_RUN]);
  await setup({ agentDir, verify: false }, { io: s.io, env: {}, platform: "linux", run: r.run, findPi: () => null });
  assert.ok(!r.lines().some((l) => l.startsWith("sh ") || l.includes("--list-models")));
  assert.ok(flat(s.output()).includes(`Install Pi: run setup again and say yes when it offers to, or follow https://pi.dev and then run setup again: ${rerunCommand(agentDir)}`));
  assert.ok(linesOf(s.output()).includes(`    ${rerunCommand(agentDir)}`), "the command to run sits on a line of its own, where wrapping cannot split it");
  assert.doesNotMatch(s.output(), /node install\/setup\.mjs/, "a new terminal opens in the home folder, where a relative path finds nothing: the script is named in full");
  // --non-interactive installs Pi only when asked to, and never "offers"
  const quiet = tempAgentDir(t);
  const q = recorder();
  const qs = scriptedIo([]);
  await setup({ agentDir: quiet, nonInteractive: true, verify: false }, { io: qs.io, env: { SUBQ_API_KEY: SUBQ_KEY }, platform: "linux", run: q.run, findPi: () => null });
  assert.ok(!q.lines().some((l) => l.startsWith("sh ")));
  assert.ok(flat(qs.output()).includes(`Install Pi: follow https://pi.dev, or let setup do it: ${rerunCommand(quiet)} --install-pi`));
  assert.ok(linesOf(qs.output()).includes(`    ${rerunCommand(quiet)} --install-pi`), "the command to run sits on a line of its own");
  assert.doesNotMatch(qs.output(), /say yes/, "a run that asks nothing does not tell you to say yes");
  const asked = tempAgentDir(t);
  const a = recorder();
  await setup({ agentDir: asked, nonInteractive: true, installPi: true, verify: false }, { io: scriptedIo([]).io, env: { SUBQ_API_KEY: SUBQ_KEY }, platform: "linux", run: a.run, findPi: () => null });
  assert.ok(a.lines().some((l) => l.startsWith("sh -c ") && l.includes("https://pi.dev/install.sh")));
});

test("piInstallCommand and potsKitCommand pick the right installer", () => {
  const has = (...cmds) => (c) => cmds.includes(c);
  const win = piInstallCommand("win32", has());
  assert.deepEqual([win.cmd, win.args.at(-1), win.shell], ["powershell", "irm https://pi.dev/install.ps1 | iex", false], "the pipe is PowerShell's, not cmd.exe's");
  const curl = piInstallCommand("darwin", has("curl", "npm"));
  assert.deepEqual([curl.cmd, curl.args[0]], ["sh", "-c"]);
  assert.match(curl.args[1], /curl -fsSL https:\/\/pi\.dev\/install\.sh -o "\$tmp" \|\| exit \$\?; \[ -s "\$tmp" \] \|\| \{ .*; exit 1; \}; sh "\$tmp"$/, "download first, refuse an empty file, then run: a failed download must fail the install");
  assert.match(curl.args[1], /trap 'rm -f "\$tmp"' EXIT; trap 'exit 1' HUP INT TERM;/, "the temporary file goes away even when the script is killed");
  assert.doesNotMatch(curl.args[1], /\| sh/);
  assert.deepEqual(piInstallCommand("linux", has("npm")).args, ["install", "-g", "--ignore-scripts", "@earendil-works/pi-coding-agent@1"]);
  assert.equal(piInstallCommand("linux", has()), null);
  assert.match(piInstallCommand("linux", has("npm")).failHint, /EACCES[\s\S]*npm config set prefix/, "a permission failure says how to fix npm");
  for (const m of [win, curl]) assert.match(m.failHint, /https:\/\/pi\.dev/, "a failed download says what to check");
  assert.equal(potsKitCommand("linux", "/r").args.at(-1), "--yes-this-is-a-pots-machine");
  assert.equal(potsKitCommand("win32", "C:\\r").args.at(-1), "-YesThisIsAPotsMachine");
});

test("turning Pots on makes this a Pots machine and runs the Pots kit installer", async (t) => {
  const agentDir = tempAgentDir(t);
  const r = recorder((cmd) => (cmd === "pots" ? 1 : 0)); // Pots isn't installed yet
  const s = scriptedIo(["y", "", "", SUBQ_KEY, "3", "", "", "y"]); // Pots on (no dev question), extras, budget, keys, go
  await setup({ agentDir, verify: false }, { io: s.io, env: {}, hasPi: () => true, run: r.run, platform: "linux", nodeVersion: "24.1.0" });
  assert.equal(s.left(), 0);
  assert.ok(!s.prompts.some((p) => /harness code/.test(p.q)), "a Pots machine is never asked about the dev role");
  assert.equal(JSON.parse(fs.readFileSync(path.join(agentDir, "state", "machine-role.json"), "utf8")).role, "pots");
  assert.equal(JSON.parse(fs.readFileSync(path.join(agentDir, "state", "setup.json"), "utf8")).profile, "pots");
  const kit = r.calls.find((c) => c.line.startsWith("bash "));
  assert.match(kit.line, /pots[\\/]install-pots\.sh --yes-this-is-a-pots-machine$/);
  assert.ok(kit.interactive);
  assert.equal(kit.env.PI_CODING_AGENT_DIR, agentDir, "the kit reads the machine role setup just wrote");
  assert.match(flat(s.output()), /full control of this computer/);
  assert.match(s.output(), /Finish Pots with the steps/);
  assert.doesNotMatch(s.output(), /development machine/, "a machine that is not marked dev is not told that it is");

  // Once Pots is installed, a re-run doesn't install it again.
  const again = recorder();
  await setup({ agentDir, verify: false }, { io: scriptedIo(["", "", "", "", "3", "", ""]).io, env: {}, hasPi: () => true, run: again.run, platform: "linux", nodeVersion: "24.1.0" });
  assert.ok(!again.lines().some((l) => l.startsWith("bash ")));
});

test("Pots on an old Node is configured but not installed", async (t) => {
  const agentDir = tempAgentDir(t);
  const r = recorder((cmd) => (cmd === "pots" ? 1 : 0));
  const s = scriptedIo(["y", "", "", SUBQ_KEY, "3", "", "", "y"]);
  const result = await setup({ agentDir, verify: false }, { io: s.io, env: {}, hasPi: () => true, run: r.run, platform: "linux", nodeVersion: "22.19.0" });
  assert.ok(!r.lines().some((l) => l.startsWith("bash ")));
  assert.match(s.output(), /Pots needs Node\.js 24 or newer; this is 22/);
  // Setup remembers the answers, so the way forward is to run it again, not a hand-typed kit command.
  assert.ok(flat(s.output()).includes(`Install Node.js 24 or newer (https://nodejs.org), then run setup again to install Pots: ${rerunCommand(agentDir)}`));
  assert.ok(linesOf(s.output()).includes(`    ${rerunCommand(agentDir)}`), "the command to run sits on a line of its own");
  assert.doesNotMatch(s.output(), /pots\/install-pots\.sh --yes-this-is-a-pots-machine/);
  assert.match(s.output(), /not everything finished/);
  assert.equal(result.problems.length, 1, "Pots was asked for and was not installed");
});

test("a machine marked dev never gets Pots", async (t) => {
  const agentDir = tempAgentDir(t);
  fs.mkdirSync(path.join(agentDir, "state"));
  fs.writeFileSync(path.join(agentDir, "state", "machine-role.json"), JSON.stringify({ role: "dev" }));
  const r = recorder((cmd) => (cmd === "pots" ? 1 : 0));
  const s = scriptedIo(["y", "", "", "", SUBQ_KEY, "3", "", "", "y"]); // Pots: yes (refused), dev: keep yes, ...
  await setup({ agentDir, verify: false }, { io: s.io, env: {}, hasPi: () => true, run: r.run, platform: "linux", nodeVersion: "24.1.0" });
  assert.match(flat(s.output()), /marked as a development machine[\s\S]*Pots stays off/);
  assert.ok(!r.lines().some((l) => l.startsWith("bash ")));
  assert.equal(JSON.parse(fs.readFileSync(path.join(agentDir, "state", "machine-role.json"), "utf8")).role, "dev");

  // Someone who answers no to Pots on that machine is not told it was refused.
  const no = scriptedIo(["n", "", "", "", "", "3", "", ""]);
  await setup({ agentDir, verify: false }, { io: no.io, env: {}, hasPi: () => true, run: r.run, platform: "linux", nodeVersion: "24.1.0" });
  assert.equal(no.left(), 0);
  assert.doesNotMatch(no.output(), /development machine/);

  const before = fs.readdirSync(agentDir).sort();
  await assert.rejects(
    setup({ agentDir, nonInteractive: true, profile: "pots", verify: false }, { io: scriptedIo([]).io, env: { SUBQ_API_KEY: SUBQ_KEY }, hasPi: () => true, run: r.run }),
    /marked as a development machine/,
  );
  assert.deepEqual(fs.readdirSync(agentDir).sort(), before, "a refused --pots writes nothing");
});

test("turning Pots off leaves it installed and says how to remove it", async (t) => {
  const agentDir = tempAgentDir(t);
  fs.mkdirSync(path.join(agentDir, "state"));
  fs.writeFileSync(path.join(agentDir, "state", "setup.json"), JSON.stringify({ profile: "pots", extras: [] }));
  fs.writeFileSync(path.join(agentDir, "state", "machine-role.json"), JSON.stringify({ role: "pots" }));
  const r = recorder(); // pots --version works: Pots is installed
  const s = scriptedIo(["n", "", "", "", SUBQ_KEY, "3", "", "", "y"]);
  await setup({ agentDir, verify: false }, { io: s.io, env: {}, hasPi: () => true, run: r.run, platform: "linux" });
  assert.match(s.prompts[0].q, /Turn Pots on for this machine\? \[Y\/n\]/, "the earlier answer is the default");
  assert.equal(JSON.parse(fs.readFileSync(path.join(agentDir, "state", "machine-role.json"), "utf8")).role, "cli");
  assert.match(s.output(), /Pots is still installed\. To remove it \(docs\/pots-runbook\.md\), run:/);
  assert.ok(linesOf(s.output()).includes("    pots service uninstall") && linesOf(s.output()).includes("    npm uninstall -g pi-durable-bot"), "each command is on its own line");
  assert.ok(!r.lines().some((l) => l.includes("uninstall")), "setup never removes Pots itself");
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
  env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "setup-home-")); // so no real ~/.pi/agent/bin/pi is found
  t.after(() => fs.rmSync(env.HOME, { recursive: true, force: true }));

  // "n": don't install Pi (it is missing here), then the usual answers. --no-pots settles that question up
  // front, so the answers line up for whoever runs the test (setup skips the Pots question for root by itself).
  const r = spawnSync(process.execPath, [SETUP, "--agent-dir", agentDir, "--no-verify", "--no-pots"], { input: ["n", ...FIRST_RUN.slice(1)].join("\n") + "\n", env, encoding: "utf8", windowsHide: true });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(!(r.stdout + r.stderr).includes(SUBQ_KEY), "no key in the output");
  assert.match(r.stdout, /Setup is done/);
  assert.match(r.stdout, /Pi isn't installed on this computer yet/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(agentDir, "auth.json"), "utf8")).subq.key, SUBQ_KEY);

  const cancelled = spawnSync(process.execPath, [SETUP, "--agent-dir", tempAgentDir(t)], { input: "\n", env, encoding: "utf8", windowsHide: true });
  assert.equal(cancelled.status, 130, cancelled.stdout + cancelled.stderr);
  assert.match(cancelled.stderr, /nothing was changed/);

  const bad = spawnSync(process.execPath, [SETUP, "--nope"], { encoding: "utf8", windowsHide: true });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /Unknown option/);
});

// ---- a new user's first run: what happens when a step the person asked for does not work ----

test("a Pi install that does not finish is reported as failed, with a hint, Pi first on the to-do list, and the config kept", async (t) => {
  const agentDir = tempAgentDir(t);
  const r = recorder((cmd) => (cmd === "sh" ? 22 : 0)); // curl -f exits 22 when pi.dev answers with an error
  const s = scriptedIo(["", "", "n", "", "25", SUBQ_KEY, "1", "", "", "y"]); // install Pi, Pots, dev, extras, budget, keys (Claude sign-in), go
  const result = await setup({ agentDir, verify: false }, { io: s.io, env: {}, platform: "linux", run: r.run, findPi: () => null });
  const out = s.output();
  assert.match(out, /Pi's install did not finish\./);
  assert.match(flat(out), /check that this computer can reach https:\/\/pi\.dev/);
  assert.doesNotMatch(out, /Pi's install finished|installer finished/, "a failed download is never described as finished");
  assert.match(out, /Setup saved your configuration, but not everything finished/);
  assert.doesNotMatch(out, /Setup is done\./);
  assert.equal(result.problems.length, 1);
  assert.doesNotMatch(out, /new terminal so the pi command is on your PATH/, "there is no pi to put on the PATH");
  assert.ok(out.indexOf("Install Pi (see the hint above)") > -1, "the to-do says what to do");
  assert.ok(out.indexOf("Install Pi (see the hint above)") < out.indexOf("Sign in to Claude: pi login anthropic"), "Pi comes before the sign-in that needs it");
  assert.ok(!r.lines().some((l) => l.includes("login anthropic")), "no sign-in is tried without Pi");
  assert.equal(JSON.parse(fs.readFileSync(path.join(agentDir, "auth.json"), "utf8")).subq.key, SUBQ_KEY, "the keys and config are still saved");
});

test("a pi that is on the PATH right after its install needs no new terminal", async (t) => {
  const agentDir = tempAgentDir(t);
  let installed = false;
  const r = recorder((cmd) => {
    if (cmd === "sh") installed = true;
    return 0;
  });
  const s = scriptedIo(["", ...FIRST_RUN]);
  const result = await setup({ agentDir, verify: false }, { io: s.io, env: {}, platform: "linux", run: r.run, findPi: () => (installed ? "pi" : null) });
  assert.doesNotMatch(s.output(), /new terminal so the pi command is on your PATH/);
  assert.match(s.output(), /To start Pi, open a terminal in your project folder and run:\s+pi\n/, "the command already works in this terminal");
  assert.deepEqual(result.problems, []);
});

test("a pi that no shell profile puts on the PATH is not promised to work in a new terminal", async (t) => {
  const agentDir = tempAgentDir(t);
  const launcher = path.join(agentDir, "bin", "pi");
  let installed = false;
  const r = recorder((cmd) => {
    if (cmd === "sh") installed = true; // Pi's installer ran unattended (or the answer to its PATH question was n)
    return 0;
  });
  const s = scriptedIo(["", ...FIRST_RUN]);
  const result = await setup({ agentDir, verify: false }, { io: s.io, env: {}, platform: "linux", run: r.run, findPi: () => (installed ? launcher : null), onShellPath: () => false });
  const out = s.output();
  assert.doesNotMatch(out, /Open a new terminal so the pi command is on your PATH/, "a new terminal would not find it either");
  assert.ok(linesOf(out).includes(`    export PATH="${path.dirname(launcher)}:$PATH"`), "the line to add is on a line of its own, ready to copy");
  assert.match(flat(out), /Put Pi on your PATH, so that pi works in a new terminal: add this line to your shell profile/);
  const at = linesOf(out).indexOf("To start Pi, open a terminal in your project folder and run:");
  assert.ok(at > -1 && linesOf(out)[at + 1] === `    ${quoted(launcher)}`, "until then the full path is the way to start it, on a line of its own");
  assert.doesNotMatch(out, /To start Pi, open a new terminal/);
  assert.deepEqual(result.problems, [], "Pi is installed; only the PATH is left to the person");
});

test("a pi that a shell profile puts on the PATH is found by a new terminal", async (t) => {
  const agentDir = tempAgentDir(t);
  const launcher = path.join(agentDir, "bin", "pi");
  let installed = false;
  const r = recorder((cmd) => {
    if (cmd === "sh") installed = true;
    return 0;
  });
  const s = scriptedIo(["", ...FIRST_RUN]);
  const asked = [];
  await setup({ agentDir, verify: false }, { io: s.io, env: {}, platform: "linux", run: r.run, findPi: () => (installed ? launcher : null), onShellPath: (dir) => (asked.push(dir), true) });
  assert.match(s.output(), /Open a new terminal so the pi command is on your PATH/);
  assert.match(s.output(), /To start Pi, open a new terminal in your project folder and run:\s+pi\n/);
  assert.doesNotMatch(s.output(), /Put Pi on your PATH/);
  assert.deepEqual(asked, [path.dirname(launcher)], "it asks about the folder the launcher is in");
});

test("on Windows Pi's installer is trusted with the PATH: no shell profile is read", async (t) => {
  const agentDir = tempAgentDir(t);
  const launcher = path.join(agentDir, "bin", "pi.cmd");
  let installed = false;
  const r = recorder((cmd) => {
    if (cmd === "powershell") installed = true;
    return 0;
  });
  const s = scriptedIo(["", ...FIRST_RUN]);
  // runSetup, not the wrapper: the wrapper settles onShellPath for the other tests, and this one is about its default
  await runSetup({ agentDir, verify: false }, { io: s.io, env: {}, platform: "win32", isRoot: false, run: r.run, findPi: () => (installed ? launcher : null) });
  assert.match(s.output(), /Open a new terminal so the pi command is on your PATH/);
  assert.doesNotMatch(s.output(), /Put Pi on your PATH/, "a Windows machine has no ~/.bashrc to look in");
});

test("profilePutsOnPath looks for a line that puts the folder pi lives in on the PATH", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "setup-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, ".pi", "agent", "bin");
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
    fs.writeFileSync(path.join(home, file), text);
  };
  const clear = () => fs.rmSync(path.join(home, ".bashrc"), { force: true });
  assert.equal(profilePutsOnPath(dir, home), false, "no profile files at all");
  write(".bashrc", "alias ll='ls -l'\n");
  assert.equal(profilePutsOnPath(dir, home), false, "a profile that says nothing about pi");

  write(".zshrc", `# Pi\nexport PATH="${dir}:$PATH"\n`);
  assert.equal(profilePutsOnPath(dir, home), true, "the line Pi's installer adds, in .zshrc");
  fs.rmSync(path.join(home, ".zshrc"));

  // The same folder, spelled the way people write it by hand.
  for (const line of ['export PATH="$HOME/.pi/agent/bin:$PATH"', 'export PATH="${HOME}/.pi/agent/bin:$PATH"', "export PATH=~/.pi/agent/bin:$PATH", "PATH=$PATH:~/.pi/agent/bin"]) {
    write(".profile", `${line}\n`);
    assert.equal(profilePutsOnPath(dir, home), true, line);
  }
  write(".profile", `export PATH="${dir}:$PATH"\r\n`);
  assert.equal(profilePutsOnPath(dir, home), true, "a file with Windows line endings");
  fs.rmSync(path.join(home, ".profile"));
  write(path.join(".config", "fish", "config.fish"), "fish_add_path ~/.pi/agent/bin\n");
  assert.equal(profilePutsOnPath(dir, home), true, "fish's own command");
  fs.rmSync(path.join(home, ".config"), { recursive: true });

  // What does not count: a line that only mentions the folder, a comment, and another folder's line.
  write(".bashrc", `# export PATH="${dir}:$PATH"\n   # export PATH="$HOME/.pi/agent/bin:$PATH"\nalias pi='${dir}/pi'\n`);
  assert.equal(profilePutsOnPath(dir, home), false, "a comment and an alias do not put anything on the PATH");
  clear();
  write(".bashrc", 'export PATH="$HOME/.pi/agent/bin:$PATH"\n');
  assert.equal(profilePutsOnPath(path.join(home, "elsewhere", "bin"), home), false, "that line is for the usual folder, not for this one");
  write(".bashrc", 'export PATH="/opt/pi/bin:$PATH"\n');
  assert.equal(profilePutsOnPath("/opt/pi/bin", home), true, "a folder outside the home folder is matched by its full path");
  assert.equal(profilePutsOnPath("/opt/other/bin", home), false);
});

test("an installer that finishes but whose pi cannot be found yet asks for a new terminal and is not an error", async (t) => {
  const agentDir = tempAgentDir(t);
  const s = scriptedIo(["", ...FIRST_RUN]);
  const result = await setup({ agentDir, verify: false }, { io: s.io, env: {}, platform: "linux", run: recorder().run, findPi: () => null });
  assert.match(s.output(), /Pi's installer finished, but the pi command can't be found yet\./);
  assert.match(s.output(), /Open a new terminal and run: pi --version/);
  assert.deepEqual(result.problems, []);
});

test("the npm route says what to do about a permission error", async (t) => {
  const agentDir = tempAgentDir(t);
  // no curl, npm present, and npm install fails (a system-wide Node that a standard user cannot write to)
  const r = recorder((cmd, args) => (cmd === "curl" ? 1 : cmd === "npm" && args[0] === "install" ? 243 : 0));
  const s = scriptedIo(["", ...FIRST_RUN]);
  const result = await setup({ agentDir, verify: false }, { io: s.io, env: {}, platform: "linux", run: r.run, findPi: () => null });
  assert.match(s.output(), /Setup can install it for you with npm \(npm install -g/);
  assert.match(flat(s.output()), /Pi's install did not finish\. If npm said EACCES.*npm config set prefix ~\/\.npm-global/);
  assert.ok(linesOf(s.output()).includes("  npm config set prefix ~/.npm-global"), "the fix is a command on a line of its own, so it can be copied whole");
  assert.doesNotMatch(s.output(), /You can also install Pi with npm/, "npm was the route that failed; it is not offered again");
  assert.equal(result.problems.length, 1);
});

test("the Pi install script fails when the download fails, and runs what it downloaded when it works", { skip: process.platform === "win32" ? "POSIX sh and stub curl" : false }, (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "setup-curl-"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "setup-tmp-"));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const marker = path.join(tmp, "ran");
  const script = piInstallCommand("linux", (c) => c === "curl").args[1];
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, TMPDIR: tmp, MARKER: marker };
  const stubCurl = (body) => {
    fs.writeFileSync(path.join(bin, "curl"), `#!/bin/sh\n${body}\n`);
    fs.chmodSync(path.join(bin, "curl"), 0o755);
  };

  // pi.dev unreachable or blocked: curl -f exits non-zero. The install must fail, run nothing and leave no temp file.
  stubCurl("exit 22");
  const failed = spawnSync("sh", ["-c", script], { env, encoding: "utf8" });
  assert.equal(failed.status, 22, failed.stderr);
  assert.equal(fs.existsSync(marker), false);
  assert.deepEqual(fs.readdirSync(tmp), [], "the temporary download is removed");

  // The download works: what came down is run, and its exit status is the install's.
  stubCurl('while [ $# -gt 0 ]; do [ "$1" = -o ] && out="$2"; shift; done\nprintf \'echo ran > "%s"\\nexit 7\\n\' "$MARKER" > "$out"');
  const ran = spawnSync("sh", ["-c", script], { env, encoding: "utf8" });
  assert.equal(ran.status, 7, "the downloaded installer's own exit status is kept");
  assert.equal(fs.readFileSync(marker, "utf8").trim(), "ran");
  assert.deepEqual(fs.readdirSync(tmp), ["ran"], "only the installer's own file is left; the temporary download is gone");
});

test("the CLI exits 1 when the Pi install it was asked for does not finish", { skip: process.platform === "win32" ? "uses POSIX stubs for pi and curl" : false }, (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "setup-bin-"));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const stub = (name, body) => {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`);
    fs.chmodSync(path.join(bin, name), 0o755);
  };
  stub("pi", "exit 1"); // no usable Pi
  stub("curl", '[ "$1" = --version ] && exit 0\nexit 22'); // curl exists, the download fails
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, SUBQ_API_KEY: SUBQ_KEY };
  for (const k of KEY_PROVIDERS) if (k.id !== "subq") delete env[k.env];
  delete env.ANTHROPIC_OAUTH_TOKEN;
  delete env.PI_CODING_AGENT_DIR;
  env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "setup-home-"));
  env.TMPDIR = fs.mkdtempSync(path.join(os.tmpdir(), "setup-tmp-"));
  t.after(() => fs.rmSync(env.HOME, { recursive: true, force: true }));
  t.after(() => fs.rmSync(env.TMPDIR, { recursive: true, force: true }));
  const agentDir = tempAgentDir(t);

  const r = spawnSync(process.execPath, [SETUP, "--agent-dir", agentDir, "--non-interactive", "--install-pi", "--no-pots", "--no-verify"], { env, encoding: "utf8", windowsHide: true });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  // (Node itself keeps a compile cache in TMPDIR; only the install script's own file matters here.)
  assert.deepEqual(fs.readdirSync(env.TMPDIR).filter((f) => f.startsWith("pi-install.")), [], "the real install script leaves no temporary file behind");
  assert.match(r.stdout, /Pi's install did not finish\./);
  assert.match(r.stdout, /Setup saved your configuration, but not everything finished/);
  assert.ok(fs.existsSync(path.join(agentDir, "settings.json")), "the config is still saved");
});

test("Pots is kept off the root account: no question, no install, an explicit request is refused before anything is written, a saved answer is kept", async (t) => {
  const agentDir = tempAgentDir(t);
  const r = recorder((cmd) => (cmd === "pots" ? 1 : 0));
  const s = scriptedIo(["", "", "", SUBQ_KEY, "3", "", "", "y"]); // dev?, extras, budget, keys, go: no Pots question
  const result = await setup({ agentDir, verify: false }, { io: s.io, env: {}, hasPi: () => true, run: r.run, platform: "linux", nodeVersion: "24.1.0", isRoot: true });
  assert.equal(s.left(), 0);
  assert.ok(!s.prompts.some((p) => /Turn Pots on/.test(p.q)), "a question that can only end in a refusal is not asked");
  assert.match(flat(s.output()), /Setup isn't asking about Pots: it can't be turned on from the root account/);
  assert.ok(!r.lines().some((l) => l.startsWith("bash ")), "the Pots kit is never run");
  assert.deepEqual(result.problems, [], "nobody asked for Pots, so nothing failed");
  assert.equal(JSON.parse(fs.readFileSync(path.join(agentDir, "state", "setup.json"), "utf8")).profile, "cli");
  assert.equal(JSON.parse(fs.readFileSync(path.join(agentDir, "state", "machine-role.json"), "utf8")).role, "cli");

  const fresh = tempAgentDir(t);
  await assert.rejects(
    setup({ agentDir: fresh, nonInteractive: true, profile: "pots", verify: false }, { io: scriptedIo([]).io, env: { SUBQ_API_KEY: SUBQ_KEY }, ...noPi, isRoot: true }),
    /root account/,
  );
  assert.deepEqual(fs.readdirSync(fresh), [], "a refused --pots writes nothing");

  // A "Pots on" answer saved earlier is neither flipped to off nor carried out: the Pots machine's state stays as it was.
  const saved = tempAgentDir(t);
  fs.mkdirSync(path.join(saved, "state"));
  fs.writeFileSync(path.join(saved, "state", "setup.json"), JSON.stringify({ profile: "pots", extras: [] }));
  fs.writeFileSync(path.join(saved, "state", "machine-role.json"), JSON.stringify({ role: "pots" }));
  const k = recorder((cmd) => (cmd === "pots" ? 1 : 0));
  const quiet = scriptedIo([]);
  const kept = await setup({ agentDir: saved, nonInteractive: true, verify: false }, { io: quiet.io, env: { SUBQ_API_KEY: SUBQ_KEY }, hasPi: () => true, run: k.run, platform: "linux", nodeVersion: "24.1.0", isRoot: true });
  assert.match(flat(quiet.output()), /Pots can't be installed from the root account/);
  // The standard user has an agent directory of their own, so the command that is handed over does not carry root's.
  assert.ok(flat(quiet.output()).includes(`Sign in as a standard (non-admin) user and run setup again to install Pots: ${rerunCommand()}`));
  assert.ok(linesOf(quiet.output()).includes(`    ${rerunCommand()}`), "the command to run sits on a line of its own");
  assert.doesNotMatch(quiet.output(), /--agent-dir/);
  assert.ok(!k.lines().some((l) => l.startsWith("bash ")));
  assert.equal(kept.problems.length, 1, "the configuration says Pots and Pots is not there");
  assert.equal(JSON.parse(fs.readFileSync(path.join(saved, "state", "setup.json"), "utf8")).profile, "pots");
  assert.equal(JSON.parse(fs.readFileSync(path.join(saved, "state", "machine-role.json"), "utf8")).role, "pots");
  assert.doesNotMatch(quiet.output(), /Pots is still installed|already installed/);
});

test("a Pots request that has to be refused is refused before the first question, not after the Pi question", async (t) => {
  // root, --pots, Pi missing (so the Pi question would come first), a person at the keyboard
  const root = scriptedIo([]);
  await assert.rejects(
    setup({ agentDir: tempAgentDir(t), profile: "pots", verify: false }, { io: root.io, env: {}, run: recorder().run, findPi: () => null, isRoot: true }),
    /root account/,
  );
  assert.deepEqual(root.prompts, [], "nothing is asked for a run that cannot happen");

  // the same for a machine marked dev
  const marked = tempAgentDir(t);
  fs.mkdirSync(path.join(marked, "state"));
  fs.writeFileSync(path.join(marked, "state", "machine-role.json"), JSON.stringify({ role: "dev" }));
  const dev = scriptedIo([]);
  await assert.rejects(
    setup({ agentDir: marked, profile: "pots", verify: false }, { io: dev.io, env: {}, run: recorder().run, findPi: () => null }),
    /marked as a development machine/,
  );
  assert.deepEqual(dev.prompts, []);
  assert.deepEqual(fs.readdirSync(marked), ["state"], "and nothing is written");
});

test("a Pots installer that stops is reported, with the command that runs setup again", async (t) => {
  const agentDir = tempAgentDir(t);
  const r = recorder((cmd) => (cmd === "pots" ? 1 : cmd === "bash" ? 2 : 0)); // the kit refuses or fails
  const s = scriptedIo(["y", "", "", SUBQ_KEY, "3", "", "", "y"]);
  const result = await setup({ agentDir, verify: false }, { io: s.io, env: {}, hasPi: () => true, run: r.run, platform: "linux", nodeVersion: "24.1.0" });
  assert.match(s.output(), /The Pots installer stopped/);
  assert.ok(flat(s.output()).includes(`Fix what the Pots installer reported above, then run setup again to install Pots: ${rerunCommand(agentDir)}`), "the command keeps the agent directory");
  assert.ok(linesOf(s.output()).includes(`    ${rerunCommand(agentDir)}`), "and it sits on a line of its own, where wrapping cannot split it");
  assert.match(s.output(), /not everything finished/);
  assert.doesNotMatch(s.output(), /Setup is done\./);
  assert.equal(result.problems.length, 1);
});

test("nodeProblem says how to fix a Node.js that is too old", () => {
  for (const ok of ["22.19.0", "22.23.5", "23.0.0", "24.24.0", "25.1.0"]) assert.equal(nodeProblem(ok), null, ok);
  for (const old of ["22.18.9", "20.11.1", "18.20.8", "16.0.0"]) {
    assert.match(nodeProblem(old), new RegExp(`22\\.19\\+ is required; found ${old.replace(/\./g, "\\.")}\\. Install a current Node\\.js from https://nodejs\\.org`), old);
  }
});

// ---- what the reviews of the first fixes found: the quiet failures that were left ----

test("a requested Pi install that setup cannot even start (no curl, no npm) is a problem, not a quiet success", async (t) => {
  const asked = tempAgentDir(t);
  const noTools = recorder(() => 1); // nothing runs: no curl, no npm
  const s = scriptedIo([]);
  const result = await setup({ agentDir: asked, nonInteractive: true, installPi: true, verify: false }, { io: s.io, env: { SUBQ_API_KEY: SUBQ_KEY }, platform: "linux", run: noTools.run, findPi: () => null });
  assert.equal(result.problems.length, 1);
  assert.match(flat(s.output()), /Setup can't install it here: that needs curl or npm/);
  assert.match(s.output(), /not everything finished/);
  assert.doesNotMatch(s.output(), /Setup is done\./);

  // Not asked to install Pi: setup says it is missing and does not call that a failure.
  const idle = tempAgentDir(t);
  const quiet = await setup({ agentDir: idle, nonInteractive: true, verify: false }, { io: scriptedIo([]).io, env: { SUBQ_API_KEY: SUBQ_KEY }, platform: "linux", run: noTools.run, findPi: () => null });
  assert.deepEqual(quiet.problems, []);
});

test("after the official installer fails, npm is offered when it is there, and not when it is the route that failed", async (t) => {
  for (const [npmWorks, offered] of [[true, true], [false, false]]) {
    const agentDir = tempAgentDir(t);
    const r = recorder((cmd) => (cmd === "sh" ? 22 : cmd === "npm" ? (npmWorks ? 0 : 1) : 0));
    const s = scriptedIo(["", ...FIRST_RUN]);
    await setup({ agentDir, verify: false }, { io: s.io, env: {}, platform: "linux", run: r.run, findPi: () => null });
    const out = s.output();
    assert.equal(out.includes("You can also install Pi with npm:\n  npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1\n"), offered, `npm available: ${npmWorks}`);
  }
});

test("the Pi install script treats an empty download as a failure and leaves nothing behind", { skip: process.platform === "win32" ? "POSIX sh and stub curl" : false }, (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "setup-curl-"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "setup-tmp-"));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  // A proxy that answers 200 with no body: curl succeeds, the file is empty, and sh would run it without a word.
  fs.writeFileSync(path.join(bin, "curl"), '#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && : > "$2"; shift; done\nexit 0\n');
  fs.chmodSync(path.join(bin, "curl"), 0o755);
  const script = piInstallCommand("linux", (c) => c === "curl").args[1];
  const r = spawnSync("sh", ["-c", script], { env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, TMPDIR: tmp }, encoding: "utf8" });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /empty installer/);
  assert.deepEqual(fs.readdirSync(tmp), [], "the empty temporary file is removed");
});

test("the Pi install script removes its temporary file when it is stopped", { skip: process.platform === "win32" ? "POSIX sh and stub curl" : false }, async (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "setup-curl-"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "setup-tmp-"));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  // curl stub: starts the download (writes into the file) and then hangs, as a stalled connection does.
  fs.writeFileSync(path.join(bin, "curl"), '#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && echo partial > "$2"; shift; done\nexec sleep 30\n');
  fs.chmodSync(path.join(bin, "curl"), 0o755);
  const script = piInstallCommand("linux", (c) => c === "curl").args[1];
  const { spawn } = await import("node:child_process");
  const child = spawn("sh", ["-c", script], { env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, TMPDIR: tmp }, detached: true, stdio: "ignore" });
  // Whatever happens below, nothing of the script (or its sleep) outlives the test.
  t.after(() => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // already gone
    }
  });
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // mktemp creates the file before the traps are set; the stub writes into it only after they are, and once it has,
  // curl is running. Stopping the script any earlier would test the default signal action, not the trap.
  const started = () => fs.readdirSync(tmp).some((f) => fs.readFileSync(path.join(tmp, f), "utf8") === "partial\n");
  for (let waited = 0; !started() && waited < 5000; waited += 20) await wait(20);
  assert.ok(started(), "the download had started");
  process.kill(-child.pid, "SIGTERM"); // what closing the terminal or a Ctrl-C does: the whole group
  let timer;
  const stuck = new Promise((_, no) => {
    timer = setTimeout(() => no(new Error("the script did not stop")), 5000);
  });
  const { code } = await Promise.race([exited, stuck]).finally(() => clearTimeout(timer));
  assert.equal(code, 1);
  assert.deepEqual(fs.readdirSync(tmp), [], "dash and bash both leave nothing behind");
});

test("setup does not claim that typing is hidden when the terminal cannot hide it", async (t) => {
  for (const [hides, claimed] of [[undefined, true], [true, true], [false, false]]) {
    const agentDir = tempAgentDir(t);
    const s = scriptedIo(FIRST_RUN);
    s.io.hidesTyping = hides;
    await setup({ agentDir, verify: false }, { io: s.io, env: {}, ...noPi });
    const out = flat(s.output());
    assert.equal(/Typing is hidden\./.test(out), claimed, `hidesTyping: ${hides}`);
    if (!claimed) assert.match(out, /Typing is hidden only in a real terminal.*SUBQ_API_KEY/);
  }
  // The advice names a shell that exists on the computer the person is using.
  for (const [platform, advice, notAdvice] of [["win32", /from PowerShell or Windows Terminal/, /terminal window/], ["linux", /from a terminal window/, /PowerShell|Git Bash/]]) {
    const s = scriptedIo(FIRST_RUN);
    s.io.hidesTyping = false;
    await setup({ agentDir: tempAgentDir(t), verify: false }, { io: s.io, env: {}, platform, ...noPi });
    assert.match(flat(s.output()), advice, platform);
    assert.doesNotMatch(flat(s.output()), notAdvice, platform);
  }
});

test("wrapText breaks at spaces, keeps commands whole and never splits a word", () => {
  assert.deepEqual(wrapText("aaa bbb ccc", { width: 7 }), ["aaa bbb", "ccc"]);
  assert.deepEqual(wrapText("aaa bbb ccc", { width: 7, first: "- ", rest: "  " }), ["- aaa", "  bbb", "  ccc"]);
  assert.deepEqual(wrapText("run:\n  npm install -g some-package-with-a-long-name", { width: 10 }), ["run:", "  npm install -g some-package-with-a-long-name"], "a paragraph that starts with a space is a command");
  assert.deepEqual(wrapText("https://example.com/a/rather/long/address", { width: 10 }), ["https://example.com/a/rather/long/address"]);
  assert.deepEqual(wrapText("", {}), []);
});

test("everything a first run prints, questions included, fits an 80-column terminal, so nothing breaks mid-word", async (t) => {
  for (const [name, answers, deps] of [
    ["Pi's install fails", ["", "", "n", "", "25", SUBQ_KEY, "1", "", "", "y"], { run: recorder((cmd) => (cmd === "sh" ? 22 : 0)).run, findPi: () => null }],
    ["Pots on an old Node, git hooks fail", ["y", "", "", SUBQ_KEY, "3", "", "", "y"], { ...noPi, run: recorder((cmd) => (cmd === "pots" ? 1 : 0)).run, nodeVersion: "22.19.0" }],
    ["a dev machine whose git hooks fail", ["", "y", "", "", SUBQ_KEY, "3", "", "", "y"], { ...noPi, run: recorder((cmd) => (cmd === "git" ? 128 : 0)).run }],
  ]) {
    const s = scriptedIo(answers);
    await setup({ agentDir: tempAgentDir(t), verify: false }, { io: s.io, env: {}, platform: "linux", ...deps, io: s.io });
    const out = s.output();
    // A command (or a path) the person copies is kept whole on purpose: pasted in two halves it does something else.
    const isCommand = (line) => /^ {2,}(node|npm|export|git|pots|sh|\/|[A-Za-z]:\\)/.test(line);
    const lines = out.split("\n");
    assert.ok(lines.length > 20 && lines.some((l) => /API key/.test(l)), `${name}: the whole run is checked, questions included`);
    for (const line of lines) {
      assert.ok(line.length <= 80 || !/\S\s+\S/.test(line.trim()) || isCommand(line), `${name}: too long to read in a default terminal (${line.length}): ${line}`);
    }
    assert.ok(lines.some(isCommand), `${name}: there are commands to exempt, so the exemption is really used`);
  }
});

test("setup finds out for itself whether it runs as root; a platform without getuid is not root", async (t) => {
  const original = process.getuid;
  t.after(() => {
    process.getuid = original;
  });
  const pots = (agentDir) => runSetup({ agentDir, nonInteractive: true, profile: "pots", verify: false }, { io: scriptedIo([]).io, env: { SUBQ_API_KEY: SUBQ_KEY }, ...noPi, platform: "linux", nodeVersion: "24.1.0" }); // no isRoot given
  process.getuid = () => 0;
  await assert.rejects(pots(tempAgentDir(t)), /root account/);
  process.getuid = () => 1000;
  await pots(tempAgentDir(t));
  process.getuid = undefined; // Windows
  await pots(tempAgentDir(t));
});

test("the git hooks step reaches git without a shell, and a failure says what git said", async (t) => {
  const ok = tempAgentDir(t);
  const fine = recorder();
  await setup({ agentDir: ok, verify: false }, { io: scriptedIo(["", "y", "", "", SUBQ_KEY, "3", "", "", "y"]).io, env: {}, hasPi: () => true, run: fine.run });
  const call = fine.calls.find((c) => c.line.startsWith("git -C "));
  assert.equal(call.shell, false, "a clone path with a space must reach git as one argument on Windows");
  assert.equal(call.capture, true, "git's own message is kept, so the note can say what went wrong");

  const cases = [
    ["git refuses", 128, { stderr: "fatal: detected dubious ownership in repository at '/srv/clone'\nTo add an exception for this directory, call:\n" }, /git said: fatal: detected dubious ownership in repository at '\/srv\/clone'\)/],
    ["not a git clone", 128, { stderr: "fatal: not in a git directory\n" }, /git said: fatal: not in a git directory\)/],
    ["no git at all", null, { error: Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" }) }, /git isn't installed, or isn't on the PATH\)/],
    ["git says nothing", 255, {}, /git exited with status 255\)/],
  ];
  for (const [name, status, more, said] of cases) {
    const agentDir = tempAgentDir(t);
    const broken = recorder((cmd) => (cmd === "git" ? status : 0), (cmd) => (cmd === "git" ? more : {}));
    const s = scriptedIo(["", "y", "", "", SUBQ_KEY, "3", "", "", "y"]);
    const result = await setup({ agentDir, verify: false }, { io: s.io, env: {}, hasPi: () => true, run: broken.run });
    assert.equal(result.problems.length, 1, name);
    assert.match(flat(s.output()), /Couldn't turn on this repo's git hooks \(/, name);
    assert.match(flat(s.output()), said, name);
    assert.ok(linesOf(s.output()).includes("    git config core.hooksPath .githooks"), `${name}: the command to run sits on a line of its own`);
    assert.match(s.output(), /not everything finished/, name);
  }
});

test("a settings.json that starts with a byte-order mark is read, not refused", async (t) => {
  const agentDir = tempAgentDir(t);
  fs.writeFileSync(path.join(agentDir, "settings.json"), `\uFEFF${JSON.stringify({ theme: "dark" })}`);
  await setup({ agentDir, verify: false }, { io: scriptedIo(FIRST_RUN).io, env: {}, ...noPi });
  assert.equal(JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8")).theme, "dark", "the user's own setting survives");
});

// ---- what the last review of the first-run fixes found ----

test("a settings.json or auth.json that holds JSON but not an object is refused; an empty one holds nothing yet", async (t) => {
  for (const file of ["settings.json", "auth.json"]) {
    for (const text of ["[]", "null", "42", '"text"', "true"]) {
      const agentDir = tempAgentDir(t);
      fs.writeFileSync(path.join(agentDir, file), text);
      await assert.rejects(
        setup({ agentDir, nonInteractive: true, verify: false }, { io: scriptedIo([]).io, env: { SUBQ_API_KEY: SUBQ_KEY }, ...noPi }),
        new RegExp(`${file.replace(".", "\\.")} is not a valid JSON object`),
        `${file}: ${text}`,
      );
      assert.equal(fs.readFileSync(path.join(agentDir, file), "utf8"), text, `${file} is left as it was`);
    }
    // merge-config reads an empty file as nothing, so setup does too (a file left empty by a crash, or created with `touch`).
    for (const text of ["", " \n", "\uFEFF"]) {
      const agentDir = tempAgentDir(t);
      fs.writeFileSync(path.join(agentDir, file), text);
      const r = await setup({ agentDir, nonInteractive: true, verify: false }, { io: scriptedIo([]).io, env: { SUBQ_API_KEY: SUBQ_KEY }, ...noPi });
      assert.equal(r.written, true, `${file} holding ${JSON.stringify(text)}`);
    }
  }
});

test("--dry-run reports the steps that could not finish, so the CLI exits 1 for it too", async (t) => {
  const agentDir = tempAgentDir(t);
  const r = recorder((cmd) => (cmd === "pots" ? 1 : 0));
  const dry = await setup({ agentDir, nonInteractive: true, dryRun: true, profile: "pots", verify: false }, { io: scriptedIo([]).io, env: { SUBQ_API_KEY: SUBQ_KEY }, hasPi: () => true, run: r.run, platform: "linux", nodeVersion: "22.19.0" });
  assert.equal(dry.written, false);
  assert.equal(dry.problems.length, 1, "Pots was asked for and could not be installed on this Node");
  assert.deepEqual(fs.readdirSync(agentDir), [], "and nothing was written");
  const fine = await setup({ agentDir, nonInteractive: true, dryRun: true, verify: false }, { io: scriptedIo([]).io, env: { SUBQ_API_KEY: SUBQ_KEY }, ...noPi });
  assert.deepEqual(fine.problems, []);
});

test("the CLI exits 1 for a --dry-run that shows a requested Pi install which cannot happen", { skip: process.platform === "win32" ? "uses a POSIX PATH" : false }, (t) => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "setup-nopath-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "setup-home-"));
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const agentDir = tempAgentDir(t);
  // no curl, no npm and no pi anywhere: the install setup was asked for has no way to run
  const r = spawnSync(process.execPath, [SETUP, "--agent-dir", agentDir, "--non-interactive", "--dry-run", "--install-pi", "--no-pots", "--no-verify"], { env: { PATH: empty, HOME: home, SUBQ_API_KEY: SUBQ_KEY }, encoding: "utf8", windowsHide: true });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(flat(r.stdout), /Setup can't install it here: that needs curl or npm/);
  assert.deepEqual(fs.readdirSync(agentDir), [], "a dry run writes nothing");
});

test("a Claude sign-in that does not finish is a problem, and stays on the to-do list", async (t) => {
  const agentDir = tempAgentDir(t);
  const r = recorder((cmd, args) => (args[0] === "login" ? 1 : 0)); // the person closed the browser tab, or there is no network
  const s = scriptedIo(["", "", "", "", SUBQ_KEY, "1", "", "", "y"]);
  const result = await setup({ agentDir, verify: false }, { io: s.io, env: {}, hasPi: () => true, run: r.run });
  assert.match(s.output(), /The sign-in did not finish; run `pi login anthropic` later\./);
  assert.equal(result.problems.length, 1, "the person asked for the sign-in and did not get it");
  assert.match(s.output(), /Setup saved your configuration, but not everything finished\./);
  assert.doesNotMatch(s.output(), /Setup is done\./);
  assert.ok(linesOf(s.output()).some((l) => l.includes("Sign in to Claude: pi login anthropic")), "and it is still to do");
});

test("the closing line says what happened: done, done with nothing to change, or not everything finished", async (t) => {
  const agentDir = tempAgentDir(t);
  const first = scriptedIo(FIRST_RUN);
  await setup({ agentDir, verify: false }, { io: first.io, env: {}, ...noPi });
  assert.match(first.output(), /Setup is done\.$/m);

  // Nothing at all to change.
  const again = scriptedIo(["", "", "", "", "", "3", "", ""]);
  const same = await setup({ agentDir, verify: false }, { io: again.io, env: {}, ...noPi });
  assert.deepEqual(same.changes, []);
  assert.match(again.output(), /Everything is already set up; nothing to change\./);
  assert.match(again.output(), /Setup is done; nothing needed changing\./);

  // Only a key changes: the config files are already right, but setup did something, so it is not "nothing".
  const swap = scriptedIo(["", "", "", "", "y", "test-subq-key-0002", "3", "", "", "y"]);
  const swapped = await setup({ agentDir, verify: false }, { io: swap.io, env: {}, ...noPi });
  assert.deepEqual(swapped.changes, ["save the SubQ key in auth.json"]);
  assert.match(swap.output(), /^Setup is done\.$/m);
  assert.doesNotMatch(swap.output(), /nothing needed changing/);
});

test("with nothing to change and a step that did not finish, the output does not say both 'everything is set up' and 'not everything finished'", async (t) => {
  const agentDir = tempAgentDir(t);
  const r = recorder((cmd) => (cmd === "pots" ? 1 : 0));
  const deps = { env: {}, hasPi: () => true, run: r.run, platform: "linux", nodeVersion: "22.19.0" };
  await setup({ agentDir, verify: false }, { io: scriptedIo(["y", "", "", SUBQ_KEY, "3", "", "", "y"]).io, ...deps });
  const s = scriptedIo(["", "", "", "", "3", "", ""]); // the same answers again: Pots on, still on Node 22
  const result = await setup({ agentDir, verify: false }, { io: s.io, ...deps });
  assert.deepEqual(result.changes, []);
  assert.equal(result.problems.length, 1);
  assert.doesNotMatch(s.output(), /Everything is already set up/);
  assert.match(s.output(), /Nothing in the configuration needs changing\./);
  assert.match(s.output(), /Your configuration was already up to date, but not everything finished\./);
  assert.doesNotMatch(s.output(), /Setup saved your configuration/, "nothing was saved this time");
});

test("a saved Pots answer on a machine that is now marked dev is not carried out", async (t) => {
  const agentDir = tempAgentDir(t);
  fs.mkdirSync(path.join(agentDir, "state"));
  fs.writeFileSync(path.join(agentDir, "state", "setup.json"), JSON.stringify({ profile: "pots", extras: [] }));
  fs.writeFileSync(path.join(agentDir, "state", "machine-role.json"), JSON.stringify({ role: "dev" }));
  const r = recorder((cmd) => (cmd === "pots" ? 1 : 0));
  // No --pots on the command line: the earlier answer is what would be used, and it must not reach a dev machine.
  const result = await setup({ agentDir, nonInteractive: true, verify: false }, { io: scriptedIo([]).io, env: { SUBQ_API_KEY: SUBQ_KEY }, hasPi: () => true, run: r.run, platform: "linux", nodeVersion: "24.1.0" });
  assert.ok(!r.lines().some((l) => l.startsWith("bash ")), "Pots is not installed on a dev machine");
  assert.equal(JSON.parse(fs.readFileSync(path.join(agentDir, "state", "setup.json"), "utf8")).profile, "cli");
  assert.equal(JSON.parse(fs.readFileSync(path.join(agentDir, "state", "machine-role.json"), "utf8")).role, "dev");
  assert.deepEqual(result.problems, []);
});

test("'Pots is still installed' is said only to someone who had Pots turned on", async (t) => {
  // A first run on a computer that happens to have a pots command (the `pots` name is not unusual): not a word about Pots.
  const first = scriptedIo(FIRST_RUN);
  await setup({ agentDir: tempAgentDir(t), verify: false }, { io: first.io, env: {}, hasPi: () => true, run: recorder().run });
  assert.doesNotMatch(first.output(), /Pots is still installed/);
  // Pots was never on here, though an earlier run left answers behind.
  const agentDir = tempAgentDir(t);
  await setup({ agentDir, verify: false }, { io: scriptedIo(FIRST_RUN).io, env: {}, ...noPi });
  const again = scriptedIo(["", "", "", "", "", "3", "", ""]);
  await setup({ agentDir, verify: false }, { io: again.io, env: {}, hasPi: () => true, run: recorder().run });
  assert.doesNotMatch(again.output(), /Pots is still installed/);
});

test("a folder with a space in its name is quoted in the commands setup prints, and never split across lines", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "setup-spaces-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, "my harness clone"); // all setup reads from the clone is its config templates
  fs.mkdirSync(repo);
  fs.cpSync(path.join(REPO, "config"), path.join(repo, "config"), { recursive: true });
  const script = path.join(repo, "install", "setup.mjs");
  const check = (out, lines) => {
    for (const line of lines) {
      if (/my harness/.test(line)) assert.match(line, /my harness clone/, `the clone's path is cut in two: ${line}`);
      if (/my agent/.test(line)) assert.match(line, /my agent dir/, `the agent directory's path is cut in two: ${line}`);
    }
    return out;
  };

  // A declined Pi install: the command that runs setup again names both folders, in quotes, on one line.
  const declined = path.join(base, "my agent dir");
  const s = scriptedIo(["n", ...FIRST_RUN]);
  await setup({ agentDir: declined, verify: false }, { repo, io: s.io, env: {}, platform: "linux", run: recorder().run, findPi: () => null });
  const lines = linesOf(s.output());
  assert.ok(lines.includes(`    node "${script}" --agent-dir "${declined}"`), "the command is whole, with both paths in quotes");
  check(s.output(), lines);

  // The launcher Pi's installer made, with and without a profile that puts it on the PATH.
  for (const onPath of [true, false]) {
    const agentDir = path.join(base, onPath ? "my agent dir on path" : "my agent dir off path");
    const launcher = path.join(agentDir, "bin", "pi");
    let installed = false;
    const r = recorder((cmd) => {
      if (cmd === "sh") installed = true;
      return 0;
    });
    const run = scriptedIo(["", ...FIRST_RUN]);
    await setup({ agentDir, verify: false }, { repo, io: run.io, env: {}, platform: "linux", run: r.run, findPi: () => (installed ? launcher : null), onShellPath: () => onPath });
    const out = linesOf(run.output());
    assert.ok(out.includes(`    "${launcher}"`), `the launcher is on a line of its own, in quotes (profile puts it on the PATH: ${onPath})`);
    if (!onPath) assert.ok(out.includes(`    export PATH="${path.dirname(launcher)}:$PATH"`));
    const at = out.indexOf("Pi loads the harness from this folder, so keep it where it is:");
    assert.equal(out[at + 1], `    ${repo}`, "the clone's path is on a line of its own");
    check(run.output(), out);
  }
});

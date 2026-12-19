// node --test "pots/test/*.test.mjs"
// The installers run under a temporary HOME / USERPROFILE / PI_CODING_AGENT_DIR / POTS_HOME, never the real home.
// npm is a fake placed first on PATH. As a backstop, npm's prefix points into the temp dir and its registry at a
// closed local port, so even a real npm could neither install globally nor reach the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const KIT = path.resolve(here, "..");
const PS1 = path.join(KIT, "install-pots.ps1");
const SH = path.join(KIT, "install-pots.sh");
const FAKE_NPM = path.join(here, "fixtures", "fake-npm.mjs");
const isWin = process.platform === "win32";
const NODE_TOO_OLD = Number(process.versions.node.split(".")[0]) >= 24 ? false : "the Pots installer requires Node 24+";
const fwd = (p) => p.replace(/\\/g, "/");

function findBash() {
  if (!isWin) return "bash";
  // Not the bash on PATH: on Windows that is often WSL's, which has its own HOME and file system.
  const roots = [process.env.ProgramW6432, process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs")];
  for (const root of roots.filter(Boolean)) {
    const candidate = path.join(root, "Git", "bin", "bash.exe");
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}
const BASH = findBash();

function isElevated() {
  if (isWin) {
    const r = spawnSync("powershell", ["-NoProfile", "-Command", "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)"], { encoding: "utf8" });
    return r.stdout.trim() === "True";
  }
  return process.getuid?.() === 0;
}
const ELEVATED = isElevated();

/** A temp home with a fake npm first on PATH. */
function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pots-installer-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, "home");
  const bin = path.join(dir, "fakebin");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "npm.cmd"), `@"${process.execPath}" "${FAKE_NPM}" %*\r\n`);
  fs.writeFileSync(path.join(bin, "npm"), `#!/bin/sh\nexec node "${fwd(FAKE_NPM)}" "$@"\n`, { mode: 0o755 });
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(path|home|userprofile|pi_coding_agent_dir|pots_home|npm_config_.*)$/i.test(k)) continue;
    env[k] = v;
  }
  const pathKey = isWin ? "Path" : "PATH";
  const winHome = isWin ? fwd(home) : home; // Git Bash and PowerShell both accept C:/... paths
  Object.assign(env, {
    [pathKey]: `${bin}${path.delimiter}${process.env.PATH ?? process.env.Path ?? ""}`,
    HOME: winHome,
    USERPROFILE: home,
    POTS_HOME: path.join(home, ".pots"),
    FAKE_NPM_LOG: path.join(dir, "npm.log"),
    npm_config_prefix: path.join(dir, "npm-prefix"),
    npm_config_registry: "http://127.0.0.1:9/",
    npm_config_cache: path.join(dir, "npm-cache"),
  });
  return { dir, home, env, npmLog: path.join(dir, "npm.log"), potsHome: path.join(home, ".pots") };
}

function writeRole(agentDir, content) {
  fs.mkdirSync(path.join(agentDir, "state"), { recursive: true });
  fs.writeFileSync(path.join(agentDir, "state", "machine-role.json"), content);
}

function run(kind, args, env) {
  const [file, argv] =
    kind === "ps1"
      ? ["powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", PS1, ...args]]
      : [BASH, [fwd(SH), ...args]];
  return new Promise((resolve) => {
    const child = spawn(file, argv, { env, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const npmCalls = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).args) : []);

const RUNNERS = [
  { kind: "ps1", flag: "-YesThisIsAPotsMachine", skip: isWin ? false : "PowerShell installer is tested on Windows" },
  { kind: "sh", flag: "--yes-this-is-a-pots-machine", skip: BASH ? false : "Git Bash not found" },
];

for (const { kind, flag, skip } of RUNNERS) {
  test(`${kind}: refuses without the confirmation flag and changes nothing`, { skip }, async (t) => {
    const s = sandbox(t);
    s.env.PI_CODING_AGENT_DIR = path.join(s.home, ".pi", "agent");
    const r = await run(kind, [], s.env);
    assert.equal(r.code, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /REFUSING: pass (-YesThisIsAPotsMachine|--yes-this-is-a-pots-machine)/);
    assert.deepEqual(npmCalls(s.npmLog), []);
    assert.equal(fs.existsSync(s.potsHome), false);
  });

  test(`${kind}: refuses when PI_CODING_AGENT_DIR's machine-role.json says dev`, { skip }, async (t) => {
    const s = sandbox(t);
    const agentDir = path.join(s.dir, "agent-dir");
    writeRole(agentDir, JSON.stringify({ role: "dev", note: "workstation" }));
    s.env.PI_CODING_AGENT_DIR = kind === "sh" ? fwd(agentDir) : agentDir;
    const r = await run(kind, [flag], s.env);
    assert.equal(r.code, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /REFUSING: .*machine-role\.json says role "dev"/);
    assert.deepEqual(npmCalls(s.npmLog), []);
    assert.equal(fs.existsSync(s.potsHome), false);
  });

  test(`${kind}: a nested role field cannot hide the top-level dev role`, { skip }, async (t) => {
    const s = sandbox(t);
    const agentDir = path.join(s.dir, "agent-dir");
    writeRole(agentDir, JSON.stringify({ role: "dev", metadata: { role: "pots" } }));
    s.env.PI_CODING_AGENT_DIR = kind === "sh" ? fwd(agentDir) : agentDir;
    const r = await run(kind, [flag], s.env);
    assert.equal(r.code, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /role "dev"/);
    assert.deepEqual(npmCalls(s.npmLog), []);
    assert.equal(fs.existsSync(s.potsHome), false);
  });

  test(`${kind}: without PI_CODING_AGENT_DIR, the role file under the (temp) home is used`, { skip }, async (t) => {
    const s = sandbox(t);
    delete s.env.PI_CODING_AGENT_DIR;
    writeRole(path.join(s.home, ".pi", "agent"), '{ "role" : "DEV" }\n');
    const r = await run(kind, [flag], s.env);
    assert.equal(r.code, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /role "DEV"/);
    assert.deepEqual(npmCalls(s.npmLog), []);
  });

  test(`${kind}: an unreadable role file fails closed`, { skip }, async (t) => {
    for (const content of ["{ not json", "{}", '{"role": 42}', ""]) {
      const s = sandbox(t);
      const agentDir = path.join(s.home, ".pi", "agent");
      writeRole(agentDir, content);
      s.env.PI_CODING_AGENT_DIR = kind === "sh" ? fwd(agentDir) : agentDir;
      const r = await run(kind, [flag], s.env);
      assert.equal(r.code, 2, `${JSON.stringify(content)}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /fails closed/);
      assert.deepEqual(npmCalls(s.npmLog), []);
      assert.equal(fs.existsSync(s.potsHome), false);
    }
  });

  test(`${kind}: on a pots machine it installs the pinned version, copies templates without overwriting, and only prints the pots steps`, { skip: skip || NODE_TOO_OLD || (ELEVATED ? "this shell is elevated; the installer refuses that by design" : false) }, async (t) => {
    const s = sandbox(t);
    const agentDir = path.join(s.home, ".pi", "agent");
    writeRole(agentDir, JSON.stringify({ role: "pots" }));
    s.env.PI_CODING_AGENT_DIR = kind === "sh" ? fwd(agentDir) : agentDir;

    // An AGENTS.md the owner already has must survive.
    fs.mkdirSync(s.potsHome, { recursive: true });
    fs.writeFileSync(path.join(s.potsHome, "AGENTS.md"), "owner's own rules\n");

    const r = await run(kind, [flag], s.env);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(
      npmCalls(s.npmLog).map((a) => a.join(" ")),
      ["view pi-durable-bot version", "ls -g pi-durable-bot --depth=0 --json", "install -g pi-durable-bot@0.9.1"],
    );
    const kit = path.join(s.potsHome, "kit");
    for (const f of ["bot.template.json", "bot.template.md", "AGENTS.pots.md"]) {
      assert.equal(fs.readFileSync(path.join(kit, f), "utf8"), fs.readFileSync(path.join(KIT, f), "utf8"), f);
    }
    assert.equal(fs.readFileSync(path.join(s.potsHome, "AGENTS.md"), "utf8"), "owner's own rules\n");
    assert.match(r.stdout, /kept existing .*AGENTS\.md/);
    assert.ok(fs.statSync(path.join(s.potsHome, "state")).isDirectory());
    for (const step of [/pots(\.cmd)? login/, /pots(\.cmd)? init/, /join our Slack/, /pots(\.cmd)? service install/, /pots(\.cmd)? routine add snap-triage .*--run "node '.*\/pots\/scripts\/snap-triage\.mjs'"/]) {
      assert.match(r.stdout, step);
    }
    assert.match(r.stdout, /Never run 'pots admin --setup'/);
    assert.doesNotMatch(r.stdout.replace(/Never run 'pots admin --setup'/g, ""), /admin --setup/);

    // A second run overwrites nothing, and a fresh AGENTS.md gets the repo path filled in.
    fs.rmSync(path.join(s.potsHome, "AGENTS.md"));
    fs.writeFileSync(path.join(kit, "bot.template.json"), "{}\n");
    const r2 = await run(kind, [flag], s.env);
    assert.equal(r2.code, 0, r2.stdout + r2.stderr);
    assert.equal(fs.readFileSync(path.join(kit, "bot.template.json"), "utf8"), "{}\n");
    const agents = fs.readFileSync(path.join(s.potsHome, "AGENTS.md"), "utf8");
    assert.doesNotMatch(agents, /\$\{HARNESS_REPO\}/);
    assert.ok(agents.includes(`${fwd(path.resolve(KIT, ".."))}/bin/pi-rpc-worker.mjs`), "AGENTS.md names this repo's worker");

    // A third run recognises the file it wrote itself: no bogus "differs" note.
    const r3 = await run(kind, [flag], s.env);
    assert.equal(r3.code, 0, r3.stdout + r3.stderr);
    assert.match(r3.stdout, /kept existing .*AGENTS\.md/);
    assert.doesNotMatch(r3.stdout, /AGENTS\.md \(differs/);
  });

  test(`${kind}: the pinned version already installed means no npm install`, { skip: skip || NODE_TOO_OLD || (ELEVATED ? "elevated shell" : false) }, async (t) => {
    const s = sandbox(t);
    s.env.PI_CODING_AGENT_DIR = kind === "sh" ? fwd(path.join(s.home, ".pi", "agent")) : path.join(s.home, ".pi", "agent");
    s.env.FAKE_NPM_INSTALLED = "0.9.1";
    s.env.FAKE_NPM_LATEST = "0.9.2";
    const r = await run(kind, [flag], s.env);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(npmCalls(s.npmLog).map((a) => a[0]), ["view", "ls"]);
    assert.match(r.stdout, /pinned 0\.9\.1, registry latest 0\.9\.2/);
    // The note is for the person running the kit, not for whoever maintains the pin.
    assert.match(r.stdout, /a different version \(0\.9\.2\) is published\. This kit installs the tested one \(0\.9\.1\)\. To use another, read its changelog first, then pass --?[Pp]ots-?[Vv]ersion/);
    assert.doesNotMatch(r.stdout, /PINNED_VERSION|PinnedVersion/);
    assert.match(r.stdout, /already installed/);
  });

  test(`${kind}: a version chosen with the flag is not described as the tested one`, { skip: skip || NODE_TOO_OLD || (ELEVATED ? "elevated shell" : false) }, async (t) => {
    const s = sandbox(t);
    s.env.PI_CODING_AGENT_DIR = kind === "sh" ? fwd(path.join(s.home, ".pi", "agent")) : path.join(s.home, ".pi", "agent");
    s.env.FAKE_NPM_INSTALLED = "0.9.0";
    s.env.FAKE_NPM_LATEST = "0.9.2";
    const r = await run(kind, kind === "sh" ? [flag, "--pots-version=0.9.0"] : [flag, "-PotsVersion", "0.9.0"], s.env);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /note: installing 0\.9\.0, as you asked with --?[Pp]ots-?[Vv]ersion\. This kit was tested with 0\.9\.1; the registry's latest is 0\.9\.2\./);
    assert.doesNotMatch(r.stdout, /tested one \(0\.9\.0\)/, "the version the person chose is not the one the kit was tested with");
  });
}

test("ps1: the bash-style flag is accepted too", { skip: isWin ? false : "Windows only" }, async (t) => {
  const s = sandbox(t);
  const agentDir = path.join(s.dir, "agent-dir");
  writeRole(agentDir, JSON.stringify({ role: "dev" }));
  s.env.PI_CODING_AGENT_DIR = agentDir;
  const r = await run("ps1", ["--yes-this-is-a-pots-machine"], s.env);
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /role "dev"/); // got past the flag check, stopped at the role guard
});

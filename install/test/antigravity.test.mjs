import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeSettings, parseArgs, parseExtensionList, profileFor, PROFILE_NAME } from "../antigravity.mjs";

const opts = { launcher: "C:\\Users\\u\\.pi\\agent\\bin\\pi-launcher.js", cmdPath: "C:\\Windows\\System32\\cmd.exe" };

test("adds the executable and the terminal profile, keeping every other setting", () => {
  const existing = { "editor.formatOnSave": true, "terminal.integrated.profiles.windows": { "Git Bash": { path: "bash.exe" } } };
  const { settings, changes, kept } = mergeSettings(existing, opts);
  assert.equal(settings["frostpi.pi.executable"], opts.launcher);
  assert.deepEqual(settings["terminal.integrated.profiles.windows"][PROFILE_NAME], profileFor(opts.cmdPath));
  assert.deepEqual(settings["terminal.integrated.profiles.windows"]["Git Bash"], { path: "bash.exe" });
  assert.equal(settings["editor.formatOnSave"], true);
  assert.equal(changes.length, 2);
  assert.deepEqual(kept, []);
  assert.equal(existing["frostpi.pi.executable"], undefined, "the input object is not mutated");
});

test("a second run changes nothing", () => {
  const once = mergeSettings({}, opts).settings;
  const twice = mergeSettings(once, opts);
  assert.deepEqual(twice.changes, []);
  assert.deepEqual(twice.kept, []);
  assert.deepEqual(twice.settings, once);
});

test("never overwrites what the user already set", () => {
  const existing = {
    "frostpi.pi.executable": "D:\\tools\\pi.js",
    "terminal.integrated.profiles.windows": { [PROFILE_NAME]: { path: "pwsh.exe" } },
  };
  const { settings, changes, kept } = mergeSettings(existing, opts);
  assert.equal(settings["frostpi.pi.executable"], "D:\\tools\\pi.js");
  assert.deepEqual(settings["terminal.integrated.profiles.windows"][PROFILE_NAME], { path: "pwsh.exe" });
  assert.deepEqual(changes, []);
  assert.equal(kept.length, 2);
});

test("a malformed profiles value is reported, not replaced", () => {
  const { settings, kept } = mergeSettings({ "terminal.integrated.profiles.windows": "oops" }, opts);
  assert.equal(settings["terminal.integrated.profiles.windows"], "oops");
  assert.match(kept.join("\n"), /not an object/);
});

test("parses --list-extensions --show-versions output", () => {
  const list = parseExtensionList("esbenp.prettier-vscode@12.4.0\r\nFrostime.FrostPi@0.17.3\nnot a line\n");
  assert.equal(list.get("frostime.frostpi"), "0.17.3");
  assert.equal(list.get("esbenp.prettier-vscode"), "12.4.0");
  assert.equal(list.size, 2);
});

test("a flag that takes a value refuses to fall through when the value is missing", () => {
  assert.deepEqual(parseArgs(["--dry-run", "--cli", "C:\\x\\ide.cmd"]), { dryRun: true, cli: "C:\\x\\ide.cmd" });
  for (const argv of [["--cli"], ["--user-dir"], ["--agent-dir"], ["--cli", "--dry-run"], ["--user-dir", ""]]) {
    assert.throws(() => parseArgs(argv), /needs a value/, JSON.stringify(argv));
  }
  assert.throws(() => parseArgs(["--nope"]), /Unknown option/);
});

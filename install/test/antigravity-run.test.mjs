// run() drives the IDE's CLI and edits its settings; a tiny POSIX fake CLI and
// temp dirs exercise the whole flow without touching a real editor.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { run } from "../antigravity.mjs";

const skip = process.platform === "win32" ? "the fake IDE CLI is a POSIX script" : false;

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-run-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const agentDir = path.join(dir, "agent");
  fs.mkdirSync(path.join(agentDir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(agentDir, "bin", "pi-launcher.js"), "// launcher\n");
  const userDir = path.join(dir, "User");
  const stateFile = path.join(dir, "extensions.txt");
  const cli = path.join(dir, "antigravity-cli");
  fs.writeFileSync(
    cli,
    `#!/bin/sh\nstate="${stateFile}"\nif [ "$1" = "--list-extensions" ]; then cat "$state" 2>/dev/null || true\nelif [ "$1" = "--install-extension" ]; then echo "$2" > "$state"\nfi\n`,
  );
  fs.chmodSync(cli, 0o755);
  return { dir, agentDir, userDir, cli, settingsPath: path.join(userDir, "settings.json") };
}

test("run installs the extension, merges settings and is idempotent", { skip }, (t) => {
  const s = sandbox(t);
  const first = run({ cli: s.cli, userDir: s.userDir, agentDir: s.agentDir });
  assert.equal(first.extension.after, "0.17.3");
  assert.ok(first.changes.some((c) => /installed frostime\.frostpi/.test(c)));
  const settings = JSON.parse(fs.readFileSync(s.settingsPath, "utf8"));
  assert.equal(settings["frostpi.pi.executable"], path.join(s.agentDir, "bin", "pi-launcher.js"));
  assert.ok(settings["terminal.integrated.profiles.windows"]["Pi (SubQ harness)"]);
  assert.ok(fs.existsSync(path.join(s.agentDir, "state", "antigravity-setup.json")), "receipt written");
  assert.equal(first.backup, undefined, "nothing to back up on the first run");

  const second = run({ cli: s.cli, userDir: s.userDir, agentDir: s.agentDir });
  assert.deepEqual(second.changes, [], "a second run changes nothing");
});

test("a settings file with comments is left alone and a backup is taken when one exists", { skip }, (t) => {
  const s = sandbox(t);
  fs.mkdirSync(s.userDir, { recursive: true });
  fs.writeFileSync(s.settingsPath, '{ // a comment\n "editor.fontSize": 13\n}\n');
  const receipt = run({ cli: s.cli, userDir: s.userDir, agentDir: s.agentDir });
  assert.match(receipt.warnings.join("\n"), /comments or trailing commas/);
  assert.equal(fs.readFileSync(s.settingsPath, "utf8"), '{ // a comment\n "editor.fontSize": 13\n}\n');

  fs.writeFileSync(s.settingsPath, '{ "editor.fontSize": 13 }\n');
  const changed = run({ cli: s.cli, userDir: s.userDir, agentDir: s.agentDir });
  assert.ok(changed.backup && fs.existsSync(changed.backup), "the old settings are backed up");
});

test("--dry-run touches nothing", { skip }, (t) => {
  const s = sandbox(t);
  const receipt = run({ cli: s.cli, userDir: s.userDir, agentDir: s.agentDir, dryRun: true });
  assert.ok(receipt.changes.some((c) => c.startsWith("would install")));
  assert.equal(fs.existsSync(s.userDir), false, "no settings written");
  assert.equal(fs.existsSync(path.join(s.agentDir, "state", "antigravity-setup.json")), false, "no receipt");
});

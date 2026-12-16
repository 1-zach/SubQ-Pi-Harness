#!/usr/bin/env node
// Fake `srt` (anthropics/sandbox-runtime) for pi-rpc-worker tests. It sandboxes nothing: it
// records its argv and the settings file it was given to FAKE_SRT_LOG, then runs the command
// after `--` with inherited stdio and exits with its code, as `srt --settings <f> -- cmd` would.

import { spawn } from "node:child_process";
import fs from "node:fs";

const argv = process.argv.slice(2);
// Without a log target (e.g. collected by a bare `node --test` glob) do nothing.
if (!process.env.FAKE_SRT_LOG) process.exit(0);

const sep = argv.indexOf("--");
const own = sep === -1 ? argv : argv.slice(0, sep);
const command = sep === -1 ? [] : argv.slice(sep + 1);
const settingsAt = own.indexOf("--settings");
const settingsFile = settingsAt === -1 ? null : own[settingsAt + 1];
let settings = null;
try {
  settings = settingsFile ? JSON.parse(fs.readFileSync(settingsFile, "utf8")) : null;
} catch (err) {
  settings = { error: err.message };
}
fs.appendFileSync(process.env.FAKE_SRT_LOG, `${JSON.stringify({ own, command, settingsFile, settings })}\n`);
if (!command.length) process.exit(2);

const child = spawn(command[0], command.slice(1), { stdio: "inherit" });
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => child.kill(sig));
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));

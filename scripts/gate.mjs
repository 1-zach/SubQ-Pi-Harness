#!/usr/bin/env node
// node scripts/gate.mjs [--list] [--only <text>] [--keep-going]
//
// The project's checks have one machine-readable source of truth:
// .pi/settings.json `subqHarness.verify` (the same list the agent's verify
// tool runs). This entry point runs it, so a human, a hook or a CI job does
// not have to copy the list into another file and drift.
//
//   --list         print the commands and exit
//   --only <text>  run only the commands containing <text> (repeatable)
//   --keep-going   run every command instead of stopping at the first failure
//
// A drift test (scripts/test/gate.test.mjs) also fails when a test glob in the
// verify list is missing from .github/workflows/ci.yml.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SETTINGS = path.join(ROOT, ".pi", "settings.json");

/** The verify commands from a settings object, or [] when it defines none. */
export function readGate(settings) {
  const verify = settings?.subqHarness?.verify;
  return Array.isArray(verify) ? verify.filter((c) => typeof c === "string" && c.trim()) : [];
}

/** Keep the commands containing one of the `only` needles (all when none). */
export function selectCommands(commands, only = []) {
  if (!only.length) return commands;
  return commands.filter((c) => only.some((needle) => c.includes(needle)));
}

/**
 * Run the commands in order. `spawn` is injected for tests; it returns an exit
 * status. Stops at the first failure unless keepGoing. Returns the per-command
 * statuses in the order they ran.
 */
export function runCommands(commands, { spawn = (cmd) => spawnSync(cmd, { shell: true, stdio: "inherit" }).status ?? 1, keepGoing = false, onStart = () => {}, onEnd = () => {} } = {}) {
  const results = [];
  for (const command of commands) {
    onStart(command);
    const status = spawn(command);
    results.push({ command, status });
    onEnd(command, status);
    if (status !== 0 && !keepGoing) break;
  }
  return results;
}

function main(argv) {
  const only = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--only") only.push(argv[++i] ?? "");
  }
  const gate = selectCommands(readGate(JSON.parse(fs.readFileSync(SETTINGS, "utf8"))), only);
  if (argv.includes("--list")) {
    for (const command of gate) console.log(command);
    return 0;
  }
  if (!gate.length) {
    console.error(`gate: no verify commands in ${path.relative(process.cwd(), SETTINGS) || SETTINGS}`);
    return 2;
  }
  const started = Date.now();
  const results = runCommands(gate, {
    keepGoing: argv.includes("--keep-going"),
    onStart: (command) => console.log(`\n=== ${command}`),
    onEnd: (command, status) => console.log(status === 0 ? `--- PASS ${command}` : `--- FAIL (${status}) ${command}`),
  });
  const failed = results.filter((r) => r.status !== 0);
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`\ngate: ${results.length - failed.length}/${results.length} passed in ${seconds}s`);
  return failed.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));

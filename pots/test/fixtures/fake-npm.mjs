#!/usr/bin/env node
// A stand-in for npm in installer tests. It never installs anything and never touches the network.
//   FAKE_NPM_LOG      file that gets one JSON line per call: { "args": [...] }
//   FAKE_NPM_LATEST   what `npm view pi-durable-bot version` prints (default 0.9.1)
//   FAKE_NPM_INSTALLED  the pi-durable-bot version `npm ls -g` reports (default: not installed)
import fs from "node:fs";

const args = process.argv.slice(2);
if (process.env.FAKE_NPM_LOG) fs.appendFileSync(process.env.FAKE_NPM_LOG, `${JSON.stringify({ args })}\n`);
switch (args[0]) {
  case "view":
    process.stdout.write(`${process.env.FAKE_NPM_LATEST ?? "0.9.1"}\n`);
    break;
  case "ls":
    if (process.env.FAKE_NPM_INSTALLED) {
      process.stdout.write(JSON.stringify({ name: "lib", dependencies: { "pi-durable-bot": { version: process.env.FAKE_NPM_INSTALLED } } }));
    } else {
      process.stdout.write(JSON.stringify({ name: "lib", dependencies: {} }));
      process.exitCode = 1; // what npm does when the package is missing
    }
    break;
  case "install":
    process.stdout.write("fake npm: install recorded, nothing installed\n");
    break;
  default:
    process.stderr.write(`fake npm: unsupported ${args.join(" ")}\n`);
    process.exitCode = 1;
}

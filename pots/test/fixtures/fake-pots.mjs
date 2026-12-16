#!/usr/bin/env node
// A stand-in for `pots` in tests. It never starts or touches a real Pots.
//   FAKE_POTS_LOG       file that gets one JSON line per call: { "args": [...] }
//   FAKE_POTS_FAIL_IDS  comma-separated wake ids that fail with exit code 1
import fs from "node:fs";

const args = process.argv.slice(2);
if (process.env.FAKE_POTS_LOG) fs.appendFileSync(process.env.FAKE_POTS_LOG, `${JSON.stringify({ args })}\n`);
if (args[0] !== "wake") {
  process.stderr.write(`fake pots: unsupported command ${args[0]}\n`);
  process.exit(1);
}
const at = args.indexOf("--id");
const id = at >= 0 ? args[at + 1] : undefined;
const failing = (process.env.FAKE_POTS_FAIL_IDS ?? "").split(",").filter(Boolean);
if (id && failing.includes(id)) {
  process.stderr.write(`fake pots: refusing ${id}\n`);
  process.exit(1);
}
process.stdout.write(`${JSON.stringify({ id: 1, repeated: false })}\n`);

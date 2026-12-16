#!/usr/bin/env node
// A stand-in for `gh` in tests. No network.
//   FAKE_GH_FIXTURE  JSON file: { "notifications": [...], "resources": { "<api url>": {...} } }
//   FAKE_GH_LOG      file that gets one JSON line per call: { "args": [...] }
// It understands `gh api -X GET "notifications?since=...&per_page=..&page=.."` (GitHub's filter: updated_at after
// since, newest first, paged) and `gh api <https://api.github.com/...>` for resources in the fixture.
import fs from "node:fs";

const args = process.argv.slice(2);
if (process.env.FAKE_GH_LOG) fs.appendFileSync(process.env.FAKE_GH_LOG, `${JSON.stringify({ args })}\n`);
const fixture = JSON.parse(fs.readFileSync(process.env.FAKE_GH_FIXTURE, "utf8"));

if (args[0] !== "api") {
  process.stderr.write(`fake gh: unsupported command ${args.join(" ")}\n`);
  process.exit(1);
}
const target = args.slice(1).find((a) => a.startsWith("notifications") || a.startsWith("https://"));
if (!target) {
  process.stderr.write("fake gh: no endpoint\n");
  process.exit(1);
}

if (target.startsWith("notifications")) {
  if (fixture.failNotifications) {
    process.stderr.write("HTTP 401: Bad credentials\n");
    process.exit(1);
  }
  const query = new URLSearchParams(target.split("?")[1] ?? "");
  const since = query.get("since") ? Date.parse(query.get("since")) : -Infinity;
  const perPage = Number(query.get("per_page") ?? 50);
  const page = Number(query.get("page") ?? 1);
  const list = (fixture.notifications ?? [])
    .filter((n) => Date.parse(n.updated_at) > since)
    .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
  process.stdout.write(JSON.stringify(list.slice((page - 1) * perPage, page * perPage)));
  process.exit(0);
}

const resource = fixture.resources?.[target];
if (!resource) {
  process.stderr.write("gh: Not Found (HTTP 404)\n");
  process.exit(1);
}
process.stdout.write(JSON.stringify(resource));

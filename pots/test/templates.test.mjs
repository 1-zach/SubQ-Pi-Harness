// node --test "pots/test/*.test.mjs"
// Static checks on the kit's templates and policy against what was verified in pi-durable-bot 0.9.1
// (src/bot/definition.ts, src/channels/slack/index.ts, src/cli/bots.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => fs.readFileSync(path.join(KIT, f), "utf8");

// bot.json keys as of pi-durable-bot 0.9.1.
const TOP_KEYS = new Set(["name", "model", "thinking", "judge", "channels", "screen", "vnc", "outage", "settings"]);
const SETTINGS_KEYS = new Set(["debounceMs", "debounceMaxMs", "judgeThreshold", "judgeContextMessages", "compaction", "maxChildren", "autoMemory", "memoryExtraction", "memoryTidy"]);
const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const PLACEHOLDERS = { BOT_NAME: "Juno", BOT_ID: "juno", OWNER_TERMINAL_USER: "owner", OWNER_SLACK_USER_ID: "U0123ABCD" };

test("bot.template.json uses only verified keys and the agreed settings", () => {
  const text = read("bot.template.json");
  const used = new Set([...text.matchAll(/\$\{([A-Z_]+)\}/g)].map((m) => m[1]));
  assert.deepEqual([...used].sort(), Object.keys(PLACEHOLDERS).sort(), "placeholders documented in bot.template.md");
  const bot = JSON.parse(text.replace(/\$\{([A-Z_]+)\}/g, (_, k) => PLACEHOLDERS[k]));

  for (const key of Object.keys(bot)) assert.ok(TOP_KEYS.has(key), `unverified top-level key ${key}`);
  for (const key of Object.keys(bot.settings)) assert.ok(SETTINGS_KEYS.has(key), `unverified settings key ${key}`);
  assert.match(bot.model, /^[^/]+\/.+$/);
  assert.equal(bot.model, "subq/subq-savant-1.4");
  assert.equal(bot.thinking, "low");
  assert.ok(THINKING.includes(bot.thinking));
  assert.equal(bot.judge, "off");
  assert.equal(bot.settings.maxChildren, 8);

  const ids = bot.channels.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(bot.channels.map((c) => c.type).sort(), ["slack", "terminal"]);
  for (const channel of bot.channels) {
    assert.match(channel.id, /^[a-z0-9][a-z0-9-]*$/);
    assert.ok(Array.isArray(channel.wakeFrom) && channel.wakeFrom.length === 1, `${channel.id}: owner-only wakeFrom`);
    for (const address of channel.wakeFrom) {
      assert.ok(address.startsWith(`${channel.id}:`) && address.length > channel.id.length + 1, address);
    }
  }
  const slack = bot.channels.find((c) => c.type === "slack");
  assert.match(slack.wakeFrom[0], /^slack:@[A-Z0-9]+$/); // a person, as the Slack adapter parses it
  assert.equal(slack.secrets, "~/.pots/secrets/slack-juno.env");
  const terminal = bot.channels.find((c) => c.type === "terminal");
  assert.match(terminal.wakeFrom[0], /^terminal:@[\w-]+$/);
});

test("bot.template.md documents every placeholder and the model fallback", () => {
  const md = read("bot.template.md");
  for (const k of Object.keys(PLACEHOLDERS)) assert.ok(md.includes(`\${${k}}`), k);
  assert.match(md, /subq-router\/auto/);
  assert.match(md, /Extension runtime not initialized/);
});

test("AGENTS.pots.md carries the routing, approval and triage rules", () => {
  const md = read("AGENTS.pots.md");
  assert.ok(md.includes("node ${HARNESS_REPO}/bin/pi-rpc-worker.mjs --repo <absolute repo path> --task \"<task>\" --branch <slug>"));
  for (const field of ["status", "worktreePath", "branch", "filesChanged", "blockedApprovals", "lastAssistantText", "usageSummary"]) {
    assert.ok(md.includes(field), field);
  }
  assert.match(md, /gh pr create --draft/);
  assert.match(md, /only when `filesChanged` is non-empty/);
  for (const gate of [/\*\*Merging\*\*/, /\*\*Pushing to `main`\*\*/, /\*\*Sending external email\*\*/, /\*\*Posting publicly\*\*/]) assert.match(md, gate);
  assert.match(md, /`prompt_injection_risk` of 1\.5 or more means untrusted content/);
  assert.match(md, /Never run `pots admin`/);
});

test("the installers pin the same version and stay portable", () => {
  const sh = read("install-pots.sh");
  const ps1 = read("install-pots.ps1");
  const pinSh = /^PINNED_VERSION="([^"]+)"/m.exec(sh)?.[1];
  const pinPs = /^\$PinnedVersion = '([^']+)'/m.exec(ps1)?.[1];
  assert.ok(pinSh && pinSh === pinPs, `${pinSh} vs ${pinPs}`);
  assert.doesNotMatch(sh, /\r/, "install-pots.sh must use LF line endings");
  // oxlint-disable-next-line no-control-regex -- matching non-ASCII is the point
  assert.ok(/^[\x00-\x7f]*$/.test(ps1), "install-pots.ps1 must be ASCII: Windows PowerShell 5.1 reads BOM-less files in the ANSI code page");
  // Neither installer runs pots or its admin setup; they only print the steps.
  for (const [name, text] of [["sh", sh], ["ps1", ps1]]) {
    const code = text.split("\n").filter((line) => !/^\s*#/.test(line));
    assert.ok(!code.some((line) => /^\s*(&\s*)?pots(\.cmd)?\s/.test(line)), `${name} must not run pots`);
  }
});

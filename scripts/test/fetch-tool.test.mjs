// node --test scripts/test/*.test.mjs
// The CI tool fetcher is the only thing between a release download and PATH,
// so prove the pin table is complete and a wrong digest is refused.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { pinFor, platformKey, sha256, verify } from "../ci/fetch-tool.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const tools = JSON.parse(fs.readFileSync(path.resolve(here, "..", "ci", "tools.json"), "utf8"));

test("every pinned tool has a Linux and Windows x64 build with a sha256 and an https URL for its version", () => {
  for (const [name, tool] of Object.entries(tools)) {
    if (name.startsWith("_")) continue;
    assert.ok(tool.version, `${name} has a version`);
    for (const key of ["linux-x64", "win32-x64"]) {
      const pin = pinFor(tools, name, key);
      assert.match(pin.sha256, /^[0-9a-f]{64}$/);
      assert.ok(pin.url.startsWith("https://github.com/"), `${name} ${key} downloads from GitHub releases`);
      assert.ok(pin.url.includes(tool.version), `${name} ${key} URL matches version ${tool.version}`);
    }
  }
});

test("unknown tools and platforms are refused", () => {
  assert.throws(() => pinFor(tools, "nope", "linux-x64"), /unknown tool/);
  assert.throws(() => pinFor(tools, "trivy", "darwin-arm64"), /no pinned trivy build/);
});

test("verify accepts the right digest and refuses any other", () => {
  const buf = Buffer.from("pinned release bytes");
  assert.equal(verify(buf, sha256(buf)), sha256(buf));
  assert.throws(() => verify(buf, "0".repeat(64), "x.tar.gz"), /sha256 mismatch/);
});

test("platformKey matches the tools.json key shape", () => {
  assert.equal(platformKey("linux", "x64"), "linux-x64");
  assert.equal(platformKey("win32", "x64"), "win32-x64");
});

test("a per-platform member (target-triple binary name) is carried through the pin", () => {
  assert.equal(pinFor(tools, "oxlint", "linux-x64").member, "oxlint-x86_64-unknown-linux-gnu");
  assert.equal(pinFor(tools, "oxlint", "win32-x64").member, undefined, "the Windows archive already has oxlint.exe");
});

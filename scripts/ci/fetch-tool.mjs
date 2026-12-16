#!/usr/bin/env node
// Download a pinned release binary listed in scripts/ci/tools.json, verify its
// sha256 BEFORE unpacking, and put it on PATH for later workflow steps.
//
//   node scripts/ci/fetch-tool.mjs <tool> [destRoot]
//
// destRoot defaults to $RUNNER_TEMP (or the OS temp dir). The archive goes into
// a fresh empty directory under it. On success the binary's directory is
// appended to $GITHUB_PATH (when set) and its full path is printed.
// Used instead of vendor GitHub Actions on purpose: trivy's action was hit by a
// supply-chain incident in 2026, so binaries are pinned by checksum here.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

export function platformKey(platform = process.platform, arch = process.arch) {
  return `${platform}-${arch}`;
}

export function pinFor(tools, name, key = platformKey()) {
  const tool = tools[name];
  if (!tool) throw new Error(`unknown tool "${name}" (known: ${Object.keys(tools).filter((k) => !k.startsWith("_")).join(", ")})`);
  const pin = tool[key];
  if (!pin) throw new Error(`no pinned ${name} build for ${key}`);
  if (!/^[0-9a-f]{64}$/.test(pin.sha256)) throw new Error(`${name} ${key}: sha256 is not a 64-char hex digest`);
  return { ...pin, version: tool.version, bin: tool.bin };
}

export function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

export function verify(buf, expected, label = "download") {
  const got = sha256(buf);
  if (got !== expected) throw new Error(`${label}: sha256 mismatch (expected ${expected}, got ${got})`);
  return got;
}

function findFile(dir, names) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const hit = findFile(p, names);
      if (hit) return hit;
    } else if (names.includes(entry.name)) return p;
  }
  return null;
}

async function main() {
  const [name, destRoot = process.env.RUNNER_TEMP || os.tmpdir()] = process.argv.slice(2);
  if (!name) {
    console.error("usage: fetch-tool.mjs <tool> [destRoot]");
    process.exit(2);
  }
  const tools = JSON.parse(fs.readFileSync(path.join(here, "tools.json"), "utf8"));
  const pin = pinFor(tools, name);
  const res = await fetch(pin.url, { redirect: "follow" });
  if (!res.ok) throw new Error(`GET ${pin.url}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  verify(buf, pin.sha256, path.basename(pin.url));

  fs.mkdirSync(destRoot, { recursive: true });
  const dir = fs.mkdtempSync(path.join(path.resolve(destRoot),`${name}-${pin.version}-`));
  const archive = path.join(dir, path.basename(new URL(pin.url).pathname));
  fs.writeFileSync(archive, buf);
  // Windows: call the system bsdtar by full path (it reads .zip); a GNU tar from
  // Git for Windows may come first on PATH and cannot. Linux archives are .tar.gz.
  const tar =
    process.platform === "win32" ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
  execFileSync(tar, ["-xf", archive, "-C", dir], { stdio: "inherit" });
  fs.rmSync(archive);

  const wanted = process.platform === "win32" ? [`${pin.bin}.exe`] : [pin.bin];
  // Some releases name the binary after the target triple: `member` says which
  // file to take, and it is copied to the canonical name the workflow calls.
  let exe = findFile(dir, pin.member ? [pin.member] : wanted);
  if (!exe) throw new Error(`${pin.member ?? pin.bin} not found in ${path.basename(pin.url)}`);
  if (pin.member) {
    const canonical = path.join(path.dirname(exe), wanted[0]);
    fs.copyFileSync(exe, canonical);
    exe = canonical;
  }
  if (process.platform !== "win32") fs.chmodSync(exe, 0o755);
  if (process.env.GITHUB_PATH) fs.appendFileSync(process.env.GITHUB_PATH, path.dirname(exe) + os.EOL);
  console.log(`${name} ${pin.version} sha256 ok -> ${exe}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`fetch-tool: ${err.message}`);
    process.exit(1);
  });
}

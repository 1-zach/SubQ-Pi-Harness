#!/usr/bin/env node
// Secret scan for the repo. Default: staged files (pre-commit).
//   --all       every tracked file
//   --history   every commit on every branch (run before publishing)
// Exits 1 and lists matches (redacted) when anything looks like a secret.
import { execFileSync } from "node:child_process";

const PATTERNS = [
  ["Anthropic key", /sk-ant-[A-Za-z0-9_-]{10,}/],
  ["OpenAI-style key", /\bsk-[A-Za-z0-9_-]{20,}/],
  ["GitHub token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/],
  ["Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{20,}/],
  ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
  // Temporary/STS credentials (ASIA, ABIA, ACCA) are the ones that leak from CI.
  ["AWS temporary access key", /\b(?:ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/],
  ["GitLab token", /\bglpat-[A-Za-z0-9_-]{20,}/],
  ["npm token", /\bnpm_[A-Za-z0-9]{36}\b/],
  ["Hugging Face token", /\bhf_[A-Za-z0-9]{30,}/],
  ["Stripe live key", /\b(?:sk|rk)_live_[A-Za-z0-9]{20,}/],
  // A webhook URL has no long mixed-case run, so the entropy check cannot see it.
  ["Slack webhook", /hooks\.slack\.com\/services\/[A-Z0-9]{8,}\/[A-Z0-9]{8,}\/[A-Za-z0-9]{20,}/],
  ["Private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["Literal apiKey", /"apiKey"\s*:\s*"(?!\$|!|\{\{)[A-Za-z0-9_\-.]{24,}"/],
  ["Literal auth key", /"key"\s*:\s*"[A-Za-z0-9_\-.]{32,}"/],
];
const FORBIDDEN_FILES = /(^|\/)(auth\.json|\.env(\.[\w.-]+)?|id_(rsa|ed25519|ecdsa)|[^/]+\.(pem|p12|pfx))$/;

// Entropy check (gitleaks/detect-secrets style): a long random-looking token with
// upper, lower and digits. Markdown is excluded (link fragments look random) and the
// threshold is high enough that hex hashes (max 4 bits/char) never match.
const ENTROPY_MIN = 4.5;
const ENTROPY_LEN = 24;
function shannonEntropy(text) {
  const counts = new Map();
  for (const ch of text) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / text.length;
    h -= p * Math.log2(p);
  }
  return h;
}
function entropyHit(line) {
  for (const m of line.matchAll(/[A-Za-z0-9+/_=-]{24,}/g)) {
    const token = m[0];
    if (token.length < ENTROPY_LEN) continue;
    // go.sum entries are "h1:<base64 sha256>" module checksums: hashes, not secrets.
    if (line.slice(Math.max(0, m.index - 3), m.index) === "h1:") continue;
    if (!/[0-9]/.test(token) || !/[a-z]/.test(token) || !/[A-Z]/.test(token)) continue;
    if (shannonEntropy(token) >= ENTROPY_MIN) return token;
  }
  return undefined;
}
const entropyEligible = (file) => !file.endsWith(".md");
const git = (...a) => execFileSync("git", a, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
const mode = process.argv.includes("--history") ? "history" : process.argv.includes("--all") ? "all" : "staged";
const findings = [];
const scan = (where, text) => {
  for (const [label, re] of PATTERNS) {
    const m = re.exec(text);
    if (m) findings.push(`${where}: ${label} (${m[0].slice(0, 6)}…)`);
  }
  if (!entropyEligible(where)) return;
  for (const line of text.split("\n")) {
    const token = entropyHit(line);
    if (token) findings.push(`${where}: high-entropy string (${token.slice(0, 6)}…, ${shannonEntropy(token).toFixed(2)} bits/char)`);
  }
};
// Test fixtures and datasets that intentionally contain key-shaped or random-looking
// strings: the scanner's own tests, and LoCoBench's verbatim OSS code (a go.sum
// h1: base64 module checksum is 4.97 bits/char and is not a credential).
const ALLOW = new Set(["install/test/merge-config.test.mjs", "scripts/scan-secrets.mjs", "scripts/test/scan-secrets.test.mjs", "evals/fixtures/datasets/locobench-small.json"]);

if (mode === "history") {
  for (const f of git("log", "--all", "--name-only", "--format=").split("\n").filter(Boolean)) if (FORBIDDEN_FILES.test(f)) findings.push(`${f}: forbidden file in history`);
  for (const sha of git("rev-list", "--all").split("\n").filter(Boolean)) {
    const diff = git("show", "--format=", "--unified=0", sha);
    let file = "";
    for (const line of diff.split("\n")) {
      if (line.startsWith("+++ b/")) file = line.slice(6);
      else if (line.startsWith("+") && !ALLOW.has(file)) scan(`${sha.slice(0, 8)} ${file}`, line);
    }
  }
} else {
  // ACMR: a renamed file (R) can carry a newly added secret, so it must be scanned too.
  const files = (mode === "all" ? git("ls-files") : git("diff", "--cached", "--name-only", "--diff-filter=ACMR")).split("\n").filter(Boolean);
  for (const f of files) {
    if (FORBIDDEN_FILES.test(f)) findings.push(`${f}: forbidden file`);
    if (ALLOW.has(f)) continue;
    let text = "";
    try {
      // The index, not HEAD: a staged new file or a staged edit must be scanned
      // too (HEAD silently skipped both, which is a false negative in a gate).
      text = git("show", `:${f}`);
    } catch {
      continue;
    }
    scan(f, text);
  }
}
if (findings.length) {
  console.error(`Secret scan (${mode}) found ${findings.length} problem(s):\n  ${findings.join("\n  ")}`);
  process.exit(1);
}
console.log(`Secret scan (${mode}): clean.`);

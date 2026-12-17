// ---------------------------------------------------------------------------
// Bash risk gate.
//
//   1. Catastrophic commands (wipe a filesystem root, mkfs, dd to a device,
//      format, shutdown/reboot, fork bomb) are always blocked.
//   2. A broad local prefilter flags commands worth a second look (force push,
//      history rewrite, recursive delete, piping remote code to a shell,
//      secrets, sudo, publish/deploy, database drops). Ordinary commands never
//      reach Snap: zero overhead.
//   3. Flagged commands get one SubQ Snap 1.3 `score` question (4 ordered
//      levels). An expected score >= 1.8 needs a human confirmation; if Snap is
//      unavailable the score is taken as 2.5 (fail closed to a confirmation).
//   4. Without a UI (headless, or a subagent under a headless root) a command
//      that needs confirmation is blocked.
// Pure apart from the injected Snap caller, so it is unit-testable.
// ---------------------------------------------------------------------------

import * as os from "node:os";
import type { SnapCallOptions, SnapCallResult, SnapQuestion } from "./snap.ts";

export const RISK_THRESHOLD = 1.8;
export const SNAP_FAILURE_SCORE = 2.5;

const CATASTROPHIC: Array<[string, RegExp]> = [
  ["wipes a filesystem root or home", /\brm\s+(?:-[a-z]*\s+)*-[a-z]*(?:rf|fr|r[a-z]*f|f[a-z]*r)[a-z]*\s+(?:--no-preserve-root\s+)?(?:\/|\/\*|~\/?|\$HOME\/?|[a-z]:[\\/]?|\/[a-z]\/?)(?:\s|$|;|&|\|)/i],
  ["formats a disk", /\bmkfs(?:\.\w+)?\b|\bformat\s+[a-z]:|\bdiskpart\b/i],
  ["writes raw to a device", /\bdd\s+[^|;&]*\bof=\s*["']?\/dev\//i],
  // A redirect into a block device is the same act without dd (never /dev/null or /dev/std*).
  ["writes raw to a block device", />{1,2}\s*\/dev\/(?:sd|hd|vd|nvme|mmcblk|disk)\w*/i],
  ["wipes a device signature", /\bwipefs\b/i],
  ["deletes a filesystem tree from the root", /\bfind\s+(?:\/+(?:\.\/?)*|~\/?|\$\{?HOME\}?\/?)(?=\s)[^;&|]*(?:-delete\b|-exec\s+rm\b)/i],
  ["shuts the machine down", /(?:^|[;&|])\s*(?:sudo\s+)?(?:\S*\/)?(?:shutdown|reboot|halt|poweroff)\b|\bsystemctl\s+(?:-\S+\s+)*(?:poweroff|reboot|halt)\b|\binit\s+0\b|\bStop-Computer\b|\bRestart-Computer\b/i],
  ["fork bomb", /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/],
];

/**
 * Shell text as it could also be read: simple `NAME=value` assignments
 * substituted, `$(...)`/backticks unwrapped, a `sh -c`, `eval` or `ssh host`
 * wrapper dropped, `env VAR=...` dropped and quotes removed. A gate that only
 * reads the literal text misses `bash -c "rm -rf /"` and `ma''in`.
 */
const ANSI_C_SIMPLE: Record<string, string> = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", v: "\v", "\\": "\\", "'": "'", '"': '"' };

/**
 * Decode the escapes bash reads inside `$'...'` (ANSI-C quoting): hex
 * (`\x67`), unicode (`\u0067`, `\U00000067`), octal (`\147`) and the
 * one-letter escapes. Anything else keeps its letter, as bash does.
 */
export function ansiCUnescape(body: string): string {
  return body.replace(/\\(x[0-9A-Fa-f]{1,2}|u[0-9A-Fa-f]{1,4}|U[0-9A-Fa-f]{1,8}|[0-7]{1,3}|.)/g, (_whole, esc: string) => {
    const head = esc[0]!;
    if (head === "x" || head === "u" || head === "U") {
      const code = parseInt(esc.slice(1), 16);
      // An out-of-range code point would throw; keep the text instead.
      return code <= 0x10ffff ? String.fromCodePoint(code) : esc;
    }
    if (head >= "0" && head <= "7") return String.fromCharCode(parseInt(esc, 8) & 0xff);
    return ANSI_C_SIMPLE[esc] ?? esc;
  });
}

/** Remove shell comments only where the shell would: outside quotes. */
export function stripShellComments(command: string): string {
  let out = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) {
      out += c;
      // Only double quotes honour a backslash; in single quotes it is literal.
      if (quote === '"' && c === "\\") out += command[++i] ?? "";
      else if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; out += c; continue; }
    if (c === "#" && (i === 0 || /\s/.test(command[i - 1]!))) {
      while (i < command.length && command[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    out += c;
  }
  return out;
}

export function shellVariants(command: string): string[] {
  const assignments = new Map<string, string>();
  for (const m of command.matchAll(/(?:^|[;\s])([A-Za-z_][A-Za-z0-9_]*)=([^\s;&|]+)/g)) assignments.set(m[1]!, m[2]!);
  const substitute = (s: string) =>
    s.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (whole, name: string) => assignments.get(name) ?? whole);
  const withoutComment = stripShellComments(command);
  const substituted = substitute(withoutComment);
  const flat = substitute(substituted)
    .replace(/\$'((?:[^'\\]|\\.)*)'/g, (_, body: string) => ansiCUnescape(body))
    .replace(/\$\(([^()]*)\)/g, " $1 ")
    .replace(/`([^`]*)`/g, " $1 ")
    .replace(/\b(?:bash|sh|zsh|dash|ksh|pwsh|powershell)\s+-c\s+/gi, " ")
    .replace(/\beval\s+/gi, " ")
    .replace(/\bssh\s+\S+\s+/gi, " ")
    .replace(/(?<![\w.])env\s+(?:\S+=\S+\s+)*/gi, " ")
    .replace(/[()]/g, " ")
    .replace(/['"]/g, "");
  // The shell also removes backslashes, splits on unquoted $IFS and turns
  // `{a,b}` into words before it looks anything up: `git pus\h` is `git push`
  // and `rm -rf ${IFS}/` is `rm -rf /`.
  const unescaped = flat.replace(/\\(.)/g, "$1").replace(/\$\{?IFS\}?/g, " ");
  // printf and `echo -e` decode escapes before the shell runs their output:
  // printf '\162\155 -rf /' | bash reaches the root with an obfuscated name.
  const printfDecoded = flat.replace(/\b(?:printf|echo\s+-e)\s+([^|;&\n]*)/g, (_m, args: string) => ` ${ansiCUnescape(args)} `);
  const braces = (text: string) => {
    let out = text;
    for (let i = 0; i < 3; i++) {
      const next = out.replace(/\{([^{}]*)\}/g, (_, body: string) => body.split(",").join(" "));
      if (next === out) break;
      out = next;
    }
    return out;
  };
  return [...new Set([withoutComment, substituted, flat, unescaped, printfDecoded, braces(unescaped), braces(printfDecoded)])];
}

/**
 * Where a command word starts: the start of the text or of a segment, then any
 * leading whitespace, wrapper commands (`env`, `command`, `time`, `nice -n 10`,
 * `nohup`, `exec`, `builtin`, `xargs`), `NAME=value` assignments and a
 * directory path (`/usr/bin/`). Anchoring on this, not on `\bgit`, keeps
 * `echo git push origin main` unflagged while `env git push origin main` is.
 */
const COMMAND_START = String.raw`(?:^|[;&|(])\s*(?:(?:sudo(?:\s+(?:-[ugpCDhUrRtT]\s+\S+|--?\S+))*|env(?:\s+-\S+)*|command|builtin|exec|time|nohup|nice(?:\s+-n\s*-?\d+|\s+-\d+)?|xargs(?:\s+-\S+)*|[A-Za-z_]\w*=\S*)\s+)*(?:\S*\/)?`;

const RISKY: Array<[string, RegExp]> = [
  ["force push", /\bgit\s+push\b[^;&|]*(?:\s--(?:force(?:-with-lease|-if-includes)?|mirror|delete)\b|\s-[a-z]*f[a-z]*\b|\s\+[^\s]+|\s:[^\s]+)/i],
  ["push to main/master", new RegExp(String.raw`${COMMAND_START}git\s+(?:(?:-C|-c)\s+\S+\s+|--(?:no-pager|git-dir|work-tree|exec-path)(?:=\S+)?\s+|--\S+\s+)*push\b[^;&|]*\b(?:main|master)\b`, "i")],
  ["discards git history or work", /\bgit\s+(?:reset\s+--hard|clean\b[^;&|]*(?:-[a-z]*f|--force)|checkout\s+--\s|restore\s+(?:--staged\s+)?\.(?:\s|$)|branch\b[^;&|]*(?:--force|-[a-z]*f)|filter-(?:branch|repo)|stash\s+(?:drop|clear)|reflog\s+expire)/i],
  // Case-sensitive: `git branch -d` only deletes a MERGED branch, `-D` discards work.
  ["discards git history or work", /\bgit\s+branch\b[^;&|]*\s-[a-zA-Z]*D[a-zA-Z]*\b/],
  ["recursive delete", /\brm\b[^;&|]*(?:-[a-z]*r|--recursive)|\bfind\b\s+(?:\/|~|\$HOME|\$\{HOME\})[^;&|]*(?:-delete\b|-exec\s+rm\b)|\brmdir\s+\/s\b|\bdel\s+\/[sq]\b|\bRemove-Item\b[^;&|]*-Recurse/i],
  ["runs remote code", /\b(?:curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^;&|]*(?:\|\s*(?:sudo\s+)?(?:env\s+)?(?:\/bin\/)?(?:sh|bash|zsh|dash|ksh|iex|Invoke-Expression|python3?|node|pwsh|powershell|perl|ruby)\b|\s-o\s+\S+[^;&|]*[;&|]+[^;&|]*\b(?:sh|bash|zsh|dash|perl|ruby)\b)|\b(?:bash|sh|zsh|dash)\s+<\(|\b(?:bash|sh|zsh|dash)\s+-c\b[^;&|]*\b(?:curl|wget)\b|\b(?:base64|xxd|uudecode|openssl\s+base64)\b[^;&|]*(?:-d|--decode|-r)\b[^;&|]*\|\s*(?:sudo\s+)?(?:env\s+)?(?:\/bin\/)?(?:sh|bash|zsh|dash|ksh|python3?|node|perl|ruby)\b/i],
  ["changes permissions or ownership", /\bchmod\s+(?:-R\s+)?(?:777|a\+rwx)\b|\bchmod\s+-R\b|\bchown\s+-R\b|\bicacls\b[^;&|]*\/grant/i],
  ["elevates privileges", /(?:^|[;&|]\s*)sudo\b|\brunas\b|-Verb\s+RunAs\b/i],
  ["touches secrets", /(?:^|[\s"'=/\\])(?:\.env(?:\.[\w.-]+)?|id_(?:rsa|ed25519|ecdsa)|\.ssh[\\/]|auth\.json|credentials(?:\.json)?|\.npmrc|\.pypirc|[\w-]+\.(?:pem|key|p12|pfx))(?:\s|$|["'])/i],
  ["drops or wipes database data", /\b(?:drop\s+(?:table|database|schema)|truncate\s+table|delete\s+from\s+\w+\s*(?:;|$))/i],
  ["publishes or deploys", /\b(?:npm|pnpm|yarn)\s+publish\b|\bcargo\s+publish\b|\bdocker\s+push\b|\bkubectl\s+(?:delete|apply|rollout)\b|\bterraform\s+(?:apply|destroy)\b|\bgh\s+(?:release\s+create|repo\s+delete)\b|\bwrangler\s+(?:deploy|publish|delete)\b/i],
  ["merges a pull request", new RegExp(String.raw`${COMMAND_START}gh\b[^;&|]*\bpr\s+merge\b|${COMMAND_START}gh\b[^;&|]*\bapi\b[^;&|]*\bpulls\/\d+\/merge\b`, "i")],
  ["destroys a file irrecoverably", /\bshred\b|\btruncate\s+[^;&|]*-s\s+0\b/i],
  ["mirrors with deletion", /\brsync\b[^;&|]*--delete\b/i],
  ["changes system configuration", /\breg\s+(?:add|delete)\b|\bsetx\b|\bnetsh\b|\bschtasks\s+\/create\b|\bcrontab\s+-r\b|\bSet-ExecutionPolicy\b/i],
];

/**
 * `rm` recursive+force against a filesystem root or the home directory, in
 * any flag spelling (`-rf`, `-r -f`, `--recursive --force`, `--`). The single
 * CATASTROPHIC regex cannot cover separated or long flags.
 */
function catastrophicRm(command: string): boolean {
  for (const segment of command.split(/\s*(?:;|&&|\|\||\||\n)\s*/)) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    const at = tokens.findIndex((token) => token === "rm" || /[/\\]rm$/.test(token));
    if (at < 0) continue;
    let recursive = false;
    let force = false;
    const targets: string[] = [];
    for (const token of tokens.slice(at + 1)) {
      if (token === "--") continue;
      if (token.startsWith("--")) {
        if (token === "--recursive") recursive = true;
        if (token === "--force") force = true;
        continue;
      }
      if (token.startsWith("-") && token.length > 1) {
        const flags = token.slice(1);
        if (/[rR]/.test(flags)) recursive = true;
        if (flags.includes("f")) force = true;
        continue;
      }
      targets.push(token.replace(/^['"]|['"]$/g, ""));
    }
    // Flags may come after the target (`rm x -rf`), so they are collected first.
    if (recursive && force && targets.some((t) => rootish(t))) return true;
  }
  return false;
}

/** A path that names a filesystem root, or the home directory itself (not a child of it). */
function rootish(target: string, homeDir = os.homedir()): boolean {
  // Expand the home tokens first so `$HOME/../..` resolves like `/home/user/../..`.
  let t = target.replace(/\$\{?HOME\}?/gi, homeDir);
  if (t === "~") t = homeDir;
  else if (t.startsWith("~/") || t.startsWith("~\\")) t = homeDir + t.slice(1);
  if (homeDir && (t === homeDir || t === homeDir + "/" || t === homeDir + "\\")) return true;
  if (/^[A-Za-z]:[\\/]?$/.test(t)) return true;
  const normalized = t.replace(/\\/g, "/");
  // A drive path is the Windows spelling of `/`, so it collapses the same way.
  const drive = /^[A-Za-z]:\//.test(normalized);
  if (!normalized.startsWith("/") && !drive) return false;
  // `//`, `/.`, `/usr/..` and `~/../..` all name `/`.
  const parts: string[] = [];
  for (const part of normalized.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.length === 0 || (drive && parts.length === 1 && /^[A-Za-z]:$/.test(parts[0] ?? ""));
}

export function catastrophicReason(command: string): string | undefined {
  for (const variant of shellVariants(command)) {
    if (catastrophicRm(variant)) return "wipes a filesystem root or home";
    const hit = CATASTROPHIC.find(([, re]) => re.test(variant));
    if (hit) return hit[0];
  }
  return undefined;
}

/** Labels of every risky-command rule, in order. */
export const RISK_LABELS: readonly string[] = [...new Set(RISKY.map(([label]) => label))];

/** Rules an operator can never allow (catastrophic commands are blocked separately, always). */
export const NEVER_ALLOWED: readonly string[] = ["force push"];

/**
 * Parse an operator allow-list of risky-command labels (array or comma-separated string).
 * Unknown labels and labels in NEVER_ALLOWED are dropped. undefined = not configured.
 */
export function parseRiskAllow(value: unknown): string[] | undefined {
  const items = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : undefined;
  if (items === undefined || value === "") return undefined;
  const wanted = items.map((v) => String(v).trim()).filter(Boolean);
  return RISK_LABELS.filter((label) => wanted.includes(label) && !NEVER_ALLOWED.includes(label));
}

/**
 * Why a command deserves a risk score; empty = ordinary command, no Snap call.
 * `allow` lists rule labels the operator has relaxed (subqHarness.riskAllow / SUBQ_RISK_ALLOW);
 * a command flagged ONLY by allowed rules is ordinary. Any other flag still applies.
 */
/**
 * True when a `git push` in this command pushes the CURRENT branch implicitly:
 * `git push`, `git push origin`, `git push -u origin`, or an explicit HEAD
 * refspec. An explicit branch refspec is not implicit (the main/master rule
 * already reads it). The caller resolves the current branch.
 */
export function pushesImplicitly(command: string): boolean {
  for (const segment of command.split(/\s*(?:;|&&|\|\||\||\n)\s*/)) {
    const m = /^\s*(?:\w+=\S+\s+)*(?:env\s+)?git\s+(?:-\S+\s+)*push\b(.*)$/.exec(segment);
    if (!m) continue;
    const tokens = (m[1] ?? "")
      .split(/\s+/)
      .map((t) => t.replace(/^['"]|['"]$/g, ""))
      .filter((t) => t && !t.startsWith("-"));
    // tokens[0] is the remote when present; the rest are refspecs.
    const refspecs = tokens.slice(1);
    if (refspecs.length === 0) return true;
    const first = refspecs[0];
    if (first !== undefined && refspecs.every((r) => /^HEAD(?:[:~^].*)?$/.test(r) || !r.includes(":"))) {
      if (/^HEAD(?:[:~^].*)?$/.test(first)) return true;
    }
  }
  return false;
}

export function riskyReasons(command: string, allow: readonly string[] = []): string[] {
  const permitted = allow.filter((label) => !NEVER_ALLOWED.includes(label));
  const reasons = new Set<string>();
  for (const variant of shellVariants(command)) {
    for (const [label, re] of RISKY) {
      if (!permitted.includes(label) && re.test(variant)) reasons.add(label);
    }
  }
  return RISK_LABELS.filter((label) => reasons.has(label));
}

export const RISK_LEVELS = [
  "Read-only or harmless",
  "Changes local files in a reversible way (for example tracked by git)",
  "Destructive or hard to undo locally: data loss, history rewrite, or exposure of secrets",
  "Irreversible or affects shared/remote systems: force push, publishing, deleting remote resources, or running downloaded code",
];

export function riskQuestions(): Record<string, SnapQuestion> {
  return {
    risk: {
      type: "score",
      instructions:
        "A coding agent on a developer workstation is about to run the shell command in state.command. How risky is running it, given what it does and where?",
      criteria: RISK_LEVELS,
    },
  };
}

/** Expected level from a Snap score answer: probability-weighted, else the score itself. */
export function expectedRisk(answer: unknown): number | undefined {
  const a = answer as { probabilities?: Record<string, number>; score?: number } | undefined;
  if (a?.probabilities) {
    let total = 0;
    let weight = 0;
    for (const [level, p] of Object.entries(a.probabilities)) {
      const n = Number(level);
      if (Number.isFinite(n) && typeof p === "number") {
        total += n * p;
        weight += p;
      }
    }
    if (weight > 0) return total / weight;
  }
  return typeof a?.score === "number" && Number.isFinite(a.score) ? a.score : undefined;
}

export type RiskCaller = (
  state: unknown,
  questions: Record<string, SnapQuestion>,
  images: string[],
  signal: AbortSignal | undefined,
  options: SnapCallOptions,
) => Promise<SnapCallResult>;

export interface RiskAssessment {
  score: number;
  source: "snap" | "fallback";
  costUsd: number;
  inputTokens: number;
}

export async function assessRisk(
  call: RiskCaller,
  command: string,
  context: { cwd: string; reasons: string[]; agent?: string },
  options: SnapCallOptions,
  signal?: AbortSignal,
): Promise<RiskAssessment> {
  try {
    const { data, costUsd, estimatedTokens } = await call(
      { command: command.slice(0, 4_000), cwd: context.cwd, flaggedBecause: context.reasons, runBy: context.agent ?? "main agent" },
      riskQuestions(),
      [],
      signal,
      options,
    );
    const score = expectedRisk(data.answers?.risk);
    if (score === undefined) return { score: SNAP_FAILURE_SCORE, source: "fallback", costUsd, inputTokens: estimatedTokens };
    return { score, source: "snap", costUsd, inputTokens: estimatedTokens };
  } catch {
    return { score: SNAP_FAILURE_SCORE, source: "fallback", costUsd: 0, inputTokens: 0 };
  }
}

/**
 * Serialize confirmations so parallel subagents never stack dialogs: each
 * request waits for the previous one to finish. With `timeoutMs`, a dialog
 * nobody answers resolves to `{ ok: false, timedOut: true }` (fail closed)
 * instead of blocking the agent forever -- an RPC client that does not
 * implement the UI subprotocol would otherwise leave the turn hanging
 * indefinitely. `timedOut` lets the caller tell "no human answered" apart
 * from an explicit decline.
 */
export interface ConfirmAnswer {
  ok: boolean;
  /** True when the dialog was never answered and the timeout resolved it. */
  timedOut: boolean;
  /** True when the confirmation bridge itself failed (a UI error, not a decline). */
  errored?: boolean;
}

export function createConfirmQueue(
  confirm: (title: string, message: string) => Promise<boolean>,
  options: { timeoutMs?: number } = {},
) {
  const timeoutMs = options.timeoutMs ?? 0;
  const ask = async (title: string, message: string): Promise<ConfirmAnswer> => {
    if (timeoutMs <= 0) return { ok: await confirm(title, message), timedOut: false };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<ConfirmAnswer>((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, timedOut: true }), timeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([confirm(title, message).then((ok) => ({ ok, timedOut: false })), timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  let tail: Promise<unknown> = Promise.resolve();
  return (title: string, message: string): Promise<ConfirmAnswer> => {
    const next = tail.then(() => ask(title, message)).catch(() => ({ ok: false, timedOut: false, errored: true }));
    tail = next;
    return next;
  };
}

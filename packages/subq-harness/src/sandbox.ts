// ---------------------------------------------------------------------------
// Opt-in OS sandbox for bash tool calls.
//
// The risk gate and the write-lock are policy; this is containment. When the
// operator turns it on (`subqHarness.sandbox` / SUBQ_SANDBOX), a bash command
// is rewritten to run under bubblewrap: the whole filesystem read-only, the
// working directory and /tmp writable, network kept unless asked otherwise.
// No fleet default changes - it is off unless set.
// ---------------------------------------------------------------------------

import * as osApi from "node:os";
import * as pathApi from "node:path";
import { realPath } from "./runtime/real-path.ts";

export type SandboxKind = "bwrap";

export interface SandboxOptions {
  /** Working directory: the one writable tree (plus /tmp). */
  cwd: string;
  /** Keep network access (default true). */
  network?: boolean;
  /** Extra writable paths. */
  writable?: readonly string[];
  /** The temp dir the policy allows (default os.tmpdir()); it must match the one mounted. */
  tmpDir?: string;
}

/** What a box can do, and an honest note when a sandbox was asked for but cannot run. */
export function sandboxStatus(available: readonly string[]): { kind?: SandboxKind; note?: string } {
  const kind = detectSandbox(available);
  if (kind) return { kind };
  if (available.includes("srt")) return { note: "srt is installed but not supported yet (only bubblewrap is); commands run unsandboxed" };
  return { note: "bubblewrap is not installed; commands run unsandboxed" };
}

/** bwrap if the box has it (the only mechanism implemented so far). */
export function detectSandbox(available: readonly string[]): SandboxKind | undefined {
  return available.includes("bwrap") ? "bwrap" : undefined;
}

/**
 * Whether the sandbox keeps network access. On by default (the agent needs to
 * fetch packages and reach providers); "off"/"none"/"false"/"0"/"no" or a JSON
 * false cuts it with --unshare-net.
 */
export function parseSandboxNetwork(value: unknown): boolean {
  if (value === false) return false;
  const v = String(value ?? "").trim().toLowerCase();
  return !["off", "none", "false", "0", "no"].includes(v);
}

/** Parse the setting: "off"/"" disables, "bwrap"/"on"/"auto" enables what is available. */
export function parseSandbox(value: unknown): "off" | "auto" | SandboxKind {
  const v = String(value ?? "").trim().toLowerCase();
  if (v === "" || v === "off" || v === "none" || v === "false" || v === "0") return "off";
  if (v === "bwrap") return "bwrap";
  return "auto";
}

/** The argv for a sandboxed shell run (no quoting; see sandboxCommand). */
export function bwrapArgs(command: string, opts: SandboxOptions): string[] {
  const args = [
    "--die-with-parent",
    // No terminal injection into the parent (TIOCSTI) and no capabilities.
    "--new-session",
    "--cap-drop", "ALL",
    "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try",
  ];
  args.push(opts.network === false ? "--unshare-net" : "--share-net");
  args.push("--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp");
  // /tmp is always writable, but a TMPDIR elsewhere is what the policy checks:
  // mount it too, or a write the policy allows fails read-only in the sandbox.
  const tmpDir = opts.tmpDir ?? osApi.tmpdir();
  if (tmpDir !== "/tmp") args.push("--tmpfs", tmpDir);
  for (const dir of [opts.cwd, ...(opts.writable ?? [])]) args.push("--bind", dir, dir);
  args.push("--chdir", opts.cwd, "--", "sh", "-c", command);
  return args;
}

/** One shell word, quoted only when it needs it. */
export function shellQuote(value: string): string {
  return /^[\w./:=@%+-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The command to run instead of `command`, or `command` itself when the
 * sandbox is off or unavailable.
 */
export function sandboxCommand(command: string, opts: SandboxOptions & { kind?: string }): string {
  if (opts.kind !== "bwrap") return command;
  return ["bwrap", ...bwrapArgs(command, opts)].map(shellQuote).join(" ");
}

/**
 * Real path when it exists, else the real directory plus the name (a file that
 * is about to be created). A symlink inside the tree must not launder a path
 * outside it into an allowed one; when nothing can be resolved, the plain path
 * is the conservative answer.
 */
/** Is a path inside what the sandbox leaves writable (the cwd tree, /tmp, extras)? Symlinks are resolved first. */
export function sandboxWritable(target: string, opts: { cwd: string; writable?: readonly string[]; tmpDir?: string }): boolean {
  const resolved = realPath(pathApi.resolve(opts.cwd, target));
  const roots = [opts.cwd, opts.tmpDir ?? osApi.tmpdir(), ...(opts.writable ?? [])].map((root) => realPath(pathApi.resolve(root)));
  return roots.some((root) => resolved === root || resolved.startsWith(root + pathApi.sep));
}

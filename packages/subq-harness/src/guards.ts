import * as path from "node:path";
import { realPath } from "./runtime/real-path.ts";

// ---------------------------------------------------------------------------
// Guard logic for the orchestrator write-lock and loop breakers.
// Only node:fs/path, so it can be unit tested outside Pi.
// ---------------------------------------------------------------------------

export const WORKSPACE_DIR = "_workspace";

/**
 * Resolve a path and report whether it sits inside `<cwd>/_workspace`.
 * Symlinks are resolved first: a link inside _workspace pointing outside would
 * otherwise let a write-locked agent write anywhere.
 */
export function isInsideWorkspace(cwd: string, target: string): boolean {
  const root = realPath(path.resolve(cwd, WORKSPACE_DIR));
  const resolved = realPath(path.resolve(cwd, target));
  return resolved === root || resolved.startsWith(root + path.sep);
}

/** Commands that are refused outright, independent of the write-lock. */
const WRITE_COMMAND =
  /\b(?:sed\s+-i|perl\s+-i|tee|dd|mv|cp|rm|touch|truncate|chmod|chown|mkdir|rmdir|ln|install\s+-m)\b|\bgit\s+(?:apply|am|checkout|restore|reset|clean|stash|commit|merge|rebase|pull|push|worktree|switch)\b|\b(?:npm|pnpm|yarn)\s+(?:install|ci|add|remove|uninstall|update)\b|\bpip\s+install\b/;

// Any `>` redirect (`>`, `>>`, `>|`) with or without a space before it, plus
// `&>`: the character before the operator is consumed so `>>` still matches as
// a pair, and `2>&1` never yields a target (the `&` is excluded below).
const REDIRECT = /(?:^|[^<>])>{1,2}\|?\s*([^\s;&|]+)/g;

function stripQuotes(value: string): string {
  return value.replace(/^['"]|['"]$/g, "");
}

function isFlag(token: string): boolean {
  return token.startsWith("-") || token === "";
}

/**
 * The part of a command line belonging to the write command that matched:
 * everything up to the next shell operator (`&&`, `||`, `;`, `|`, `&`, newline)
 * that is outside quotes. Without this, `mkdir -p _workspace/x && echo done`
 * would treat `echo` and `done` as write targets and be refused by the lock.
 */
function firstCommandSegment(text: string): string {
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = undefined;
      else if (ch === "\\" && quote === '"') i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "\n" || ch === ";" || ch === "|" || ch === "&") {
      return text.slice(0, i);
    }
  }
  return text;
}

/** Split a command segment into tokens, keeping quoted strings together. */
function tokenize(text: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (quote) {
      if (ch === quote) quote = undefined;
      else if (ch === "\\" && quote === '"' && i + 1 < text.length) current += text[++i];
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) tokens.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

/**
 * Best-effort list of paths a bash command would write to. This is a guard,
 * not a shell parser: when the target cannot be determined the caller should
 * fail closed.
 */
export function bashWriteTargets(command: string): string[] {
  const targets: string[] = [];

  for (const match of command.matchAll(REDIRECT)) {
    const target = stripQuotes(match[1] ?? "");
    if (target) targets.push(target);
  }

  // Every write command in the line counts: `rm a && cp b c` writes to both
  // a and c, and a best-effort guard must not stop at the first one.
  const writeRe = new RegExp(WRITE_COMMAND.source, "g");
  for (let match = writeRe.exec(command); match !== null; match = writeRe.exec(command)) {
    // Tokenize the matched command's own segment (up to the next shell operator).
    const rest = firstCommandSegment(command.slice(match.index + match[0].length));
    const tokens = tokenize(rest).filter((token) => token && !isFlag(token) && !/^[;&|]+$/.test(token));

    if (tokens.length === 0) {
      // e.g. `git reset`, `git stash` with no explicit path: assume the repo.
      targets.push(".");
      continue;
    }

    // cp/mv/ln write to their destination (the last non-flag token); the source
    // may legitimately live outside the workspace.
    if (/\b(?:cp|mv|ln)\b/.test(match[0])) {
      const destination = tokens[tokens.length - 1];
      if (destination !== undefined) targets.push(destination);
      continue;
    }

    targets.push(...tokens);
  }
  return targets;
}

export interface BashWriteVerdict {
  writes: boolean;
  outside: boolean;
  targets: string[];
}

/** Decide whether a bash command would write outside `_workspace`. */
export function bashWritesOutsideWorkspace(command: string, cwd: string): BashWriteVerdict {
  const targets = bashWriteTargets(command);
  if (targets.length === 0) return { writes: false, outside: false, targets };
  const outside = targets.some(
    (target) => target !== "/dev/null" && !isInsideWorkspace(cwd, target),
  );
  return { writes: true, outside, targets };
}

/** Glob (with ** and *) to an anchored regular expression over a relative path. */
function globRegex(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") {
        i++;
        re += "(?:.*/)?";
      } else re += ".*";
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/**
 * Does a target path fall inside an agent's declared scope (globs relative to
 * cwd)? No scope means no restriction. A path outside cwd is never in scope.
 */
export function withinScope(cwd: string, target: string, scope: readonly string[]): boolean {
  if (scope.length === 0) return true;
  const rel = path.relative(path.resolve(cwd), path.resolve(cwd, target)).split(path.sep).join("/");
  if (rel === "" || rel.startsWith("..")) return false;
  return scope.some((glob) => globRegex(glob).test(rel));
}

/** Tools that never mutate the working tree. */
export const READ_ONLY_TOOLS = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "web_search",
  "source_check",
  "fetch_content",
  "get_search_content",
  "tool_search",
  "get_subagent_result",
  "bg_wait",
  "lsp_diagnostics",
  "lsp_hover",
  "lsp_definition",
  "lsp_references",
  "lsp_symbols",
  "advisor",
  "contact_supervisor",
  // Snap control-plane tools never write to the working tree; the orchestrator
  // contract explicitly tells a locked agent to call them.
  "snap_route_task",
  "snap_curate_files",
  "snap_verify_gate",
]);

const PATH_FIELDS = ["path", "file_path", "filePath", "target", "output", "destination"];

/** Extract path-like arguments from an arbitrary (MCP/custom) tool input. */
export function extractPathArgs(input: Record<string, unknown>): string[] {
  const found: string[] = [];
  const visit = (value: unknown, depth: number) => {
    if (depth > 3 || value === null || value === undefined) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (typeof value === "object") {
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        if (PATH_FIELDS.includes(key) && typeof child === "string") found.push(child);
        else visit(child, depth + 1);
      }
    }
  };
  visit(input, 0);
  return found;
}

// ---------------------------------------------------------------------------
// Loop breakers
// ---------------------------------------------------------------------------

const MAX_COMMAND_FAILURES = 3;
const MAX_EDITS_PER_FILE = 12;

/** Blocks a command after it has failed the same way three times. */
/** A retry with different spacing is the same command. */
function commandKey(command: string): string {
  return command.trim().replace(/\s+/g, " ");
}

export class CommandLoopGuard {
  private failures = new Map<string, number>();

  check(command: string): { block: boolean; reason?: string } {
    const count = this.failures.get(commandKey(command)) ?? 0;
    if (count >= MAX_COMMAND_FAILURES) {
      return {
        block: true,
        reason: `LOOP BREAKER: '${command}' already failed ${count} times. Call snap_verify_gate or escalate to savant-scout / coder-heavy instead of retrying.`,
      };
    }
    return { block: false };
  }

  recordResult(command: string, failed: boolean): void {
    if (!command) return;
    if (failed) this.failures.set(commandKey(command), (this.failures.get(commandKey(command)) ?? 0) + 1);
    else this.failures.delete(commandKey(command));
  }

  failureCount(command: string): number {
    return this.failures.get(commandKey(command)) ?? 0;
  }
}

/** Blocks endless edit churn on one file. */
export class EditChurnGuard {
  private edits = new Map<string, number>();

  check(filePath: string): { block: boolean; reason?: string } {
    const count = this.edits.get(filePath) ?? 0;
    if (count >= MAX_EDITS_PER_FILE) {
      return {
        block: true,
        reason: `CHURN BREAKER: '${filePath}' has been edited ${count} times. Stop, verify the current state, and escalate to coder-heavy if the approach is wrong.`,
      };
    }
    return { block: false };
  }

  record(filePath: string): void {
    if (!filePath) return;
    this.edits.set(filePath, (this.edits.get(filePath) ?? 0) + 1);
  }

  editCount(filePath: string): number {
    return this.edits.get(filePath) ?? 0;
  }
}

export interface EditDecision {
  block?: string;
  /** The block came from the churn breaker: the model, not the write-lock, is the problem. */
  churnBlocked?: boolean;
}

/**
 * Decide one write/edit tool call: churn first, then the orchestrator lock.
 * The edit is recorded only when it is allowed to run, so a write-lock block
 * never counts toward churn or penalises the model's routing score.
 */
export function decideEdit(
  guard: EditChurnGuard,
  target: string,
  opts: { locked: boolean; cwd: string; tool?: string; lockLabel?: string },
): EditDecision {
  const churn = guard.check(target);
  if (churn.block) return { block: churn.reason, churnBlocked: true };
  if (opts.locked && !isInsideWorkspace(opts.cwd, target)) {
    return {
      block: `${opts.lockLabel ?? "ORCHESTRATOR WRITE-LOCK"}: Direct ${opts.tool ?? "edit"} on '${target}' is blocked. Write task specs to '_workspace/tasks/' and delegate edits to a coder subagent.`,
    };
  }
  guard.record(target);
  return {};
}

// Execution-state ledger: what the agent actually did to the workspace, kept
// across a compaction. "Inform" first - it is re-injected as a short section so
// the agent knows which files it has read and changed (with a hash) and which
// commands failed, instead of trusting a summary that may be stale.

import { createHash } from "node:crypto";

export const LEDGER_MARKER = "<!-- subq-ledger -->";
export const VERIFY_MARKER = "<!-- subq-verify -->";

export type LedgerKind = "read" | "write" | "edit" | "bash";

export interface LedgerEvent {
  at: number;
  kind: LedgerKind;
  path?: string;
  /** The tool call that produced it, so its old result can be superseded. */
  toolCallId?: string;
  /** Content hash for a write, an args hash for an edit. */
  hash?: string;
  command?: string;
  failed?: boolean;
}

export interface LedgerFile {
  path: string;
  lastKind: LedgerKind;
  hash?: string;
  reads: number;
  writes: number;
}

const short = (value: string): string => createHash("sha1").update(value).digest("hex").slice(0, 12);

export class ExecutionLedger {
  private events: LedgerEvent[] = [];
  private readonly max: number;

  constructor(max = 300) {
    this.max = Math.max(1, max);
  }

  record(event: Omit<LedgerEvent, "at"> & { at?: number }): LedgerEvent {
    const full: LedgerEvent = { at: event.at ?? Date.now(), ...event };
    if (full.hash && full.hash.length > 12) full.hash = full.hash.slice(0, 12);
    this.events.push(full);
    if (this.events.length > this.max) this.events.shift();
    return full;
  }

  /** Convenience: record a file operation, hashing what was written. */
  file(kind: "read" | "write" | "edit", path: string, content?: string, toolCallId?: string): LedgerEvent {
    return this.record({ kind, path, toolCallId, hash: kind === "read" ? undefined : short(String(content ?? path)) });
  }

  /**
   * Tool calls whose read result is stale: the same path was written or edited
   * afterwards. Their content can be replaced by a pointer.
   */
  supersededCallIds(): Set<string> {
    const stale = new Set<string>();
    for (let i = 0; i < this.events.length; i++) {
      const event = this.events[i]!;
      if (event.kind !== "read" || !event.toolCallId || !event.path) continue;
      const later = this.events.slice(i + 1).some((e) => e.path === event.path && (e.kind === "write" || e.kind === "edit"));
      if (later) stale.add(event.toolCallId);
    }
    return stale;
  }

  bash(command: string, failed?: boolean): LedgerEvent {
    return this.record({ kind: "bash", command: command.slice(0, 200), failed });
  }

  snapshot(): LedgerEvent[] {
    return [...this.events];
  }

  /** Last state per path: what was read, what was changed and to which hash. */
  files(): LedgerFile[] {
    const byPath = new Map<string, LedgerFile>();
    for (const event of this.events) {
      if (!event.path || event.kind === "bash") continue;
      const entry = byPath.get(event.path) ?? { path: event.path, lastKind: event.kind, reads: 0, writes: 0 };
      entry.lastKind = event.kind;
      if (event.kind === "read") entry.reads += 1;
      else {
        entry.writes += 1;
        entry.hash = event.hash;
      }
      byPath.set(event.path, entry);
    }
    return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  }

  /**
   * Files changed after the last command (of any kind). An edit with no run
   * after it is unverified work, and the next request should say so.
   */
  needsVerification(): string[] {
    let lastCommand = -1;
    this.events.forEach((e, i) => { if (e.kind === "bash") lastCommand = i; });
    const changed = new Set<string>();
    for (const e of this.events.slice(lastCommand + 1)) {
      if ((e.kind === "write" || e.kind === "edit") && e.path) changed.add(e.path);
    }
    return [...changed].sort();
  }

  /** The bounded section re-injected after a compaction ("" when empty). */
  section(options: { maxChars?: number; maxCommands?: number } = {}): string {
    const maxChars = Math.max(0, options.maxChars ?? 4_000);
    const maxCommands = Math.max(0, options.maxCommands ?? 8);
    const files = this.files();
    const changed = files.filter((f) => f.writes > 0);
    const readOnly = files.filter((f) => f.writes === 0);
    const commands = this.events.filter((e) => e.kind === "bash").slice(-maxCommands);
    if (files.length === 0 && commands.length === 0) return "";
    const lines = ["## EXECUTION LEDGER (re-injected after compaction)", ""];
    if (changed.length) {
      lines.push("Changed (latest hash):");
      for (const f of changed) lines.push(`- ${f.path} ${f.hash ?? ""} (${f.writes} write(s))`);
      lines.push("");
    }
    if (readOnly.length) {
      lines.push(`Read only (${readOnly.length}): ${readOnly.slice(-12).map((f) => f.path).join(", ")}${readOnly.length > 12 ? ", …" : ""}`);
      lines.push("");
    }
    if (commands.length) {
      lines.push("Recent commands:");
      for (const c of commands) lines.push(`- ${c.failed ? "FAILED" : "ok"}: ${c.command}`);
    }
    const text = lines.join("\n").trimEnd();
    return text.length > maxChars ? `${text.slice(0, Math.max(0, maxChars - 1))}…` : text;
  }
}

/**
 * Replace the content of stale tool results with a one-line pointer. The
 * message keeps its role and toolCallId, so the transcript stays valid.
 */
export function supersedeMessages<T extends object>(
  messages: readonly T[],
  stale: ReadonlySet<string>,
): { messages: T[]; superseded: number } {
  if (stale.size === 0) return { messages: messages as T[], superseded: 0 };
  let superseded = 0;
  const out = messages.map((message) => {
    const { toolCallId } = message as { toolCallId?: string };
    if (!toolCallId || !stale.has(toolCallId)) return message;
    superseded += 1;
    return {
      ...message,
      content: [{ type: "text", text: "[subq-harness] This result is stale: the file changed afterwards. Re-read it if you need the current content." }],
    } as T;
  });
  return { messages: out, superseded };
}

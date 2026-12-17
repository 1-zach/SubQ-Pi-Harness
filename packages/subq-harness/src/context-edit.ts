// ---------------------------------------------------------------------------
// Context editing: bound what stale tool results cost in a long session.
//
// Every tool result stays in the transcript forever, but most of them are
// re-fetchable (file reads, command output, search hits). Pi's `context` hook
// runs before each model call, so this module can replace the OLD ones with a
// one-line stub while leaving the recent window, user/assistant messages and
// error results untouched. Pure, no host imports, so it is unit-testable.
// ---------------------------------------------------------------------------

export const CLEARED_PREFIX = "[subq-harness] Old result of";

export interface ContextMessage {
  role: string;
  content?: unknown;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  [key: string]: unknown;
}

export interface PruneOptions {
  /** How many of the most recent tool results are never touched. */
  keepRecent?: number;
  /** Minimum estimated size (chars) of a result before it is worth clearing. */
  minChars?: number;
  /**
   * Minimum TOTAL characters saved before any edit happens. Editing an old
   * message invalidates the prompt cache after it, so a small prune costs more
   * than it saves; wait until there is enough. Default 20,000 (~5K tokens).
   */
  minTotalChars?: number;
  /**
   * Hysteresis: the clearing frontier advances in whole steps of this many
   * tool results. With R results in the list, only the first
   * max(0, floor((R - keepRecent) / step) * step) of them (in order of
   * appearance) may be cleared, so between two steps the cleared set - and
   * the prompt prefix the provider cached - does not change. Default 1 (the
   * frontier follows every new result); a value below 1 or not finite is 1.
   */
  step?: number;
}

export interface PruneResult {
  messages: ContextMessage[];
  pruned: number;
  savedChars: number;
}

/** Estimated characters a result occupies; an image costs ~1,500 tokens (~5,400 chars). */
const IMAGE_CHARS = 5_400;

function contentChars(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const block of content) {
    if (block?.type === "text" && typeof block.text === "string") chars += block.text.length;
    else if (block?.type === "image") chars += IMAGE_CHARS;
  }
  return chars;
}

function alreadyCleared(content: unknown): boolean {
  if (typeof content === "string") return content.startsWith(CLEARED_PREFIX);
  if (!Array.isArray(content)) return false;
  const first = content[0];
  return first?.type === "text" && typeof first.text === "string" && first.text.startsWith(CLEARED_PREFIX);
}

export interface TruncateOptions {
  /** A single result larger than this is cut (default 200,000 chars ~ 50K tokens). */
  maxChars?: number;
  /** How much of the start to keep (default 60,000). */
  headChars?: number;
  /** How much of the end to keep (default 60,000). */
  tailChars?: number;
  /**
   * Lossless option: persist the full text and return a handle (a path).
   * The marker then tells the agent where the rest is, so nothing is lost.
   */
  spill?: (text: string, message: ContextMessage) => string | undefined;
}

export interface TruncateResult {
  messages: ContextMessage[];
  truncated: number;
  elidedChars: number;
}

/** Text of a content value, plus the non-text blocks it carried. */
function splitContent(content: unknown): { text: string; others: unknown[] } {
  if (typeof content === "string") return { text: content, others: [] };
  if (!Array.isArray(content)) return { text: "", others: [] };
  let text = "";
  const others: unknown[] = [];
  for (const block of content) {
    if (block?.type === "text" && typeof block.text === "string") text += block.text;
    else others.push(block);
  }
  return { text, others };
}

/**
 * Bound ONE oversized tool result (any age): keep its head and tail and say
 * exactly how much was elided, so the agent can re-run the tool with a
 * narrower query instead of silently working from a cut. Normal results are
 * far below the default and untouched.
 */
const isHighSurrogate = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff;
const isLowSurrogate = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff;

export function truncateToolResults(messages: readonly ContextMessage[], options: TruncateOptions = {}): TruncateResult {
  const maxChars = Math.max(0, options.maxChars ?? 200_000);
  const headChars = Math.max(0, options.headChars ?? 60_000);
  const tailChars = Math.max(0, options.tailChars ?? 60_000);
  const out = [...messages];
  let truncated = 0;
  let elidedChars = 0;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message?.role !== "toolResult") continue;
    const { text, others } = splitContent(message.content);
    if (text.length <= maxChars) continue;
    // Never cut a surrogate pair in half: a lone surrogate is not valid text.
    const headEndRaw = Math.min(headChars, text.length);
    const headEnd = headEndRaw > 0 && isHighSurrogate(text.charCodeAt(headEndRaw - 1)) ? headEndRaw - 1 : headEndRaw;
    const head = text.slice(0, headEnd);
    const tailStart = Math.max(headEnd, text.length - Math.min(tailChars, text.length));
    let tail = tailChars > 0 ? text.slice(tailStart) : "";
    if (tail && isLowSurrogate(tail.charCodeAt(0))) tail = tail.slice(1);
    const elided = text.length - head.length - tail.length;
    // If head + tail already cover the text there is no middle to cut: a
    // negative (or zero) elision would claim to have saved nothing while
    // duplicating content and invalidating the prompt cache for free.
    if (elided <= 0) continue;
    const handle = options.spill?.(text, message);
    const where = handle ? `full text saved to ${handle} (read or grep it)` : "re-run the tool with a narrower query if you need them";
    const marker = `\n\n[... subq-harness elided ${elided} characters from the middle of this ${message.toolName ?? "tool"} result (${text.length} total); ${where} ...]\n\n`;
    out[i] = { ...message, content: [{ type: "text", text: head + marker + tail }, ...others] };
    truncated += 1;
    elidedChars += elided;
  }
  return truncated > 0 ? { messages: out, truncated, elidedChars } : { messages: messages as ContextMessage[], truncated: 0, elidedChars: 0 };
}

/**
 * Replace old, large tool results with a stub. Only results before the
 * clearing frontier are candidates (the most recent `keepRecent` never are;
 * see `step`), and error results and anything already cleared are kept.
 * Returns the original array when nothing changed.
 */
export function pruneToolResults(messages: readonly ContextMessage[], options: PruneOptions = {}): PruneResult {
  // A fractional keep is a whole count (the old newest-first walk kept floor(n)).
  const keepRecent = Math.max(0, Math.floor(options.keepRecent ?? 10));
  const minChars = Math.max(0, options.minChars ?? 4_000);
  const minTotalChars = Math.max(0, options.minTotalChars ?? 20_000);
  const rawStep = options.step ?? 1;
  const step = Number.isFinite(rawStep) ? Math.max(1, Math.floor(rawStep)) : 1;
  let results = 0;
  for (const message of messages) if (message?.role === "toolResult") results += 1;
  // The context hook re-runs on the UNEDITED transcript before every call, so
  // whatever this clears must be a pure function of a prefix that only moves
  // in whole steps; step 1 is the old "everything but the newest keepRecent".
  const frontier = Math.max(0, Math.floor((results - keepRecent) / step) * step);
  const candidates: Array<{ at: number; stub: string; saved: number }> = [];
  let seen = 0;
  for (let i = 0; i < messages.length && seen < frontier; i++) {
    const message = messages[i];
    if (message?.role !== "toolResult") continue;
    seen += 1;
    if (message.isError || alreadyCleared(message.content)) continue;
    const chars = contentChars(message.content);
    if (chars < minChars) continue;
    const stub = `${CLEARED_PREFIX} ${message.toolName ?? "a tool"} was cleared to save context (${chars} chars). Re-run the tool if you need it again.`;
    // A stub no shorter than the result saves nothing and still costs the
    // cache from here on (reachable only with a custom minChars near 0).
    if (stub.length >= chars) continue;
    candidates.push({ at: i, stub, saved: chars - stub.length });
  }
  const savedChars = candidates.reduce((sum, c) => sum + c.saved, 0);
  // Below the threshold, leave the prefix alone: the cache matters more.
  if (candidates.length === 0 || savedChars < minTotalChars) return { messages: messages as ContextMessage[], pruned: 0, savedChars: 0 };
  const out = [...messages];
  for (const c of candidates) {
    const original = messages[c.at];
    if (original === undefined) continue;
    out[c.at] = { ...original, content: [{ type: "text", text: c.stub }] };
  }
  return { messages: out, pruned: candidates.length, savedChars };
}

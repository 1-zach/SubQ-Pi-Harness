// Tail anchor: put a short reminder at the END of the conversation, where a
// long prompt's most recent tokens are. Opt-in (PI_SUBQ_TAIL_ANCHOR=1) so it
// can be A/B'd against the same suite before it becomes a default.

export const TAIL_ANCHOR_MARKER = "<!-- subq-tail-anchor -->";
// A second, independent anchor: recite the goal and constraints before acting.
export const RECITE_MARKER = "<!-- subq-recite -->";

interface AnchorableMessage {
  role: string;
  /** Optional: a host message without content (e.g. a bash execution) is skipped. */
  content?: unknown;
}

/**
 * Append `block` to the last user message, never the system prompt or an
 * assistant turn. Idempotent: an earlier anchor (marked) is replaced, not
 * stacked. Returns a new array and never mutates the input.
 */
export function anchorTail<T extends AnchorableMessage>(messages: readonly T[], block: string, options: { maxChars?: number; marker?: string; remove?: boolean; append?: boolean } = {}): T[] {
  const marker = options.marker ?? TAIL_ANCHOR_MARKER;
  const text = String(block ?? "").trim();
  // An empty block normally means "nothing to do"; with remove it strips the
  // marker's old block (a stale reminder must not outlive its condition).
  if (!text && !options.remove) return messages as T[];
  const maxChars = Math.max(0, options.maxChars ?? 1_200);
  const bounded = text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
  const anchor = text ? `\n\n${marker}\n${bounded}` : "";

  if (options.append) {
    // Keep the anchor as the LAST message: editing an earlier user message
    // invalidates the whole prompt cache after it (measured: 9x cost at 3.5M).
    const hasMarker = (m: T) =>
      m.role === "user" &&
      (typeof m.content === "string"
        ? m.content.includes(marker)
        : Array.isArray(m.content) && m.content.some((part: any) => part?.type === "text" && String(part.text ?? "").includes(marker)));
    const kept = messages.filter((m) => !hasMarker(m));
    if (!text) return kept;
    return [...kept, { role: "user", content: anchor.trimStart() } as T];
  }

  let last = -1;
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i]?.role === "user") { last = i; break; }
  if (last < 0) return messages as T[];

  const message = messages[last];
  if (!message) return messages as T[];
  const out = [...messages];
  const content = message.content;
  if (typeof content === "string") {
    const kept = (content.split(marker)[0] ?? "").trimEnd();
    out[last] = { ...message, content: kept + anchor } as T;
  } else if (Array.isArray(content)) {
    // Strip only the previous anchor, not the text before it (the string branch
    // already does this; dropping the whole part lost the conversation).
    const cleaned = (content as any[]).map((part: any) =>
      part?.type === "text" && String(part.text ?? "").includes(marker)
        ? { ...part, text: (String(part.text).split(marker)[0] ?? "").trimEnd() }
        : part,
    );
    let at = -1;
    for (let i = cleaned.length - 1; i >= 0; i--) if (cleaned[i]?.type === "text") { at = i; break; }
    const target = at >= 0 ? cleaned[at] : undefined;
    if (target) cleaned[at] = { ...target, text: String(target.text ?? "").trimEnd() + anchor };
    else cleaned.push({ type: "text", text: anchor.trimStart() });
    out[last] = { ...message, content: cleaned } as T;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Helpers over the provider-bound message list that route() receives.
// ---------------------------------------------------------------------------

export type Msg = { role: string; content?: unknown; toolName?: string; isError?: boolean; usage?: any };

export function blocks(content: unknown): any[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content : [];
}

/** Length in code points: an emoji is one character, not two UTF-16 units. */
const SURROGATE = /[\uD800-\uDFFF]/;
const codePoints = (value: unknown): number => {
  const text = String(value ?? "");
  return SURROGATE.test(text) ? [...text].length : text.length;
};

export function textOf(message: Msg | undefined): string {
  return blocks(message?.content)
    .map((b) => (b?.type === "text" ? String(b.text ?? "") : ""))
    .join("\n")
    .trim();
}

/** Token estimate from message text (chars / 3.6); images count ~1,500 tokens each. */
export function estimateTokens(messages: readonly Msg[]): number {
  let chars = 0;
  let images = 0;
  for (const message of messages) {
    for (const block of blocks(message.content)) {
      if (block?.type === "image") images += 1;
      else if (block?.type === "text") chars += codePoints(block.text);
      else if (block?.type === "thinking") chars += codePoints(block.thinking);
      else if (block?.type === "toolCall") chars += JSON.stringify(block.arguments ?? block.input ?? block.args ?? {}).length + 40;
      else chars += JSON.stringify(block ?? "").length;
    }
  }
  return Math.ceil(chars / 3.6) + images * 1_500;
}

/**
 * Tokens the next request will send. Uses the billed prompt size of the latest
 * response (system prompt, tool declarations and all) plus an estimate of what
 * came after it; before any response, the text estimate plus a fixed overhead
 * for the system prompt and tool declarations, which `messages` does not hold.
 */
export function promptTokens(messages: readonly Msg[], overheadTokens: number): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message === undefined) continue;
    const usage = message.usage;
    if (message.role === "assistant" && usage) {
      // Only trust a usage object that carries the prompt side: a partial one
      // (output only) would under-count the whole conversation.
      const input = Number(usage.input);
      const cacheRead = Number(usage.cacheRead) || 0;
      const cacheWrite = Number(usage.cacheWrite) || 0;
      // A fully cached prompt can report input 0: the cache fields still make
      // the usage complete, and ignoring them would under-count the request.
      if (Number.isFinite(input) && (input > 0 || cacheRead > 0 || cacheWrite > 0)) {
        const billed = input + cacheRead + cacheWrite + (Number(usage.output) || 0);
        return billed + estimateTokens(messages.slice(i + 1));
      }
    }
  }
  return estimateTokens(messages) + overheadTokens;
}

export function lastUserIndex(messages: readonly Msg[]): number {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i]?.role === "user") return i;
  return -1;
}

export function recentActivity(messages: readonly Msg[], upTo: number): string {
  const lines: string[] = [];
  // Clamp: an index past the end used to read nothing, silently losing the context.
  const end = Math.max(0, Math.min(messages.length, upTo));
  for (const message of messages.slice(Math.max(0, end - 6), end)) {
    if (message.role === "system") continue;
    const text = textOf(message).replace(/\s+/g, " ").slice(0, message.role === "toolResult" ? 300 : 500);
    if (!text) continue;
    const who = message.role === "toolResult" ? `tool ${message.toolName ?? ""}${message.isError ? " (error)" : ""}` : message.role;
    lines.push(`${who}: ${text}`);
  }
  return lines.join("\n");
}
export const overheadTokensFor = (fallback: number, last: number | undefined, text: number): number => Math.max(fallback, Number.isFinite((last ?? 0) - text) ? (last ?? 0) - text : 0);

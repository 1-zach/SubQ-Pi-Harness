// ---------------------------------------------------------------------------
// Helpers over the provider-bound message list that route() receives.
// ---------------------------------------------------------------------------

export type Msg = { role: string; content?: unknown; toolName?: string; isError?: boolean; usage?: any };

export function blocks(content: unknown): any[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content : [];
}

/**
 * Code points split by width. ASCII is ~3.6 chars per token, but a non-ASCII
 * code point is rarely a fraction of one: measured with cl100k_base, Chinese is
 * ~1 token per character and an emoji is 2. A wide character is therefore
 * charged 2 tokens, which is exact for emoji and conservative for CJK.
 */
const NON_ASCII = /[^\p{ASCII}]/u;
const countText = (value: unknown): { ascii: number; wide: number } => {
  const text = String(value ?? "");
  if (!NON_ASCII.test(text)) return { ascii: text.length, wide: 0 };
  let ascii = 0;
  let wide = 0;
  for (const ch of text) {
    if ((ch.codePointAt(0) ?? 0) > 127) wide += 1;
    else ascii += 1;
  }
  return { ascii, wide };
};

export function textOf(message: Msg | undefined): string {
  return blocks(message?.content)
    .map((b) => (b?.type === "text" ? String(b.text ?? "") : ""))
    .join("\n")
    .trim();
}

/** Tokens in one string, rounded up: ASCII at ~3.6 chars per token, 2 per non-ASCII code point. */
export function textTokens(value: unknown): number {
  const { ascii, wide } = countText(value);
  return Math.ceil(ascii / 3.6) + wide * 2;
}

/** Token estimate from message text (see textTokens); images count ~1,500 tokens each. */
export function estimateTokens(messages: readonly Msg[]): number {
  let tokens = 0;
  let images = 0;
  for (const message of messages) {
    for (const block of blocks(message.content)) {
      if (block?.type === "image") images += 1;
      else if (block?.type === "text") tokens += textTokens(block.text);
      else if (block?.type === "thinking") tokens += textTokens(block.thinking);
      else if (block?.type === "toolCall") tokens += Math.ceil((JSON.stringify(block.arguments ?? block.input ?? block.args ?? {}).length + 40) / 3.6);
      else tokens += Math.ceil(JSON.stringify(block ?? "").length / 3.6);
    }
  }
  return tokens + images * 1_500;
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

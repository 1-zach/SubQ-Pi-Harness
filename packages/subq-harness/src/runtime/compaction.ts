import { randomUUID } from "node:crypto";
import { ROUTER_PROVIDER } from "../router/register.ts";

// ---------------------------------------------------------------------------
// Recall compaction (opt-in): the harness writes the compaction summary instead
// of Pi when `subqHarness.compaction` is "recall" (PI_SUBQ_COMPACTION overrides).
//
// Pi's summarizer sees each tool result cut to its first 2,000 characters, so a
// fact deeper in a file read never reaches the summary (the `compact` eval
// family passes 7/20 on Savant: docs/research/2026-12-15/round3.md). This one
// - serializes the span itself: user messages verbatim, assistant text, tool
//   calls as name(args), no thinking, and every tool result capped from a
//   budget (32,000 characters each when everything fits, less when it does
//   not, never below Pi's 2,000), keeping the head and tail of a capped one;
// - asks for Pi's sections plus a Facts register that keeps only the latest
//   value of a key, and UPDATES a previous summary rather than summarizing it;
// - appends the user's own requests verbatim and Pi's file lists, no model.
// Everything but the one model call is pure, for the tests.
// ---------------------------------------------------------------------------

/** `details.harness` of a compaction this module wrote. */
export const RECALL_HARNESS = "recall-v1";
export type CompactionMode = "pi" | "recall";

const USER_CHARS = 8_000;
const ASSISTANT_CHARS = 4_000;
const ARGS_CHARS = 1_000;
/** Per-tool-result cap when the whole span fits the budget. */
export const RESULT_CHARS_MAX = 32_000;
/** Pi's own per-result cap: a span too big for the budget never gets less than this. */
export const RESULT_CHARS_FLOOR = 2_000;
/** The prompt may use min(1.2M tokens, 40% of the summarizer's window), at 3.5 characters a token. */
const BUDGET_TOKENS = 1_200_000;
const BUDGET_WINDOW_SHARE = 0.4;
const CHARS_PER_TOKEN = 3.5;
const REQUESTS_KEPT = 8;
const REQUEST_CHARS = 2_000;
const SUMMARY_MAX_TOKENS = 32_000;
/** Who summarizes when the session runs on the virtual router model. */
export const VIRTUAL_SUMMARIZER = { provider: "subq", id: "subq-savant-1.4" } as const;
export const USER_REQUESTS_HEADING = "## User requests (verbatim, newest last)";

/** Pi's SUMMARIZATION_SYSTEM_PROMPT, word for word (the package does not export it). */
export const RECALL_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

const TURN_PREFIX_MARKER =
  "[The current turn starts here. Its later messages stay in the context after this summary, so record what these messages established without guessing what came next.]";

const SECTIONS = `## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Every constraint, preference or requirement the user stated, kept close to their words]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

## Facts register
- [key]: [exact value] ([date, time or version of the record, if it has one]; [source: file path, command or message])
- [Or "(none)" if no concrete values were seen]`;

const FACT_RULES = `Facts register rules:
- Record every concrete value later work may need, seen in tool results or in messages: IDs, codes, keys, versions, paths, numbers, names, URLs, settings. Copy each value exactly. Skip bulk noise (such as per-line IDs and timings in a log) unless the user's requests or the work refer to it.
- One line per key. When the same key was recorded several times, keep only the LATEST value, with its date/source, and drop the superseded ones. The latest value is the one an explicit correction sets; otherwise the one whose record carries the newest date, time or version, even when an older record appears later in the text; otherwise the one seen last.
- Never guess a value that is not in the text.`;

const INITIAL_INSTRUCTIONS = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work. The messages themselves are dropped after this, so whatever the summary leaves out is lost.

Use this EXACT format:

${SECTIONS}

${FACT_RULES}

Keep the other sections concise. Preserve exact file paths, function names, and error messages.`;

const UPDATE_INSTRUCTIONS = `The messages above are NEW conversation messages. Update the existing structured summary in <previous-summary> with them; do not summarize the summary itself. RULES:
- KEEP every entry of the previous summary that is still valid, including every Facts register line
- ADD the new progress, decisions, context and facts from the new messages
- REPLACE a value the new messages supersede, by the Facts register rules below
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
- Remove only what is no longer relevant

Use this EXACT format:

${SECTIONS}

${FACT_RULES}

Keep the other sections concise.`;

const REQUESTS_NOTE =
  "The user's own messages so far, verbatim, newest last. They are appended to your summary automatically: do not copy them, but use them to judge what matters.";

/** "recall" only when asked for; a non-empty PI_SUBQ_COMPACTION overrides the setting (A/B runs). */
export function compactionMode(env: string | undefined, setting: unknown): CompactionMode {
  const raw = env?.trim() ? env : setting;
  return typeof raw === "string" && raw.trim().toLowerCase() === "recall" ? "recall" : "pi";
}

/** PI_SUBQ_COMPACTION_RESULT_CHARS: the per-result cap when everything fits (default 32,000, never below 2,000). */
export function maxResultChars(env: string | undefined): number {
  const n = Math.floor(Number(env));
  return env?.trim() && Number.isFinite(n) ? Math.max(RESULT_CHARS_FLOOR, n) : RESULT_CHARS_MAX;
}

/** Characters the summarization prompt may use: min(1.2M tokens, 40% of the window) at 3.5 a token. */
export function recallBudgetChars(contextWindow: unknown): number {
  const window = typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 0;
  return Math.floor(Math.min(BUDGET_TOKENS, window * BUDGET_WINDOW_SHARE) * CHARS_PER_TOKEN);
}

/**
 * The per-result cap: `max` when every result fits the budget at that cap,
 * else the largest cap whose capped results fit, never below the floor.
 */
export function resultCap(lengths: readonly number[], budget: number, max = RESULT_CHARS_MAX): number {
  const total = (cap: number) => lengths.reduce((sum, length) => sum + Math.min(length, cap), 0);
  if (total(max) <= budget) return max;
  if (total(RESULT_CHARS_FLOOR) > budget) return RESULT_CHARS_FLOOR;
  let fits = RESULT_CHARS_FLOOR;
  let tooBig = max;
  while (tooBig - fits > 1) {
    const mid = Math.floor((fits + tooBig) / 2);
    if (total(mid) <= budget) fits = mid;
    else tooBig = mid;
  }
  return fits;
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** The head and tail of `text` within `max` characters, with a marker saying how much was elided. */
export function capText(text: string, max: number): string {
  if (text.length <= max) return text;
  let head = Math.ceil(max / 2);
  let tail = text.length - (max - head);
  // Never split a surrogate pair: half an emoji is not valid text for a provider.
  if (isHighSurrogate(text.charCodeAt(head - 1))) head -= 1;
  if (isLowSurrogate(text.charCodeAt(tail))) tail += 1;
  return `${text.slice(0, head)}\n[... ${tail - head} characters elided ...]\n${text.slice(tail)}`;
}

/** The parts of a Pi message the serializer reads (structural, so the tests need no host). */
export interface MessageLike {
  readonly role: string;
  readonly content?: unknown;
  readonly toolName?: unknown;
  readonly isError?: unknown;
  readonly command?: unknown;
  readonly output?: unknown;
  readonly exitCode?: unknown;
  readonly excludeFromContext?: unknown;
  readonly summary?: unknown;
}

/** A serialized message: fixed text, or a label plus a body that gets the per-result cap. */
type Part = { readonly text: string } | { readonly label: string; readonly body: string };

/** Text blocks joined (images as a placeholder); thinking and tool calls are not text. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const out: string[] = [];
  for (const block of content as readonly unknown[]) {
    const b = block as { type?: unknown; text?: unknown } | null;
    if (b?.type === "text" && typeof b.text === "string") out.push(b.text);
    else if (b?.type === "image") out.push("[image]");
  }
  return out.join("\n");
}

/** Tool calls as name(key=value, ...), like Pi's serializer, the arguments capped. */
function toolCalls(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const calls: string[] = [];
  for (const block of content as readonly unknown[]) {
    const b = block as { type?: unknown; name?: unknown; arguments?: unknown } | null;
    if (b?.type !== "toolCall") continue;
    const args = b.arguments && typeof b.arguments === "object" ? Object.entries(b.arguments) : [];
    calls.push(`${String(b.name)}(${capText(args.map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(", "), ARGS_CHARS)})`);
  }
  return calls;
}

function partsOf(messages: readonly MessageLike[]): Part[] {
  const parts: Part[] = [];
  for (const m of messages) {
    switch (m.role) {
      case "user": {
        const text = textOf(m.content);
        if (text.trim()) parts.push({ text: `[User]: ${capText(text, USER_CHARS)}` });
        break;
      }
      case "assistant": {
        const text = textOf(m.content);
        if (text.trim()) parts.push({ text: `[Assistant]: ${capText(text, ASSISTANT_CHARS)}` });
        const calls = toolCalls(m.content);
        if (calls.length > 0) parts.push({ text: `[Assistant tool calls]: ${calls.join("; ")}` });
        break;
      }
      case "toolResult": {
        const text = textOf(m.content);
        const name = typeof m.toolName === "string" ? ` (${m.toolName})` : "";
        if (text.trim()) parts.push({ label: `[Tool result${name}${m.isError === true ? ", error" : ""}]: `, body: text });
        break;
      }
      case "bashExecution": {
        // A `!!` command was never in the context; Pi leaves it out too.
        if (m.excludeFromContext === true) break;
        const exit = typeof m.exitCode === "number" && m.exitCode !== 0 ? `, exit ${m.exitCode}` : "";
        parts.push({ label: `[User shell${exit}]: $ ${capText(String(m.command), ARGS_CHARS)}\n`, body: typeof m.output === "string" ? m.output : "" });
        break;
      }
      case "custom": {
        const text = textOf(m.content);
        if (text.trim()) parts.push({ text: `[Extension message]: ${capText(text, ASSISTANT_CHARS)}` });
        break;
      }
      case "branchSummary":
      case "compactionSummary":
        if (typeof m.summary === "string" && m.summary.trim()) parts.push({ text: `[Earlier summary]: ${capText(m.summary, USER_CHARS)}` });
        break;
      default:
        // System prompts and unknown roles are not conversation.
        break;
    }
  }
  return parts;
}

export interface SerializedSpan {
  text: string;
  /** The per-result cap that was applied. */
  resultCap: number;
  /** Tool results (and user shell outputs) in the span, and how many were capped. */
  results: number;
  capped: number;
}

/**
 * The span as text for the summarizer. Every tool result shares what is left of
 * the budget after the fixed text (`fixedChars` is the prompt around it).
 */
export function serializeForRecall(
  history: readonly MessageLike[],
  turnPrefix: readonly MessageLike[],
  options: { budgetChars: number; fixedChars?: number; maxResultChars?: number },
): SerializedSpan {
  const parts = partsOf(history);
  if (turnPrefix.length > 0) parts.push({ text: TURN_PREFIX_MARKER }, ...partsOf(turnPrefix));
  const fixed = (options.fixedChars ?? 0) + parts.reduce((sum, part) => sum + ("body" in part ? part.label.length : part.text.length) + 2, 0);
  const lengths = parts.flatMap((part) => ("body" in part ? [part.body.length] : []));
  const cap = resultCap(lengths, options.budgetChars - fixed, options.maxResultChars);
  return {
    text: parts.map((part) => ("body" in part ? `${part.label}${capText(part.body, cap)}` : part.text)).join("\n\n"),
    resultCap: cap,
    results: lengths.length,
    capped: lengths.filter((length) => length > cap).length,
  };
}

export interface RecallPromptInput {
  readonly conversation: string;
  /** The previous summary without what this module appends (see previousSummaryBody). */
  readonly previousSummary?: string;
  readonly requests: readonly string[];
  readonly customInstructions?: string;
}

/** The one user message the summarizer gets: context blocks, then the instructions. */
export function buildRecallPrompt(input: RecallPromptInput): string {
  const parts: string[] = [];
  if (input.requests.length > 0) {
    parts.push(`<user-requests>\n${REQUESTS_NOTE}\n\n${input.requests.map((request, i) => `[${i + 1}] ${request}`).join("\n\n")}\n</user-requests>`);
  }
  parts.push(`<conversation>\n${input.conversation}\n</conversation>`);
  if (input.previousSummary) parts.push(`<previous-summary>\n${input.previousSummary}\n</previous-summary>`);
  parts.push(input.previousSummary ? UPDATE_INSTRUCTIONS : INITIAL_INSTRUCTIONS);
  const focus = input.customInstructions?.trim();
  if (focus) parts.push(`Additional focus: ${focus}`);
  return parts.join("\n\n");
}

const FILE_LISTS_TAIL = /(?:\s*<(read-files|modified-files)>[\s\S]*?<\/\1>)+\s*$/;

/** A previous summary without the parts that are appended, not written by a model (they are rebuilt). */
export function previousSummaryBody(summary: string): string {
  const at = summary.indexOf(`\n${USER_REQUESTS_HEADING}`);
  return (at >= 0 ? summary.slice(0, at) : summary).replace(FILE_LISTS_TAIL, "").trim();
}

/**
 * The user's own messages that leave the context with this compaction: every
 * user message on the branch before the first kept entry (so a request survives
 * any number of compactions), the last 8, 2,000 characters each. Without the
 * branch, the summarized span's own.
 */
export function userRequests(entries: readonly unknown[] | undefined, firstKeptEntryId: string, span: readonly MessageLike[]): string[] {
  const all = entries ?? [];
  const end = all.findIndex((entry) => (entry as { id?: unknown } | null)?.id === firstKeptEntryId);
  const messages =
    end >= 0
      ? all.slice(0, end).flatMap((entry) => {
          const e = entry as { type?: unknown; message?: MessageLike } | null;
          return e?.type === "message" && e.message?.role === "user" ? [e.message] : [];
        })
      : span.filter((m) => m.role === "user");
  return messages
    .map((m) => textOf(m.content).trim())
    .filter((text) => text.length > 0)
    .slice(-REQUESTS_KEPT)
    .map((text) => capText(text, REQUEST_CHARS));
}

export function formatUserRequests(requests: readonly string[]): string {
  if (requests.length === 0) return "";
  return `\n\n${USER_REQUESTS_HEADING}\n\n${requests.map((request) => `<user-request>\n${request}\n</user-request>`).join("\n\n")}`;
}

export interface FileOpsLike {
  readonly read?: Iterable<string>;
  readonly written?: Iterable<string>;
  readonly edited?: Iterable<string>;
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

/**
 * Read-only and modified files, cumulative like Pi's: Pi carries the lists of
 * its own previous summary but not of an extension's, so the newest compaction
 * entry's lists are merged here.
 */
export function fileLists(fileOps: FileOpsLike | undefined, entries: readonly unknown[] | undefined): { readFiles: string[]; modifiedFiles: string[] } {
  const read = new Set<string>(fileOps?.read ?? []);
  const modified = new Set<string>([...(fileOps?.written ?? []), ...(fileOps?.edited ?? [])]);
  const previous = [...(entries ?? [])].reverse().find((entry) => (entry as { type?: unknown } | null)?.type === "compaction") as
    | { details?: { readFiles?: unknown; modifiedFiles?: unknown } }
    | undefined;
  for (const file of strings(previous?.details?.readFiles)) read.add(file);
  for (const file of strings(previous?.details?.modifiedFiles)) modified.add(file);
  return { readFiles: [...read].filter((file) => !modified.has(file)).sort(), modifiedFiles: [...modified].sort() };
}

/** Pi's formatFileOperations (not exported by the package). */
export function formatFileLists(readFiles: readonly string[], modifiedFiles: readonly string[]): string {
  const sections: string[] = [];
  if (readFiles.length > 0) sections.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
  if (modifiedFiles.length > 0) sections.push(`<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`);
  return sections.length > 0 ? `\n\n${sections.join("\n\n")}` : "";
}

export interface SummarizerModel {
  readonly provider: string;
  readonly id: string;
  readonly contextWindow?: number;
  readonly maxTokens?: number;
}

export interface ModelLookup<M> {
  find(provider: string, modelId: string): M | undefined;
  hasConfiguredAuth(model: M): boolean;
}

/**
 * The model that writes the summary: the session's own physical model, or Savant
 * when the session runs on the virtual router model and the harness mode allows
 * it (`allowed`; the router's own pick for Pi's summary keeps to the mode too).
 * Undefined when there is none with credentials (Pi's own compaction runs).
 */
export function summarizerModel<M extends SummarizerModel>(
  model: M | undefined,
  registry: ModelLookup<M> | undefined,
  allowed: (provider: string, modelId: string) => boolean = () => true,
): M | undefined {
  if (!model || !registry) return undefined;
  if (model.provider !== ROUTER_PROVIDER) return registry.hasConfiguredAuth(model) ? model : undefined;
  const savant = registry.find(VIRTUAL_SUMMARIZER.provider, VIRTUAL_SUMMARIZER.id);
  return savant && allowed(savant.provider, savant.id) && registry.hasConfiguredAuth(savant) ? savant : undefined;
}

export interface RecallInput {
  readonly preparation: {
    readonly messagesToSummarize: readonly MessageLike[];
    readonly turnPrefixMessages: readonly MessageLike[];
    readonly previousSummary?: string;
    readonly fileOps?: FileOpsLike;
    readonly firstKeptEntryId: string;
    readonly tokensBefore: number;
  };
  readonly branchEntries?: readonly unknown[];
  readonly customInstructions?: string;
  readonly signal?: AbortSignal;
  /** Per-result cap when everything fits (maxResultChars()); default 32,000. */
  readonly maxResultChars?: number;
}

export interface SummaryRequest {
  systemPrompt: string;
  messages: { role: "user"; content: { type: "text"; text: string }[]; timestamp: number }[];
}

export interface SummaryOptions {
  maxTokens: number;
  signal?: AbortSignal;
  cacheRetention: "none";
  sessionId: string;
}

export interface SummaryResponse {
  readonly content?: readonly { readonly type: string; readonly text?: string }[];
  readonly stopReason?: string;
  readonly errorMessage?: string;
  readonly usage?: unknown;
}

export type RecallOutcome<U> =
  | {
      ok: true;
      compaction: {
        summary: string;
        firstKeptEntryId: string;
        tokensBefore: number;
        usage: U;
        details: { readFiles: string[]; modifiedFiles: string[]; harness: typeof RECALL_HARNESS };
      };
      stats: { messages: number; results: number; capped: number; resultCap: number };
    }
  | { ok: false; why: string };

/** The summary's output limit: the model's own, at most 32,000 tokens. */
function summaryMaxTokens(model: SummarizerModel): number {
  const limit = Number(model.maxTokens);
  return limit > 0 ? Math.min(limit, SUMMARY_MAX_TOKENS) : SUMMARY_MAX_TOKENS;
}

/**
 * One summarization call. Any failure (an error, an abort, a summary cut at the
 * output limit or an empty one) is `ok: false` with the reason, so the caller
 * can fall back to Pi's own compaction; it never throws.
 */
export async function runRecallCompaction<M extends SummarizerModel, R extends SummaryResponse>(
  input: RecallInput,
  model: M,
  complete: (model: M, request: SummaryRequest, options: SummaryOptions) => Promise<R>,
): Promise<RecallOutcome<R["usage"]>> {
  const p = input.preparation;
  try {
    const requests = userRequests(input.branchEntries, p.firstKeptEntryId, [...p.messagesToSummarize, ...p.turnPrefixMessages]);
    const previousSummary = p.previousSummary ? previousSummaryBody(p.previousSummary) : undefined;
    const prompt = (conversation: string) => buildRecallPrompt({ conversation, previousSummary, requests, customInstructions: input.customInstructions });
    const span = serializeForRecall(p.messagesToSummarize, p.turnPrefixMessages, {
      budgetChars: recallBudgetChars(model.contextWindow),
      fixedChars: prompt("").length + RECALL_SYSTEM_PROMPT.length,
      maxResultChars: input.maxResultChars,
    });
    const response = await complete(
      model,
      { systemPrompt: RECALL_SYSTEM_PROMPT, messages: [{ role: "user", content: [{ type: "text", text: prompt(span.text) }], timestamp: Date.now() }] },
      { maxTokens: summaryMaxTokens(model), signal: input.signal, cacheRetention: "none", sessionId: randomUUID() },
    );
    if (input.signal?.aborted || response.stopReason === "aborted") return { ok: false, why: "aborted" };
    if (response.stopReason === "length") return { ok: false, why: "the summary hit the output limit" };
    if (response.stopReason !== "stop") return { ok: false, why: `the summarizer stopped with ${String(response.stopReason)}: ${response.errorMessage ?? "no message"}` };
    const text = (response.content ?? [])
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n")
      .trim();
    if (!text) return { ok: false, why: "the summary was empty" };
    const { readFiles, modifiedFiles } = fileLists(p.fileOps, input.branchEntries);
    return {
      ok: true,
      compaction: {
        summary: `${text}${formatUserRequests(requests)}${formatFileLists(readFiles, modifiedFiles)}`,
        firstKeptEntryId: p.firstKeptEntryId,
        tokensBefore: p.tokensBefore,
        usage: response.usage,
        details: { readFiles, modifiedFiles, harness: RECALL_HARNESS },
      },
      stats: { messages: p.messagesToSummarize.length + p.turnPrefixMessages.length, results: span.results, capped: span.capped, resultCap: span.resultCap },
    };
  } catch (error) {
    return { ok: false, why: input.signal?.aborted ? "aborted" : `the summarizer failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

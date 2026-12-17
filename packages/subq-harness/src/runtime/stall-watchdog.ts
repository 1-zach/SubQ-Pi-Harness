// ---------------------------------------------------------------------------
// Stall watchdog for streaming chat requests (2026-12-16).
//
// Fleet, 48 h, 34,340 SubQ calls: 31 took over 3 minutes and 6 over 10 (max
// 1,225 s), most with tiny outputs, and each froze its agent for that long.
// Replayed, such a request gets HTTP 200 after ~15 s and then only SSE comments
// (": keepalive") every 15 s - never a `data:` event. Pi's undici body timeout
// (300 s) never fires because every keepalive resets it, and the SDK timeout
// only covers getting the response. A healthy stream sends its first `data:`
// event within ~1 s and never goes 2 s without one.
//
// wrapFetch() watches only streaming chat requests to the configured hosts and
// fails a stream that carries no `data:` line for too long with an error whose
// message Pi's retry policy matches ("timed out"), so Pi retries instead of
// waiting. The bytes pass through unchanged.
//
// The stall is deterministic for an exact message prefix: replaying the same
// messages stalls again even with another user/seed/max_tokens or one more
// message appended, while a zero-width space added to the last message's text
// answers in about a second. So the prefix of a stalled request is remembered
// (per host, in memory) and every later request that starts with it gets that
// one-character escape - the same bytes on every call, so the conversation never
// re-enters the stuck prefix and the provider's prompt cache keeps working.
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";

type Fetch = typeof globalThis.fetch;
type FetchInput = Parameters<Fetch>[0];
type FetchInit = Parameters<Fetch>[1];

export const DEFAULT_STALL_TIMEOUT_SEC = 90;
export const DEFAULT_STALL_HOST = "api.subq.ai";
/** Appended to the stuck message's text: invisible, and enough to change the prefix the provider is stuck on. */
export const ESCAPE_TEXT = "\u200b";
/** Escape levels one request may carry; a request still stuck after that is sent as Pi built it. */
export const MAX_ESCAPES = 3;
/** Stuck prefixes remembered per process (oldest dropped first). */
export const MAX_STUCK_PREFIXES = 50;
const CHARS_PER_TOKEN = 3.5;
const WATCHDOG = Symbol.for("subq-harness:stall-watchdog");
const STREAM_TRUE = /"stream"\s*:\s*true/;
const MODEL_FIELD = /"model"\s*:\s*"([^"\\]*)"/;
/** "data:" as bytes. */
const DATA_PREFIX = [0x64, 0x61, 0x74, 0x61, 0x3a];
const LF = 0x0a;
const CR = 0x0d;
/** Chunks the relay may read ahead of a slow consumer, so a busy reader does not look like a silent server. */
const READ_AHEAD_CHUNKS = 16;

export type StallPhase = "first" | "gap";

export interface StallInfo {
  host: string;
  phase: StallPhase;
  /** How long the stream went without a `data:` line ("first": since the request started). */
  waitedMs: number;
  /** The limit that applied (the first-data limit grows with the prompt). */
  limitMs: number;
  /** Characters in the request body as sent. */
  promptChars: number;
  model?: string;
  /** Messages in the stalled request and the hash of all of them: the prefix now known to be stuck. */
  n?: number;
  prefix?: string;
  /** Escape levels the stalled request already carried (0: sent as Pi built it). */
  escapes: number;
}

export interface EscapeInfo {
  host: string;
  model?: string;
  /** The stuck prefix this request was steered around: its message count and hash. */
  n: number;
  prefix: string;
  /** Escape level on the stuck message (1: the first zero-width space). */
  level: number;
  promptChars: number;
}

export interface StallWatchdogOptions {
  /** A stream with no `data:` line this long after the request started is cut (scaled up with the prompt size). */
  firstDataMs: number;
  /** A stream that sent data and then none for this long is cut. */
  gapMs: number;
  /** Hosts whose streaming chat requests are watched: "api.subq.ai", or "host:port". */
  hosts: readonly string[];
  onStall?: (info: StallInfo) => void;
  /** The first time a stuck prefix is escaped; later requests get the same rewrite without a call. */
  onEscape?: (info: EscapeInfo) => void;
}

/** What a stalled stream fails with. Not an AbortError: the SDK would swallow that as a user abort. */
export class StreamStallError extends Error {
  override name = "StreamStallError";
  readonly info: StallInfo;

  constructor(message: string, info: StallInfo) {
    super(message);
    this.info = info;
  }
}

/** Seconds from the setting or env: default 90; 0, "off", "false" or "none" turn it off; junk falls back to the default. */
export function resolveStallTimeoutSec(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_STALL_TIMEOUT_SEC;
  if (raw === false) return undefined;
  const text = String(raw).trim().toLowerCase();
  if (["0", "off", "false", "none"].includes(text)) return undefined;
  const seconds = Number(text);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_STALL_TIMEOUT_SEC;
}

/** "https://API.subq.ai/v1", "api.subq.ai/v1" or "127.0.0.1:8080" -> the URL host; "" when there is none. */
function hostOf(value: unknown): string {
  if (typeof value !== "string") return "";
  const text = value.trim().toLowerCase();
  try {
    return new URL(text.includes("://") ? text : `https://${text}`).host;
  } catch {
    return "";
  }
}

/** The watched hosts: the SubQ provider's (from its base URL, else api.subq.ai) plus any extra ones. */
export function stallHosts(baseUrl: unknown, extra: unknown): string[] {
  const hosts = new Set([hostOf(baseUrl) || DEFAULT_STALL_HOST]);
  for (const value of Array.isArray(extra) ? extra : []) {
    const host = hostOf(value);
    if (host) hosts.add(host);
  }
  return [...hosts];
}

/** The first-data limit for a body of `promptChars`: base x (1 + estimated tokens / 1M), tokens ~ chars / 3.5. */
export function firstDataLimitMs(baseMs: number, promptChars: number): number {
  return Math.round(baseMs * (1 + promptChars / CHARS_PER_TOKEN / 1_000_000));
}

export function stallMessage(host: string, phase: StallPhase, waitedMs: number, detail: string): string {
  const seconds = waitedMs < 10_000 ? (waitedMs / 1000).toFixed(1) : String(Math.round(waitedMs / 1000));
  const what = phase === "first" ? `no data in ${seconds} s (${detail})` : `no data for ${seconds} s after the stream started`;
  return `Stream stalled on ${host}: ${what}, timed out by the harness stall watchdog`;
}

/** Calls onData at every line that starts with "data:", across chunk boundaries; comments (": keepalive") and other fields do not count. */
export function dataLineScanner(onData: () => void): (chunk: Uint8Array) => void {
  // Bytes of "data:" matched at the start of the current line; -1: the line is something else.
  let matched = 0;
  return (chunk) => {
    for (const byte of chunk) {
      if (byte === LF || byte === CR) matched = 0;
      else if (matched >= 0) {
        if (byte !== DATA_PREFIX[matched]) matched = -1;
        else if (++matched === DATA_PREFIX.length) {
          matched = -1;
          onData();
        }
      }
    }
  };
}

// ---- stuck prefixes ----------------------------------------------------------

/** JSON with object keys sorted at every level, so key order never changes a hash. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .toSorted()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** What identifies a message for the prefix hash: its role, content and tool calls. */
function messageKey(message: unknown): string {
  const { role, content, tool_calls } = Object(message) as { role?: unknown; content?: unknown; tool_calls?: unknown };
  return canonicalJson({ role, content, tool_calls });
}

/** Hash (16 hex chars) of messages[0..n-1] for every n in `lengths`, in one pass. */
function prefixHashes(messages: readonly unknown[], lengths: ReadonlySet<number>): Map<number, string> {
  const hashes = new Map<number, string>();
  const hash = createHash("sha256");
  const last = Math.max(0, ...lengths);
  for (let i = 0; i < last; i++) {
    hash.update(`${messageKey(messages[i])}\n`);
    if (lengths.has(i + 1)) hashes.set(i + 1, hash.copy().digest("hex").slice(0, 16));
  }
  return hashes;
}

/** Hash (16 hex chars) of messages[0..n-1] as role + content + tool_calls in canonical JSON; n is 1..messages.length. */
export function prefixHash(messages: readonly unknown[], n: number): string {
  return prefixHashes(messages, new Set([n])).get(n)!;
}

const isTextPart = (part: unknown): part is { type: "text"; text: string } => Object(part).type === "text" && typeof Object(part).text === "string";
const lastTextPart = (content: unknown) => (Array.isArray(content) ? content.findLast(isTextPart) : undefined);

/** Index of the last of the first n messages with text to extend (string content or a text part), or -1. Null content (a tool call) is skipped. */
export function escapeTarget(messages: readonly unknown[], n: number): number {
  for (let i = Math.min(n, messages.length) - 1; i >= 0; i--) {
    const content = Object(messages[i]).content;
    if (typeof content === "string" || lastTextPart(content)) return i;
  }
  return -1;
}

function appendEscape(message: unknown): void {
  const target = Object(message) as { content?: unknown };
  if (typeof target.content === "string") target.content += ESCAPE_TEXT;
  else lastTextPart(target.content)!.text += ESCAPE_TEXT;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function messagesOf(request: unknown): unknown[] {
  const messages = Object(request).messages;
  return Array.isArray(messages) ? messages : [];
}

interface StuckPrefix {
  host: string;
  n: number;
  hash: string;
  /** An escape around it was reported already. */
  escaped: boolean;
}

/** Message prefixes that stalled, per host (in memory, bounded), and the rewrite that steers a request around them. */
export class StuckPrefixes {
  private readonly list: StuckPrefix[] = [];

  /** Remember the prefix (all messages) of a request body that stalled; undefined when it has no messages. */
  record(host: string, body: string): { n: number; hash: string } | undefined {
    const messages = messagesOf(parseJson(body));
    if (!messages.length) return undefined;
    const n = messages.length;
    const hash = prefixHash(messages, n);
    const known = this.list.findIndex((p) => p.host === host && p.n === n && p.hash === hash);
    const entry = known >= 0 ? this.list.splice(known, 1)[0]! : { host, n, hash, escaped: false };
    this.list.push(entry);
    if (this.list.length > MAX_STUCK_PREFIXES) this.list.shift();
    return { n, hash };
  }

  /**
   * The body to send instead when the request starts with a stuck prefix of this host: one
   * ESCAPE_TEXT appended to the last text among that prefix's messages, again for each prefix
   * the rewritten messages still start with (a rewrite that stalled too), at most MAX_ESCAPES.
   * The rewrite depends only on the messages, so every later request of the conversation gets
   * the same bytes. Undefined: send the body unchanged.
   */
  escape(host: string, body: string): { body: string; levels: number; fresh: Array<{ n: number; hash: string; level: number }> } | undefined {
    const known = this.list.filter((p) => p.host === host).toSorted((a, b) => a.n - b.n);
    if (!known.length) return undefined;
    const request = parseJson(body);
    const messages = messagesOf(request);
    const candidates = known.filter((p) => p.n <= messages.length);
    const lengths = new Set(candidates.map((p) => p.n));
    const used: StuckPrefix[] = [];
    for (;;) {
      const hashes = prefixHashes(messages, lengths);
      const stuck = candidates.find((p) => hashes.get(p.n) === p.hash);
      if (!stuck) break;
      // Escaped MAX_ESCAPES times and still on a stuck prefix: send it as Pi built it.
      if (used.length === MAX_ESCAPES) return undefined;
      const target = escapeTarget(messages, stuck.n);
      if (target < 0) break;
      appendEscape(messages[target]);
      used.push(stuck);
    }
    if (!used.length) return undefined;
    const fresh = used.flatMap((p, i) => (p.escaped ? [] : [{ n: p.n, hash: p.hash, level: i + 1 }]));
    for (const p of used) p.escaped = true;
    return { body: JSON.stringify(request), levels: used.length, fresh };
  }
}

// ---- the fetch wrapper -------------------------------------------------------

interface Target {
  input: string | URL;
  init: RequestInit;
  opts: StallWatchdogOptions;
  host: string;
  body: string;
  binary: boolean;
}

/** A streaming chat request to a watched host, or undefined for everything that passes straight through. */
function watchTarget(input: FetchInput, init: FetchInit, opts: StallWatchdogOptions): Target | undefined {
  if (!(opts.firstDataMs > 0 && opts.gapMs > 0)) return undefined;
  if (!init || String(init.method).toUpperCase() !== "POST" || init.signal?.aborted) return undefined;
  if (typeof input !== "string" && !(input instanceof URL)) return undefined;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return undefined;
  }
  if (!url.pathname.includes("/chat/completions")) return undefined;
  if (!opts.hosts.some((host) => host.toLowerCase() === url.host || host.toLowerCase() === url.hostname)) return undefined;
  const raw = init.body;
  const body = typeof raw === "string" ? raw : raw instanceof Uint8Array ? new TextDecoder().decode(raw) : undefined;
  if (body === undefined || !STREAM_TRUE.test(body)) return undefined;
  return { input, init, opts, host: url.host, body, binary: typeof raw !== "string" };
}

function notify<T>(callback: ((info: T) => void) | undefined, info: T): void {
  try {
    callback?.(info);
  } catch {
    // A broken callback never breaks a request.
  }
}

function watch(baseFetch: Fetch, target: Target, stuck: StuckPrefixes): Promise<Response> {
  const { opts, host, init } = target;
  const model = MODEL_FIELD.exec(target.body)?.[1];
  const escaped = stuck.escape(host, target.body);
  const sent = escaped ? escaped.body : target.body;
  const escapes = escaped ? escaped.levels : 0;
  for (const p of escaped?.fresh ?? []) notify(opts.onEscape, { host, model, n: p.n, prefix: p.hash, level: p.level, promptChars: sent.length });
  // Untouched unless escaped: a healthy request's body is the caller's own object.
  const payload = escaped ? (target.binary ? new TextEncoder().encode(sent) : sent) : init.body;

  const caller = init.signal;
  const upstream = new AbortController();
  const firstLimit = firstDataLimitMs(opts.firstDataMs, sent.length);
  let phase: StallPhase = "first";
  let lastData = performance.now();
  let headers = false;
  let bytes = false;
  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Rejects the fetch while the headers are on their way; errors the body once it flows.
  let fail: (error: Error) => void = () => {};

  const finish = () => {
    done = true;
    clearTimeout(timer);
    caller?.removeEventListener("abort", onCallerAbort);
  };
  const onCallerAbort = () => {
    finish();
    upstream.abort(caller?.reason);
  };
  const stall = () => {
    const waitedMs = Math.round(performance.now() - lastData);
    const detail = headers ? (bytes ? "keepalives only" : "headers only") : "no response headers";
    // Recorded before the error surfaces, so Pi's retry already sees the stuck prefix.
    const prefix = stuck.record(host, sent);
    const info: StallInfo = { host, phase, waitedMs, limitMs: phase === "first" ? firstLimit : opts.gapMs, promptChars: sent.length, model, n: prefix?.n, prefix: prefix?.hash, escapes };
    const error = new StreamStallError(stallMessage(host, phase, waitedMs, detail), info);
    finish();
    fail(error);
    upstream.abort(error);
    notify(opts.onStall, info);
  };
  const arm = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(stall, ms);
  };
  const onData = () => {
    // A chunk read before an abort can still pass through the relay; it must not arm a new timer.
    if (done) return;
    phase = "gap";
    lastData = performance.now();
    arm(opts.gapMs);
  };

  arm(firstLimit);
  caller?.addEventListener("abort", onCallerAbort, { once: true });
  return new Promise<Response>((resolve, reject) => {
    fail = reject;
    baseFetch(target.input, { ...init, body: payload, signal: upstream.signal }).then(
      (response) => {
        if (done) {
          // Cut while the headers were on their way: nobody will read this body.
          void response.body?.cancel().catch(() => {});
          return;
        }
        headers = true;
        if (!response.ok || !response.body) {
          finish();
          resolve(response);
          return;
        }
        const scan = dataLineScanner(onData);
        const relay = new TransformStream<Uint8Array, Uint8Array>(
          {
            start: (controller) => {
              fail = (error) => controller.error(error);
            },
            transform: (chunk, controller) => {
              bytes = true;
              scan(chunk);
              controller.enqueue(chunk);
            },
          },
          undefined,
          { highWaterMark: READ_AHEAD_CHUNKS },
        );
        // Settles on the end of the stream, an upstream error, a cancel by the reader or a stall.
        response.body.pipeTo(relay.writable).then(finish, finish);
        const relayed = new Response(relay.readable, { status: response.status, statusText: response.statusText, headers: response.headers });
        Object.defineProperty(relayed, "url", { value: response.url });
        resolve(relayed);
      },
      (error: unknown) => {
        finish();
        reject(error);
      },
    );
  });
}

/**
 * A fetch with the same signature that watches streaming chat requests (POST, a path with
 * /chat/completions, `"stream": true` in a string or Uint8Array body) to `hosts`. Anything else
 * goes straight to `baseFetch` untouched. `options` may be a function read on every request
 * (undefined: off), so the limits can change without wrapping again.
 */
export function wrapFetch(baseFetch: Fetch, options: StallWatchdogOptions | (() => StallWatchdogOptions | undefined)): Fetch {
  const stuck = new StuckPrefixes();
  const watchdog = (input: FetchInput, init?: FetchInit): Promise<Response> => {
    const opts = typeof options === "function" ? options() : options;
    const target = opts && watchTarget(input, init, opts);
    return target ? watch(baseFetch, target, stuck) : baseFetch(input, init);
  };
  return Object.assign(watchdog, { [WATCHDOG]: true }) as Fetch;
}

/** True for a fetch returned by wrapFetch (in any copy of this module), so a process wraps its fetch only once. */
export function isWatchdogFetch(fetchFn: unknown): boolean {
  return typeof fetchFn === "function" && (fetchFn as unknown as Record<symbol, unknown>)[WATCHDOG] === true;
}

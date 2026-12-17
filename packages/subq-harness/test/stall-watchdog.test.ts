// The stall watchdog (src/runtime/stall-watchdog.ts): a fetch wrapper that cuts a streaming chat
// request whose stream carries no `data:` line for too long, and escapes the message prefix that
// stalled on later requests. Fake fetches script the SSE bodies; one test runs the real fetch
// against a local server that only sends keepalives. Nothing here calls the real SubQ API.
import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { classifyFailure } from "../src/router/failover.ts";
import {
  canonicalJson,
  dataLineScanner,
  DEFAULT_STALL_HOST,
  DEFAULT_STALL_TIMEOUT_SEC,
  ESCAPE_TEXT,
  escapeTarget,
  firstDataLimitMs,
  isWatchdogFetch,
  MAX_ESCAPES,
  MAX_STUCK_PREFIXES,
  prefixHash,
  resolveStallTimeoutSec,
  stallHosts,
  stallMessage,
  StreamStallError,
  StuckPrefixes,
  wrapFetch,
  type EscapeInfo,
  type StallInfo,
  type StallWatchdogOptions,
} from "../src/runtime/stall-watchdog.ts";

// Pi's own retry rule when the host package is installed (CI installs it), else the part of it a stall relies on.
const piAi = await import("@earendil-works/pi-ai").catch(() => undefined);
const piRetries = (errorMessage: string): boolean =>
  piAi ? piAi.isRetryableAssistantError({ role: "assistant", stopReason: "error", errorMessage } as never) : /timed? out/i.test(errorMessage);

type FetchInput = Parameters<typeof fetch>[0];
const encoder = new TextEncoder();
const CHAT = "https://api.subq.ai/v1/chat/completions";
const HOSTS = [DEFAULT_STALL_HOST];
const system = { role: "system", content: "You are a coding agent." };
const user = (content: unknown) => ({ role: "user", content });
const chat = (messages: unknown[] = [system, user("fix the bug")], extra: Record<string, unknown> = {}) =>
  JSON.stringify({ model: "subq-savant-1.4", messages, stream: true, stream_options: { include_usage: true }, ...extra });
const post = (body: BodyInit, extra: RequestInit = {}): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body, ...extra });
const timeouts = () => process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;

/** A response body under the test's control. Like undici, it errors when the request is aborted (unless told not to). */
function upstream(signal?: AbortSignal | null, followAbort = true) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = {
    cancelled: undefined as unknown,
    stream: new ReadableStream<Uint8Array>({
      start: (c) => {
        controller = c;
      },
      cancel: (reason) => {
        body.cancelled = reason ?? "cancelled";
      },
    }),
    push: (chunk: string | Uint8Array) => controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk),
    close: () => controller.close(),
    error: (reason: unknown) => controller.error(reason),
  };
  if (followAbort) signal?.addEventListener("abort", () => controller.error(signal.reason));
  return body;
}
type Upstream = ReturnType<typeof upstream>;
const sse = (body: Upstream) => new Response(body.stream, { status: 200, statusText: "OK", headers: { "content-type": "text/event-stream" } });

interface Call {
  input: unknown;
  init: RequestInit | undefined;
  body: Upstream;
}

/** A fake fetch that records every call; by default it answers with an SSE body that sends nothing until the test pushes. */
function fakeFetch(respond: (call: Call) => Response | Promise<Response> = (call) => sse(call.body), followAbort = true) {
  const calls: Call[] = [];
  const fetchFn = ((input: unknown, init?: RequestInit) => {
    const call = { input, init, body: upstream(init?.signal, followAbort) };
    calls.push(call);
    return Promise.resolve().then(() => respond(call));
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

/** A server that never sends the headers: like undici, the fetch only rejects when its signal aborts (also if it already has). */
const neverAnswers = (call: Call) =>
  new Promise<Response>((_, reject) => {
    const signal = call.init!.signal!;
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason));
  });

/** Pushes a keepalive comment now and every few ms until the stream is closed. */
function keepalives(body: Upstream, everyMs = 5): () => void {
  const push = () => {
    try {
      body.push(": keepalive\n\n");
    } catch {
      clearInterval(timer);
    }
  };
  const timer = setInterval(push, everyMs);
  push();
  return () => clearInterval(timer);
}

const failureOf = (promise: Promise<unknown>) => promise.then(
  () => assert.fail("expected a failure"),
  (error: unknown) => error,
);

// ---- pure helpers ------------------------------------------------------------

test("the stall timeout setting: default, explicit seconds, off, and junk falls back", () => {
  assert.equal(resolveStallTimeoutSec(undefined), DEFAULT_STALL_TIMEOUT_SEC);
  assert.equal(resolveStallTimeoutSec(null), DEFAULT_STALL_TIMEOUT_SEC);
  assert.equal(resolveStallTimeoutSec(""), DEFAULT_STALL_TIMEOUT_SEC);
  assert.equal(resolveStallTimeoutSec(120), 120);
  assert.equal(resolveStallTimeoutSec(" 0.25 "), 0.25);
  for (const off of [0, "0", "off", "OFF", "false", false, "none"]) assert.equal(resolveStallTimeoutSec(off), undefined, String(off));
  assert.equal(resolveStallTimeoutSec("soon"), DEFAULT_STALL_TIMEOUT_SEC);
  assert.equal(resolveStallTimeoutSec(-5), DEFAULT_STALL_TIMEOUT_SEC);
});

test("watched hosts: the SubQ base URL's host (else api.subq.ai) plus extra hosts in any form", () => {
  assert.deepEqual(stallHosts("https://api.subq.ai/v1", undefined), ["api.subq.ai"]);
  assert.deepEqual(stallHosts("http://127.0.0.1:8080/v1", ["API.Example.com", "https://gw.example.org/v1", "gw.example.org", 42, " ", "http://"]), [
    "127.0.0.1:8080",
    "api.example.com",
    "gw.example.org",
  ]);
  assert.deepEqual(stallHosts(undefined, "api.example.com"), [DEFAULT_STALL_HOST], "not a list: no extra hosts");
  assert.deepEqual(stallHosts("", []), [DEFAULT_STALL_HOST]);
});

test("the first-data limit grows with the prompt: base x (1 + tokens / 1M), tokens ~ chars / 3.5", () => {
  assert.equal(firstDataLimitMs(90_000, 0), 90_000);
  assert.equal(firstDataLimitMs(90_000, 3_500_000), 180_000, "1M tokens doubles it");
  assert.equal(firstDataLimitMs(90_000, 14_000_000), 450_000, "a 4M-token prefill gets five times the base");
});

test("the stall message names the host, the phase and the wait, and says 'timed out' for Pi's retry rule", () => {
  const first = stallMessage("api.subq.ai", "first", 90_400, "keepalives only");
  assert.equal(first, "Stream stalled on api.subq.ai: no data in 90 s (keepalives only), timed out by the harness stall watchdog");
  assert.equal(stallMessage("api.subq.ai", "gap", 1_500, ""), "Stream stalled on api.subq.ai: no data for 1.5 s after the stream started, timed out by the harness stall watchdog");
  assert.ok(piRetries(first));
  assert.equal(classifyFailure(first), "stall");
  // Seconds that look like status codes stay a stall; so does the SDK's wrapper around a headers-phase stall.
  assert.equal(classifyFailure(stallMessage("api.subq.ai", "first", 503_000, "no response headers")), "stall");
  assert.equal(classifyFailure(stallMessage("api.subq.ai", "gap", 401_000, "")), "stall");
  assert.equal(classifyFailure(`Request timed out.: ${first}`), "stall");
  assert.equal(new StreamStallError(first, {} as StallInfo).name, "StreamStallError", "not an AbortError, which the SDK swallows");
});

test("the scanner counts lines that start with data:, across chunk boundaries and line endings", () => {
  const text = 'data: {"a":1}\n\n: keepalive data: no\r\nevent: data:\rdata:{"b":2}\r\n\r\ndat\n:\ndata: [DONE]\n\n';
  const bytes = encoder.encode(text);
  for (let cut = 0; cut <= bytes.length; cut++) {
    let seen = 0;
    const scan = dataLineScanner(() => (seen += 1));
    scan(bytes.subarray(0, cut));
    scan(bytes.subarray(cut));
    assert.equal(seen, 3, `split at ${cut}`);
  }
  let seen = 0;
  const scan = dataLineScanner(() => (seen += 1));
  for (const byte of encoder.encode("da")) scan(Uint8Array.of(byte));
  assert.equal(seen, 0);
  scan(encoder.encode("ta:"));
  assert.equal(seen, 1, "one byte at a time still counts");
});

test("canonical JSON sorts keys at every level, so key order never changes a prefix hash", () => {
  assert.equal(canonicalJson({ b: 1, a: [1, { d: null, c: "x" }], u: undefined }), '{"a":[1,{"c":"x","d":null}],"b":1,"u":null}');
  const one = [{ role: "user", content: [{ type: "text", text: "hi" }] }];
  const same = [{ content: [{ text: "hi", type: "text" }], role: "user", name: "ignored", timestamp: 1 }];
  assert.equal(prefixHash(one, 1), prefixHash(same, 1), "only role, content and tool_calls count");
  assert.match(prefixHash(one, 1), /^[0-9a-f]{16}$/);
  assert.notEqual(prefixHash([user("hi")], 1), prefixHash([user(`hi${ESCAPE_TEXT}`)], 1));
});

test("the escape target is the last of the first n messages with text; null content and parts without text are skipped", () => {
  const toolCall = { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: "{}" } }] };
  const image = user([{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }]);
  const parts = user([{ type: "text", text: "look" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }]);
  assert.equal(escapeTarget([system, user("go"), toolCall], 3), 1);
  assert.equal(escapeTarget([system, parts, image], 3), 1);
  assert.equal(escapeTarget([system, user("go"), toolCall], 1), 0, "only the first n count");
  assert.equal(escapeTarget([toolCall, image], 2), -1);
  assert.equal(escapeTarget([system], 5), 0, "n past the end is clamped");
});

// ---- the stuck-prefix store ----------------------------------------------------

const body = (messages: unknown[]) => chat(messages);
const escapedText = (text: string, levels = 1) => `${text}${ESCAPE_TEXT.repeat(levels)}`;

test("a stalled prefix is escaped on an identical retry: one zero-width space on the last text, nothing else changes", () => {
  const store = new StuckPrefixes();
  const stalled = body([system, user("fix the bug")]);
  assert.deepEqual(store.record("api.subq.ai", stalled), { n: 2, hash: prefixHash(JSON.parse(stalled).messages, 2) });
  const out = store.escape("api.subq.ai", stalled)!;
  assert.equal(out.body, stalled.replace('"fix the bug"', `"${escapedText("fix the bug")}"`), "byte for byte the same apart from the escape");
  assert.equal(out.levels, 1);
  assert.deepEqual(out.fresh, [{ n: 2, hash: prefixHash(JSON.parse(stalled).messages, 2), level: 1 }]);
  const again = store.escape("api.subq.ai", stalled)!;
  assert.equal(again.body, out.body, "the same rewrite every time");
  assert.deepEqual(again.fresh, [], "reported once");
  assert.equal(store.escape("other.example", stalled), undefined, "stuck prefixes are per host");
});

test("follow-ups that extend a stalled conversation carry byte-identical rewritten text and share the serialized prefix", () => {
  const store = new StuckPrefixes();
  const stuck = [system, user("fix the bug")];
  store.record("api.subq.ai", body(stuck));
  const turns = [
    [...stuck, { role: "assistant", content: "Looking.", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"a.ts"}' } }] }],
    [...stuck, { role: "assistant", content: "Looking.", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"a.ts"}' } }] }, { role: "tool", tool_call_id: "c1", content: "export const a = 1;" }],
    [...stuck, { role: "assistant", content: "Looking.", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"a.ts"}' } }] }, { role: "tool", tool_call_id: "c1", content: "export const a = 1;" }, user("and the tests?")],
  ];
  const sent = turns.map((messages) => store.escape("api.subq.ai", body(messages))!.body);
  const marker = `"${escapedText("fix the bug")}"`;
  const ends = sent.map((text) => text.indexOf(marker) + marker.length);
  for (const [i, text] of sent.entries()) {
    assert.ok(ends[i]! > marker.length, `follow-up ${i} carries the rewrite`);
    assert.equal(JSON.parse(text).messages[1].content, escapedText("fix the bug"));
    assert.equal(text.slice(0, ends[i]), sent[0]!.slice(0, ends[0]), `follow-up ${i} shares the prefix up to the end of the stuck message`);
    assert.equal(text, body(turns[i]!).replace('"fix the bug"', marker), "the later messages are untouched");
  }
});

test("a different conversation is never rewritten, and a healthy store rewrites nothing", () => {
  const store = new StuckPrefixes();
  assert.equal(store.escape("api.subq.ai", body([system, user("fix the bug")])), undefined, "nothing recorded: nothing rewritten");
  store.record("api.subq.ai", body([system, user("fix the bug")]));
  assert.equal(store.escape("api.subq.ai", body([system, user("write the docs")])), undefined);
  assert.equal(store.escape("api.subq.ai", body([system])), undefined, "shorter than the stuck prefix");
  assert.equal(store.escape("api.subq.ai", "not json"), undefined);
});

test("a rewrite that stalls too gets one more escape, up to three; after that the request goes out unchanged", () => {
  const store = new StuckPrefixes();
  const original = body([system, user("fix the bug")]);
  store.record("api.subq.ai", original);
  for (let level = 1; level <= MAX_ESCAPES; level++) {
    const out = store.escape("api.subq.ai", original)!;
    assert.equal(out.levels, level);
    assert.equal(JSON.parse(out.body).messages[1].content, escapedText("fix the bug", level));
    assert.deepEqual(out.fresh.map((f) => f.level), [level], "only the new escape is reported");
    store.record("api.subq.ai", out.body); // the rewritten request stalled as well
  }
  assert.equal(store.escape("api.subq.ai", original), undefined, `capped at ${MAX_ESCAPES}`);
});

test("a non-text last message falls back to the previous text message; parts get the escape on their text part", () => {
  const store = new StuckPrefixes();
  const toolCall = { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: "{}" } }] };
  const stalled = body([system, user("run it"), toolCall]);
  store.record("api.subq.ai", stalled);
  const out = JSON.parse(store.escape("api.subq.ai", stalled)!.body);
  assert.equal(out.messages[1].content, escapedText("run it"));
  assert.deepEqual(out.messages[2], toolCall, "the tool call is untouched");

  const picture = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } };
  const parts = user([{ type: "text", text: "what is this?" }, picture]);
  store.record("api.subq.ai", body([system, parts]));
  const withParts = JSON.parse(store.escape("api.subq.ai", body([system, parts]))!.body);
  assert.equal(withParts.messages[1].content[0].text, escapedText("what is this?"));
  assert.deepEqual(withParts.messages[1].content[1], picture);

  store.record("api.subq.ai", body([toolCall]));
  assert.equal(store.escape("api.subq.ai", body([toolCall])), undefined, "no text to extend: sent unchanged");
});

test("the store keeps one entry per prefix, forgets the oldest past its bound, and ignores bodies without messages", () => {
  const store = new StuckPrefixes();
  assert.equal(store.record("api.subq.ai", '{"model":"m","stream":true}'), undefined);
  assert.equal(store.record("api.subq.ai", "not json"), undefined);
  const first = body([user("task 0")]);
  store.record("api.subq.ai", first);
  store.record("api.subq.ai", first);
  assert.equal(store.escape("api.subq.ai", first)!.fresh.length, 1, "recorded twice, still one prefix");
  for (let i = 1; i <= MAX_STUCK_PREFIXES; i++) store.record("api.subq.ai", body([user(`task ${i}`)]));
  assert.equal(store.escape("api.subq.ai", first), undefined, "the oldest prefix was dropped");
  assert.ok(store.escape("api.subq.ai", body([user("task 1")])), "the rest are kept");
});

// ---- the fetch wrapper ---------------------------------------------------------

test("keepalives alone are a first-data stall: the body fails with an error Pi retries, and the request is aborted", async () => {
  const stalls: StallInfo[] = [];
  let stop = () => {};
  const { fetchFn, calls } = fakeFetch((call) => {
    stop = keepalives(call.body);
    return sse(call.body);
  });
  const watched = wrapFetch(fetchFn, { firstDataMs: 40, gapMs: 10_000, hosts: HOSTS, onStall: (info) => stalls.push(info) });
  const sent = chat();
  try {
    const res = await watched(CHAT, post(sent));
    assert.equal(res.status, 200);
    assert.equal(res.statusText, "OK");
    assert.equal(res.headers.get("content-type"), "text/event-stream");
    const error = await failureOf(res.text());
    assert.ok(error instanceof StreamStallError);
    assert.match(error.message, /^Stream stalled on api\.subq\.ai: no data in \d+\.\d s \(keepalives only\), timed out by the harness stall watchdog$/);
    assert.ok(piRetries(error.message), "Pi's retry rule matches it");
    assert.equal(classifyFailure(error.message), "stall");
    const signal = calls[0]!.init!.signal!;
    assert.equal(signal.aborted, true, "the upstream request is aborted");
    assert.equal(signal.reason, error);
    assert.equal(stalls.length, 1);
    const info = stalls[0]!;
    assert.ok(info.waitedMs >= 35, `waited ${info.waitedMs} ms`);
    assert.deepEqual(info, error.info);
    assert.deepEqual(
      { ...info, waitedMs: 0 },
      { host: "api.subq.ai", phase: "first", waitedMs: 0, limitMs: firstDataLimitMs(40, sent.length), promptChars: sent.length, model: "subq-savant-1.4", n: 2, prefix: prefixHash(JSON.parse(sent).messages, 2), escapes: 0 },
    );
  } finally {
    stop();
  }
});

test("a healthy stream passes through byte for byte and leaves no timer behind", async () => {
  const utf8 = encoder.encode('data: {"b":"\u00e9"}\r\r');
  const split = utf8.indexOf(0xc3) + 1; // inside the two-byte character
  const chunks = [encoder.encode(": keepalive\r\n\r\n"), encoder.encode("da"), encoder.encode('ta: {"a":1}\n\n'), utf8.subarray(0, split), utf8.subarray(split), encoder.encode("data: [DONE]\n\n")];
  const stalls: StallInfo[] = [];
  const { fetchFn } = fakeFetch((call) => {
    for (const chunk of chunks) call.body.push(chunk);
    call.body.close();
    return sse(call.body);
  });
  const watched = wrapFetch(fetchFn, { firstDataMs: 10_000, gapMs: 10_000, hosts: HOSTS, onStall: (info) => stalls.push(info) });
  const before = timeouts();
  const res = await watched(CHAT, post(chat()));
  const got = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual(Buffer.from(got), Buffer.concat(chunks.map((c) => Buffer.from(c))));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(timeouts(), before, "the watchdog's timer is cleared");
  assert.equal(stalls.length, 0);
});

test("a data line split across chunks counts: the first-data limit no longer applies", async () => {
  const stalls: StallInfo[] = [];
  const { fetchFn, calls } = fakeFetch((call) => {
    call.body.push("da");
    call.body.push('ta: {"a":1}\n\n');
    return sse(call.body);
  });
  const watched = wrapFetch(fetchFn, { firstDataMs: 30, gapMs: 10_000, hosts: HOSTS, onStall: (info) => stalls.push(info) });
  const res = await watched(CHAT, post(chat()));
  const reader = res.body!.getReader();
  await reader.read();
  await sleep(100); // past the first-data limit
  calls[0]!.body.push("data: [DONE]\n\n");
  calls[0]!.body.close();
  while (!(await reader.read()).done);
  assert.equal(stalls.length, 0);
});

test("data then silence is a gap stall, measured from the last data line", async () => {
  const stalls: StallInfo[] = [];
  const { fetchFn } = fakeFetch((call) => {
    call.body.push('data: {"a":1}\n\n');
    return sse(call.body);
  });
  const watched = wrapFetch(fetchFn, { firstDataMs: 10_000, gapMs: 30, hosts: HOSTS, onStall: (info) => stalls.push(info) });
  const reader = (await watched(CHAT, post(chat()))).body!.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: {"a":1}\n\n');
  const error = await failureOf(reader.read());
  assert.ok(error instanceof StreamStallError);
  assert.match(error.message, /no data for \d+\.\d s after the stream started, timed out by the harness stall watchdog$/);
  assert.equal(stalls[0]!.phase, "gap");
  assert.equal(stalls[0]!.limitMs, 30);
  assert.ok(stalls[0]!.waitedMs >= 25);
});

test("steady data keeps a stream alive past the gap limit", async () => {
  const stalls: StallInfo[] = [];
  const { fetchFn, calls } = fakeFetch();
  const watched = wrapFetch(fetchFn, { firstDataMs: 10_000, gapMs: 500, hosts: HOSTS, onStall: (info) => stalls.push(info) });
  const res = await watched(CHAT, post(chat()));
  const reading = res.text();
  for (let i = 0; i < 24; i++) {
    calls[0]!.body.push(`data: {"i":${i}}\n\n`);
    await sleep(25);
  }
  calls[0]!.body.close();
  assert.match(await reading, /"i":23/);
  assert.equal(stalls.length, 0, "about 600 ms of data with no gap over 500 ms");
});

test("headers that never come: the fetch itself rejects with the stall", async () => {
  const stalls: StallInfo[] = [];
  const { fetchFn } = fakeFetch(neverAnswers);
  const watched = wrapFetch(fetchFn, { firstDataMs: 30, gapMs: 10_000, hosts: HOSTS, onStall: (info) => stalls.push(info) });
  const error = await failureOf(watched(CHAT, post(chat())));
  assert.ok(error instanceof StreamStallError);
  assert.match(error.message, /no data in \d+\.\d s \(no response headers\)/);
  assert.ok(piRetries(error.message));
  assert.equal(stalls[0]!.phase, "first");
});

test("headers and then not one byte is a stall too", async () => {
  const { fetchFn } = fakeFetch();
  const watched = wrapFetch(fetchFn, { firstDataMs: 30, gapMs: 10_000, hosts: HOSTS });
  const res = await watched(CHAT, post(chat()));
  const error = await failureOf(res.text());
  assert.match(String((error as Error).message), /\(headers only\)/);
});

test("a response that arrives after the cut is cancelled, not leaked", async () => {
  const { fetchFn, calls } = fakeFetch((call) => sleep(120).then(() => sse(call.body)), false);
  const watched = wrapFetch(fetchFn, { firstDataMs: 20, gapMs: 10_000, hosts: HOSTS });
  assert.ok((await failureOf(watched(CHAT, post(chat())))) instanceof StreamStallError);
  for (let i = 0; i < 200 && calls[0]!.body.cancelled === undefined; i++) await sleep(10);
  assert.ok(calls[0]!.body.cancelled !== undefined, "the late body was cancelled");
});

test("everything but a streaming chat request to a watched host passes straight through", async () => {
  const response = new Response("ok");
  const seen: Array<[unknown, unknown]> = [];
  const base = ((input: unknown, init?: unknown) => {
    seen.push([input, init]);
    return Promise.resolve(response);
  }) as unknown as typeof fetch;
  let stalls = 0;
  const options: StallWatchdogOptions = { firstDataMs: 5, gapMs: 5, hosts: ["API.subq.ai"], onStall: () => (stalls += 1) };
  const watched = wrapFetch(base, options);
  const cases: Array<[string, FetchInput, RequestInit | undefined]> = [
    ["no init", CHAT, undefined],
    ["a GET", CHAT, { method: "GET" }],
    ["another path (Snap)", "https://api.subq.ai/v1/systemone", post(chat())],
    ["another host", "https://api.anthropic.com/v1/chat/completions", post(chat())],
    ["not streaming (the warm ping)", new URL(CHAT), post(chat(undefined, { stream: false, max_tokens: 1 }))],
    ["a body that is not text", CHAT, post(new URLSearchParams({ stream: "true" }))],
    ["a Request object", new Request(CHAT, { method: "POST", body: chat() }), post(chat())],
    ["not a URL", "::not a url::", post(chat())],
    ["a caller that already aborted", CHAT, post(chat(), { signal: AbortSignal.abort() })],
  ];
  for (const [label, input, init] of cases) {
    seen.length = 0;
    assert.equal(await watched(input, init), response, label);
    assert.deepEqual(seen, [[input, init]], `${label}: the same arguments reach fetch`);
  }
  for (const off of [wrapFetch(base, () => undefined), wrapFetch(base, { ...options, firstDataMs: 0 })]) {
    seen.length = 0;
    const init = post(chat());
    assert.equal(await off(CHAT, init), response);
    assert.equal(seen[0]![1], init, "off: untouched");
  }
  await sleep(40);
  assert.equal(stalls, 0);
});

test("an error status or an empty body comes back as it is, and the timer stops", async () => {
  let stalls = 0;
  for (const answer of [new Response('{"error":{"message":"rate limited"}}', { status: 429 }), new Response(null, { status: 200 })]) {
    const { fetchFn } = fakeFetch(() => answer);
    const watched = wrapFetch(fetchFn, { firstDataMs: 20, gapMs: 20, hosts: HOSTS, onStall: () => (stalls += 1) });
    assert.equal(await watched(CHAT, post(chat())), answer);
  }
  await sleep(60);
  assert.equal(stalls, 0);
});

test("the caller's abort reaches the request, surfaces as an AbortError and stops the timers", async () => {
  let stalls = 0;
  const caller = new AbortController();
  const { fetchFn, calls } = fakeFetch((call) => {
    call.body.push(": keepalive\n\n");
    return sse(call.body);
  });
  const watched = wrapFetch(fetchFn, { firstDataMs: 40, gapMs: 40, hosts: HOSTS, onStall: () => (stalls += 1) });
  const reader = (await watched(CHAT, post(chat(), { signal: caller.signal }))).body!.getReader();
  await reader.read();
  caller.abort();
  const error = await failureOf(reader.read());
  assert.equal((error as Error).name, "AbortError");
  assert.equal(calls[0]!.init!.signal!.reason, caller.signal.reason);

  // Aborted while the headers are on their way.
  const early = new AbortController();
  const { fetchFn: slow } = fakeFetch(neverAnswers);
  const pending = wrapFetch(slow, { firstDataMs: 40, gapMs: 40, hosts: HOSTS, onStall: () => (stalls += 1) })(CHAT, post(chat(), { signal: early.signal }));
  early.abort();
  assert.equal(((await failureOf(pending)) as Error).name, "AbortError");
  await sleep(100);
  assert.equal(stalls, 0, "no stall after an abort");
});

test("a data chunk that passes the relay after an abort does not start a new timer", async () => {
  let stalls = 0;
  const caller = new AbortController();
  const { fetchFn, calls } = fakeFetch(undefined, false);
  const watched = wrapFetch(fetchFn, { firstDataMs: 30, gapMs: 30, hosts: HOSTS, onStall: () => (stalls += 1) });
  const res = await watched(CHAT, post(chat(), { signal: caller.signal }));
  calls[0]!.body.push('data: {"a":1}\n\n'); // read by the relay after the abort below
  caller.abort();
  await sleep(120);
  assert.equal(stalls, 0);
  await res.body!.cancel();
});

test("an upstream error, a failed fetch and a reader's cancel end the watch without a stall", async () => {
  let stalls = 0;
  const onStall = () => (stalls += 1);
  const { fetchFn, calls } = fakeFetch((call) => {
    call.body.push('data: {"a":1}\n\n');
    return sse(call.body);
  });
  const watched = wrapFetch(fetchFn, { firstDataMs: 30, gapMs: 30, hosts: HOSTS, onStall });
  const reader = (await watched(CHAT, post(chat()))).body!.getReader();
  await reader.read();
  const hangUp = new Error("other side closed");
  calls[0]!.body.error(hangUp);
  assert.equal(await failureOf(reader.read()), hangUp);

  const refused = new TypeError("fetch failed");
  const failing = wrapFetch((() => Promise.reject(refused)) as unknown as typeof fetch, { firstDataMs: 30, gapMs: 30, hosts: HOSTS, onStall });
  assert.equal(await failureOf(failing(CHAT, post(chat()))), refused);

  const res = await watched(CHAT, post(chat()));
  await res.body!.cancel("done");
  for (let i = 0; i < 200 && calls[1]!.body.cancelled === undefined; i++) await sleep(5);
  assert.equal(calls[1]!.body.cancelled, "done", "the cancel reaches the upstream body");
  await sleep(100);
  assert.equal(stalls, 0);
});

test("a broken onStall callback does not change what the reader sees", async () => {
  const { fetchFn } = fakeFetch();
  const watched = wrapFetch(fetchFn, {
    firstDataMs: 20,
    gapMs: 20,
    hosts: HOSTS,
    onStall: () => {
      throw new Error("listener bug");
    },
  });
  assert.ok((await failureOf((await watched(CHAT, post(chat()))).text())) instanceof StreamStallError);
});

test("a big prompt gets a longer first-data limit", async () => {
  const stalls: StallInfo[] = [];
  const { fetchFn } = fakeFetch();
  const watched = wrapFetch(fetchFn, { firstDataMs: 40, gapMs: 10_000, hosts: HOSTS, onStall: (info) => stalls.push(info) });
  const big = chat([system, user("x".repeat(350_000))]); // ~100K tokens: +10%
  await failureOf((await watched(CHAT, post(big))).text());
  assert.equal(stalls[0]!.limitMs, firstDataLimitMs(40, big.length));
  assert.equal(stalls[0]!.limitMs, 44);
  assert.ok(stalls[0]!.waitedMs >= 40);
});

test("the stalled prefix is escaped on the retry and on longer follow-ups; another conversation goes through untouched", async () => {
  const stalls: StallInfo[] = [];
  const escapes: EscapeInfo[] = [];
  // Upstream: a body with "fix the bug" and no escape only ever gets keepalives; anything else is answered.
  const { fetchFn, calls } = fakeFetch((call) => {
    const text = typeof call.init!.body === "string" ? call.init!.body : new TextDecoder().decode(call.init!.body as Uint8Array);
    if (text.includes('"fix the bug"')) call.body.push(": keepalive\n\n");
    else {
      call.body.push('data: {"ok":true}\n\ndata: [DONE]\n\n');
      call.body.close();
    }
    return sse(call.body);
  });
  const watched = wrapFetch(fetchFn, { firstDataMs: 30, gapMs: 10_000, hosts: HOSTS, onStall: (info) => stalls.push(info), onEscape: (info) => escapes.push(info) });
  const messages = [system, user("fix the bug")];
  const stalled = chat(messages);
  await failureOf((await watched(CHAT, post(stalled))).text());
  assert.equal(stalls[0]!.n, 2);

  assert.equal(await (await watched(CHAT, post(stalled))).text(), 'data: {"ok":true}\n\ndata: [DONE]\n\n', "the identical retry answers");
  assert.equal(calls[1]!.init!.body, stalled.replace('"fix the bug"', `"${escapedText("fix the bug")}"`));
  assert.deepEqual(escapes, [{ host: "api.subq.ai", model: "subq-savant-1.4", n: 2, prefix: stalls[0]!.prefix, level: 1, promptChars: stalled.length + ESCAPE_TEXT.length }]);

  const followUp = chat([...messages, { role: "assistant", content: "On it." }, user("also add a test")]);
  await (await watched(CHAT, post(followUp))).text();
  assert.equal(calls[2]!.init!.body, followUp.replace('"fix the bug"', `"${escapedText("fix the bug")}"`));
  assert.equal(escapes.length, 1, "an escape is reported once, then applied silently");

  const other = chat([system, user("write the docs")]);
  await (await watched(CHAT, post(other))).text();
  assert.equal(calls[3]!.init!.body, other, "the caller's own body object");

  // A Uint8Array body is escaped as bytes.
  const bytes = encoder.encode(stalled);
  await (await watched(CHAT, post(bytes))).text();
  const sentBytes = calls[4]!.init!.body;
  assert.ok(sentBytes instanceof Uint8Array);
  assert.equal(new TextDecoder().decode(sentBytes), calls[1]!.init!.body);
});

test("an escaped request that stalls again is recorded and the next retry carries one more escape", async () => {
  const stalls: StallInfo[] = [];
  const escapes: EscapeInfo[] = [];
  const { fetchFn, calls } = fakeFetch((call) => {
    const text = String(call.init!.body);
    if (!text.includes(ESCAPE_TEXT.repeat(2))) call.body.push(": keepalive\n\n");
    else {
      call.body.push("data: [DONE]\n\n");
      call.body.close();
    }
    return sse(call.body);
  });
  const watched = wrapFetch(fetchFn, { firstDataMs: 30, gapMs: 10_000, hosts: HOSTS, onStall: (info) => stalls.push(info), onEscape: (info) => escapes.push(info) });
  const stalled = chat();
  await failureOf((await watched(CHAT, post(stalled))).text());
  await failureOf((await watched(CHAT, post(stalled))).text());
  assert.deepEqual(stalls.map((s) => s.escapes), [0, 1]);
  assert.notEqual(stalls[1]!.prefix, stalls[0]!.prefix, "the rewritten prefix is recorded as stuck too");
  assert.equal(await (await watched(CHAT, post(stalled))).text(), "data: [DONE]\n\n");
  assert.equal(JSON.parse(String(calls[2]!.init!.body)).messages[1].content, escapedText("fix the bug", 2));
  assert.deepEqual(escapes.map((e) => [e.level, e.prefix]), [
    [1, stalls[0]!.prefix],
    [2, stalls[1]!.prefix],
  ]);
});

test("the wrapper is marked, so a process can tell its fetch is already wrapped", () => {
  const watched = wrapFetch(fetch, { firstDataMs: 1, gapMs: 1, hosts: HOSTS });
  assert.equal(isWatchdogFetch(watched), true);
  assert.equal(isWatchdogFetch(fetch), false);
  assert.equal(isWatchdogFetch(undefined), false);
});

test("end to end with the real fetch: a local server that only sends keepalives is cut, and the escaped retry is answered", async (t) => {
  const bodies: string[] = [];
  let closed!: () => void;
  const connectionClosed = new Promise<void>((resolve) => (closed = resolve));
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (raw += chunk));
    req.on("end", () => {
      bodies.push(raw);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": keepalive\n\n");
      if (raw.includes(ESCAPE_TEXT)) {
        res.end('data: {"ok":true}\n\ndata: [DONE]\n\n');
        return;
      }
      const timer = setInterval(() => res.write(": keepalive\n\n"), 10);
      res.on("close", () => {
        clearInterval(timer);
        closed();
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/chat/completions`;
  const limits: StallWatchdogOptions = { firstDataMs: 300, gapMs: 300, hosts: ["127.0.0.1"] };
  const watched = wrapFetch(fetch, () => limits);
  const sent = chat();

  const error = await failureOf(watched(url, post(sent)).then((res) => res.text()));
  assert.ok(error instanceof StreamStallError);
  assert.match(error.message, /^Stream stalled on 127\.0\.0\.1:\d+: no data in /);
  assert.ok(piRetries(error.message));
  const giveUp = AbortSignal.timeout(5_000); // unref'd: never holds the process
  await Promise.race([connectionClosed, new Promise((_, reject) => giveUp.addEventListener("abort", () => reject(new Error("the server never saw the request end"))))]);

  limits.firstDataMs = 10_000; // the retry must not race a busy machine
  const retry = await watched(url, post(sent));
  assert.equal(retry.url, url);
  assert.equal(await retry.text(), ': keepalive\n\ndata: {"ok":true}\n\ndata: [DONE]\n\n');
  assert.equal(bodies[1], sent.replace('"fix the bug"', `"${escapedText("fix the bug")}"`));
});

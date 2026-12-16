import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { backoffMs, callSubQSnap, resolveSubqApiKey, sanitizeBase64Image, MAX_SNAP_CHARS, SNAP_MODEL } from "../src/snap.ts";

const noSleep = async () => {};

test("resolveSubqApiKey prefers SUBQ_API_KEY", () => {
  const key = resolveSubqApiKey({ env: { SUBQ_API_KEY: "env-key" }, authJsonPath: "/nonexistent" });
  assert.equal(key, "env-key");
});

test("resolveSubqApiKey falls back to auth.json", async () => {
  const { writeFileSync, mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "subq-auth-"));
  const file = join(dir, "auth.json");
  writeFileSync(file, JSON.stringify({ subq: { type: "api_key", key: "auth-key" } }));
  try {
    assert.equal(resolveSubqApiKey({ env: {}, authJsonPath: file }), "auth-key");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveSubqApiKey ignores command-backed credentials", async () => {
  const { writeFileSync, mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "subq-auth-"));
  const file = join(dir, "auth.json");
  writeFileSync(file, JSON.stringify({ subq: { key: "!security find-generic-password" } }));
  try {
    assert.equal(resolveSubqApiKey({ env: {}, authJsonPath: file }), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("callSubQSnap retries transient failures and reports cost", async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    if (calls === 1) return new Response("busy", { status: 503 });
    return new Response(
      JSON.stringify({
        model: "subq-snap-1.2",
        answers: { ok: { type: "noul", noul: 0.9 } },
        usage: { input_tokens: 1_000_000 },
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;

  const result = await callSubQSnap(
    { hello: "world" },
    { ok: { type: "noul", instructions: "fine?" } },
    [],
    undefined,
    { apiKey: "k", fetchImpl, sleep: noSleep, maxRetries: 2 },
  );

  assert.equal(calls, 2);
  assert.equal(result.estimatedTokens, 1_000_000);
  assert.ok(Math.abs(result.costUsd - 0.04) < 1e-12);
});

test("callSubQSnap does not retry a 400", async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return new Response("bad request", { status: 400 });
  }) as unknown as typeof fetch;

  await assert.rejects(
    callSubQSnap({}, { q: { type: "noul", instructions: "x" } }, [], undefined, {
      apiKey: "k",
      fetchImpl,
      sleep: noSleep,
      maxRetries: 3,
    }),
    /400/,
  );
  assert.equal(calls, 1);
});

test("callSubQSnap requires an explicit key and never reads the environment", async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const saved = process.env.SUBQ_API_KEY;
  process.env.SUBQ_API_KEY = "env-key-must-be-ignored";
  try {
    await assert.rejects(callSubQSnap({}, {}, [], undefined, { fetchImpl }), /Missing SubQ API key/);
  } finally {
    if (saved === undefined) delete process.env.SUBQ_API_KEY;
    else process.env.SUBQ_API_KEY = saved;
  }
  assert.equal(calls, 0, "no request may be sent without an explicit key");
});

test("callSubQSnap retries 529 overloaded and uses jittered backoff", async () => {
  let calls = 0;
  const delays: number[] = [];
  const fetchImpl = (async () => {
    calls += 1;
    if (calls === 1) return new Response('{"error":{"type":"overloaded_error"}}', { status: 529 });
    return new Response(JSON.stringify({ model: "m", answers: {}, usage: { input_tokens: 5 } }), { status: 200 });
  }) as unknown as typeof fetch;
  await callSubQSnap({}, {}, [], undefined, {
    apiKey: "k",
    fetchImpl,
    sleep: async (ms) => {
      delays.push(ms);
    },
    random: () => 0,
  });
  assert.equal(calls, 2);
  assert.deepEqual(delays, [250], "attempt 0 with random()=0 waits 0.5 x 500ms");
});

test("backoffMs stays within 0.5x-1.5x of the exponential base", () => {
  assert.equal(backoffMs(0, () => 0), 250);
  assert.equal(backoffMs(2, () => 0.999999), 3000);
});

test("the harness uses Snap 1.3", () => {
  assert.equal(SNAP_MODEL, "subq-snap-1.3");
});

test("callSubQSnap truncates oversized state", async () => {
  let sent = "";
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    sent = String(init.body);
    return new Response(JSON.stringify({ model: "m", answers: {}, usage: { input_tokens: 10 } }), {
      status: 200,
    });
  }) as unknown as typeof fetch;

  await callSubQSnap("x".repeat(MAX_SNAP_CHARS + 50), {}, [], undefined, {
    apiKey: "k",
    fetchImpl,
    sleep: noSleep,
  });

  assert.ok(sent.includes("TRUNCATED FOR 384K SNAP WINDOW"));
  assert.ok(sent.length < MAX_SNAP_CHARS + 10_000);
});

test("callSubQSnap never splits a surrogate pair when it truncates", async () => {
  let sent = "";
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    sent = String(init.body);
    return new Response(JSON.stringify({ model: "m", answers: {}, usage: { input_tokens: 10 } }), { status: 200 });
  }) as unknown as typeof fetch;
  // An odd-length prefix then an emoji: the cut would fall between its halves.
  const state = "x".repeat(MAX_SNAP_CHARS - 1) + "\u{1F600}" + "y".repeat(50);
  await callSubQSnap(state, {}, [], undefined, { apiKey: "k", fetchImpl, sleep: noSleep });
  const body = JSON.parse(sent) as { state: string };
  // A lone surrogate is a high code unit without its low half (or the reverse).
  const lone: number[] = [];
  for (let i = 0; i < body.state.length; i++) {
    const unit = body.state.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const nextUnit = body.state.charCodeAt(i + 1);
      if (!(nextUnit >= 0xdc00 && nextUnit <= 0xdfff)) lone.push(i);
      else i += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) lone.push(i);
  }
  assert.deepEqual(lone, [], "the truncated state has a lone surrogate");
  assert.ok(body.state.includes("TRUNCATED FOR 384K SNAP WINDOW"));
});

test("sanitizeBase64Image picks the media type by extension and strips prefixes", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "img-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name: string, bytes: Buffer) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, bytes);
    return file;
  };
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
  assert.equal(sanitizeBase64Image(write("a.png", bytes)).mediaType, "image/png");
  assert.equal(sanitizeBase64Image(write("a.webp", bytes)).mediaType, "image/webp");
  assert.equal(sanitizeBase64Image(write("a.jpg", bytes)).mediaType, "image/jpeg");
  assert.equal(sanitizeBase64Image(write("a.jpeg", bytes)).mediaType, "image/jpeg");
  assert.throws(() => sanitizeBase64Image(write("a.gif", bytes)), /Unsupported image type/);
  const { base64 } = sanitizeBase64Image(write("b.png", bytes));
  assert.equal(base64, bytes.toString("base64"), "raw single-line base64, no data: prefix");
  assert.doesNotMatch(base64, /\s/);
});

test("sanitizeBase64Image refuses an image over 4 MiB", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "img-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "big.png");
  fs.writeFileSync(file, Buffer.alloc(4 * 1024 * 1024 + 1));
  assert.throws(() => sanitizeBase64Image(file), /4 MiB/);
});

test("resolveSubqApiKey returns undefined without a key or an auth path", () => {
  assert.equal(resolveSubqApiKey({ env: {} }), undefined);
});

test("an already-aborted caller is never retried", async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  await assert.rejects(() =>
    callSubQSnap({}, {}, [], controller.signal, {
      apiKey: "k",
      maxRetries: 3,
      sleep: noSleep,
      fetchImpl: (async () => {
        calls += 1;
        throw new Error("network down");
      }) as any,
    }),
  );
  assert.equal(calls, 1, "one attempt, no retries");
});

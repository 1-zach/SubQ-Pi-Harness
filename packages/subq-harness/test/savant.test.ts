import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { SavantLeases } from "../src/savant/lease.ts";
import { pingPayload, SavantWarmer, warmerPromptTokens, WARM_INTERVAL_MS, WARM_MAX_PINGS } from "../src/savant/warmer.ts";

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "lease-")), "savant-inflight.json");

test("leases admit requests until the cap, then wait; release frees capacity", async () => {
  const file = tmpFile();
  const sleeps: number[] = [];
  let released = false;
  const leases = new SavantLeases({
    file,
    cap: 4_500_000,
    sleep: async (ms) => {
      sleeps.push(ms);
      if (sleeps.filter((s) => s >= 1000).length === 2 && !released) {
        released = true;
        await first.release("a");
      }
    },
    random: () => 0,
  });
  const first = leases;
  assert.equal(await leases.acquire("a", 3_000_000), true, "a lone request is admitted");
  assert.equal(await leases.inFlight(), 3_000_000);
  // A second 3M request would exceed 4.5M: it waits until "a" is released.
  assert.equal(await leases.acquire("b", 3_000_000), true);
  assert.ok(sleeps.filter((s) => s >= 1000).length >= 2, "it waited with backoff");
  assert.equal(await leases.inFlight(), 3_000_000, "only b remains");
});

test("leases of dead processes are pruned", async () => {
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify({ leases: { ghost: { pid: 999999, tokens: 4_000_000, at: Date.now() } } }));
  const leases = new SavantLeases({ file, isAlive: (pid) => pid === process.pid });
  assert.equal(await leases.inFlight(), 0);
  assert.equal(await leases.acquire("x", 4_000_000), true);
});

test("a request that waits past its deadline proceeds anyway (never deadlocks)", async () => {
  const file = tmpFile();
  let now = 0;
  const leases = new SavantLeases({ file, now: () => now, sleep: async (ms) => void (now += ms), random: () => 0 });
  await leases.acquire("big", 4_000_000);
  assert.equal(await leases.acquire("other", 1_000_000, 5_000), false, "forced after the deadline");
  assert.equal(await leases.inFlight(), 5_000_000);
});

function fakeTimers() {
  const timers: Array<{ fn: () => void; ms: number; id: number }> = [];
  let id = 0;
  return {
    timers,
    setTimer: (fn: () => void, ms: number) => {
      timers.push({ fn, ms, id: ++id });
      return id;
    },
    clearTimer: (h: unknown) => {
      const i = timers.findIndex((t) => t.id === h);
      if (i >= 0) timers.splice(i, 1);
    },
    async fire() {
      const t = timers.shift();
      t?.fn();
      await new Promise((r) => setTimeout(r, 0));
    },
  };
}

test("warmer: only for big prompts, every 10 minutes, at most 4 pings", async () => {
  const clock = fakeTimers();
  const pings: number[] = [];
  const warmer = new SavantWarmer({
    ping: async () => ({ ok: true, promptTokens: 600_000, cachedTokens: 599_000 }),
    onPing: (_r, n) => pings.push(n),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  warmer.onRequest({ model: "subq-savant-1.4" });
  warmer.onResponse(100_000);
  warmer.onSettled();
  assert.equal(clock.timers.length, 0, "small prompts are not warmed");
  warmer.onRequest({ model: "subq-savant-1.4" });
  warmer.onResponse(600_000);
  warmer.onSettled();
  assert.equal(clock.timers[0]!.ms, WARM_INTERVAL_MS);
  for (let i = 0; i < 6; i++) await clock.fire();
  assert.deepEqual(pings, [1, 2, 3, 4], `hard stop after ${WARM_MAX_PINGS} pings`);
  assert.equal(clock.timers.length, 0);
});

test("warmer: a new request without a response does not reuse the last prompt size", () => {
  const clock = fakeTimers();
  const warmer = new SavantWarmer({ ping: async () => ({ ok: true, promptTokens: 1, cachedTokens: 1 }), setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  warmer.onRequest({});
  warmer.onResponse(600_000);
  warmer.onSettled();
  assert.equal(clock.timers.length, 1);
  warmer.onRequest({});
  warmer.onSettled();
  assert.equal(clock.timers.length, 0, "the stale size must not arm warming for the new request");
});

test("warmer: a new request cancels warming; a cache miss stops it for the session", async () => {
  const clock = fakeTimers();
  let cached = 500_000;
  const warmer = new SavantWarmer({ ping: async () => ({ ok: true, promptTokens: 600_000, cachedTokens: cached }), setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  warmer.onRequest({});
  warmer.onResponse(700_000);
  warmer.onSettled();
  assert.equal(warmer.active, true);
  warmer.onRequest({});
  assert.equal(warmer.active, false, "the next real request cancels the timer");
  warmer.onResponse(700_000);
  warmer.onSettled();
  cached = 0;
  await clock.fire();
  assert.equal(warmer.active, false, "no cache read: warming stops");
  warmer.onSettled();
  assert.equal(clock.timers.length, 0, "and stays off");
});

test("warmer: cancelling while a ping is in flight does not re-arm", async () => {
  const clock = fakeTimers();
  let resolvePing!: (r: { ok: boolean; promptTokens: number; cachedTokens: number }) => void;
  const pings: number[] = [];
  const warmer = new SavantWarmer({
    ping: () => new Promise((r) => { resolvePing = r; }),
    onPing: (_r, n) => pings.push(n),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  warmer.onRequest({});
  warmer.onResponse(600_000);
  warmer.onSettled();
  clock.timers.shift()!.fn(); // fire: the ping is now in flight
  warmer.onRequest({}); // a real request arrives and cancels warming
  resolvePing({ ok: true, promptTokens: 1, cachedTokens: 1 });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(pings, [], "the cancelled ping is not reported");
  assert.equal(clock.timers.length, 0, "and it does not re-arm warming");
});

test("warmer is off when disabled in settings", () => {
  const clock = fakeTimers();
  const warmer = new SavantWarmer({ ping: async () => ({ ok: true, promptTokens: 1, cachedTokens: 1 }), setTimer: clock.setTimer, clearTimer: clock.clearTimer }, false);
  warmer.onRequest({});
  warmer.onResponse(900_000);
  warmer.onSettled();
  assert.equal(clock.timers.length, 0);
});

test("ping payload is the same request, 1 token, non-streaming", () => {
  const p = pingPayload({ model: "subq-savant-1.4", messages: [{ role: "user", content: "x" }], stream: true, stream_options: { include_usage: true }, max_tokens: 131072, temperature: 1 });
  assert.equal(p.max_tokens, 1);
  assert.equal(p.stream, false);
  assert.equal("stream_options" in p, false);
  assert.deepEqual(p.messages, [{ role: "user", content: "x" }]);
  assert.equal(p.temperature, 1);
});

test("a stale lock file is cleared; a fresh one is waited out and bypassed", async () => {
  const file = tmpFile();
  const lock = `${file}.lock`;
  const now = Date.now();

  // Stale: older than the 10 minute limit, so it is removed and normal locking resumes.
  fs.writeFileSync(lock, "");
  fs.utimesSync(lock, new Date(now - 20 * 60_000), new Date(now - 20 * 60_000));
  const stale = new SavantLeases({ file, now: () => now, sleep: async () => {}, random: () => 0 });
  assert.equal(await stale.inFlight(), 0);
  assert.equal(fs.existsSync(lock), false, "the stale lock was cleared and the new one released");

  // Fresh: someone else holds it. After the retries the call proceeds without the lock.
  fs.writeFileSync(lock, "");
  fs.utimesSync(lock, new Date(now), new Date(now));
  const busy = new SavantLeases({ file, now: () => now, sleep: async () => {}, random: () => 0 });
  assert.equal(await busy.inFlight(), 0, "never blocks on the lock");
  assert.equal(fs.existsSync(lock), true, "a live lock is left alone");
});

test("warmer: the real timer path schedules, fires and stops after 4 pings", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let pings = 0;
  const warmer = new SavantWarmer({
    ping: async () => {
      pings += 1;
      return { ok: true, promptTokens: 700_000, cachedTokens: 600_000 };
    },
  });
  warmer.onRequest({ model: "subq-savant-1.4" });
  warmer.onResponse(700_000);
  warmer.onSettled();
  assert.equal(warmer.active, true);
  for (let i = 0; i < 6; i++) {
    t.mock.timers.tick(WARM_INTERVAL_MS);
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(pings, WARM_MAX_PINGS);
  assert.equal(warmer.active, false, "no fifth ping is scheduled");
});

test("warm ping cost prices cached and uncached input separately", async () => {
  const { warmPingUsd } = await import("../src/savant/warmer.ts");
  assert.equal(warmPingUsd(1_000_000, 0), 0.1);
  assert.equal(warmPingUsd(1_000_000, 1_000_000), 0.01);
  assert.equal(warmPingUsd(1_000_000, 500_000), 0.055);
  assert.equal(warmPingUsd(1_000_000, 0, 0), 0, "a free price override");
  assert.equal(warmPingUsd(1_000, 2_000), 0.00001, "cached > prompt is clamped, never negative");
  assert.equal(warmPingUsd(0, 0), 0);
});

test("warmer: a throwing onPing callback neither breaks warming nor leaks a rejection", async () => {
  const clock = fakeTimers();
  let called = 0;
  const warmer = new SavantWarmer({
    ping: async () => ({ ok: true, promptTokens: 600_000, cachedTokens: 599_000 }),
    onPing: () => {
      called += 1;
      throw new Error("reporter exploded");
    },
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  warmer.onRequest({ model: "subq-savant-1.4" });
  warmer.onResponse(600_000);
  warmer.onSettled();
  await clock.fire();
  assert.equal(called, 1);
  assert.equal(clock.timers.length, 1, "warming is re-armed after the bad report");
});

test("the warmer counts a cold cache write as prompt size", () => {
  assert.equal(warmerPromptTokens({ input: 1_000, cacheRead: 0, cacheWrite: 600_000 }), 601_000);
  assert.equal(warmerPromptTokens({ input: 10, cacheRead: 90 }), 100);
  assert.equal(warmerPromptTokens(undefined), 0);
  const clock = fakeTimers();
  const warmer = new SavantWarmer({ ping: async () => ({ ok: true, promptTokens: 1, cachedTokens: 1 }), setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  warmer.onRequest({});
  warmer.onResponse(warmerPromptTokens({ input: 1_000, cacheWrite: 600_000 }));
  warmer.onSettled();
  assert.equal(clock.timers.length, 1, "a cold 600K prompt is worth warming");
});

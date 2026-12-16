// The subagent RPC over the root session's event bus: request/reply matching,
// timeout cleanup, and the fleet-stop filter. No real subagent is spawned.
import assert from "node:assert/strict";
import { test } from "node:test";

import { rpc, stopAllSubagents } from "../src/runtime/subagents.ts";

function fakeBus(respond?: (channel: string, data: any) => any) {
  const handlers = new Map<string, Set<(data: unknown) => void>>();
  const emitted: Array<{ channel: string; data: any }> = [];
  const bus = {
    on(channel: string, handler: (data: unknown) => void) {
      if (!handlers.has(channel)) handlers.set(channel, new Set());
      handlers.get(channel)!.add(handler);
      return () => handlers.get(channel)?.delete(handler);
    },
    emit(channel: string, data: unknown) {
      emitted.push({ channel, data: data as any });
      const reply = respond?.(channel, data);
      if (reply !== undefined) {
        const { requestId } = data as { requestId: string };
        queueMicrotask(() => {
          for (const handler of handlers.get(`${channel}:reply:${requestId}`) ?? []) handler(reply);
        });
      }
    },
  };
  return { bus, handlers, emitted };
}

const listenerCount = (handlers: Map<string, Set<unknown>>) => [...handlers.values()].reduce((n, set) => n + set.size, 0);

test("rpc resolves the matching reply and removes its listener", async () => {
  const { bus, handlers, emitted } = fakeBus(() => ({ success: true, data: { agents: [{ id: "a", status: "running" }] } }));
  assert.deepEqual(await rpc(bus, "subagents:rpc:list", {}), { agents: [{ id: "a", status: "running" }] });
  assert.equal(emitted[0]!.channel, "subagents:rpc:list");
  assert.equal(typeof emitted[0]!.data.requestId, "string");
  assert.equal(listenerCount(handlers), 0);
});

test("a failed or unanswered rpc resolves undefined instead of throwing", async () => {
  const failed = fakeBus(() => ({ success: false, error: "nope" }));
  assert.equal(await rpc(failed.bus, "subagents:rpc:stop", {}), undefined);
  assert.equal(listenerCount(failed.handlers), 0);

  const silent = fakeBus();
  const started = Date.now();
  assert.equal(await rpc(silent.bus, "subagents:rpc:list", {}, 50), undefined);
  assert.ok(Date.now() - started >= 40);
  assert.equal(listenerCount(silent.handlers), 0, "the timeout removes its listener");
});

test("stopAllSubagents stops only agents that are not finished", async () => {
  const stopped: string[] = [];
  const { bus } = fakeBus((channel, data) => {
    if (channel === "subagents:rpc:list") {
      return { success: true, data: { agents: [
        { id: "run-1", status: "running" },
        { id: "done-1", status: "completed" },
        { id: "bad-1", status: "error" },
        { id: "queued-1", status: "queued" },
      ] } };
    }
    if (channel === "subagents:rpc:stop") {
      stopped.push(String(data.agentId));
      return { success: true, data: {} };
    }
    return undefined;
  });
  assert.equal(await stopAllSubagents(bus), 2);
  assert.deepEqual(stopped.sort(), ["queued-1", "run-1"]);
});

test("an unavailable subagent service means nothing to stop", async () => {
  const { bus } = fakeBus(() => ({ success: false, error: "not installed" }));
  assert.equal(await stopAllSubagents(bus), 0);
});

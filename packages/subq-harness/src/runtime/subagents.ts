// ---------------------------------------------------------------------------
// Talking to @tintinweb/pi-subagents over the ROOT session's pi.events bus
// (children get their own bus, so only the root can use these).
// RPC protocol: emit `channel` with { requestId, ...params }; the reply arrives
// on `${channel}:reply:${requestId}` as { success, data?, error? }.
// ---------------------------------------------------------------------------

import { randomUUID } from "node:crypto";

export interface EventBusLike {
  on(channel: string, handler: (data: unknown) => void): () => void;
  emit(channel: string, data: unknown): void;
}

export function rpc<T = unknown>(bus: EventBusLike, channel: string, params: Record<string, unknown>, timeoutMs = 3_000): Promise<T | undefined> {
  const requestId = randomUUID();
  return new Promise((resolve) => {
    let off: (() => void) | undefined;
    const timer = setTimeout(() => {
      off?.();
      resolve(undefined);
    }, timeoutMs);
    off = bus.on(`${channel}:reply:${requestId}`, (raw) => {
      clearTimeout(timer);
      off?.();
      const reply = raw as { success?: boolean; data?: T };
      resolve(reply?.success ? reply.data : undefined);
    });
    bus.emit(channel, { requestId, ...params });
  });
}

/** Stop every running subagent (budget breaker). Returns how many stop requests were sent. */
export async function stopAllSubagents(bus: EventBusLike): Promise<number> {
  const list = await rpc<{ agents?: Array<{ id?: string; status?: string }> }>(bus, "subagents:rpc:list", {});
  const running = (list?.agents ?? []).filter((a) => a.id && !/^(completed|failed|stopped|error|done)$/i.test(String(a.status ?? "")));
  await Promise.all(running.map((a) => rpc(bus, "subagents:rpc:stop", { agentId: a.id, settleTimeoutMs: 2_000 }, 5_000)));
  return running.length;
}

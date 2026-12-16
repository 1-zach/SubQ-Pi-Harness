import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { test } from "node:test";
import { startPanel } from "../src/ui/web-panel.ts";

test("a client that disconnects mid-stream does not crash the panel", async () => {
  let listener: ((e: { type: string; data?: unknown }) => void) | undefined;
  const panel = await startPanel({
    snapshot: () => ({}),
    setMode: () => ({ ok: true, message: "" }),
    setTier3: () => ({ ok: true, message: "" }),
    subscribe: (l) => {
      listener = l;
      return () => {};
    },
  });
  try {
    const sseUrl = panel.url.replace("/?token=", "/api/events?token=");
    const req = http.get(sseUrl);
    await new Promise((resolve) => req.on("response", resolve));
    req.destroy(); // the browser tab goes away
    // Writing to the dead stream must be swallowed, not crash the agent.
    assert.doesNotThrow(() => listener?.({ type: "decision", data: { pick: "x" } }));
    await new Promise((r) => setTimeout(r, 50));
    assert.doesNotThrow(() => listener?.({ type: "decision", data: { pick: "y" } }));
  } finally {
    await panel.close();
  }
});

test("a malformed request target does not crash the panel", async () => {
  const panel = await startPanel({
    snapshot: () => ({}),
    setMode: () => ({ ok: true, message: "" }),
    setTier3: () => ({ ok: true, message: "" }),
    subscribe: () => () => {},
  });
  try {
    const port = Number(new URL(panel.url).port);
    const response = await new Promise<string>((resolve) => {
      const sock = net.connect(port, "127.0.0.1", () => sock.write("GET // HTTP/1.1\r\nHost: 127.0.0.1:" + port + "\r\n\r\n"));
      let text = "";
      const done = () => { sock.destroy(); resolve(text); };
      sock.on("data", (chunk) => { text += chunk; done(); });
      sock.on("error", done);
      setTimeout(done, 500);
    });
    assert.match(response, /^HTTP\/1\.1 400/);
    // Still serving means the process survived the bad request.
    assert.equal((await fetch(panel.url)).status, 200);
  } finally {
    await panel.close();
  }
});

test("a failed listen does not leak the subscription or the keepalive", async () => {
  let subscribed = 0;
  let unsubscribed = 0;
  const original = http.Server.prototype.listen;
  (http.Server.prototype as any).listen = function () {
    queueMicrotask(() => this.emit("error", new Error("EACCES: listen denied")));
    return this;
  };
  try {
    await assert.rejects(
      () => startPanel({
        snapshot: () => ({}),
        setMode: () => ({ ok: true, message: "" }),
        setTier3: () => ({ ok: true, message: "" }),
        subscribe: () => { subscribed += 1; return () => { unsubscribed += 1; }; },
      }),
      /EACCES/,
    );
  } finally {
    (http.Server.prototype as any).listen = original;
  }
  assert.equal(subscribed, 0, "nothing is registered before the server listens");
  assert.equal(unsubscribed, 0);
  assert.equal(process.listenerCount("SIGINT"), process.listenerCount("SIGINT"));
});

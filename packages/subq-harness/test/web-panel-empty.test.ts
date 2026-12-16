import assert from "node:assert/strict";
import { test } from "node:test";
import { startPanel } from "../src/ui/web-panel.ts";

// A partial snapshot (fields missing) must not render "undefined" into the
// panel. This runs the panel's real inline script against a tiny fake DOM.
function fakeElement() {
  const el: {
    innerHTML: string; textContent: string; className: string; title: string; value: string; checked: boolean;
    style: Record<string, string>; children: unknown[]; lastElementChild: { remove(): void };
    replaceChildren(...kids: unknown[]): void; querySelectorAll(): unknown[]; prepend(kid: unknown): void; remove(): void;
  } = {
    innerHTML: "", textContent: "", className: "", title: "", value: "", checked: false,
    style: {}, children: [], lastElementChild: { remove() {} },
    replaceChildren(...kids) { el.children = kids; },
    querySelectorAll: () => [],
    prepend(kid) { el.children.unshift(kid); },
    remove() {},
  };
  return el;
}

test("a partial snapshot renders fallbacks, never 'undefined'", async () => {
  const panel = await startPanel({
    snapshot: () => ({}),
    setMode: () => ({ ok: true, message: "" }),
    setTier3: () => ({ ok: true, message: "" }),
    subscribe: () => () => {},
  });
  try {
    const html = await (await fetch(panel.url)).text();
    const src = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(src);
    const elements = new Map();
    const document = {
      getElementById(id: string) {
        if (!elements.has(id)) elements.set(id, fakeElement());
        return elements.get(id);
      },
      createElement: () => fakeElement(),
    };
    const calls: Array<{ url: string; body: unknown }> = [];
    const fetchStub = async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === "POST") calls.push({ url: String(url), body: JSON.parse(init.body ?? "{}") });
      return {
        json: async () =>
          String(url).includes("tier3")
            ? { ok: true, message: "Frontier target: glm" }
            : init?.method === "POST"
              ? { ok: true, message: "mode applied" }
              : { presets: [], tier3Choices: [], decisions: [{ pick: "m", reason: "why", mode: "auto", why: "ctx 12K", chain: [] }], guards: [{ tool: "bash", reason: "danger" }], worktrees: [] },
      };
    };
    class EventSourceStub {
      static last: EventSourceStub | undefined;
      onopen?: () => void;
      onerror?: () => void;
      constructor() { EventSourceStub.last = this; }
      addEventListener() {}
    }
    new Function("document", "fetch", "EventSource", "location", "URLSearchParams", src)(
      document, fetchStub, EventSourceStub, { search: "" }, URLSearchParams,
    );
    await new Promise((r) => setTimeout(r, 20));
    // The live decision and guard feeds render the snapshot.
    assert.match((elements.get("feed").children[0] as any).innerHTML, /m/);
    assert.match((elements.get("feed").children[0] as any).innerHTML, /ctx 12K/);
    assert.match((elements.get("guards").children[0] as any).innerHTML, /danger/);
    const spend = elements.get("spend").innerHTML;
    assert.doesNotMatch(spend, /undefined/);
    assert.match(spend, /no cap/);
    assert.match(spend, /0 \/ \?/);
    // A successful tier3 change now confirms itself instead of staying silent.
    const tier3 = elements.get("tier3");
    tier3.value = "glm";
    await tier3.onchange();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(elements.get("msg").textContent, "Frontier target: glm");
    // A stopped server must not look like a live panel.
    EventSourceStub.last?.onerror?.();
    assert.match(elements.get("msg").textContent, /disconnected/);
    EventSourceStub.last?.onopen?.();
    assert.equal(elements.get("msg").textContent, "");
    // The mode pills post what they show, and the save checkbox rides along.
    const autoPill = (elements.get("modes").children as any[]).find((p) => p.textContent === "auto");
    await autoPill.onclick();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(calls.at(-1), { url: "/api/mode", body: { args: "auto" } });
    elements.get("save").checked = true;
    const subqPill = (elements.get("modes").children as any[]).find((p) => p.textContent === "subq-only");
    await subqPill.onclick();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(calls.at(-1), { url: "/api/mode", body: { args: "subq-only --save" } });
  } finally {
    await panel.close();
  }
});

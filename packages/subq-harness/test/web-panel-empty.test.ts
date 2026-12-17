import assert from "node:assert/strict";
import { test } from "node:test";
import { PANEL_HTML, startPanel } from "../src/ui/web-panel.ts";

// A partial snapshot (fields missing) must not render "undefined" into the
// panel. This runs the panel's real inline script against a tiny fake DOM.
function fakeElement() {
  const el: {
    innerHTML: string; textContent: string; className: string; title: string; value: string; checked: boolean;
    style: Record<string, string>; attributes: Record<string, string>; children: unknown[]; lastElementChild: { remove(): void }; onchange?: () => Promise<void>;
    setAttribute(name: string, value: string): void;
    replaceChildren(...kids: unknown[]): void; querySelectorAll(): unknown[]; prepend(kid: unknown): void; remove(): void;
  } = {
    innerHTML: "", textContent: "", className: "", title: "", value: "", checked: false,
    style: {}, attributes: {}, children: [], lastElementChild: { remove() {} },
    setAttribute(name, value) { el.attributes[name] = value; },
    replaceChildren(...kids) { el.children = kids; },
    querySelectorAll: () => [],
    prepend(kid) { el.children.unshift(kid); },
    remove() {},
  };
  return el;
}

type FetchStub = (url: string, init?: { method?: string; body?: string }) => Promise<{ json(): Promise<unknown> }>;

/** Serve the real panel, run its inline script against a fake DOM, return the handles a test drives. */
async function mountPanel(snapshot: () => Record<string, unknown>, fetchStub: FetchStub) {
  const panel = await startPanel({
    snapshot,
    setMode: () => ({ ok: true, message: "" }),
    setTier3: () => ({ ok: true, message: "" }),
    subscribe: () => () => {},
  });
  const html = await (await fetch(panel.url)).text();
  const src = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(src);
  const elements = new Map<string, ReturnType<typeof fakeElement>>();
  const document = {
    getElementById(id: string) {
      if (!elements.has(id)) elements.set(id, fakeElement());
      return elements.get(id)!;
    },
    createElement: () => fakeElement(),
  };
  const calls: Array<{ url: string; body: unknown }> = [];
  const fetchWithCalls: FetchStub = async (url, init) => {
    if (init?.method === "POST") calls.push({ url: String(url), body: JSON.parse(init.body ?? "{}") });
    return fetchStub(url, init);
  };
  class EventSourceStub {
    static last: EventSourceStub | undefined;
    onopen?: () => void;
    onerror?: () => void;
    constructor() { EventSourceStub.last = this; }
    addEventListener() {}
  }
  new Function("document", "fetch", "EventSource", "location", "URLSearchParams", src)(
    document, fetchWithCalls, EventSourceStub, { search: "" }, URLSearchParams,
  );
  await new Promise((r) => setTimeout(r, 20));
  return { panel, elements, calls, source: () => EventSourceStub.last! };
}

test("a partial snapshot renders fallbacks, never 'undefined'", async () => {
  const { panel, elements, calls, source } = await mountPanel(
    () => ({}),
    async (url, init) => ({
      json: async () =>
        String(url).includes("tier3")
          ? { ok: true, message: "Frontier target: glm" }
          : init?.method === "POST"
            ? { ok: true, message: "mode applied" }
            : { presets: [], tier3Choices: [], decisions: [{ pick: "m", reason: "why", mode: "auto", why: "ctx 12K", chain: [] }], guards: [{ tool: "bash", reason: "danger" }], worktrees: [] },
    }),
  );
  try {
    // The live decision and guard feeds render the snapshot.
    assert.match((elements.get("feed")!.children[0] as any).innerHTML, /m/);
    assert.match((elements.get("feed")!.children[0] as any).innerHTML, /ctx 12K/);
    assert.match((elements.get("guards")!.children[0] as any).innerHTML, /danger/);
    const spend = elements.get("spend")!.innerHTML;
    assert.doesNotMatch(spend, /undefined/);
    assert.match(spend, /no cap/);
    assert.match(spend, /0 \/ \?/);
    // A successful tier3 change now confirms itself instead of staying silent.
    const tier3 = elements.get("tier3")!;
    tier3.value = "glm";
    await tier3.onchange!();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(elements.get("msg")!.textContent, "Frontier target: glm");
    // A stopped server must not look like a live panel.
    source().onerror?.();
    assert.match(elements.get("msg")!.textContent, /disconnected/);
    source().onopen?.();
    assert.equal(elements.get("msg")!.textContent, "");
    // The mode pills post what they show, and the save checkbox rides along.
    const autoPill = (elements.get("modes")!.children as any[]).find((p) => p.textContent === "auto");
    await autoPill.onclick();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(calls.at(-1), { url: "/api/mode", body: { args: "auto" } });
    elements.get("save")!.checked = true;
    const subqPill = (elements.get("modes")!.children as any[]).find((p) => p.textContent === "subq-only");
    await subqPill.onclick();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(calls.at(-1), { url: "/api/mode", body: { args: "subq-only --save" } });
    // Saving is a one-shot action: it shows the server's confirmation and
    // clears the box, so the checkbox never pretends to show the saved state.
    assert.equal(elements.get("save")!.checked, false, "a saved change clears the one-shot checkbox");
    assert.equal(elements.get("msg")!.textContent, "mode applied", "the server's save confirmation is shown as is, never doubled");
    elements.get("save")!.checked = true;
    await tier3.onchange!();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(elements.get("save")!.checked, false, "a saved tier3 change clears it too");
    assert.equal(elements.get("msg")!.textContent, "Frontier target: glm", "a message that already reports the save is not re-suffixed");
  } finally {
    await panel.close();
  }
});

test("empty feeds say so, and a disconnected panel does not post", async () => {
  const empty = { presets: [], tier3Choices: [], decisions: [], guards: [], worktrees: [] };
  const { panel, elements, calls, source } = await mountPanel(() => empty, async () => ({ json: async () => empty }));
  try {
    assert.match(elements.get("feed")!.innerHTML, /no decisions yet/);
    assert.match(elements.get("guards")!.innerHTML, /no guard events yet/);
    source().onerror?.();
    const autoPill = (elements.get("modes")!.children as any[]).find((p) => p.textContent === "auto");
    assert.equal(autoPill.disabled, true, "a disconnected panel disables its controls");
    assert.equal((elements.get("tier3") as any).disabled, true);
    await autoPill.onclick();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls.length, 0, "a disconnected panel does not pretend the click was sent");
    assert.match(elements.get("msg")!.textContent, /not connected/);
    source().onopen?.();
    assert.equal(autoPill.disabled, false, "reconnecting re-enables them");
  } finally {
    await panel.close();
  }
});

test("a failed request reports itself instead of an unhandled rejection", async () => {
  const { panel, elements } = await mountPanel(
    () => ({ presets: [], tier3Choices: [], decisions: [], guards: [], worktrees: [] }),
    async (_url, init) => {
      if (init?.method === "POST") throw new Error("network down");
      return { json: async () => ({ presets: [], tier3Choices: [], decisions: [], guards: [], worktrees: [] }) };
    },
  );
  try {
    const autoPill = (elements.get("modes")!.children as any[]).find((p) => p.textContent === "auto");
    await autoPill.onclick();
    assert.match(elements.get("msg")!.textContent, /not connected - nothing was changed/);
  } finally {
    await panel.close();
  }
});

// State that is only a CSS class or a bar width is invisible to a screen
// reader: the pills expose aria-pressed, the status line and the two event
// feeds are live regions, and the spend bar is a progressbar.
test("state changes are exposed to assistive tech", () => {
  assert.match(PANEL_HTML, /<span id="msg" role="status" aria-live="polite">/);
  assert.match(PANEL_HTML, /<div class="feed" id="feed" aria-live="polite">/);
  assert.match(PANEL_HTML, /<div class="feed" id="guards" aria-live="polite">/);
  assert.match(PANEL_HTML, /id="capwrap"[^>]*role="progressbar"[^>]*aria-valuenow/);
  assert.match(PANEL_HTML, /b\.setAttribute\("aria-pressed",String\(on\)\)/);
  assert.match(PANEL_HTML, /\$\("capwrap"\)\.setAttribute\("aria-valuenow"/);
});

test("an event that changes nothing does not rebuild the controls", async () => {
  const snapshot = { mode: "auto", presets: [{ name: "default", description: "d" }], tier3Choices: [{ key: "kimi", label: "Kimi" }], decisions: [], guards: [], worktrees: [] };
  const { panel, elements } = await mountPanel(() => snapshot, async () => ({ json: async () => snapshot }));
  try {
    const before = elements.get("modes")!.children[0];
    await elements.get("tier3")!.onchange!();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(elements.get("modes")!.children[0], before, "the same state keeps the same pill node (keyboard focus survives)");
  } finally {
    await panel.close();
  }
});

test("a reconnect keeps an action's error, and clears only the connection's own message", async () => {
  const { panel, elements, source } = await mountPanel(
    () => ({}),
    async (_url, init) => ({
      json: async () =>
        init?.method === "POST"
          ? { ok: false, message: "unknown mode: bogus" }
          : { presets: [], tier3Choices: [], decisions: [], guards: [], worktrees: [] },
    }),
  );
  try {
    const autoPill = (elements.get("modes")!.children as any[]).find((p) => p.textContent === "auto");
    await autoPill.onclick();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(elements.get("msg")!.textContent, "unknown mode: bogus");
    source().onopen?.();
    assert.equal(elements.get("msg")!.textContent, "unknown mode: bogus", "a reconnect must not wipe an action's error");
    source().onerror?.();
    assert.match(elements.get("msg")!.textContent, /disconnected/);
    source().onopen?.();
    assert.equal(elements.get("msg")!.textContent, "", "the connection's own message does go away when it is back");
  } finally {
    await panel.close();
  }
});

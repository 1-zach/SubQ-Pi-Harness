import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startPanel } from "../src/ui/web-panel.ts";

// The DOM-shim tests cannot see layout, and they cannot see the order the real
// page rebuilds its feed in. This test drives the real panel page in headless
// Chrome over the DevTools Protocol (Node's built-in WebSocket: no dependency)
// and reads back layout boxes and rendered feed order. It skips when no Chrome
// binary is installed, so CI legs without a browser stay green.

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function findChrome(): string | undefined {
  const explicit = process.env.SUBQ_CHROME ?? process.env.CHROME_PATH;
  if (explicit) return existsSync(explicit) ? explicit : undefined;
  const names = process.platform === "win32"
    ? ["chrome.exe", "msedge.exe"]
    : ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome", "headless_shell"];
  for (const name of names) {
    try {
      const found = execFileSync(process.platform === "win32" ? "where" : "which", [name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split(/\r?\n/)[0];
      if (found) return found;
    } catch {}
  }
  return undefined;
}

interface Target { type: string; url: string; webSocketDebuggerUrl: string }

async function devToolsPort(profile: string, chrome: ChildProcess): Promise<number> {
  const file = join(profile, "DevToolsActivePort");
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (existsSync(file)) return Number(readFileSync(file, "utf8").split("\n")[0]);
    if (chrome.exitCode !== null) break;
    await sleep(100);
  }
  throw new Error(`Chrome did not publish DevToolsActivePort (exit ${chrome.exitCode})`);
}

async function pageSocket(port: number, pageUrl: string): Promise<string> {
  const deadline = Date.now() + 20_000;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const targets = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as Target[];
      const page = targets.find((t) => t.type === "page" && t.url.startsWith(pageUrl));
      if (page) return page.webSocketDebuggerUrl;
    } catch (error) {
      lastError = String(error);
    }
    await sleep(100);
  }
  throw new Error(`no page target for the panel: ${lastError}`);
}

class Cdp {
  private id = 0;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private readonly ws: WebSocket;

  private constructor(ws: WebSocket) {
    this.ws = ws;
  }

  static async connect(url: string): Promise<Cdp> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("could not open the DevTools socket"));
    });
    const cdp = new Cdp(ws);
    ws.onmessage = (event) => {
      const msg = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message: string } };
      if (msg.id === undefined) return;
      const waiter = cdp.pending.get(msg.id);
      if (!waiter) return;
      cdp.pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message));
      else waiter.resolve(msg.result);
    };
    return cdp;
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = ++this.id;
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T>(body: string): Promise<T> {
    const result = await this.send<{ result: { value: T }; exceptionDetails?: { text: string; exception?: { description?: string } } }>("Runtime.evaluate", {
      expression: `(async()=>{${body}})()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  }

  close(): void {
    this.ws.close();
  }
}

test("the real panel keeps controls inside their card and the live feed newest-first", { timeout: 120_000 }, async (t) => {
  const chromePath = findChrome();
  if (!chromePath) return t.skip("no Chrome binary (set SUBQ_CHROME to run this test)");
  if (typeof WebSocket === "undefined") return t.skip("this Node has no global WebSocket");
  const profile = mkdtempSync(join(tmpdir(), "subq-panel-chrome-"));
  const decisions = [0, 1, 2].map((i) => ({ pick: `state${i}`, reason: "from the snapshot", mode: "auto" }));
  const panel = await startPanel({
    snapshot: () => ({
      mode: "auto",
      modeText: "mode auto",
      presets: [{ name: "frontier_lead", description: "Frontier first" }],
      tier3: "auto",
      tier3Choices: [
        { key: "auto", label: "router decides" },
        { key: "long", label: "A deliberately long model label that should never widen the select past its card" },
      ],
      ledger: { total: 1, cap: 25, capLabel: "$25.00", llm: 0.5, nested: 0.4, snap: 0.1, turns: 3, turnsLabel: "200" },
      router: { pick: "savant", why: "long context", contextTokens: 412_345, floor: "sonnet", cooldowns: [] },
      lock: false,
      worktrees: [],
      decisions,
      guards: [],
    }),
    setMode: () => ({ ok: true, message: "" }),
    setTier3: () => ({ ok: true, message: "" }),
    subscribe: () => () => {},
  });
  let chrome: ChildProcess | undefined;
  let cdp: Cdp | undefined;
  try {
    chrome = spawn(chromePath, [
      "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
      "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--window-size=1200,900", panel.url,
    ], { stdio: ["ignore", "ignore", "pipe"] });
    let chromeStderr = "";
    chrome.stderr?.on("data", (data) => (chromeStderr += String(data)));
    let port: number;
    try {
      port = await devToolsPort(profile, chrome);
    } catch (error) {
      throw new Error(`${String(error)}\n${chromeStderr}`);
    }
    cdp = await Cdp.connect(await pageSocket(port, panel.url));
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    for (let i = 0; i < 100; i++) {
      if (await cdp.eval<boolean>("return document.readyState === 'complete' && !!document.getElementById('tier3')")) break;
      await sleep(100);
    }

    const layout = await cdp.eval<{ selectRight: number; cardRight: number }>(`
      const sel=document.getElementById("tier3");
      sel.value="long";
      sel.dispatchEvent(new Event("change"));
      await new Promise((r)=>setTimeout(r,50));
      return { selectRight: sel.getBoundingClientRect().right, cardRight: sel.closest("section").getBoundingClientRect().right };
    `);
    assert.ok(layout.selectRight <= layout.cardRight, `the tier3 select overflows its card: ${JSON.stringify(layout)}`);

    const feed = await cdp.eval<string[]>(`
      for (let i=0;i<5;i++) addDecision({ pick: "probe"+i, reason: "live", mode: "auto" });
      await refresh();
      return [...document.getElementById("feed").children].map((e)=>e.textContent);
    `);
    const probeOrder = feed.filter((text) => text.startsWith("probe")).map((text) => Number(text.slice(5, 6)));
    assert.deepEqual(probeOrder.slice(0, 5), [4, 3, 2, 1, 0], `kept live items are out of order after a refresh: ${JSON.stringify(feed)}`);

    const merged = await cdp.eval<string[]>(`
      for (let i=0;i<60;i++) addDecision({ pick: "burst"+i, reason: "live", mode: "auto" });
      await refresh();
      return [...document.getElementById("feed").children].map((e)=>e.textContent);
    `);
    assert.equal(merged.length, 50, "the merged feed must stay at MAX_FEED");
    assert.ok(merged[0]?.startsWith("burst59"), `the newest live item is not first: ${merged[0]}`);
  } finally {
    cdp?.close();
    // Wait for Chrome to exit before removing its profile: a Chrome still shutting down keeps writing
    // there, and the rm then fails with ENOTEMPTY (seen on ubuntu-latest). The retries cover the rest.
    if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
      const exited = new Promise<void>((resolve) => chrome!.once("exit", () => resolve()));
      chrome.kill();
      await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 5_000).unref())]);
    }
    await panel.close();
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

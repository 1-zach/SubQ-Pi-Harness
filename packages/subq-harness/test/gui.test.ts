import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { PANEL_HTML, startPanel } from "../src/ui/web-panel.ts";
import { createTelemetry, hudLines, listWorktrees, panelSnapshot } from "../src/ui/telemetry.ts";
import { emit, processState, resetProcessStateForTests } from "../src/runtime/process-state.ts";

// oxlint-disable-next-line no-control-regex -- intentional: matching control characters is the purpose
const ANSI = /\u001b\[/;

function fakeDeps() {
  const calls: string[] = [];
  const listeners = new Set<(e: { type: string; data?: unknown }) => void>();
  return {
    calls,
    fire: (e: { type: string; data?: unknown }) => listeners.forEach((l) => l(e)),
    deps: {
      snapshot: () => ({ mode: "auto", ok: true }),
      setMode: (args: string) => {
        calls.push(`mode:${args}`);
        return args === "bogus" ? { ok: false, message: "Unknown mode" } : { ok: true, message: `mode ${args}` };
      },
      setTier3: (key: string) => {
        calls.push(`tier3:${key}`);
        return { ok: true, message: key };
      },
      subscribe: (l: (e: { type: string; data?: unknown }) => void) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
    },
  };
}

test("/router-ui: loopback only, token required, mode changes apply, socket closes", async () => {
  const f = fakeDeps();
  const panel = await startPanel(f.deps);
  try {
    assert.match(panel.url, /^http:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]{48}$/);
    const base = `http://127.0.0.1:${panel.port}`;
    assert.equal((await fetch(`${base}/`)).status, 401, "no token");
    assert.equal((await fetch(`${base}/?token=wrong`)).status, 401, "bad token");
    const page = await fetch(panel.url);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<title>SubQ harness<\/title>/);
    assert.match(html, /<link rel="icon" href="data:,">/, "no favicon request (it would 401 without a token)");
    const state = await fetch(`${base}/api/state`, { headers: { "x-subq-token": panel.token } });
    assert.deepEqual(await state.json(), { mode: "auto", ok: true });
    const ok = await fetch(`${base}/api/mode`, { method: "POST", headers: { "x-subq-token": panel.token }, body: JSON.stringify({ args: "subq-only --until 2026-12-13" }) });
    assert.equal(ok.status, 200);
    const bad = await fetch(`${base}/api/mode`, { method: "POST", headers: { "x-subq-token": panel.token }, body: JSON.stringify({ args: "bogus" }) });
    assert.equal(bad.status, 400);
    await fetch(`${base}/api/tier3`, { method: "POST", headers: { "x-subq-token": panel.token }, body: JSON.stringify({ key: "kimi" }) });
    assert.deepEqual(f.calls, ["mode:subq-only --until 2026-12-13", "mode:bogus", "tier3:kimi"]);
  } finally {
    await panel.close();
  }
  await assert.rejects(fetch(panel.url), "the port is closed after stop");
});

test("/router-ui answers 413 for an oversized body, not 500", async () => {
  const panel = await startPanel(fakeDeps().deps);
  try {
    const res = await fetch(`http://127.0.0.1:${panel.port}/api/mode`, {
      method: "POST",
      headers: { "x-subq-token": panel.token },
      body: "x".repeat(20_000),
    }).catch((error: unknown) => error as Error);
    // The server destroys the request after refusing it, so fetch may fail;
    // either way it must not be a 500 and no mode change may be applied.
    if (res instanceof Error) assert.match(res.message, /fetch failed|socket|ECONNRESET/i);
    else assert.equal(res.status, 413);
  } finally {
    await panel.close();
  }
});

test("/router-ui rejects a non-loopback Host header (DNS rebinding)", async () => {
  const panel = await startPanel(fakeDeps().deps);
  try {
    const http = await import("node:http");
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: panel.port, path: `/?token=${panel.token}`, headers: { host: "evil.example:80" } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(status, 403);
  } finally {
    await panel.close();
  }
});

test("/router-ui streams harness events over SSE", async () => {
  const f = fakeDeps();
  const panel = await startPanel(f.deps);
  try {
    const res = await fetch(`http://127.0.0.1:${panel.port}/api/events?token=${panel.token}`);
    assert.equal(res.headers.get("content-type"), "text/event-stream");
    const reader = res.body!.getReader();
    await reader.read(); // ": connected"
    f.fire({ type: "decision", data: { pick: "savant" } });
    const { value } = await reader.read();
    assert.match(new TextDecoder().decode(value), /event: decision\ndata: \{"pick":"savant"\}/);
    await reader.cancel();
  } finally {
    await panel.close();
  }
});

test("HUD: at most 3 plain-text lines, no ANSI, rebuilt from transitions", () => {
  resetProcessStateForTests();
  let changes = 0;
  const t = createTelemetry(() => {
    changes += 1;
  });
  emit({ type: "decision", data: { pick: "savant", source: "single", contextTokens: 16_017, chain: [{ key: "savant", p: 0.55 }] } });
  emit({ type: "guard", data: { tool: "bash", reason: "SAFETY BLOCK", blocked: true } });
  // A date that cannot expire: the test is about the HUD, not about today.
  processState().sessionMode = { name: "subq-only", until: "2099-12-13" };
  const lines = hudLines(t, { budgetLabel: "$50.00", turnsLabel: "∞", thinking: "medium" });
  assert.ok(lines.length <= 3);
  for (const line of lines) assert.doesNotMatch(line, ANSI);
  assert.match(lines[0]!, /^SUBQ-ONLY→12\/13 · model savant \(medium\)/);
  // An expired session mode is no mode: the HUD must not show it as active.
  processState().sessionMode = { name: "subq-only", until: "2000-01-01" };
  assert.doesNotMatch(hudLines(t, { budgetLabel: "$50.00", turnsLabel: "∞" })[0]!, /SUBQ-ONLY→/);
  assert.match(lines[1]!, /context 16K · routing single p=0\.55/);
  assert.match(lines[2]!, /guard blocks 1/);
  assert.equal(changes, 2, "only events trigger rebuilds");
  const snap = panelSnapshot(t, { budgetLabel: "$50.00", turnsLabel: "∞" });
  assert.equal((snap.presets as unknown[]).length, 6);
  assert.equal(snap.mode, "subq-only");
  t.dispose();
  emit({ type: "ledger" });
  assert.equal(changes, 2, "a disposed telemetry stops listening");
  resetProcessStateForTests();
});

test("/router stats summarises the decision log", async () => {
  const { routerStats } = await import("../src/commands.ts");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "stats-")), "router.jsonl");
  fs.writeFileSync(file, [
    { reason: "user", pick: "savant", source: "single" },
    { reason: "user", pick: "haiku55", source: "snap" },
    { reason: "retry", pick: "haiku55", failed: "routertest-dead/dead-haiku: Connection error." },
    { reason: "continuation", pick: "haiku55" },
    { reason: "user", pick: "haiku55", source: "snap" },
  ].map((x) => JSON.stringify(x)).join("\n"));
  const text = routerStats(file);
  assert.match(text, /3 routed turns/);
  assert.match(text, /haiku55: 2/);
  assert.match(text, /routertest-dead\/dead-haiku -> haiku55: 1/);
  assert.match(routerStats(path.join(os.tmpdir(), "missing-log.jsonl")), /No router log yet/);
});

test("the HUD shows context as a percentage of the window when the window is known", () => {
  resetProcessStateForTests();
  const t = createTelemetry(() => {});
  try {
    t.decisions.push({ pick: "savant", contextTokens: 500_000, source: "snap", chain: [{ key: "savant", p: 0.7 }] });
    const withWindow = hudLines(t, { budgetLabel: "$5", turnsLabel: "∞", contextWindow: 2_000_000 });
    assert.match(withWindow[1]!, /context 500K \(25\.0%\)/);
    // The provider's billed size wins over the router estimate once known.
    processState().lastPromptTokens = 1_000_000;
    assert.match(hudLines(t, { budgetLabel: "$5", turnsLabel: "∞", contextWindow: 2_000_000 })[1]!, /context 1.00M \(50\.0%\)/);
    // The panel reads the same number as the HUD, never the stale estimate.
    const snap = panelSnapshot(t, { budgetLabel: "$5", turnsLabel: "∞" });
    assert.equal((snap.router as { contextTokens: number }).contextTokens, 1_000_000);
    // Small counts keep their unit, and a value that rounds to 1000K shows as 1M.
    processState().lastPromptTokens = 400;
    assert.match(hudLines(t, { budgetLabel: "$5", turnsLabel: "∞", contextWindow: 2_000_000 })[1]!, /context 400 /);
    processState().lastPromptTokens = 999_600;
    assert.match(hudLines(t, { budgetLabel: "$5", turnsLabel: "∞", contextWindow: 2_000_000 })[1]!, /context 1\.00M /);
    processState().lastPromptTokens = undefined;
    const without = hudLines(t, { budgetLabel: "$5", turnsLabel: "∞" });
    assert.match(without[1]!, /context 500K ·/);
  } finally {
    t.dispose();
    resetProcessStateForTests();
  }
});

test("the HUD counts real guard blocks, not approvals", () => {
  resetProcessStateForTests();
  const t = createTelemetry(() => {});
  try {
    t.guards.push({ tool: "bash", reason: "declined", at: 1, blocked: true });
    t.guards.push({ tool: "bash", reason: "approved by user", at: 2, blocked: false });
    assert.match(hudLines(t, { budgetLabel: "$5", turnsLabel: "∞" })[2]!, /guard blocks 1/);
  } finally {
    t.dispose();
    resetProcessStateForTests();
  }
});

test("the HUD counts the streams the stall watchdog cut, and says nothing while there are none", () => {
  resetProcessStateForTests();
  const t = createTelemetry(() => {});
  try {
    assert.doesNotMatch(hudLines(t, { budgetLabel: "$5", turnsLabel: "∞" })[2]!, /stalls/);
    emit({ type: "guard", data: { tool: "stall-escape", reason: "escaped", blocked: false } });
    emit({ type: "guard", data: { tool: "stall-watchdog", reason: "cut", blocked: false } });
    emit({ type: "guard", data: { tool: "stall-watchdog", reason: "cut", blocked: false } });
    const line = hudLines(t, { budgetLabel: "$5", turnsLabel: "∞" })[2]!;
    assert.match(line, /guard blocks 0 · stalls 2$/, "a stall is not a block, and an escape is not a stall");
  } finally {
    t.dispose();
    resetProcessStateForTests();
  }
});

test("the HUD says to compact once the window is 80% full", () => {
  resetProcessStateForTests();
  const t = createTelemetry(() => {});
  try {
    t.decisions.push({ pick: "savant", contextTokens: 3_400_000, source: "snap", chain: [{ key: "savant", p: 0.7 }] });
    assert.match(hudLines(t, { budgetLabel: "$5", turnsLabel: "∞", contextWindow: 4_000_000 })[1]!, /85\.0% - compact soon/);
    assert.doesNotMatch(hudLines(t, { budgetLabel: "$5", turnsLabel: "∞", contextWindow: 8_000_000 })[1]!, /compact soon/);
  } finally {
    t.dispose();
    resetProcessStateForTests();
  }
});

test("listWorktrees reads a real repo and gives [] outside one", async () => {
  const { execFileSync } = await import("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worktrees-"));
  try {
    const repo = path.join(dir, "repo");
    fs.mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    git("init", "-q");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "one");
    fs.mkdirSync(path.join(dir, "wt"));
    git("worktree", "add", "-q", path.join(dir, "wt"), "-b", "side");
    const listed = listWorktrees(repo);
    assert.equal(listed.length, 2, listed.join(" | "));
    assert.ok(listed.some((l) => l.includes("side")), "the added worktree is listed");
    assert.deepEqual(listWorktrees(path.join(dir, "nope")), [], "not a repo: nothing, not a throw");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the panel's mode text names the active preset, like the HUD", () => {
  resetProcessStateForTests();
  processState().sessionPreset = "savant_anchor";
  const t = createTelemetry(() => {});
  const snap = panelSnapshot(t, { budgetLabel: "$50.00", turnsLabel: "∞" });
  assert.match(String(snap.modeText), /\+savant_anchor$/);
  assert.equal(snap.preset, "savant_anchor");
});

test("the control panel loads nothing from outside: its token is in the URL", () => {
  // The page is opened with ?token=... in its URL: any external subresource
  // would receive that token in the Referer header.
  assert.doesNotMatch(PANEL_HTML, /<script[^>]+src=/i, "no external script");
  assert.doesNotMatch(PANEL_HTML, /<link[^>]+href=["']?(?:https?:)?\/\//i, "no external stylesheet");
  assert.doesNotMatch(PANEL_HTML, /<(?:img|iframe|source)[^>]+src=["']?(?:https?:)?\/\//i, "no external media");
  assert.doesNotMatch(PANEL_HTML, /https?:\/\/(?!127\.0\.0\.1)/, "no third-party origin at all");
  assert.doesNotMatch(PANEL_HTML, /@import\s+url/i);
  // The page still works: one inline script, and the API is called on this origin.
  assert.match(PANEL_HTML, /<script>/i);
  assert.match(PANEL_HTML, /x-subq-token/, "the API calls carry the token in the header");
});

test("the panel keeps its controls inside their cards and its live feed newest-first", () => {
  // A long tier3 label must not stretch the select past its card.
  assert.match(PANEL_HTML, /select,input\{[^}]*max-width:100%/);
  // Native widgets and scrollbars follow the color scheme, since the page has a dark theme.
  assert.match(PANEL_HTML, /:root\{[^}]*color-scheme:light dark/);
  // Items kept from live events are re-attached oldest-first so the newest stays on top...
  assert.match(PANEL_HTML, /\[\.\.\.dkeep\]\.reverse\(\)/, "kept decisions are re-attached oldest-first");
  assert.match(PANEL_HTML, /\[\.\.\.gkeep\]\.reverse\(\)/, "kept guards are re-attached oldest-first");
  // ...and the merged lists are trimmed again, because prepending bypasses addDecision's trim.
  assert.match(PANEL_HTML, /prepend\(el\)\}\);trim\(\$\("feed"\)\)/);
  assert.match(PANEL_HTML, /prepend\(el\)\}\);trim\(\$\("guards"\)\)/);
});

test("the HUD fits a narrow terminal by dropping its least important segment", () => {
  resetProcessStateForTests();
  const t = createTelemetry(() => {});
  try {
    t.decisions.push({ pick: "savant", contextTokens: 16_017, source: "single", chain: [{ key: "savant", p: 0.55 }] });
    processState().tier3 = "fable52";
    processState().lock = true;
    const opts = { budgetLabel: "$50.00", turnsLabel: "∞", thinking: "medium" };
    const full = hudLines(t, opts);
    // No width (a pipe, a test) is exactly what it always was.
    assert.deepEqual(hudLines(t, { ...opts, width: 500 }), full);
    for (const width of [80, 50, 30, 10]) {
      for (const line of hudLines(t, { ...opts, width })) assert.ok(line.length <= width, `${width}: ${line}`);
    }
    // At 50 the spend line keeps what costs money and drops the block count.
    assert.match(hudLines(t, { ...opts, width: 50 })[2]!, /^spend \$0\.000 of \$50\.00 · turns 0\/∞$/);
    // At 30 the model line drops tier3, then LOCKED, but never the model.
    assert.match(hudLines(t, { ...opts, width: 30 })[0]!, /^AUTO · model savant \(medium\)$/);
    // Too narrow even for one segment: cut with an ellipsis, never wrap.
    const cut = hudLines(t, { ...opts, width: 10 })[2]!;
    assert.equal(cut.length, 10);
    assert.match(cut, /…$/);
  } finally {
    t.dispose();
    resetProcessStateForTests();
  }
});

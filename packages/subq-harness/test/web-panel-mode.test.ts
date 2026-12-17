// The panel's mode buttons go through the same applyModeArgs the slash command
// uses. This drives the real HTTP endpoint, not a fake, so a broken round-trip
// (the UI showing one mode while another is applied) fails here.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { applyModeArgs } from "../src/commands.ts";
import { processState, resetProcessStateForTests } from "../src/runtime/process-state.ts";
import { PANEL_HTML, startPanel } from "../src/ui/web-panel.ts";

test("the panel applies the mode it shows, and rejects a bad token", async (t) => {
  resetProcessStateForTests();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "panel-mode-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    resetProcessStateForTests();
  });
  const rt = {
    settingsFile: path.join(dir, "settings.json"),
    role: () => "root",
    router: () => undefined,
    maxTurns: () => Number.POSITIVE_INFINITY,
    turnsLabel: () => "∞",
    budgetLabel: () => "$5.00",
    refresh: () => {},
    recomputeLock: () => {},
  } as any;
  const tier3Calls: Array<{ key: string; save?: boolean }> = [];
  const panel = await startPanel({
    snapshot: () => ({ mode: processState().sessionMode?.name ?? "auto" }),
    setMode: (args) => applyModeArgs(rt, args),
    setTier3: (key, save) => {
      tier3Calls.push({ key, save });
      return { ok: true, message: "" };
    },
    subscribe: () => () => {},
  });
  try {
    const token = new URL(panel.url).searchParams.get("token");
    const post = (args: string, tok = token) =>
      fetch(new URL("/api/mode", panel.url), { method: "POST", headers: { "x-subq-token": tok ?? "", "content-type": "application/json" }, body: JSON.stringify({ args }) });

    assert.equal((await post("subq-only")).status, 200);
    assert.equal(processState().sessionMode?.name, "subq-only");
    assert.equal((await post("auto")).status, 200);
    assert.equal(processState().sessionMode?.name, "auto");
    assert.equal((await post("auto", "wrong")).status, 401);

    // The "save as default" checkbox must reach tier3 too, not only mode.
    const tier3 = (body: unknown) =>
      fetch(new URL("/api/tier3", panel.url), { method: "POST", headers: { "x-subq-token": token ?? "", "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await tier3({ key: "glm", save: true })).status, 200);
    assert.deepEqual(tier3Calls.at(-1), { key: "glm", save: true });
    assert.equal((await tier3({ key: "glm" })).status, 200);
    assert.deepEqual(tier3Calls.at(-1), { key: "glm", save: false });
  } finally {
    await panel.close();
  }
});

// A phone is 320-390px wide and model ids, reasons and paths are long
// unbroken strings: the panel must fit the viewport and wrap those tokens.
test("the panel fits a narrow viewport and wraps long strings", () => {
  assert.match(PANEL_HTML, /body\{[^}]*overflow-wrap:anywhere/);
  assert.match(PANEL_HTML, /minmax\(min\(320px,100%\),1fr\)/);
  assert.match(PANEL_HTML, /\.kv>div\{min-width:0\}/);
  assert.match(PANEL_HTML, /header span\{min-width:0\}/);
});

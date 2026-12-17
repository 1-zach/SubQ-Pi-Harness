// ---------------------------------------------------------------------------
// /router-ui: a local, on-demand control panel for the harness.
//
// - Starts only when asked; binds 127.0.0.1 on an ephemeral port.
// - Every request needs the one-time token (?token=... or X-Subq-Token) and a
//   loopback Host header (blocks DNS rebinding); anything else gets 401/403.
// - Single-file vanilla HTML/CSS/JS (light + dark), no build step, no deps.
// - Live feed over Server-Sent Events; mode and /tier3 changes over POST.
// ---------------------------------------------------------------------------

import * as http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";

export interface PanelDeps {
  snapshot(): Record<string, unknown>;
  /** Apply `/harness-mode` arguments (e.g. "subq-only --until 2026-12-13", "frontier_lead", "auto --save"). */
  setMode(args: string): { ok: boolean; message: string };
  setTier3(key: string, save?: boolean): { ok: boolean; message: string };
  /** Subscribe to harness events; returns an unsubscribe function. */
  subscribe(listener: (event: { type: string; data?: unknown }) => void): () => void;
}

export interface PanelHandle {
  url: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

function tokenOk(expected: string, given: string | null | undefined): boolean {
  if (!given) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readBody(req: http.IncomingMessage, limit = 16_384): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export async function startPanel(deps: PanelDeps): Promise<PanelHandle> {
  const token = randomBytes(24).toString("hex");
  const streams = new Set<http.ServerResponse>();
  let port = 0;

  const server = http.createServer(async (req, res) => {
    const send = (status: number, type: string, body: string) => {
      res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
      res.end(body);
    };
    // A malformed request target ("GET // HTTP/1.1") makes new URL throw, and an
    // async listener's rejection would kill the whole agent process.
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      return send(400, "text/plain", "bad request target");
    }
    const host = String(req.headers.host ?? "");
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(403, "text/plain", "forbidden host");
    const given = url.searchParams.get("token") ?? (req.headers["x-subq-token"] as string | undefined);
    if (!tokenOk(token, given)) return send(401, "text/plain", "missing or invalid token");

    try {
      if (req.method === "GET" && url.pathname === "/") return send(200, "text/html; charset=utf-8", PANEL_HTML);
      if (req.method === "GET" && url.pathname === "/api/state") return send(200, "application/json", JSON.stringify(deps.snapshot()));
      if (req.method === "GET" && url.pathname === "/api/events") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        res.write(": connected\n\n");
        streams.add(res);
        const drop = () => streams.delete(res);
        req.on("close", drop);
        // A client that goes away mid-write must never take the agent down.
        res.on("error", drop);
        res.on("close", drop);
        return;
      }
      if (req.method === "POST" && (url.pathname === "/api/mode" || url.pathname === "/api/tier3")) {
        let raw: string;
        try {
          raw = await readBody(req);
        } catch (error) {
          // A body over the limit is the client's fault, not a server error.
          return send(413, "application/json", JSON.stringify({ ok: false, message: (error as Error).message }));
        }
        let body: any = {};
        try {
          body = JSON.parse(raw || "{}");
        } catch {
          return send(400, "application/json", JSON.stringify({ ok: false, message: "invalid JSON" }));
        }
        const result =
          url.pathname === "/api/mode" ? deps.setMode(String(body.args ?? "")) : deps.setTier3(String(body.key ?? ""), Boolean(body.save));
        return send(result.ok ? 200 : 400, "application/json", JSON.stringify(result));
      }
      return send(404, "text/plain", "not found");
    } catch (error) {
      return send(500, "text/plain", (error as Error).message);
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  port = (server.address() as AddressInfo).port;

  // Only after the server is really listening: a failed listen rejects with no
  // handle, so a subscription or interval registered earlier could never be
  // cleaned up (each /router-ui start retry would leak another).
  const unsubscribe = deps.subscribe((event) => {
    const line = `event: ${event.type}\ndata: ${JSON.stringify(event.data ?? {})}\n\n`;
    for (const s of streams) s.write(line);
  });
  const keepalive = setInterval(() => {
    for (const s of streams) {
      try {
        s.write(": ping\n\n");
      } catch {
        streams.delete(s);
      }
    }
  }, 25_000);
  keepalive.unref?.();

  return {
    url: `http://127.0.0.1:${port}/?token=${token}`,
    port,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(keepalive);
        unsubscribe();
        for (const s of streams) s.end();
        streams.clear();
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

// ---------------------------------------------------------------------------
// The page. Token travels in the X-Subq-Token header for API calls; SSE uses
// the query string (EventSource cannot set headers).
// ---------------------------------------------------------------------------
export const PANEL_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" href="data:,">
<title>SubQ harness</title>
<style>
:root{--bg:#fafaf9;--fg:#1c1917;--muted:#78716c;--card:#fff;--line:#e7e5e4;--accent:#2563eb;--ok:#15803d;--warn:#b45309;--bad:#b91c1c;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:#0c0a09;--fg:#e7e5e4;--muted:#a8a29e;--card:#1c1917;--line:#292524;--accent:#60a5fa;--ok:#4ade80;--warn:#fbbf24;--bad:#f87171}}
*{box-sizing:border-box}body{margin:0;font:14px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;background:var(--bg);color:var(--fg);overflow-wrap:anywhere}
header{padding:14px 18px;border-bottom:1px solid var(--line);display:flex;gap:12px;align-items:baseline;flex-wrap:wrap}
h1{font-size:16px;margin:0}main{display:grid;gap:14px;padding:14px 18px;grid-template-columns:repeat(auto-fit,minmax(min(320px,100%),1fr))}
section{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px}
h2{font-size:13px;margin:0 0 8px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
.pills{display:flex;flex-wrap:wrap;gap:6px}button.pill{border:1px solid var(--line);background:transparent;color:var(--fg);border-radius:999px;padding:4px 10px;cursor:pointer;font:inherit}
button.pill.on{background:var(--accent);border-color:var(--accent);color:#fff}
.kv{display:grid;grid-template-columns:auto 1fr;gap:2px 10px}.kv>div{min-width:0}header span{min-width:0}.kv div:nth-child(odd){color:var(--muted)}
.feed{max-height:360px;overflow:auto;display:flex;flex-direction:column;gap:6px}.item{border-left:3px solid var(--accent);padding:4px 8px;background:color-mix(in srgb,var(--accent) 6%,transparent);border-radius:4px}
.item.guard{border-color:var(--bad)}.muted{color:var(--muted)}code{font-family:ui-monospace,Consolas,monospace;font-size:12px}
.bar{height:8px;border-radius:4px;background:var(--line);overflow:hidden}.bar>span{display:block;height:100%;background:var(--accent)}
select,input{font:inherit;padding:3px 6px;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--fg);max-width:100%;min-width:0}
label{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%}
#msg{color:var(--warn)}
</style></head><body>
<header><h1>SubQ harness</h1><span id="mode" class="muted"></span><span id="msg" role="status" aria-live="polite"></span></header>
<main>
<section><h2>Mode</h2><div class="pills" id="modes"></div>
<div style="margin-top:10px" class="muted">Presets (root conversation)</div><div class="pills" id="presets" style="margin-top:6px"></div>
<div style="margin-top:10px;display:flex;flex-wrap:wrap;align-items:center;gap:10px"><label class="muted" style="white-space:nowrap">Frontier target <select id="tier3"></select></label>
<label class="muted" style="white-space:nowrap"><input type="checkbox" id="save"> also save as default</label></div></section>
<section><h2>Spend</h2><div class="kv" id="spend"></div><div class="bar" id="capwrap" style="margin-top:8px" role="progressbar" aria-label="Spend against the cap" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><span id="capbar" style="width:0"></span></div></section>
<section><h2>Router</h2><div class="kv" id="router"></div></section>
<section style="grid-column:1/-1"><h2>Live decisions</h2><div class="feed" id="feed" aria-live="polite"></div></section>
<section><h2>Guards</h2><div class="feed" id="guards" aria-live="polite"></div></section>
<section><h2>Worktrees</h2><div id="worktrees" class="muted"></div></section>
</main>
<script>
const token=new URLSearchParams(location.search).get("token");
const H={"x-subq-token":token,"content-type":"application/json"};
const $=id=>document.getElementById(id);
const esc=s=>String(s).replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
const kv=(el,rows)=>{el.innerHTML=rows.map(([k,v])=>'<div>'+esc(k)+'</div><div>'+esc(v)+'</div>').join("")};
// What the header message is about: a connection message is no longer true
// once the stream is back, an action's error (a rejected mode, say) still is.
let msgKind="";
const say=(kind,text)=>{msgKind=kind;$("msg").textContent=text};
async function post(path,body,confirm){
 if(!live){say("conn","not connected - the panel server stopped");return}
 try{
  const r=await fetch(path,{method:"POST",headers:H,body:JSON.stringify(body)});
  const j=await r.json();
  // --save is a one-shot action, not a state: it changes the fleet-wide
  // default, so show the server's confirmation and clear the box instead of
  // leaving a checked box that a reload would silently uncheck.
  const saved=body.save===true||/(^| )--save( |$)/.test(body.args||"");
  say("action",j.ok?(confirm||saved?j.message:""):j.message);
  if(j.ok&&saved)$("save").checked=false;
  await refresh();
 }catch{say("conn","not connected - nothing was changed")}
}
function pill(label,on,fn){const b=document.createElement("button");b.className="pill"+(on?" on":"");b.textContent=label;b.setAttribute("aria-pressed",String(on));b.onclick=fn;return b}
let controlsSig="";
async function refresh(){
 let s;try{s=await (await fetch("/api/state",{headers:H})).json()}catch{return}
 $("mode").textContent=s.modeText||"";
 const save=()=>$("save").checked?" --save":"";
 // Re-rendering the controls on every event throws away keyboard focus (a
 // ledger event arrives every turn). Rebuild only when what they show
 // changed, and put focus back on the same control when it did.
 const sig=JSON.stringify([s.mode,s.preset,(s.presets||[]).map(p=>[p.name,p.description]),s.tier3,(s.tier3Choices||[]).map(c=>[c.key,c.label])]);
 if(sig!==controlsSig){
  const active=document.activeElement;
  const focusKey=active&&active.id?"id:"+active.id:active&&active.closest&&active.closest(".pills")?"pill:"+active.textContent:"";
  controlsSig=sig;
  $("modes").replaceChildren(...["auto","subq-only"].map(m=>pill(m,s.mode===m&&!s.preset,()=>post("/api/mode",{args:m+save()}))));
  $("presets").replaceChildren(...(s.presets||[]).map(p=>pill(p.name,s.preset===p.name,()=>post("/api/mode",{args:p.name+save()}))));
  $("presets").querySelectorAll("button").forEach((b,i)=>b.title=(s.presets||[])[i].description);
  const t3=$("tier3");t3.innerHTML='<option value="auto">router decides</option>'+(s.tier3Choices||[]).map(c=>'<option value="'+esc(c.key)+'"'+(s.tier3===c.key?" selected":"")+'>'+esc(c.label)+'</option>').join("");
  t3.onchange=()=>post("/api/tier3",{key:t3.value,save:$("save").checked},true);
  if(focusKey){
   const again=focusKey.startsWith("pill:")?[...document.querySelectorAll(".pills button")].find(b=>b.textContent===focusKey.slice(5)):document.getElementById(focusKey.slice(3));
   if(again)again.focus();
  }
 }
 const l=s.ledger||{};kv($("spend"),[["Total",'$'+(l.total||0).toFixed(4)+' of '+(l.capLabel??"no cap")],["Root model",'$'+(l.llm||0).toFixed(4)],["Subagents + advisor",'$'+(l.nested||0).toFixed(4)],["Snap",'$'+(l.snap||0).toFixed(5)],["Turns",(l.turns??0)+' / '+(l.turnsLabel??"?")]]);
 const pct=(l.cap&&isFinite(l.cap)?Math.min(100,100*(l.total||0)/l.cap):0);$("capbar").style.width=pct+"%";$("capwrap").setAttribute("aria-valuenow",String(Math.round(pct)));
 const r=s.router||{};kv($("router"),[["Last pick",r.pick||"-"],["Why",r.why||"-"],["Context tokens",r.contextTokens??"-"],["Floor",r.floor??"-"],["Cooldowns",(r.cooldowns||[]).join(", ")||"none"],["Lock",s.lock?"on":"off"]]);
 $("worktrees").innerHTML=(s.worktrees||[]).map(w=>'<div><code>'+esc(w)+'</code></div>').join("")||"none";
 const decisions=(s.decisions||[]).slice().reverse();
 const dkeep=new Map([...$("feed").children].filter(e=>e.__key).map(e=>[e.__key,e]));
 const dkeys=new Set(decisions.map(dkey));
 $("feed").innerHTML="";decisions.forEach(addDecision);
 // dkeep is newest-first; prepending oldest-first leaves the newest on top.
 [...dkeep].reverse().forEach(([k,el])=>{if(!dkeys.has(k))$("feed").prepend(el)});trim($("feed"));
 if(!$("feed").children.length)$("feed").innerHTML='<div class="muted">no decisions yet</div>';
 const guards=(s.guards||[]).slice().reverse();
 const gkeep=new Map([...$("guards").children].filter(e=>e.__key).map(e=>[e.__key,e]));
 const gkeys=new Set(guards.map(gkey));
 $("guards").innerHTML="";guards.forEach(addGuard);
 [...gkeep].reverse().forEach(([k,el])=>{if(!gkeys.has(k))$("guards").prepend(el)});trim($("guards"));
 if(!$("guards").children.length)$("guards").innerHTML='<div class="muted">no guard events yet</div>';
}
const MAX_FEED=50;
// A refresh re-renders the feed from the fetched state, but a live event can
// arrive at any time (even between the last snapshot and this refresh). Keep
// every rendered item keyed by its content, and re-attach the ones the fetched
// state does not have yet instead of dropping them.
const dkey=(d)=>JSON.stringify([d.pick,d.reason,d.agent,d.mode,d.preset,d.why]);
const gkey=(g)=>JSON.stringify([g.tool,g.reason]);
function trim(el){while(el.children.length>MAX_FEED)el.lastElementChild.remove()}
function addDecision(d){const e=document.createElement("div");e.className="item";e.__key=dkey(d);
 const chain=(d.chain||[]).map(c=>c.key+' p='+c.p+' $'+c.usd).join(' · ');
 e.innerHTML='<b>'+esc(d.pick)+'</b> <span class="muted">'+esc(d.reason)+(d.agent?' · '+esc(d.agent):'')+' · '+esc(d.mode)+(d.preset?'+'+esc(d.preset):'')+'</span><div class="muted">'+esc(d.why)+'</div>'+(chain?'<div><code>'+esc(chain)+'</code></div>':'');
 $("feed").prepend(e);trim($("feed"))}
function addGuard(g){const e=document.createElement("div");e.className="item guard";e.__key=gkey(g);e.innerHTML='<b>'+esc(g.tool)+'</b><div class="muted">'+esc(g.reason)+'</div>';$("guards").prepend(e);trim($("guards"))}
const es=new EventSource("/api/events?token="+encodeURIComponent(token));
// A stopped server leaves the page showing stale numbers; say so, and stop
// offering controls that can no longer do anything.
let live=true;
function setLive(on){
 live=on;
 const toggle=(id,kids)=>{const el=$(id);if(!el)return;if(kids){for(const kid of el.children)kid.disabled=!on}else el.disabled=!on};
 toggle("modes",true);toggle("presets",true);toggle("tier3",false);toggle("save",false);
}
es.onopen=()=>{setLive(true);if(msgKind==="conn")say("action","")};
es.onerror=()=>{setLive(false);say("conn","disconnected - the panel server stopped; this view is stale")};
es.addEventListener("decision",ev=>addDecision(JSON.parse(ev.data)));
es.addEventListener("guard",ev=>addGuard(JSON.parse(ev.data)));
["ledger","mode"].forEach(t=>es.addEventListener(t,()=>refresh()));
refresh();
</script></body></html>`;

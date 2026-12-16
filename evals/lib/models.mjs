// models.mjs: which models an eval can actually call on this machine.
//
// A model whose provider has no credentials is *skipped* with a reason, never
// scored as a failure: until the DeepInfra key is installed, half the roster
// (Kimi, GLM, MiMo, DeepSeek via DeepInfra) cannot run, and that must not read as
// "the model is bad". Only the presence of credentials is checked; no secret
// value is read into results or logs.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PROVIDER_ENV = Object.freeze({
  subq: ["SUBQ_API_KEY"],
  deepinfra: ["DEEPINFRA_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"],
  openai: ["OPENAI_API_KEY"],
  google: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  xai: ["XAI_API_KEY"],
  groq: ["GROQ_API_KEY"],
  mistral: ["MISTRAL_API_KEY"],
  fireworks: ["FIREWORKS_API_KEY"],
  together: ["TOGETHER_API_KEY"],
  cerebras: ["CEREBRAS_API_KEY"],
});

/** Providers that hold a login in ~/.pi/agent/auth.json (only the key names are read). */
export function authJsonProviders(home = os.homedir()) {
  const file = path.join(process.env.PI_CODING_AGENT_DIR ?? path.join(home, ".pi", "agent"), "auth.json");
  try {
    const obj = JSON.parse(fs.readFileSync(file, "utf8"));
    return new Set(Object.keys(obj ?? {}));
  } catch {
    return new Set();
  }
}

/**
 * An A/B variant is a model key with a suffix: "subq/subq-savant-1.4+context-mode" runs
 * subq/subq-savant-1.4 with the variant's extra Pi arguments (pi-eval run --variant).
 */
export const VARIANT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
export function splitVariant(key) {
  const i = String(key).indexOf("+");
  return i < 0 ? { model: String(key), variant: null } : { model: key.slice(0, i), variant: key.slice(i + 1) };
}

export function splitModel(model) {
  model = splitVariant(model).model;
  const i = model.indexOf("/");
  return i < 0 ? { provider: null, id: model } : { provider: model.slice(0, i), id: model.slice(i + 1) };
}

/**
 * @returns {{ available: boolean, reason: string }}
 * Virtual router models are available when at least one real provider is.
 */
export function modelAvailability(model, { env = process.env, authProviders = authJsonProviders() } = {}) {
  const { provider } = splitModel(model);
  if (!provider) return { available: true, reason: "no provider prefix; Pi resolves it" };
  if (provider === "subq-router") {
    const any = Object.keys(PROVIDER_ENV).some((p) => modelAvailability(`${p}/x`, { env, authProviders }).available);
    return any ? { available: true, reason: "virtual router" } : { available: false, reason: "router has no provider with credentials" };
  }
  const vars = PROVIDER_ENV[provider];
  if (authProviders.has(provider)) return { available: true, reason: "login in auth.json" };
  if (!vars) return { available: true, reason: `unknown provider ${provider}; assumed configured` };
  const hit = vars.find((v) => typeof env[v] === "string" && env[v].trim() !== "");
  return hit ? { available: true, reason: `${hit} set` } : { available: false, reason: `missing credentials: set ${vars.join(" or ")}` };
}

/**
 * The router roster as "provider/model" strings, read from src/router/roster.ts
 * so the eval matrix can never drift from what the router may pick.
 */
export function rosterModels(rosterFile = new URL("../../packages/subq-harness/src/router/roster.ts", import.meta.url)) {
  const src = fs.readFileSync(rosterFile, "utf8");
  const start = src.indexOf("DEFAULT_ROSTER");
  const end = src.indexOf("];", start);
  const body = src.slice(start, end);
  return [...body.matchAll(/provider:\s*"([^"]+)",\s*modelId:\s*"([^"]+)"/g)].map((m) => `${m[1]}/${m[2]}`);
}

// suite.mjs: load and validate an eval suite (JSON) and expand its generators.
//
// {
//   "name": "smoke",
//   "description": "...",
//   "defaults": { "models": ["subq/subq-savant-1.4"], "trials": 1, "timeoutMin": 20,
//                 "thinking": "medium", "harnessMode": null },
//   "cases": [
//     { "id": "fix-off-by-one", "prompt": "...", "fixture": { "dir": "fixtures/x" } | { "files": {"a.js": "..."} },
//       "grader": { "type": "command", "run": "node --test" }, "tags": ["coding"], "mustPass": true,
//       "timeoutMin": 10, "models": [...] }
//   ],
//   "generators": [ { "type": "longctx", "seed": 7, "tokens": [32000, 1000000], ... } ]
// }
//
// Goose recipe fields (aaif-goose/goose), optional, so a case doubles as a recipe
// (`pi-eval recipe <suite> <case>` prints it as one):
//   "parameters": [{ "key": "lang", "input_type": "string", "requirement": "optional",
//                    "default": "python", "description": "..." }]   (suite level and/or case level)
//     {{ key }} in prompt/instructions/grader/solution is replaced by --param key=value or the
//     default; a required parameter without either is an error.
//   "instructions": "..."   goose's standing instructions; prepended to the prompt
//                           (a case needs a prompt, instructions, or both)
//   "response": { "json_schema": {...} }   the answer must be JSON matching the schema: adds a
//                           jsonschema grader (all-of with "grader" when both are given)

import fs from "node:fs";
import path from "node:path";
import { expandLongCtx } from "./longctx.mjs";
import { expandLongCtxR2 } from "./longctx-r2.mjs";

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

export class SuiteError extends Error {
  name = "SuiteError";
}

export function loadSuite(file, opts = {}) {
  const abs = path.resolve(file);
  let raw;
  try { raw = JSON.parse(fs.readFileSync(abs, "utf8")); }
  catch (err) { throw new SuiteError(`cannot read suite ${file}: ${err.message}`); }
  return normalizeSuite(raw, path.dirname(abs), opts);
}

const PARAM_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PARAM_TYPES = new Set(["string", "number", "boolean", "date", "file", "select"]);
const REQUIREMENTS = new Set(["required", "optional", "user_prompt"]);
const PLACEHOLDER_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

function checkParameters(list, where) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw new SuiteError(`${where}: parameters must be an array`);
  for (const p of list) {
    if (!p || !PARAM_KEY_RE.test(p.key ?? "")) throw new SuiteError(`${where}: parameter key ${JSON.stringify(p?.key)} is invalid`);
    if (p.input_type !== undefined && !PARAM_TYPES.has(p.input_type)) throw new SuiteError(`${where}: parameter ${p.key} has unknown input_type ${p.input_type}`);
    if (p.requirement !== undefined && !REQUIREMENTS.has(p.requirement)) throw new SuiteError(`${where}: parameter ${p.key} has unknown requirement ${p.requirement}`);
  }
  return list;
}

/** Parameter values for one case: --param, else the default; a required one with neither is an error. */
export function resolveParameters(decls, given = {}, where = "suite") {
  const values = {};
  for (const d of decls) {
    let v = Object.hasOwn(given, d.key) ? given[d.key] : d.default;
    if (v === undefined) {
      if (d.requirement === "optional") v = "";
      else throw new SuiteError(`${where}: parameter ${d.key} is required; pass --param ${d.key}=<value>`);
    }
    if (d.input_type === "select" && Array.isArray(d.options) && !d.options.map(String).includes(String(v))) {
      throw new SuiteError(`${where}: parameter ${d.key}=${v} is not one of ${d.options.join(", ")}`);
    }
    values[d.key] = String(v);
  }
  return values;
}

function render(value, values, where) {
  if (typeof value === "string") {
    return value.replace(PLACEHOLDER_RE, (_, k) => {
      if (!Object.hasOwn(values, k)) throw new SuiteError(`${where}: {{ ${k} }} is not a declared parameter`);
      return values[k];
    });
  }
  if (Array.isArray(value)) return value.map((v) => render(v, values, where));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, render(v, values, where)]));
  return value;
}

/** A case as a goose recipe (version 1.0.0 fields), with its {{ placeholders }} kept. */
export function toGooseRecipe(suite, c) {
  const r = c.recipe ?? {};
  const parameters = (r.parameters ?? []).map((p) => ({
    key: p.key,
    input_type: p.input_type ?? "string",
    requirement: p.requirement ?? (p.default !== undefined ? "optional" : "required"),
    description: p.description ?? p.key,
    ...(p.default !== undefined ? { default: p.default } : {}),
    ...(p.options ? { options: p.options } : {}),
  }));
  return {
    version: "1.0.0",
    title: c.title ?? `${suite.name}/${c.id}`,
    description: c.description ?? (suite.description || c.id),
    ...(r.instructions ? { instructions: r.instructions } : {}),
    ...(r.prompt ? { prompt: r.prompt } : {}),
    ...(parameters.length ? { parameters } : {}),
    ...(c.response ? { response: c.response } : {}),
  };
}

export function normalizeSuite(raw, baseDir = process.cwd(), { params = {}, seed } = {}) {
  if (!raw || typeof raw !== "object") throw new SuiteError("suite must be a JSON object");
  if (!raw.name || !ID_RE.test(raw.name)) throw new SuiteError(`suite needs a name matching ${ID_RE}`);
  const defaults = { trials: 1, timeoutMin: 20, thinking: "medium", ...raw.defaults };
  const suiteParams = checkParameters(raw.parameters, `suite ${raw.name}`);
  const cases = [];
  for (const c of raw.cases ?? []) {
    if (!c.id || !ID_RE.test(c.id)) throw new SuiteError(`case id ${JSON.stringify(c.id)} is invalid`);
    const where = `case ${c.id}`;
    const prompts = [c.instructions, c.prompt].filter((x) => x !== undefined);
    if (!prompts.length || prompts.some((x) => typeof x !== "string") || !prompts.join("").trim()) throw new SuiteError(`${where} needs a prompt (or goose instructions)`);
    const caseParams = checkParameters(c.parameters, where);
    const decls = [...suiteParams.filter((p) => !caseParams.some((q) => q.key === p.key)), ...caseParams];
    const values = resolveParameters(decls, params, where);
    const schema = c.response?.json_schema;
    if (c.response !== undefined && (!schema || typeof schema !== "object" || Array.isArray(schema))) throw new SuiteError(`${where}: response.json_schema must be a JSON Schema object`);
    let grader = c.grader;
    if (schema) grader = grader ? { type: "all", of: [{ type: "jsonschema", schema }, grader] } : { type: "jsonschema", schema };
    if (!grader?.type) throw new SuiteError(`${where} needs a grader with a type (or response.json_schema)`);
    for (const key of ["maxCostUsd", "maxDurationMs"]) {
      const v = c[key];
      if (v !== undefined && !(typeof v === "number" && Number.isFinite(v) && v >= 0)) throw new SuiteError(`${where}: ${key} must be a non-negative number`);
    }
    if (c.minPasses !== undefined && !(Number.isInteger(c.minPasses) && c.minPasses > 0)) throw new SuiteError(`${where}: minPasses must be a positive integer`);
    if (c.reduce !== undefined && !["any", "all", "majority", "mean"].includes(c.reduce)) throw new SuiteError(`${where}: reduce must be any, all, majority or mean`);
    const prompt = render(prompts.join("\n\n"), values, where);
    grader = render(grader, values, where);
    const solution = c.solution === undefined ? undefined : render(c.solution, values, where);
    const fixture = c.fixture ?? {};
    if (fixture.dir) {
      const dir = path.resolve(baseDir, fixture.dir);
      if (!fs.existsSync(dir)) throw new SuiteError(`case ${c.id}: fixture dir ${fixture.dir} does not exist`);
      fixture.dir = dir;
    }
    cases.push({
      ...c,
      prompt,
      grader,
      ...(solution !== undefined ? { solution } : {}),
      recipe: { prompt: c.prompt, instructions: c.instructions, parameters: decls },
      tags: c.tags ?? [],
      mustPass: Boolean(c.mustPass),
      build: () => ({ prompt, files: fixture.files ?? {}, dir: fixture.dir ?? null, contextTokens: c.contextTokens ?? null }),
    });
  }
  const seenIds = new Set(cases.map((c) => c.id));
  for (const g of raw.generators ?? []) {
    // A seed override re-generates the same cases with a holdout seed (contamination check).
    const expand = g.type === "longctx" ? expandLongCtx : g.type === "longctx-r2" ? expandLongCtxR2 : null;
    if (!expand) throw new SuiteError(`unknown generator type ${g.type}`);
    for (const c of expand(seed === undefined ? g : { ...g, seed })) {
      // Two generators can produce the same parameters (and a seed override makes
      // their ids collide); the runner refuses duplicates, so keep them unique.
      let id = c.id;
      let k = 2;
      while (seenIds.has(id)) id = `${c.id}-${k++}`;
      seenIds.add(id);
      if (id !== c.id) c.id = id;
      cases.push(c);
    }
  }
  const seen = new Set();
  for (const c of cases) {
    if (seen.has(c.id)) throw new SuiteError(`duplicate case id ${c.id}`);
    seen.add(c.id);
  }
  return { name: raw.name, description: raw.description ?? "", judgeOnly: Boolean(raw.judgeOnly), defaults, cases };
}

/** --filter accepts a regex over id, or tag:<name> (repeatable, comma-separated = OR). */
export function filterCases(cases, filter) {
  if (!filter) return cases;
  const parts = String(filter).split(",").map((s) => s.trim()).filter(Boolean);
  return cases.filter((c) => parts.some((p) => (p.startsWith("tag:") ? c.tags.includes(p.slice(4)) : new RegExp(p).test(c.id))));
}

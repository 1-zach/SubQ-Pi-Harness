// Tests for the A/B variants, goose recipe fields, the jsonschema grader, the
// command-delivered long-context cases and `pi-eval sql`. Run: node --test evals/test/
// No model is ever called: runs use the oracle/noop executors or the fake pi, and the
// DuckDB test runs only where a duckdb CLI is installed (it is skipped otherwise).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { main, parseParams, parseVariants, withVariants } from "../../bin/pi-eval.mjs";
import { materializeRepo, workerExecutor } from "../lib/executors.mjs";
import { grade, oracleAnswer, sampleFromSchema, similarityRatio, validateJsonSchema } from "../lib/graders.mjs";
import { expandLongCtx, LOG_TOOL_SOURCE } from "../lib/longctx.mjs";
import { modelAvailability, splitModel, splitVariant } from "../lib/models.mjs";
import { compareModels, selectModel, summarize, variantComparisons } from "../lib/report.mjs";
import { buildSqlScript, findDuckdb, runSql } from "../lib/sql.mjs";
import { loadSuite, normalizeSuite, resolveParameters, toGooseRecipe } from "../lib/suite.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SUITES = path.resolve(HERE, "..", "suites");
const FAKE_PI = path.resolve(HERE, "..", "..", "bin", "test", "fake-pi.mjs");

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-eval-int-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  return dir;
}

/** Run the CLI with its output captured and stderr (progress) silenced. */
async function cli(argv) {
  const out = [];
  const errWrite = process.stderr.write;
  process.stderr.write = () => true;
  try {
    const code = await main(argv, { write: (s) => out.push(String(s)) });
    return { code, out: out.join("") };
  } finally {
    process.stderr.write = errWrite;
  }
}

// --- A/B variants ---------------------------------------------------------------

test("--variant parsing: name=<pi-arg>,..., worker-owned flags and bad names refused", () => {
  assert.deepEqual(parseVariants(["context-mode=-e,npm:context-mode@2.2.14", "noskills=--no-skills"]), {
    "context-mode": { args: ["-e", "npm:context-mode@2.2.14"], env: {} },
    noskills: { args: ["--no-skills"], env: {} },
  });
  // An ENV=value entry is an environment knob, not a Pi argument: this is how
  // the env-gated A/B features (tail anchor, recite, stuck guard) are varied.
  assert.deepEqual(parseVariants(["tail=PI_SUBQ_TAIL_ANCHOR=1,--no-skills"]), { tail: { args: ["--no-skills"], env: { PI_SUBQ_TAIL_ANCHOR: "1" } } });
  assert.throws(() => parseVariants(["x"]), /<name>=/);
  assert.throws(() => parseVariants(["bad name=-e,a"]), /<name>=/);
  assert.throws(() => parseVariants(["a+b=-e,x"]), /<name>=/, "+ separates model and variant");
  assert.throws(() => parseVariants(["x=--model,foo"]), /set by the worker/);
  assert.throws(() => parseVariants(["x=--thinking=high"]), /set by the worker/);
  assert.throws(() => parseVariants(["x=,"]), /at least one/);
  assert.throws(() => parseVariants(["x=-e,a", "x=-e,b"]), /twice/);
  assert.deepEqual(withVariants(["a/m", "b/n"], { v: ["-e", "x"] }), ["a/m", "b/n", "a/m+v", "b/n+v"]);
  assert.deepEqual(withVariants(["a/m"], {}), ["a/m"]);
  // --variants-only: only the variant arms, so both sides of an A/B carry their own Pi args.
  assert.deepEqual(withVariants(["a/m", "b/n"], { v: ["-e", "x"], w: ["-ne"] }, { variantsOnly: true }), ["a/m+v", "b/n+v", "a/m+w", "b/n+w"]);
  assert.throws(() => withVariants(["a/m"], {}, { variantsOnly: true }), /--variants-only needs at least one --variant/);
  assert.deepEqual(parseParams(["lang=python", "empty="]), { lang: "python", empty: "" });
  assert.throws(() => parseParams(["1x=y"]), /key=value/);
});

test("variant model keys keep the provider for pacing and credentials", () => {
  assert.deepEqual(splitVariant("subq/subq-savant-1.4+context-mode"), { model: "subq/subq-savant-1.4", variant: "context-mode" });
  assert.deepEqual(splitVariant("subq/x"), { model: "subq/x", variant: null });
  assert.equal(splitModel("subq/subq-savant-1.4+context-mode").provider, "subq");
  const env = { SUBQ_API_KEY: "x" };
  assert.equal(modelAvailability("subq/subq-savant-1.4+context-mode", { env, authProviders: new Set() }).available, true);
  assert.equal(modelAvailability("deepinfra/k+v", { env, authProviders: new Set() }).available, false);
});

test("the worker executor runs a variant as its base model plus --pi-arg, through pi-rpc-worker", async (t) => {
  const dir = tempDir(t);
  const piLog = path.join(dir, "pi.log");
  const ex = workerExecutor({
    workRoot: path.join(dir, "work"),
    variants: { cm: { args: ["-e", "npm:context-mode@2.2.14"], env: { FAKE_PI_MARK: "cm" } } },
    env: { PI_RPC_WORKER_PI_CMD: FAKE_PI, FAKE_PI_SCENARIO: "quick", FAKE_PI_LOG: piLog, PI_RPC_WORKER_SANDBOX: "", PI_RPC_WORKER_CLOSE_GRACE_MS: "500" },
  });
  const caseDef = { id: "ab", build: () => ({ prompt: "say hi", files: { "a.txt": "a\n" } }) };
  const r = await ex.execute({ caseDef, model: "subq/subq-savant-1.4+cm", trial: 0, runId: "t", timeoutMin: 1 });
  assert.equal(r.status, "ok", r.error);
  assert.match(r.answer, /quick done/);
  const argv = fs.readFileSync(piLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.kind === "argv").argv;
  assert.equal(argv[argv.indexOf("--model") + 1], "subq/subq-savant-1.4", "the variant suffix never reaches pi");
  assert.deepEqual(argv.slice(-2), ["-e", "npm:context-mode@2.2.14"]);
  assert.ok(argv.includes("--approve"), "case repos are trusted, so a case's .pi/settings.json applies");
  const envLine = fs.readFileSync(piLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.kind === "env");
  assert.equal(envLine.mark, "cm", "the variant's env reaches the worker's child");
  ex.cleanup(r);
  const unknown = await ex.execute({ caseDef, model: "subq/x+nope", trial: 0, runId: "t", timeoutMin: 1 });
  assert.equal(unknown.status, "error");
  assert.match(unknown.error, /unknown variant/);
});

test("CLI: run --variant records variants, reports A/B, and compare --a/--b gates one variant", async (t) => {
  const dir = tempDir(t);
  const smoke = path.join(SUITES, "smoke.json");
  const r = await cli(["run", smoke, "--executor", "oracle", "--variant", "cm=-e,npm:context-mode@2.2.14", "--out", dir, "--run-id", "r1"]);
  assert.equal(r.code, 0);
  assert.match(r.out, /## A\/B variants vs control/);
  assert.match(r.out, /\| oracle\/oracle\+cm \| 100\.0% \| 100\.0% \|/);
  const meta = JSON.parse(fs.readFileSync(path.join(dir, "r1", "meta.json"), "utf8"));
  assert.deepEqual(meta.models, ["oracle/oracle", "oracle/oracle+cm"]);
  assert.deepEqual(meta.variants, { cm: { args: ["-e", "npm:context-mode@2.2.14"], env: {} } });

  const same = await cli(["compare", path.join(dir, "r1"), "--a", "oracle/oracle", "--b", "oracle/oracle+cm"]);
  assert.equal(same.code, 0);
  assert.match(same.out, /^gate: PASS/);
  assert.match(same.out, /A oracle\/oracle: 100\.0% of 8 scored/);
  assert.match(same.out, /B oracle\/oracle\+cm: 100\.0% of 8 scored/);

  // a variant that breaks every case: noop results relabelled as the variant
  assert.equal((await cli(["run", smoke, "--executor", "noop", "--out", dir, "--run-id", "r2"])).code, 0);
  const r2 = path.join(dir, "r2", "results.jsonl");
  fs.writeFileSync(r2, fs.readFileSync(r2, "utf8").replaceAll("noop/noop", "oracle/oracle+cm"));
  const bad = await cli(["compare", path.join(dir, "r1"), path.join(dir, "r2"), "--a", "oracle/oracle", "--b", "oracle/oracle+cm"]);
  assert.equal(bad.code, 1);
  assert.match(bad.out, /FAIL .*must-pass case fix-off-by-one regressed/);
  const json = await cli(["compare", path.join(dir, "r1"), path.join(dir, "r2"), "--a", "oracle/oracle", "--b", "oracle/oracle+cm", "--json"]);
  assert.equal(JSON.parse(json.out).ab.b.passRate, 0);

  await assert.rejects(cli(["compare", path.join(dir, "r1"), "--a", "oracle/oracle", "--b", "oracle/oracle+nope"]), /not in r1 \(has: oracle\/oracle, oracle\/oracle\+cm\)/);
  await assert.rejects(cli(["compare", path.join(dir, "r1"), "--a", "oracle/oracle"]), /needs --b/);
  await assert.rejects(cli(["run", smoke, "--executor", "oracle", "--variant", "x=--mode,json", "--out", dir]), /set by the worker/);
});

test("selectModel / compareModels / variantComparisons", () => {
  const rows = (model, outcomes) => outcomes.map((o, i) => ({ caseId: `c${i}`, model, trial: 0, outcome: o, mustPass: i === 0, tags: [], usage: {} }));
  const s = summarize([...rows("m", ["pass", "pass", "pass", "pass"]), ...rows("m+v", ["fail", "pass", "pass", "pass"])], { runId: "r" });
  assert.deepEqual(Object.keys(selectModel(s, "m+v", "x").models), ["x"]);
  assert.throws(() => selectModel(s, "zz"), /not in r/);
  const cmp = compareModels(s, "m", s, "m+v");
  assert.equal(cmp.ok, false, "a must-pass case flipped");
  assert.equal(cmp.ab.a.passRate, 1);
  const all = variantComparisons(s);
  assert.equal(all.length, 1);
  assert.equal(all[0].ab.b.model, "m+v");
});

// --- goose recipe fields and the jsonschema grader --------------------------------

test("jsonschema validator: type, required, properties, items, enum", () => {
  const schema = {
    type: "object",
    required: ["status", "files"],
    properties: {
      status: { type: "string", enum: ["ok", "blocked"] },
      count: { type: "integer" },
      files: { type: "array", items: { type: "object", required: ["path"], properties: { path: { type: "string" } } } },
      note: { type: ["string", "null"] },
    },
  };
  assert.deepEqual(validateJsonSchema(schema, { status: "ok", files: [{ path: "a" }], count: 2, note: null }), []);
  const errs = validateJsonSchema(schema, { status: "maybe", count: 1.5, files: [{}, { path: 3 }] });
  assert.ok(errs.some((e) => /\$\.status: "maybe" is not one of/.test(e)), errs.join("\n"));
  assert.ok(errs.some((e) => /\$\.count: expected integer, got number/.test(e)));
  assert.ok(errs.some((e) => /\$\.files\[0\]: missing required property path/.test(e)));
  assert.ok(errs.some((e) => /\$\.files\[1\]\.path: expected string/.test(e)));
  assert.deepEqual(validateJsonSchema({ type: "array" }, {}), ["$: expected array, got object"]);
  assert.throws(() => validateJsonSchema({ type: "strin" }, "x"), /unknown schema type/);
  assert.deepEqual(validateJsonSchema(schema, sampleFromSchema(schema)), [], "the sample satisfies the schema");
});

test("jsonschema grader: fenced JSON passes, prose and wrong shapes fail; oracle answer passes", async () => {
  const spec = { type: "jsonschema", schema: { type: "object", required: ["answer"], properties: { answer: { type: "number" } } } };
  assert.equal((await grade(spec, { answer: "Here:\n```json\n{\"answer\": 137}\n```" })).pass, true);
  assert.equal((await grade(spec, { answer: "137" })).pass, false);
  assert.match((await grade(spec, { answer: "no json here" })).detail, /not JSON/);
  assert.match((await grade(spec, { answer: "{\"answer\": \"137\"}" })).detail, /expected number/);
  assert.equal((await grade(spec, { answer: oracleAnswer(spec) })).pass, true);
  assert.equal(oracleAnswer({ ...spec, example: { answer: 1 } }), "{\"answer\":1}");
});

test("goose parameters: defaults, --param overrides, required and undeclared placeholders", () => {
  const raw = {
    name: "recipes",
    parameters: [{ key: "lang", input_type: "string", requirement: "optional", default: "python", description: "language" }],
    cases: [
      { id: "a", prompt: "Write {{ lang }} code for {{topic}}.", parameters: [{ key: "topic", requirement: "required" }], grader: { type: "contains", expected: "{{ lang }}" } },
    ],
  };
  assert.throws(() => normalizeSuite(raw), /parameter topic is required; pass --param topic=/);
  const s = normalizeSuite(raw, undefined, { params: { topic: "sorting" } });
  assert.equal(s.cases[0].prompt, "Write python code for sorting.");
  assert.equal(s.cases[0].build().prompt, "Write python code for sorting.");
  assert.equal(s.cases[0].grader.expected, "python", "placeholders in graders are filled too");
  assert.equal(normalizeSuite(raw, undefined, { params: { topic: "x", lang: "rust" } }).cases[0].prompt, "Write rust code for x.");
  assert.throws(() => normalizeSuite({ name: "s", cases: [{ id: "a", prompt: "{{ nope }}", grader: { type: "exact", expected: "x" } }] }), /\{\{ nope \}\} is not a declared parameter/);
  assert.throws(() => normalizeSuite({ name: "s", cases: [{ id: "a", prompt: "x", parameters: [{ key: "k", input_type: "blob" }], grader: { type: "exact", expected: "x" } }] }), /unknown input_type/);
  assert.throws(() => resolveParameters([{ key: "k", input_type: "select", options: ["a", "b"] }], { k: "c" }), /not one of a, b/);
  assert.equal(resolveParameters([{ key: "k", requirement: "optional" }], {}).k, "");
});

test("goose response.json_schema adds a jsonschema grader; instructions prepend; recipe export", () => {
  const schema = { type: "object", required: ["code"], properties: { code: { type: "integer" } } };
  const s = normalizeSuite({
    name: "r",
    description: "recipe suite",
    cases: [
      { id: "only-schema", instructions: "You are terse.", prompt: "Exit code for SIGKILL as JSON {\"code\": n}.", response: { json_schema: schema } },
      { id: "both", prompt: "Same, {{ who }}.", parameters: [{ key: "who", default: "please" }], response: { json_schema: schema }, grader: { type: "json", path: "code", expected: 137 } },
    ],
  });
  assert.deepEqual(s.cases[0].grader, { type: "jsonschema", schema });
  assert.equal(s.cases[0].prompt, "You are terse.\n\nExit code for SIGKILL as JSON {\"code\": n}.");
  assert.deepEqual(s.cases[1].grader.of.map((g) => g.type), ["jsonschema", "json"]);
  const recipe = toGooseRecipe(s, s.cases[1]);
  assert.equal(recipe.version, "1.0.0");
  assert.equal(recipe.title, "r/both");
  assert.equal(recipe.prompt, "Same, {{ who }}.", "the recipe keeps its placeholders");
  assert.deepEqual(recipe.parameters, [{ key: "who", input_type: "string", requirement: "optional", description: "who", default: "please" }]);
  assert.deepEqual(recipe.response, { json_schema: schema });
  assert.throws(() => normalizeSuite({ name: "r", cases: [{ id: "x", prompt: "p", response: { json_schema: [] } }] }), /json_schema must be/);
  assert.throws(() => normalizeSuite({ name: "r", cases: [{ id: "x", prompt: "p" }] }), /needs a grader/);
});

test("CLI: a goose-style suite self-tests, takes --param, and exports a recipe", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "recipes.json");
  fs.writeFileSync(file, JSON.stringify({
    name: "recipes",
    parameters: [{ key: "signal", input_type: "select", options: ["SIGKILL", "SIGTERM"], default: "SIGKILL", description: "signal" }],
    cases: [{
      id: "exit-json",
      prompt: "Exit status after {{ signal }}? Reply with JSON {\"code\": <int>}.",
      response: { json_schema: { type: "object", required: ["code"], properties: { code: { type: "integer" } } } },
      grader: { type: "json", path: "code", expected: 137 },
      solution: { answer: "{\"code\": 137}" },
    }],
  }));
  assert.equal((await cli(["selftest", file])).code, 0);
  assert.equal((await cli(["selftest", file, "--param", "signal=SIGTERM"])).code, 0);
  await assert.rejects(cli(["list", file, "--param", "signal=SIGHUP"]), /not one of/);
  const rec = await cli(["recipe", file, "exit-json"]);
  assert.equal(rec.code, 0);
  assert.equal(JSON.parse(rec.out).parameters[0].key, "signal");
});

// --- command-delivered long-context cases (longctx-fidelity) ----------------------

test("command delivery: the material exists only behind tools/logs.mjs, gzipped", (t) => {
  const [c] = expandLongCtx({ seed: 3, families: ["needle"], tokens: [8000], delivery: "command" });
  assert.match(c.id, /-command-/);
  assert.ok(c.tags.includes("command"));
  const built = c.build();
  assert.deepEqual(Object.keys(built.files).sort(), ["logs/service.log.gz", "tools/logs.mjs"]);
  assert.equal(built.files["tools/logs.mjs"], LOG_TOOL_SOURCE);
  assert.match(built.prompt, /node tools\/logs\.mjs/);
  assert.match(built.prompt, /no pipes or filters/);
  assert.ok(!built.prompt.includes(c.expected), "the answer is not in the prompt");
  const repo = materializeRepo(path.join(tempDir(t), "repo"), built);
  const grepRepo = spawnSync("git", ["grep", "-I", "-c", c.expected], { cwd: repo, encoding: "utf8" });
  assert.equal(grepRepo.stdout.trim(), "", "the answer is in no plain-text file of the repo");
  const out = spawnSync(process.execPath, ["tools/logs.mjs"], { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  assert.equal(out.status, 0, out.stderr);
  assert.ok(out.stdout.includes(`is ${c.expected}.`), "the needle is in the tool's output");
  const page = spawnSync(process.execPath, ["tools/logs.mjs", "--from", "2", "--lines", "3"], { cwd: repo, encoding: "utf8" });
  assert.deepEqual(page.stdout.trimEnd().split("\n"), out.stdout.split("\n").slice(1, 4));
  const [free] = expandLongCtx({ seed: 3, families: ["count"], tokens: [8000], delivery: "command", commandMode: "free" });
  assert.match(free.build().prompt, /You may filter or page/);
});

test("longctx-fidelity suite loads and covers dump and free modes up to 256K", () => {
  const s = loadSuite(path.join(SUITES, "longctx-fidelity.json"));
  assert.ok(s.cases.length >= 20);
  assert.ok(s.cases.every((c) => c.tags.includes("command") && c.tags.includes("fidelity")));
  assert.ok(s.cases.some((c) => c.tags.includes("dump")) && s.cases.some((c) => c.tags.includes("free")));
  assert.ok(s.cases.some((c) => c.tags.includes("ctx-256K")));
});

// --- pi-eval sql (DuckDB) ----------------------------------------------------------

test("sql: the script defines results/meta views over the chosen runs", (t) => {
  const dir = tempDir(t);
  const run = path.join(dir, "it's-run");
  fs.mkdirSync(run);
  fs.writeFileSync(path.join(run, "results.jsonl"), "{\"caseId\":\"a\",\"model\":\"m+v\",\"outcome\":\"pass\"}\n");
  fs.writeFileSync(path.join(run, "meta.json"), "{\"suite\":\"s\"}\n");
  const empty = path.join(dir, "empty");
  fs.mkdirSync(empty);
  fs.writeFileSync(path.join(empty, "results.jsonl"), "");
  const { script, files, runs } = buildSqlScript([run, empty], "select count(*) from results");
  assert.equal(files, 1, "empty results files are skipped");
  assert.equal(runs, 1);
  assert.match(script, /CREATE VIEW results AS SELECT \*, .* AS run, split_part\(model, '\+', 1\) AS base_model/);
  assert.ok(script.includes(`'${path.join(run, "results.jsonl").replace(/\\/g, "/").replace(/'/g, "''")}'`), "paths are quoted SQL literals");
  assert.match(script, /CREATE VIEW meta AS/);
  assert.match(script, /CREATE VIEW cases AS SELECT run, model, base_model, variant, "caseId" AS case_id/);
  assert.match(script, /pass_rate/);
  assert.match(script, /select count\(\*\) from results;\n$/);
  assert.match(buildSqlScript([], "select 1").script, /WHERE false/, "no runs still defines an empty results view");
});

test("sql: a missing duckdb gives a clear message instead of a crash", async () => {
  const r = runSql({ query: "select 1", runDirs: [], env: { PI_EVAL_DUCKDB: path.join(os.tmpdir(), "no-such-duckdb") } });
  assert.equal(r.missing, true);
  assert.match(r.message, /needs the DuckDB CLI.*\n.*v2\.0\.1/);
});

const duckdb = findDuckdb();
test("sql: real query through the duckdb CLI", { skip: duckdb ? false : "duckdb CLI not installed" }, async (t) => {
  const dir = tempDir(t);
  assert.equal((await cli(["run", path.join(SUITES, "smoke.json"), "--executor", "oracle", "--variant", "v=--no-skills", "--out", dir, "--run-id", "r1"])).code, 0);
  const r = runSql({ query: "select coalesce(variant, 'control') as variant, count(*) as n from results where outcome = 'pass' group by all order by all", runDirs: [path.join(dir, "r1")], format: "csv" });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split(/\r?\n/), ["variant,n", "control,5", "v,5"]);
});

test("parseEnv builds the worker environment and rejects a bad entry", async () => {
  const { parseEnv } = await import("../../bin/pi-eval.mjs");
  assert.deepEqual(parseEnv(["SUBQ_SANDBOX=bwrap", "X=a=b"]), { SUBQ_SANDBOX: "bwrap", X: "a=b" });
  assert.deepEqual(parseEnv([]), {});
  assert.throws(() => parseEnv(["no-equals"]), /KEY=VALUE/);
  assert.throws(() => parseEnv(["1BAD=x"]), /KEY=VALUE/);
});

test("availability knows the common providers' key names", async () => {
  const { modelAvailability } = await import("../lib/models.mjs");
  const none = new Set();
  for (const [provider, variable] of [["openrouter", "OPENROUTER_API_KEY"], ["xai", "XAI_API_KEY"], ["groq", "GROQ_API_KEY"], ["mistral", "MISTRAL_API_KEY"]]) {
    assert.equal(modelAvailability(`${provider}/m`, { env: {}, authProviders: none }).available, false, provider);
    assert.match(modelAvailability(`${provider}/m`, { env: {}, authProviders: none }).reason, new RegExp(variable));
    assert.equal(modelAvailability(`${provider}/m`, { env: { [variable]: "x" }, authProviders: none }).available, true, provider);
  }
});

test("every shipped suite uses only implemented grader types", () => {
  const KNOWN = new Set(["exact", "contains", "regex", "numeric", "set", "similarity", "json", "jsonschema", "command", "tests", "files", "trajectory", "judge", "all", "any"]);
  const walk = (grader, where, bad) => {
    if (!grader || !KNOWN.has(grader.type)) bad.push(`${where}: ${grader?.type ?? "no type"}`);
    for (const sub of grader?.of ?? []) walk(sub, where, bad);
  };
  const bad = [];
  for (const file of fs.readdirSync(SUITES).filter((f) => f.endsWith(".json"))) {
    const suite = loadSuite(path.join(SUITES, file));
    for (const c of suite.cases) walk(c.grader, `${file}/${c.id}`, bad);
  }
  assert.deepEqual(bad, [], "a suite names a grader that does not exist (or forgot its type)");
});

test("the committed baselines have the shape the gate compares", () => {
  const dir = path.resolve(SUITES, "..", "baselines");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  assert.ok(files.length >= 4, "the baselines are there");
  for (const file of files) {
    const b = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    assert.equal(typeof b.suite, "string", file);
    assert.equal(typeof b.runId, "string", file);
    assert.ok(b.models && Object.keys(b.models).length > 0, `${file}: no models`);
    for (const [model, m] of Object.entries(b.models)) {
      assert.equal(typeof m.passRate, "number", `${file}/${model}`);
      assert.ok(m.scored > 0, `${file}/${model}: scored 0`);
      for (const [id, c] of Object.entries(m.cases ?? {})) assert.equal(typeof c.passRate, "number", `${file}/${model}/${id}`);
    }
  }
});

test("a seed override keeps case ids unique across generators", () => {
  // Two longctx generators can produce the same parameters; --seed collapsed the
  // per-case seed suffix and the runner refused the duplicates.
  const suite = loadSuite(path.join(SUITES, "longctx-fidelity.json"), { seed: 99 });
  const ids = suite.cases.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.length > 10);
});

test("set grader: a list answer in any common shape is the same set", async () => {
  const spec = { type: "set", expected: ["alpha", "beta"] };
  assert.equal((await grade(spec, { answer: "- alpha\n- beta\n" })).pass, true, "bullets");
  assert.equal((await grade(spec, { answer: "1. alpha; 2. beta." })).pass, true, "numbered, semicolon, trailing period");
  assert.equal((await grade(spec, { answer: "alpha and beta" })).pass, true, "and");
  assert.equal((await grade(spec, { answer: "Beta, ALPHA" })).pass, true, "case and order");
  const extra = await grade(spec, { answer: "alpha, gamma" });
  assert.equal(extra.pass, false, "a wrong item is still an extra");
  assert.match(extra.detail, /recall 1\/2, extra 1/);
});

test("similarity ratio: symmetric, bounded, identity 1, and blind past the cap", () => {
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const alphabet = "abcdefgh \n-_,.";
  const word = () => Array.from({ length: 1 + Math.floor(next() * 12) }, () => alphabet[Math.floor(next() * alphabet.length)]).join("");
  for (let i = 0; i < 300; i++) {
    const a = word();
    const b = word();
    const ab = similarityRatio(a, b);
    assert.equal(ab, similarityRatio(b, a), `asymmetric for ${JSON.stringify([a, b])}`);
    assert.ok(ab >= 0 && ab <= 1, `out of range: ${ab}`);
    assert.equal(similarityRatio(a, a), 1, "identity");
    assert.equal(similarityRatio(a, a + "zzzz"), 1 - 4 / (a.length + 4), "an edit costs exactly its share");
  }
  // Documented limit: both sides are cut to the cap, so a wrong tail is not seen.
  const head = "x".repeat(4_000);
  assert.equal(similarityRatio(head, head + "completely wrong tail"), 1, "the cap hides the tail");
});

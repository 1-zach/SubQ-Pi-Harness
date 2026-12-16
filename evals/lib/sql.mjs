// sql.mjs: SQL over eval results with the DuckDB CLI (pi-eval sql).
//
// DuckDB is optional: nothing installs it and nothing else needs it. Without it,
// `pi-eval sql` prints how to get it and exits 3. Tested with the DuckDB CLI v2.0.1
// (https://github.com/duckdb/duckdb/releases/tag/v2.0.1); set PI_EVAL_DUCKDB to use a
// binary that is not on PATH.
//
// Tables (views):
//   results   every results.jsonl row of the chosen runs, plus run (the run dir name),
//             base_model and variant (split from "<model>+<variant>")
//   meta      one row per run: its meta.json, plus run
//   cases     one row per run x model x case: n, passed, pass_rate and tags

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const DUCKDB_VERSION = "v2.0.1";
const FORMATS = { box: "-box", csv: "-csv", json: "-json", jsonlines: "-jsonlines", markdown: "-markdown", line: "-line" };

export const DUCKDB_MISSING = [
  "pi-eval sql needs the DuckDB CLI, which is not installed here (optional; nothing else needs it).",
  `Get ${DUCKDB_VERSION} from https://github.com/duckdb/duckdb/releases/tag/${DUCKDB_VERSION}`,
  "(duckdb-cli-linux-amd64.tar.gz / duckdb-cli-windows-amd64.zip / duckdb-cli-osx-universal.tar.gz),",
  "put duckdb on PATH, or set PI_EVAL_DUCKDB to its path.",
].join("\n");

function onPath(name, env) {
  const exts = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const dir of String(env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const f = path.join(dir, name + ext);
      try {
        if (fs.statSync(f).isFile()) return f;
      } catch {
        // not here
      }
    }
  }
  return null;
}

/** The DuckDB CLI to run, or null when there is none. */
export function findDuckdb(env = process.env) {
  const override = env.PI_EVAL_DUCKDB?.trim();
  if (override) return fs.existsSync(override) ? override : null;
  return onPath("duckdb", env);
}

const lit = (p) => `'${p.replace(/\\/g, "/").replace(/'/g, "''")}'`;

/** The SQL script: views over the runs' files, then the caller's query. */
export function buildSqlScript(runDirs, query) {
  const results = [], metas = [];
  for (const d of runDirs) {
    const r = path.join(d, "results.jsonl");
    if (fs.existsSync(r) && fs.statSync(r).size > 0) results.push(r);
    const m = path.join(d, "meta.json");
    if (fs.existsSync(m)) metas.push(m);
  }
  const runOf = "regexp_extract(replace(filename, '\\', '/'), '([^/]+)/[^/]+$', 1)";
  const stmts = [];
  if (results.length) {
    stmts.push(
      `CREATE VIEW results AS SELECT *, ${runOf} AS run, split_part(model, '+', 1) AS base_model, ` +
        `nullif(substr(model, length(split_part(model, '+', 1)) + 2), '') AS variant ` +
        `FROM read_json_auto([${results.map(lit).join(", ")}], format = 'newline_delimited', union_by_name = true, filename = true);`,
    );
  } else {
    stmts.push("CREATE VIEW results AS SELECT NULL::VARCHAR AS caseId, NULL::VARCHAR AS model, NULL::VARCHAR AS outcome, NULL::VARCHAR AS tags, NULL::VARCHAR AS run, NULL::VARCHAR AS base_model, NULL::VARCHAR AS variant WHERE false;");
  }
  if (metas.length) stmts.push(`CREATE VIEW meta AS SELECT *, ${runOf} AS run FROM read_json_auto([${metas.map(lit).join(", ")}], union_by_name = true, filename = true);`);
  else stmts.push("CREATE VIEW meta AS SELECT NULL::VARCHAR AS run WHERE false;");
  // Always defined: a query against an empty run should return no rows, not
  // "Table cases does not exist".
  stmts.push(
    `CREATE VIEW cases AS SELECT run, model, base_model, variant, "caseId" AS case_id, ` +
      `count(*) FILTER (WHERE outcome IN ('pass','fail')) AS n, ` +
      `count(*) FILTER (WHERE outcome = 'pass') AS passed, ` +
      `round(avg(CASE WHEN outcome = 'pass' THEN 1.0 ELSE 0.0 END) FILTER (WHERE outcome IN ('pass','fail')), 4) AS pass_rate, ` +
      `any_value(tags) AS tags FROM results GROUP BY ALL;`,
  );
  const q = String(query).trim();
  stmts.push(q.endsWith(";") ? q : `${q};`);
  return { script: `${stmts.join("\n")}\n`, files: results.length, runs: metas.length };
}

/**
 * Run `query` over the runs. Returns { missing: true, message } without DuckDB, else
 * { code, stdout, stderr }.
 */
export function runSql({ query, runDirs, format = "box", env = process.env }) {
  const bin = findDuckdb(env);
  if (!bin) return { missing: true, message: DUCKDB_MISSING };
  const flag = FORMATS[format];
  if (!flag) return { code: 2, stdout: "", stderr: `unknown --format ${format} (${Object.keys(FORMATS).join(", ")})\n` };
  const { script } = buildSqlScript(runDirs, query);
  // stdin keeps long file lists off the command line; DUCKDB_AGENT_MODE=0 keeps the chosen
  // output format when an agent's environment variable is set (DuckDB 2.x "agent mode").
  const args = [flag, "-bail"];
  const r = spawnSync(bin, args, { input: script, encoding: "utf8", env: { ...env, DUCKDB_AGENT_MODE: "0" }, maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  if (r.error) return { code: 1, stdout: "", stderr: `duckdb failed to start: ${r.error.message}\n` };
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

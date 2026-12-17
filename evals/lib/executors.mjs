// executors.mjs: how one eval trial is carried out.
//
//   oracle   answers with the grader's expected value; no model call. Proves a
//            suite and its graders are wired correctly (CI runs every suite this way).
//   worker   the real thing: materializes the case as a throwaway git repo and runs
//            bin/pi-rpc-worker.mjs (headless Pi in an isolated worktree, with the
//            harness, router, guards and ledger loaded) and reads its receipt.
//
// An executor returns:
//   { status: "ok"|"fail"|"error", answer, workdir, filesChanged, usage, error,
//     contextTokens, durationMs, receipt? }
// "error" means infrastructure (rate limit, provider outage, crash before the
// model ran) and is retried by the runner, never scored against the model.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { oracleAnswer } from "./graders.mjs";
import { splitVariant } from "./models.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const WORKER = path.resolve(HERE, "..", "..", "bin", "pi-rpc-worker.mjs");

export const INFRA_ERROR_RE = /\b(429|rate[ _-]?limit|too many requests|overloaded|quota|tpm|503|502|504|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|service unavailable|insufficient[_ ]credit|payment required)\b/i;

export function isInfraError(text) {
  return INFRA_ERROR_RE.test(String(text ?? ""));
}

/**
 * Self-test executors. `oracle` gives the reference answer and applies the case's
 * `solution` files to a fresh fixture repo; every case must PASS. `noop` answers
 * nothing and changes nothing; every case must FAIL. Together they prove a grader
 * accepts the right answer and rejects an agent that did no work.
 */
function selfTestExecutor(kind, workRoot = fs.mkdtempSync(path.join(os.tmpdir(), `pi-eval-${kind}-`))) {
  return {
    name: kind,
    async execute({ caseDef, model = kind, trial = 0 }) {
      const built = caseDef.build();
      let workdir = null;
      let filesChanged = [];
      if (built.dir || Object.keys(built.files ?? {}).length || caseDef.solution) {
        // one dir per case x model x trial: A/B variants of the same case run in parallel
        workdir = materializeRepo(path.join(workRoot, `${caseDef.id}-${String(model).replace(/[^A-Za-z0-9]+/g, "-")}-t${trial}`), built);
        if (kind === "oracle") {
          for (const [rel, content] of Object.entries(caseDef.solution?.files ?? {})) {
            fs.mkdirSync(path.dirname(path.join(workdir, rel)), { recursive: true });
            fs.writeFileSync(path.join(workdir, rel), content);
          }
          filesChanged = Object.keys(caseDef.solution?.files ?? {}).map((p) => ({ status: " M", path: p }));
        }
      }
      let answer = "";
      if (kind === "oracle") answer = caseDef.solution?.answer ?? (caseDef.expected != null ? `ANSWER: ${caseDef.expected}` : oracleAnswer(caseDef.grader)) ?? "";
      // A trajectory case has no textual answer: the oracle "calls" the expected
      // tools - also when the trajectory is one part of an `all` grader.
      const trajectoryOf = (spec) =>
        spec?.type === "trajectory" ? (spec.expected ?? []) : spec?.type === "all" ? (spec.of ?? []).flatMap(trajectoryOf) : [];
      const trajectory = kind === "oracle" ? trajectoryOf(caseDef.grader) : [];
      return { status: "ok", answer, workdir, repo: workdir, filesChanged, trajectory, usage: { input: Math.round((built.prompt?.length ?? 0) / 4), output: 0, costUsd: 0 }, error: null, contextTokens: built.contextTokens ?? caseDef.contextTokens ?? null, durationMs: 0 };
    },
    cleanup(r) {
      if (r?.repo) fs.rmSync(r.repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}

export const oracleExecutor = (workRoot) => selfTestExecutor("oracle", workRoot);
export const noopExecutor = (workRoot) => selfTestExecutor("noop", workRoot);

function git(cwd, ...args) {
  const r = spawnSync("git", ["-c", "user.name=pi-eval", "-c", "user.email=pi-eval@localhost", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout;
}

/** Write a case's fixture into a fresh git repo with one commit; returns its path. */
export function materializeRepo(root, built) {
  fs.mkdirSync(root, { recursive: true });
  if (built.dir) fs.cpSync(built.dir, root, { recursive: true, filter: (src) => !/[\\/](\.git|node_modules)([\\/]|$)/.test(src) });
  for (const [rel, content] of Object.entries(built.files ?? {})) {
    const abs = path.join(root, rel);
    // A separator matters: "<parent>/repo-evil" starts with "<parent>/repo".
    if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error(`fixture path escapes the repo: ${rel}`);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  if (!fs.existsSync(path.join(root, "README.md"))) fs.writeFileSync(path.join(root, "README.md"), "# eval fixture\n");
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "fixture");
  return root;
}

function runWorker(args, { timeoutMs, env }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [WORKER, ...args], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "", err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => { err += d; if (err.length > 200_000) err = err.slice(-100_000); });
    // the worker enforces its own --timeout-min; this is only a backstop
    const backstop = setTimeout(() => child.kill("SIGKILL"), timeoutMs + 120_000);
    child.on("close", (code) => { clearTimeout(backstop); resolve({ code, out, err }); });
  });
}

/**
 * @param {object} o
 * @param {string} [o.workRoot]   where case repos go (default: OS temp)
 * @param {boolean} [o.keep]      keep repos after grading (debugging)
 * @param {string} [o.harnessMode], [o.budgetUsd], [o.thinking]
 * @param {object} [o.variants]   A/B variants: name -> extra Pi args. A model key
 *                                "provider/model+name" runs provider/model with those args,
 *                                passed to the worker as --pi-arg (pi-eval run --variant).
 * @param {string} [o.sandbox]    pi-rpc-worker --sandbox (srt|none)
 */
/** A bounded, unique directory name for one case x model x trial. */
/**
 * The worker's branch (and worktree directory) for one trial. The worktree lives
 * under the trial's repo, whose path already carries the slug, so on Windows the
 * full slug twice overruns MAX_PATH (git: "'$GIT_DIR' too big"); there the branch
 * is the slug's unique digest only.
 */
export function workerBranch(slug, platform = process.platform) {
  return platform === "win32" ? `eval-${slug.slice(-8)}` : `eval-${slug}`.slice(0, 100);
}

export function repoSlug(caseId, model, trial) {
  const raw = `${caseId}-${model.replace(/[^A-Za-z0-9]+/g, "-")}-t${trial}`;
  const digest = createHash("sha1").update(raw).digest("hex").slice(0, 8);
  return `${raw.slice(0, 80).replace(/-+$/, "")}-${digest}`;
}

export function workerExecutor(o = {}) {
  const workRoot = o.workRoot ?? fs.mkdtempSync(path.join(os.tmpdir(), "pi-eval-"));
  return {
    name: "worker",
    workRoot,
    async execute({ caseDef, model, trial, runId, timeoutMin, thinking }) {
      const started = Date.now();
      const built = caseDef.build();
      // Truncation must not drop the model/trial suffix: a long id would make
      // every trial of a case share one repo path (and delete each other's).
      const slug = repoSlug(caseDef.id, model, trial);
      const repo = path.join(workRoot, runId ?? "run", slug);
      fs.rmSync(repo, { recursive: true, force: true });
      try { materializeRepo(repo, built); }
      catch (err) { return { status: "error", error: `fixture: ${err.message}`, answer: "", usage: {}, durationMs: Date.now() - started }; }
      const taskFile = path.join(workRoot, runId ?? "run", `${slug}.task.md`);
      fs.writeFileSync(taskFile, built.prompt);
      const { model: baseModel, variant } = splitVariant(model);
      const spec = variant ? o.variants?.[variant] : { args: [], env: {} };
      if (!spec) return { status: "error", error: `unknown variant "${variant}" (define it with --variant ${variant}=<pi-arg|ENV=value>,...)`, answer: "", usage: {}, durationMs: 0 };
      // Older callers pass a bare array of Pi args.
      const variantArgs = Array.isArray(spec) ? spec : spec.args ?? [];
      const variantEnv = Array.isArray(spec) ? {} : spec.env ?? {};
      const args = ["--repo", repo, "--task-file", taskFile, "--branch", workerBranch(slug), "--model", baseModel,
        "--thinking", thinking ?? o.thinking ?? "medium", "--timeout-min", String(timeoutMin ?? 20), "--base", "HEAD"];
      if (o.harnessMode) args.push("--harness-mode", o.harnessMode);
      if (o.budgetUsd) args.push("--budget-usd", String(o.budgetUsd));
      if (o.sandbox) args.push("--sandbox", o.sandbox);
      // Case repos are generated by the suite, and Pi loads a repo's .pi/settings.json only
      // once the project is trusted: without --approve a headless worker declines, so the
      // compact family's forced-compaction settings never applied (0 compactions, 2026-12-17).
      args.push("--pi-arg", "--approve");
      for (const a of variantArgs) args.push("--pi-arg", a);
      const { code, out, err } = await runWorker(args, { timeoutMs: (timeoutMin ?? 20) * 60_000, env: { ...process.env, ...o.env, ...variantEnv } });
      let receipt;
      try { receipt = JSON.parse(out); }
      catch { return { status: "error", error: `worker printed no receipt (exit ${code}): ${err.trim().split("\n").slice(-3).join(" | ")}`, answer: "", usage: {}, durationMs: Date.now() - started, contextTokens: built.contextTokens }; }
      const workdir = receipt.worktreePath ?? repo;
      let answer = receipt.lastAssistantText ?? "";
      const answerFile = path.join(workdir, "ANSWER.txt");
      if (fs.existsSync(answerFile)) answer = `${answer}\nANSWER: ${fs.readFileSync(answerFile, "utf8").trim()}`;
      const errorText = [receipt.error, receipt.notices?.join(" "), receipt.stderrTail].filter(Boolean).join(" ");
      let status = "ok";
      if (receipt.status !== "completed") {
        // a model that ran and failed is a fail; a provider that refused is an error
        status = isInfraError(errorText) && (receipt.usageSummary?.output ?? 0) === 0 ? "error" : "fail";
      }
      return {
        status,
        answer,
        workdir,
        repo,
        filesChanged: receipt.filesChanged ?? [],
        usage: receipt.usageSummary ?? {},
        routerDecisions: receipt.routerDecisions ?? [],
        turns: receipt.turns,
        toolCalls: receipt.toolCalls,
        trajectory: receipt.toolCalls?.names ?? [],
        error: receipt.error,
        contextTokens: built.contextTokens ?? caseDef.contextTokens ?? null,
        durationMs: receipt.durationMs || Date.now() - started,
        receiptStatus: receipt.status,
      };
    },
    /** A model judge: one headless run on an empty repo, answer = the text. */
    judge(model, { timeoutMin = 10 } = {}) {
      let n = 0;
      return async (prompt) => {
        const r = await this.execute({ caseDef: { id: `judge-${n++}`, build: () => ({ prompt, files: {} }) }, model, trial: 0, runId: "judge", timeoutMin, thinking: "high" });
        return r.answer;
      };
    },
    cleanup(r) {
      if (o.keep || !r?.repo) return;
      // the worker's worktree lives inside the case repo (.pi/worktrees), so one rm covers both
      fs.rmSync(r.repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}

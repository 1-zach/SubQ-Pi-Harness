#!/usr/bin/env node
// Turn a downloaded RepoQA release into a small committed fixture.
// RepoQA is Apache-2.0: https://github.com/evalplus/repoqa_release
//
//   curl -sL -o /tmp/repoqa.json.gz https://raw.githubusercontent.com/evalplus/repoqa_release/main/repoqa-2024-06-23.json.gz
//   node scripts/import-repoqa.mjs --input /tmp/repoqa.json.gz --language go --repo nsqio/nsq \
//     --needles 3 --out evals/fixtures/datasets/repoqa-nsq.json
import fs from "node:fs";
import zlib from "node:zlib";

/** One repository with a few needles, in the shape the eval family reads. */
export function pickRepo(data, { language, repo, needles = 3 } = {}) {
  const entries = data?.[language];
  if (!Array.isArray(entries)) throw new Error(`no language ${language} in the release`);
  const entry = entries.find((e) => e.repo === repo);
  if (!entry) throw new Error(`no repo ${repo} in ${language}`);
  if (!Array.isArray(entry.needles) || entry.needles.length < needles) throw new Error(`${repo} has fewer than ${needles} needles`);
  const files = Object.keys(entry.content ?? {}).length;
  if (!files) throw new Error(`${repo} has no content`);
  return {
    source: "RepoQA (evalplus/repoqa_release), Apache-2.0",
    repo: entry.repo,
    commit: entry.commit_sha,
    language,
    content: entry.content,
    needles: entry.needles.slice(0, needles).map((n) => ({
      name: n.name,
      path: n.path,
      description: String(n.description ?? "").trim(),
      startLine: Number(n.start_line),
      endLine: Number(n.end_line),
    })),
  };
}

function main(argv) {
  const arg = (name, fallback) => {
    const at = argv.indexOf(`--${name}`);
    return at >= 0 ? argv[at + 1] : fallback;
  };
  const input = arg("input");
  const out = arg("out");
  if (!input || !out) {
    console.error("usage: import-repoqa.mjs --input <repoqa.json[.gz]> --out <fixture.json> [--language go] [--repo nsqio/nsq] [--needles 3]");
    return 2;
  }
  const raw = fs.readFileSync(input);
  const text = input.endsWith(".gz") ? zlib.gunzipSync(raw).toString("utf8") : raw.toString("utf8");
  const fixture = pickRepo(JSON.parse(text), { language: arg("language", "go"), repo: arg("repo", "nsqio/nsq"), needles: Number(arg("needles", 3)) });
  fs.mkdirSync(new URL("../evals/fixtures/datasets/", import.meta.url).pathname, { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(fixture, null, 1)}\n`);
  console.log(`${out}: ${fixture.repo}@${fixture.commit.slice(0, 8)}, ${Object.keys(fixture.content).length} files, ${fixture.needles.length} needles`);
  return 0;
}

if (process.argv[1]?.endsWith("import-repoqa.mjs")) process.exit(main(process.argv.slice(2)));

# Imported datasets

- `memoryagentbench-factconsolidation.jsonl` - two rows of MemoryAgentBench
  `FactConsolidation` (Conflict Resolution), from
  https://huggingface.co/datasets/ai-hyz/MemoryAgentBench (MIT licence),
  fetched 2026-12-15. Rows 0 and 2 (the smallest and a mid context) are kept
  verbatim, with their 100 questions and answers each. The parquet originals
  were read with pyarrow; nothing was edited.

- `repoqa-nsq.json` - one repository (`nsqio/nsq` at 2127c0a1) with 3 needle
  functions from the RepoQA release
  (https://github.com/evalplus/repoqa_release, Apache-2.0), fetched 2026-12-16.
  Made by `scripts/import-repoqa.mjs`; file contents are verbatim, the needles
  keep their description, path and line range.

- `locobench-small.json` - three small LoCoBench projects (Go, JavaScript,
  TypeScript) from https://huggingface.co/datasets/jasonqiu/LoCoBench
  (Apache-2.0), fetched 2026-12-16. Made by `scripts/import-locobench.mjs`;
  each entry keeps the project's files verbatim under repo-relative paths,
  one task prompt, its rubric criteria, and the reference answer (given to
  the judge only, never to the model).

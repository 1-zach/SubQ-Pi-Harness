// Imported datasets (permissive licences only), kept as small JSONL fixtures
// with their attribution next to them. Nothing here calls a model.

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DATASETS_DIR = path.join(HERE, "..", "fixtures", "datasets");

/** The committed MemoryAgentBench FactConsolidation rows (cached per process). */
export function loadFactConsolidation() {
  const file = path.join(DATASETS_DIR, "memoryagentbench-factconsolidation.jsonl");
  return fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

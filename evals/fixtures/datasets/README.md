# Imported datasets

- `memoryagentbench-factconsolidation.jsonl` - two rows of MemoryAgentBench
  `FactConsolidation` (Conflict Resolution), from
  https://huggingface.co/datasets/ai-hyz/MemoryAgentBench (MIT licence),
  fetched 2026-12-15. Rows 0 and 2 (the smallest and a mid context) are kept
  verbatim, with their 100 questions and answers each. The parquet originals
  were read with pyarrow; nothing was edited.

# Router roster

Generated from `packages/subq-harness/src/router/roster.ts` by
`scripts/gen-roster-doc.mjs` - edit the source, not this file.

10 models, cheapest tier first. The prior is the router's starting
success probability before Snap scores the task.

## cheap

| key | model | prior | what it is for |
|---|---|---|---|
| `haiku55` | `anthropic/claude-haiku-5-5` | 0.65 | Claude Haiku 5.5: small fast model; reliable on well-scoped edits, boilerplate and unit tests; weaker on deep multi-step reasoning; 1M context. |
| `dsflash` | `deepinfra/deepseek-ai/DeepSeek-V4.1-Flash` | 0.6 | DeepSeek V4.1 Flash: cheap fast open-weight model; good at routine edits and boilerplate; weaker on subtle bugs; 1M context. |
| `dsflash-direct` | `deepseek/deepseek-v4.1-flash` | 0.6 | DeepSeek V4.1 Flash: cheap fast open-weight model; good at routine edits and boilerplate; weaker on subtle bugs; 128K context. |

## mid

| key | model | prior | what it is for |
|---|---|---|---|
| `savant` | `subq/subq-savant-1.4` | 0.55 | SubQ Savant 1.4: 4M-token context; strongest at reading and reasoning over very large codebases and logs; moderate tool-use reliability. |
| `sonnet55` | `anthropic/claude-sonnet-5-5` | 0.8 | Claude Sonnet 5.5: strong general agentic coder; reliable on multi-file features and standard bug fixes; 1M context. |
| `glm` | `deepinfra/zai-org/GLM-5.3` | 0.75 | GLM-5.3: agentic open-weight model; solid on multi-file features; text only; 1M context. |
| `mimo` | `deepinfra/XiaomiMiMo/MiMo-V2.6-Pro` | 0.6 | MiMo V2.6 Pro: multimodal open-weight model; good at screenshot and visual UI debugging; 1M context. |

## frontier

| key | model | prior | what it is for |
|---|---|---|---|
| `opus55` | `anthropic/claude-opus-5-5` | 0.9 | Claude Opus 5.5: frontier reasoning and agentic coding; strong on subtle concurrency and security bugs and architecture; 1M context. |
| `fable52` | `anthropic/claude-fable-5-2` | 0.95 | Claude Fable 5.2: the most capable model; highest success on the hardest problems; 1M context. |
| `kimi` | `deepinfra/moonshotai/Kimi-K3.1-Pro` | 0.85 | Kimi K3.1 Pro: frontier open-weight model; strong at hard debugging and multi-file refactors; multimodal; 1M context. |

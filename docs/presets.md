# Modes and presets

Generated from `packages/subq-harness/src/router/presets.ts` by
`scripts/gen-presets-doc.mjs` - edit the source, not this file.

## Presets (`/harness-mode <preset>`)

| preset | what it does | SubQ only | write-lock |
|---|---|---|---|
| `fast_direct` | Cheapest capable model first; escalates only on failure | - | - |
| `savant_anchor` | Keep the main thread on Savant (4M context); others only on failover | - | - |
| `frontier_lead` | Frontier models lead; /tier3 picks which one goes first | - | - |
| `pure_subq_audit` | SubQ only and read-only: audits and reviews without spending elsewhere | yes | on |
| `browser_qa` | Image-capable models for screenshot and UI verification | - | - |
| `plan_readonly` | Plan without editing: orchestrator lock on, writes only to _workspace/ | - | on |

## Frontier targets (`/tier3`)

| key | label |
|---|---|
| `kimi` | Kimi K3.1 Pro (DeepInfra) |
| `glm` | GLM-5.3 (DeepInfra) |
| `opus55` | Claude Opus 5.5 (Anthropic) |
| `fable52` | Claude Fable 5.2 (Anthropic) |
| `ergo` | Amazon Ergo 1.0 (Bedrock; not configured) |

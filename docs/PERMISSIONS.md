# Permissions

Who may do what, and which layer enforces it. Three layers exist today; the
last two are advisory by design.

## 1. What the agent can call (Pi)

An agent definition's `tools:` list decides which tools exist for that agent
(`agents/*.md`). A reviewer without `write` cannot call it - the tool is simply
not there. This is the strongest and cheapest layer; prefer it.

## 2. What the harness allows (this package)

- `permissions: read-only` in an agent definition (the shipped `reviewer`):
  every write is refused (`write`/`edit` anywhere, bash writes) with
  `READ-ONLY AGENT`.
- `permissions: workspace-only`: the orchestrator write-lock is applied to that
  child instead, so writes are allowed only inside `_workspace/`
  (`WORKSPACE-ONLY AGENT`).
- `ask: bash, write` in an agent definition: those tools go through the
  confirmation queue before they run (the same serialized queue as the risk
  gate). With no UI, on a decline or on a timeout the call is blocked with
  `ASK POLICY`.
- `/orchestrator on` (or `--orchestrator-lock`, or a preset like
  `plan_readonly`): the same lock for the main session.
- The risk gate for bash: catastrophic commands are blocked; risky ones are
  scored by Snap and confirmed (see `troubleshooting.md`). `riskAllow` relaxes
  single rules, never force push.
- The opt-in OS sandbox (`subqHarness.sandbox`): containment, not policy -
  bash, the file tools and the verify tool stay in the writable set.
- Budget and turn breakers: tool calls stop when the cap is reached.

## 3. What the machine allows

The sandbox (bwrap) and OS user are the only real containment. The risk gate
and the write-lock are policy: they stop mistakes, not an adversary.

## What is missing: a general allow / ask / deny policy

Today an agent is either fully writable or read-only. The next slices:

- (a) this design note;
- (b) `permissions: workspace-only` - DONE: writes only under `_workspace/`
  (for orchestrator-style agents that prepare specs);
- (c) a per-tool ask list - DONE: `ask: bash, write`;
- (d) tests for each, and the documentation table above.

Precedence, when (b) and (c) exist: the agent's own `permissions` narrows what
Pi offers (layer 1), never widens it; the operator's `riskAllow` applies to the
risk gate only and never to the write-lock; the sandbox applies to everything.

## Anti-patterns

- A prose instruction ("do not edit files") is not a permission. Use the tools
  list or a permission.
- A permission that only exists in the agent's prompt can be argued away by a
  prompt injection; the harness check cannot.

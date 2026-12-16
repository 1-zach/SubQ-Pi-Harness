# Shipped agents

Generated from `packages/subq-harness/agents/` by
`scripts/gen-agents-doc.mjs` - edit the agent files, not this file.

6 agent definitions ship with the harness. A pin of `subq-router/auto` means the router decides.

| agent | shown as | what it is for | model | thinking | permissions | tools |
|---|---|---|---|---|---|---|
| `coder-escalate` | Coder (frontier escalation) | Escalation coder for subtle bugs, concurrency or security issues, and tasks a previous worker failed. Routed to frontier-tier models. | `subq-router/auto` | high | full | `read, write, edit, bash, grep, find, ls` |
| `coder` | Coder (routed) | Implements a well-specified change. The router picks the cheapest model likely to succeed and fails over on provider errors. | `subq-router/auto` | medium | full | `read, write, edit, bash, grep, find, ls` |
| `reviewer` | Reviewer | Independent read-only reviewer for diffs, security issues and regression risk. Routed to frontier-tier models. | `subq-router/auto` | high | read-only | `read, grep, find, ls, bash` |
| `savant-architect` | Savant Architect | Whole-repository planner that decomposes work into non-overlapping task specs. Prefers SubQ Savant (4M context). | `subq-router/auto` | high | full | `read, grep, find, ls, write` |
| `savant-scout` | Savant Scout | Read-only deep-context scout and log-forensics worker. Prefers SubQ Savant (4M context). | `subq-router/auto` | low | full | `read, bash, grep, find, ls` |
| `test-runner` | Test Runner | Runs the project's verification commands and reports structured pass/fail evidence. Routed to the cheapest capable model. | `subq-router/auto` | low | full | `read, bash, grep, find, ls` |

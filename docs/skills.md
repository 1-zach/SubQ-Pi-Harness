# Skills

Generated from `packages/subq-harness/skills/` by
`scripts/gen-skills-doc.mjs` - edit the skills, not this file.

30 skills ship with the harness. Each is a directory with a SKILL.md the agent loads when it matches.

| skill | what it is for |
|---|---|
| `code-review` | Perform code reviews following Sentry engineering practices. Use when reviewing pull requests, examining code changes, or providing feedback on code quality. Covers security, performance, testing, and design review. |
| `code-review-and-quality` | Five-axis code review (correctness, readability, architecture, security, performance) with severity labels. Use when reviewing a diff, PR or agent-written change before merge. |
| `context-engineering` | Curate what an agent sees (rules files, spec slices, source, errors, history) and manage the context budget. Use when starting a session, when output quality drifts, or when writing a project's AGENTS.md. |
| `create-formal-verification-skill` | Formally verify the riskiest invariant in a repo (model checker, prover or SMT verifier) and leave a project-local skill that rechecks it. Use for "prove this invariant", "model-check this race", or when concurrency, retries, state machines or parsers need more than tests. |
| `diagnosing-bugs` | Diagnosis loop for hard bugs and performance regressions. Use when the user says "diagnose"/"debug this", or reports something broken/throwing/failing/slow. |
| `diagram-design` | Use when a doc or README needs an architecture, flowchart, sequence, state, ER, swimlane, timeline, tree, layer, nested, deployment or Gantt diagram. Produces one self-contained HTML file with inline SVG in an editorial style, checked by bundled local scripts. |
| `dispatching-parallel-agents` | Use when facing 2+ independent tasks that can be worked on without shared state or sequential dependencies |
| `egm-drift-report` | Report where code has drifted from the design docs or READMEs in a directory (missing features, divergent models, unexplained deviations). Use when asked to detect drift or check docs-vs-code consistency. Report only; edits nothing. |
| `egm-review` | Staged design-doc review (Elephant-Goldfish Model) by fresh read-only reviewer subagents. Use when asked to review a design doc or implementation plan before coding. Spawns 2-3 subagents per stage (up to ~10 per full run). |
| `eval-driven-development` | Change the harness, a prompt, an agent definition, a router setting or a model choice by first writing an eval that measures it, then gating the change on that eval with bin/pi-eval.mjs. Use whenever a change claims to make agents better, cheaper or better at long context, when picking a model for a task class, or when asked to benchmark SubQ Savant's 4M context. |
| `executing-plans` | Execute an implementation plan yourself, task by task, with a ledger and one final review. Use when you implement a written plan inline in this session. |
| `find-bugs` | Find bugs, security vulnerabilities, and code quality issues in local branch changes. Use when asked to review changes, find bugs, security review, or audit code on the current branch. |
| `finishing-a-development-branch` | Use when implementation is complete, all tests pass, and you need to decide how to integrate the work |
| `handoff` | Write a handoff document so a fresh agent can continue the work. Use when asked to hand off, or before ending a long session or nearing compaction. |
| `hunk-review` | Drive a live Hunk diff review session (hunk session CLI) to navigate hunks and leave inline review notes. Use when the user has Hunk open, on the desktop, and wants a guided or annotated diff review. |
| `modern-web-guidance` | Look up current web-platform best practices (HTML, CSS, client-side JS, a11y, Core Web Vitals) with the pinned modern-web-guidance CLI before writing web UI code. Not for backend, infra or tooling tasks. |
| `officecli` | Create, inspect, proofread or modify Word, Excel and PowerPoint files (.docx, .xlsx, .pptx) with the officecli CLI. Use when a task needs Office document output or edits. |
| `open-code-review-delegate` | Review workspace changes, a commit or a branch range with the host model, using the `ocr` CLI only to pick files and per-file review rules. Use for a rule-driven code review that needs no extra API key. |
| `pi-subq-reference` | Compact reference for the SubQ harness itself (router, modes, presets, agents, budget, guards, evals, fleet loop). Use when working on or inside pi-subq-harness, or when asked how routing, modes or evals behave. |
| `receiving-code-review` | Use when receiving code review feedback, before implementing suggestions, especially if feedback seems unclear or technically questionable - requires technical rigor and verification, not performative agreement or blind implementation |
| `requesting-code-review` | Dispatch a fresh reviewer subagent on a git range. Use when completing tasks, implementing major features, or before merging to verify work meets requirements. |
| `security-audit` | Security review of one change (diff, branch, PR, uncommitted work) with a threat-model-aware packet and gate, or focused security questions. Defaults to diff mode (one agent). Full-codebase audits are not vendored. |
| `supabase-postgres-best-practices` | Postgres best practices maintained by Supabase, for Postgres running anywhere. Load this skill BEFORE writing or changing anything that lives in a Postgres database: creating or altering tables and columns (including choosing column types), schema design, migrations and declarative schema files, RLS policies and the tests that verify them, indexes, triggers, database functions, queues and scheduled jobs (pg_cron, pgmq), vector/semantic search (pgvector), and restoring dumps (pg_restore) or importing data. Also load it when diagnosing slow queries, high CPU, timeouts, EXPLAIN plans, connection exhaustion, locking, bloat, or rows visible to the wrong user or tenant. This is not just a performance guide — schema, migration, security, and SQL authoring tasks need these rules too, even for a one-column change or a single query. |
| `systematic-debugging` | Use when encountering any bug, test failure, or unexpected behavior, before proposing fixes |
| `test-driven-development` | Use when implementing any feature or bugfix, before writing implementation code |
| `using-git-worktrees` | Use when starting feature work that needs isolation from current workspace or before executing implementation plans - ensures an isolated workspace exists via native tools or git worktree fallback |
| `verification-before-completion` | Use when about to claim work is complete, fixed, or passing, before committing or creating PRs - requires running verification commands and confirming output before making any success claims; evidence before assertions always |
| `webapp-testing` | Toolkit for interacting with and testing local web applications using Playwright. Supports verifying frontend functionality, debugging UI behavior, capturing browser screenshots, and viewing browser logs. |
| `workers-best-practices` | Cloudflare Workers best practices for production applications. Use when writing, reviewing, or configuring Workers. |
| `writing-plans` | Write a bite-sized, test-first implementation plan from a spec. Use when you have a spec or requirements for a multi-step task, before touching code. |

## CC BY-SA 4.0 skills (internal use only, never distribute)

`skills-ccbysa/trailofbits/` holds twelve skills adapted from
[trailofbits/skills](https://github.com/trailofbits/skills) under CC BY-SA 4.0.
They are kept apart from everything else, are excluded from any npm package, and
load only with `--extras trailofbits`. See that folder's README, NOTICE and
LICENSE - this page never quotes them.

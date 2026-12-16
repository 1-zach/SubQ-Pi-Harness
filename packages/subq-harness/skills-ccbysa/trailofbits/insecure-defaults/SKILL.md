---
name: insecure-defaults
description: Audit a file, directory or repo for insecure default configuration - fallback secrets, default credentials, fail-open switches, weak crypto, permissive access, debug leakage - by sweeping each category for candidates and then refuting each one by tracing it to the security decision it reaches. Use when reviewing a change or a repository for security defaults.
---

# Insecure defaults audit

A "default" is a value nobody chose: the secret an env var falls back to, the
admin password that ships, the `catch` that returns true, the md5 standing in for
a password hash. The corpus in `references/` says, for each category, when to
report and when to skip - read it, do not search elsewhere or guess:

- `references/fallback-secrets.md`
- `references/default-credentials.md`
- `references/fail-open-security.md`
- `references/weak-crypto.md`
- `references/permissive-access.md`
- `references/debug-features.md`

## Method

1. **Fix the scope**: a file, a directory or the whole repo.
2. **Sweep, one category at a time.** Each corpus file is a pass of its own. For
   a large scope, dispatch one subagent per category with the `Agent` tool
   (agent type `savant-scout`: it reads and reports, and writes nothing), and
   give each the corpus file's text and the scope. A sweep collects CANDIDATES
   only - a grep hit with the line and what it seems to guard.
3. **Refute every candidate.** The decisive question is never whether a literal
   exists, but whether the app RUNS with it: `env.get(X, Y)` runs, `env[X]`
   crashes; md5 over a cache key is fine, over a password is not. Trace each
   candidate to the security decision it reaches (signing, session, encryption,
   authorization) and drop it if it does not reach one. Keep the trace in the
   answer: `file:line -> the decision`.
4. **Report only what survives**, grouped by category, each with its trace and
   whether it is exploitable by an unauthenticated caller. Say what the sweep
   covered, and that no candidates is not proof of absence.

Nothing here is written to disk: the audit reads, and its answer is the report.

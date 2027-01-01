# Harness integration research

What the SubQ harness should integrate next: Pi ecosystem packages, Agent Skills,
MCP servers, and features competing coding agents ship that we do not.

- **Date:** 2026-12-08. Metadata moves fast; treat versions/dates as a snapshot.
- **Method:** local package metadata was read from the installed packages in
  `~/.pi/agent/npm`; candidate metadata came from the npm registry (`npm view`,
  read-only, no installs) and the public directories/docs listed as sources.
- **Honesty note:** every row says how it was verified. Rows marked
  _metadata unverified_ were found in a directory or article but their
  version/license was not checked against the registry.
- **Repo note:** this checkout has an intentional local patch to
  `packages/subq-harness/src/risk.ts` (relaxed push guard). Keep it when applying
  any upstream change.

Priority scale: **P0** integrate now, **P1** integrate next, **P2** later/watch.
"Plugs in" is where it attaches: Pi extension, skill, MCP server, or a harness feature.

Sources are linked inline. Main hubs: [pi.dev/packages](https://pi.dev/packages),
[piindex.dev](https://piindex.dev/), [agentskills.io](https://agentskills.io),
[anthropics/skills](https://github.com/anthropics/skills).

---

## 1. Pi ecosystem

### Already installed (verified from local package.json)

| Name | What it does | License | Version | Plugs in |
|---|---|---|---|---|
| `@earendil-works/pi-coding-agent` | Host: agent loop, TUI, tools | MIT | 1.8.0 | host |
| `@tintinweb/pi-subagents` | Subagents, workflows, worktree isolation | MIT | 0.26.3 | extension |
| `pi-mcp-adapter` | MCP client/adapter, lazy tool loading | MIT | 7.0.1 | extension |
| `pi-mcp-extension` | Alternative MCP extension (stdio/SSE/streamable) | MIT | 1.16.10 | extension |
| `pi-lsp` | LSP diagnostics and navigation tools | MIT | 0.1.9 | extension |
| `pi-web-access` | Web search, fetch, GitHub clone, PDF/YouTube | MIT | 0.48.0 | extension |
| `pi-agent-browser-native` | agent-browser as native browser tools | MIT | 0.9.23 | extension |
| `pi-anywhere` | Remote mobile web chat over Cloudflare Tunnel | MIT | 0.6.0 | extension |
| `@thinkrail/pi-ask-user-question` | Structured multiple-choice tool | Apache-2.0 | 0.3.0 | extension |
| `@thinkrail/pi-visualize` | Mermaid/option cards | Apache-2.0 | 0.3.0 | extension |
| `@thinkrail/pi-next-steps` | One-click next messages | Apache-2.0 | 0.1.1 | extension |
| `advisor-pi` (luongnv89/pi-extensions) | Second opinion from a stronger model | _unverified_ | git source | extension |

These are all kept: each fills a distinct role. The one gap in this set is an
**OS-level sandbox** (see §4, gap 1) and **per-agent permissions**.

### Candidates (npm metadata checked 2026-12-08 unless noted)

| Name | What it does | License | Maintenance signal | Install | Plugs in | Risk notes | Priority |
|---|---|---|---|---|---|---|---|
| `@pi-kit/permissions` | Allow/ask/deny guardrails, no runtime deps ([npm](https://www.npmjs.com/package/@pi-kit/permissions)) | MIT | v0.5.0, 2026-11-21 | `pi install npm:@pi-kit/permissions` | extension | Policy layer only, not a sandbox; overlaps our risk gate, so one must own the decision | **P0** |
| `@trim21/personal-pi-extensions` | `bwrap` sandbox, workspace guard, opencode edit and more ([npm](https://www.npmjs.com/package/@trim21/personal-pi-extensions)) | MIT | 0.1.20261209140716, 2026-12-09 | `pi install npm:@trim21/personal-pi-extensions` | extension | OS sandbox is high value; a grab-bag pack, so review which sub-extensions are enabled | **P0** |
| `pi-lean-ctx` | Routes supported tools through LeanCTX context selection ([npm](https://www.npmjs.com/package/pi-lean-ctx)) | Apache-2.0 | v3.12.16, 2026-12-09 | `pi install npm:pi-lean-ctx` | extension | Sends command context through a third-party gateway; check where data goes | **P1** |
| `billion-context` | Context compression for long sessions ([npm](https://www.npmjs.com/package/billion-context)) | MIT | v0.1.219, 2026-12-09 | `pi install npm:billion-context` | extension | Overlaps Pi compaction; evaluate compression quality on our own transcripts first | P2 |
| `pi-quiver` | `doc_to_md` (PDF/DOCX/PPTX), provider-stall watchdog, session naming ([npm](https://www.npmjs.com/package/pi-quiver)) | MIT | v6.19.0, 2026-12-03 | `pi install npm:pi-quiver` | extension | Watchdog duplicates Pi retries; doc conversion runs local binaries | P2 |
| `pi-package-manager` | `/packages` web dashboard to browse/install extensions ([npm](https://www.npmjs.com/package/pi-package-manager)) | MIT | v0.2.1, 2026-06-18 | `pi install npm:pi-package-manager` | extension | Six months old; opens a local web UI | P2 |

Other entries worth watching, seen in the [Pi Index](https://piindex.dev/) but
with **metadata unverified**: background jobs/monitor extensions (wake on exit
instead of polling), history recall for compacted conversations, on-demand
skill discovery/loading, persistent memory packs, interactive git worktree
managers, Codex-style `/plan` mode, and goal-loop extensions.

---

## 2. Agent Skills

The open standard ([agentskills.io](https://agentskills.io)) is a folder with a
`SKILL.md`: required `name`/`description`, optional `license`, `compatibility`,
`metadata`, `allowed-tools`, plus scripts and assets. It spread because it is
only files - no runtime, no protocol ([explainer](https://tomrochette.com/agents/skills/agent-skills-open-standard/)).
Pi already loads skills natively, so this is pure leverage.

The official pack is [anthropics/skills](https://github.com/anthropics/skills)
(folder list verified 2026-12-08).

| Skill | What it does | Useful for | Priority |
|---|---|---|---|
| `skill-creator` | Create, edit, benchmark and tune skills | Repo work; lets us build our own | **P0** |
| `webapp-testing` | Drive a web app and verify UI changes | Coding + our Playwright/DevTools setup | **P0** |
| `pdf`, `docx`, `xlsx`, `pptx` | Read/write office documents | Repo work, reports | **P1** |
| `frontend-design` | UI/UX implementation guidance | Coding | **P1** |
| `mcp-builder` | Build MCP servers | Tooling work | P2 |
| `web-artifacts-builder` | Build standalone web artifacts | Demos | P2 |
| `canvas-design`, `algorithmic-art`, `theme-factory`, `brand-guidelines`, `slack-gif-creator` | Visual/media generation | 3D/media-adjacent creative output | P2 |
| `claude-api` | Claude API reference | Only when building on the Claude API | P2 |
| `internal-comms`, `doc-coauthoring` | Writing/communication | Docs | P2 |
| `academy-guide`, `discernment-nudge` | Product help / generic nudge | Noise for a coding harness | **Avoid** |

Discovery and vetting, rather than packs:

| Name | What it is | Note | Priority |
|---|---|---|---|
| [agentskills.io](https://agentskills.io) | The spec home | Read the spec, not a marketplace | - |
| [agentskills.so](https://agentskills.so/) | Skill directory, ranked by installs | `find-skills` (@vercel-labs/skills) is the top entry | P2 |
| [GuildSkills](https://guildskills.com/learn/catalogs-compared/) | Cross-agent registry, 195,000+ skills | Huge and unfiltered | P2 |
| [appsgit skills](https://appsgit.com/skills) | 999 curated dev skills | Curated, still unvetted | P2 |
| [thirtysix/awesome-agent-skills](https://github.com/thirtysix/awesome-agent-skills) | 6,343 skills with a vetting coverage matrix | Best place to check a skill before running it | **P1** |

Rule of thumb: a skill can ship scripts, so treat an unknown pack as code you are
about to run. Prefer the official pack, or read the skill first.

---

## 3. MCP servers

Configured today in `config/mcp.json`: `github` (remote, disabled), `playwright`,
`chrome-devtools`, `notion`, `slack` (remote, disabled).

| Name | What it does | License | Maintenance signal | Install | Risk notes | Priority |
|---|---|---|---|---|---|---|
| Context7 | Up-to-date library docs (few tools, ~985 tokens) | MIT | `@upstash/context7-mcp` v4.9.8, 2026-12-08 | add to `mcp.json`: `npx -y @upstash/context7-mcp` | Docs text is third-party content (injection surface); low token cost | **P0** |
| Sentry | Search errors, analyse performance, triage issues ([mcp.sentry.dev](https://mcp.sentry.dev/)) | FSL-1.1-ALv2 (`@sentry/mcp-server` v4.7.0, 2026-12-07) | remote: `https://mcp.sentry.dev/mcp` | OAuth to production error data; FSL is source-available, not OSI | **P1** |
| Figma | Design layout/style data ([official hosted](https://mymcptools.com/servers/figma): `https://mcp.figma.com/mcp`; or `figma-developer-mcp` 0.13.2 MIT) | MIT (Framelink) | `figma-developer-mcp` 0.13.2, updated 2026-06-18 | remote OAuth, or `npx -y figma-developer-mcp --figma-api-key=...` | Figma token in env; design text is untrusted input | **P1** |
| Playwright | Real browser automation (installed) | Apache-2.0 | `@playwright/mcp` 0.0.86, 2026-11-18 | already configured | Browser content is a large injection surface; keep `--caps=testing` | P0 (in use) |
| Chrome DevTools | Console/network/performance in a live Chrome (installed) | Apache-2.0 | `chrome-devtools-mcp` 1.15.0, 2026-12-02 | already configured | Can inspect anything the browser can reach | P0 (in use) |
| GitHub | Issues, PRs, code search (configured, disabled) | remote service | - | `https://api.githubcopilot.com/mcp/` | Needs `GITHUB_MCP_TOKEN`; use read-only toolsets when possible | P1 |
| Notion / Slack | Workspace read/write (configured) | remote service | - | already configured | Broad private-data access; OAuth scope matters | P1 |
| ZeroGrep | Repo RAM for coding agents: packs the repo, sibling deps and git history into one byte-stable SubQ Savant 1.4 prefix, appends edits as a diff tail (stays cached), routes with Snap 1.3, and verifies every `file:line` against disk ([repo](https://github.com/yigitkucuk/zerogrep)). 16 tools: surgical brief, blast radius, locate, sweep, PR review, security audit | MIT | v0.2.0 (`b3eff88`), 2026-12-18; its own benchmarks, not reproduced here | configured, disabled: `uvx --from git+https://github.com/yigitkucuk/zerogrep@<commit> zerogrep serve-mcp --root .`; enable per project with `/mcp-adapter enable zerogrep` | Spends SubQ credit outside the budget ledger and the Savant token lease; a cold fill is ~$0.10 per 1M tokens and a Savant read can take minutes. Reads the repo's `.env` (so `SUBQ_BASE_URL` is pinned); sends secret-scrubbed repo text to SubQ; writes `.zerogrep/` in the repo root. Its own limits: narrow lookups are cheaper with `rg`/`Read` | P1 (configured) |
| Serena | Semantic code retrieval/editing across languages ([source](https://hub.qodo.ai/post/best-mcp-servers-codebase-intelligence-code-review/)) | _unverified_ | _metadata unverified_ | uvx-based, see its repo | Large tool surface; overlaps `pi-lsp` | P1 |
| Supabase / DBHub / MCP Toolbox for Databases | Query and inspect databases | _unverified_ per package | _metadata unverified_ | see vendor docs | Credentials to real data; prefer read-only roles | P2 |
| Blender | Natural-language control of Blender's Python API ([official](https://www.blender.org/lab/mcp-server/); community [mcp-for-blender](https://github.com/ahujasid/mcp-for-blender)) | varies | official Blender Lab project | needs the Blender add-on | Executes LLM-written Python in Blender with no data guards (its own warning); 3D/media only | P2 |
| `@21st-dev/magic` | UI component generation | ISC | v0.2.3, 2026-09-09 | `npx -y @21st-dev/magic` | Generated code still needs review | P2 |
| Filesystem / Git / Fetch / Sequential-thinking reference servers | Generic file/network/reasoning tools | _varies_ | `server-filesystem` 2.4.2, `server-memory` 2.2.3, `server-sequential-thinking` 2.2.1 | `npx -y @modelcontextprotocol/server-*` | Duplicate Pi's own tools; pure token cost | **Avoid** |

Note: `@modelcontextprotocol/server-github` (2025.4.8, MIT) is the old reference
server; prefer the remote GitHub MCP. `mcp-server-fetch` on npm resolves to a
`0.0.1-security` placeholder - do not install it.

---

## 4. What competing agents ship that we do not

| Feature | Who ships it | Why it matters here | Priority |
|---|---|---|---|
| OS-level sandbox modes (`read-only`, `workspace-write`, `danger-full-access`) plus approval policy | Codex ([sandboxing](https://learn.chatgpt.com/docs/sandboxing), [approvals](https://learn.chatgpt.com/docs/agent-approvals-security.md)) | Our risk gate and write-lock are policy, not containment. A sandbox is the missing hard boundary | **P0** |
| Lifecycle hooks (PreToolUse, PostToolUse, Stop, PostCompact) | Claude Code ([features](https://code.claude.com/docs/en/features-overview)) | Deterministic formatting/checks on tool events; Pi events exist but there is no user hook config | **P1** |
| Nested `AGENTS.md` applies when editing a subdirectory file | Cursor ([release notes](https://cursor.com/docs/release-notes)) | Big monorepos have per-package rules the agent never sees | **P1** |
| `/init` scaffolds `AGENTS.md` from the repo | Codex ([developer commands](https://learn.chatgpt.com/docs/developer-commands)) | Cheap onboarding win | **P1** |
| Per-agent permissions in agent definitions | OpenCode ([agents](https://opencode.ai/docs/agents/)) | We have one global guard; a reviewer should not have write access | **P1** |
| Skills served from MCP servers (beta, `server:skill`) | Claude Code ([changelog](https://code.claude.com/docs/en/changelog)) | One place to publish skills across servers | P2 |
| Plugins bundling skills + subagents + MCP + hooks + rules | Cursor ([changelog](https://cursor.com/changelog/page/13)), Claude Code marketplaces | Pi packages already bundle resources; a marketplace is the gap | P2 |
| Cloud/background agents with computer use and event automations | Cursor ([Cloud Agents](https://cursor.com/cloud), [agent computer use](https://cursor.com/blog/agent-computer-use)) | Pots covers part of this; triggers (cron, PR, Slack, Linear) do not exist here | P2 |
| Read-only `/plan` mode | Codex, Pi `plan-mode` packages | Our `plan_readonly` preset is close; a first-class plan command would help | P2 |
| Durable sessions / server SDK / mobile clients | OpenCode ([docs](https://opencode.ai/docs/)), Pi Durable packages | pi-anywhere covers mobile chat | P2 |

---

## Top 10 to integrate next

1. **`@trim21/personal-pi-extensions` bwrap sandbox** (P0) - OS containment, the one hard boundary we lack.
2. **`@pi-kit/permissions`** (P0) - explicit allow/ask/deny policy, one owner for the decision.
3. **Context7 MCP** (P0) - current library docs, tiny token footprint.
4. **`webapp-testing` + `skill-creator` skills** (P0) - verify UI work, and grow our own skills.
5. **Nested `AGENTS.md` awareness** (P1) - follow Cursor's per-directory rules when editing.
6. **Per-agent permissions** (P1) - read-only reviewer, writer coder (OpenCode's model).
7. **`pi-lean-ctx`** (P1) - measurable token savings on noisy tool output.
8. **Serena or deeper `pi-lsp` use** (P1) - semantic code intelligence beyond grep.
9. **Sentry MCP** (P1) - close the loop from a failing agent run to the real error trace.
10. **Figma MCP** (P1) - design-to-code for UI work; P2 if no design workflow exists.

## Worth watching

- Lifecycle hooks for Pi (Claude Code's model) and skills served over MCP.
- `billion-context` compression quality versus Pi's own compaction.
- Background-job/monitor extensions (wake on exit instead of polling).
- History-recall extensions for compacted conversations.
- Blender's official MCP server for 3D work, once it has data guards.
- Cursor's automations (event-triggered agents) - the nearest big feature gap.

## Avoid

- Sequential-thinking, filesystem, git and fetch MCP servers: they duplicate tools Pi already has and cost context.
- `mcp-server-fetch` from npm (a `0.0.1-security` placeholder).
- Unvetted skill packs and one-off extension collections: a skill or extension can ship and run arbitrary scripts. Read it, or use the official pack.
- Redistributing Sentry's FSL-licensed server; use the hosted endpoint instead.
- Blender MCP on any machine with real project data until it has guards - it runs LLM-written Python unguarded.

## Could not verify

- Exact maintenance dates and licenses for git-installed packages (`advisor-pi`) and for directory-only entries (serena, database MCPs, background-job/worktree/plan extensions).
- Per-skill licenses inside `anthropics/skills` (the repo-level license was not checked; each `SKILL.md` may carry its own).
- Registry metadata for packages whose piindex display name is not their npm name.
- Cloud/paid tiers for hosted MCP endpoints (Sentry, Figma, Notion, Slack) beyond what their docs state.

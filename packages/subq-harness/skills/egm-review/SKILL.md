---
name: egm-review
description: Staged design-doc review (Elephant-Goldfish Model) by fresh read-only reviewer subagents. Use when asked to review a design doc or implementation plan before coding. Spawns 2-3 subagents per stage (up to ~10 per full run).
license: Apache-2.0
disable-model-invocation: true
---

<!-- Ported from google/elephant-goldfish-model skills/egm-review (Apache-2.0). Modified for Pi by pi-subq-harness: Pi `Agent` dispatch only, no synthesizer, review-loop or resolve skills, bundled paths. -->

# Goldfish Review: Design Document Review

Reviews a design document through specialized reviewer personas, each run as a
fresh subagent (a "Goldfish") with no conversation history. You are the
"Elephant": you hold the context, dispatch reviewers and write the reports.

**Cost:** every stage spawns subagents. Stage 5 spawns 2, Stage 6 spawns 1,
Stages 7 and 9 spawn 3 each, Stage 8 spawns 1: about 10 subagent runs for a full
review, each reading the whole document plus context. On the fleet, prefer a
single stage (`Step: 6` or `Step: 9`) unless the full review was asked for.

## Pi dispatch rules

1. **Bundled files**: persona prompts sit in `personas/` and document standards
   in `standards/`, next to this `SKILL.md`. Resolve them to absolute paths from
   this skill's directory and pass those paths to each reviewer. Never
   substitute workspace files with similar names.
2. **Spawning a Goldfish**: use the `Agent` tool (from `@tintinweb/pi-subagents`)
   with `subagent_type: "reviewer"` (read-only). The prompt must tell the
   subagent to read its persona file first and follow it, and give it:
   `Mode: REVIEW`, the absolute `TargetFile` path, the line range to audit, the
   absolute standard path (if any) and the `GoldfishContext` file paths. Pass no
   summary of this conversation: isolation is the point. Spawn the reviewers of
   one stage in parallel and wait for all reports. Retry a failed reviewer once;
   otherwise record it under `Failed Reviewers` (`<name>: not run`).
3. **No subagent tool**: if `Agent` is unavailable, stop and tell the user that
   a review in the same context is not a Goldfish review.
4. **Artifact-first**: never paste reports in chat. Write each report to the
   working directory and share its path.
5. **Style**: direct plain English with adversarial scrutiny. Lead with what is
   wrong, missing or risky. Never praise the user's inputs ("great", "perfect",
   "correct", "excellent") and never apologize; state corrected logic directly.
6. **Gates**: each gate asks one question with numbered options, the default
   first, and waits for the answer. Ask open-ended inputs (paths, lists) in
   plain chat. In headless or unattended runs (fleet boxes), take the default
   option at every gate and never wait.

## Inputs

* **`TargetFile`**: path to the design document.
* **`GoldfishContext`** (optional): reading list for the system baseline. An
  empty list or "no additional context" counts as provided.
* **`Step`** (optional): `interactive`, `uninterrupted`, `feature_spec`,
  `implementation`, or a single stage `5`..`9`.

## Workflow

### Step 1: Intake

1. If `TargetFile` is missing, ask for it in plain chat and end your turn.
2. If `GoldfishContext` is missing, say that extra baseline files are optional
   (linked workspace files are added automatically), ask whether to add any, and
   end your turn. Headless: treat it as empty.
3. **Linked files** (run once, after Step 2, before the first stage that takes
   `GoldfishContext`): read `TargetFile`, skip `#...` anchors, drop `#fragment`
   suffixes, and resolve relative links against `TargetFile`'s folder. Add
   existing files whose real path stays inside the working directory. List
   links outside the working directory and URLs in chat and ask which to
   include; headless, leave them all out and say so. Do not fetch URLs
   yourself; ask the user for a local copy of any URL they want included.

### Step 2: Preset

If `Step` was given, map it to the preset or stage and skip this gate.
Otherwise ask "Select the review execution mode for this document:"

0. Interactive, all stages: Step 3, then Stages 5 -> 6 -> 7 -> 8 -> 9 with a
   gate after each.
1. Consolidated report, all stages: Step 3, then the Uninterrupted Full Flow.
2. Feature spec only: skip Step 3 (`FeatureRange = 1..End`,
   `DetailedRange = N/A`), run Stages 5 -> 8 with gates, stop before Stage 9.
3. Implementation plan only: Step 3, then Stage 9 alone.

### Step 3: Semantic split

Skip for preset 2. Otherwise scan `TargetFile` for `## Detailed Implementation
Plan` (or `## Implementation Plan`, `## Work Breakdown`, `## Implementation
Steps`):

* **Found at line `L`**: `FeatureRange = 1..(L-1)`, `DetailedRange = L..End`;
  post the boundary in chat and continue.
* **Several candidates**: gate with the most likely line as option 0 and custom
  ranges as option 1.
* **None**: say so, set `FeatureRange = 1..End`, `DetailedRange = N/A`, and offer
  Stages 5-8 only.

## Stages

Write each stage report with your file-writing tool and give its path in chat.

| Stage | Scope | Reviewers (persona file, standard) | Report |
| :--- | :--- | :--- | :--- |
| **5: Initial Zoom Out** | full file + `GoldfishContext` | `personas/zoom_out.md` (`standards/zoom-out-standard.md`) and `personas/inventive_catalyst.md` (no standard), in parallel | `zoom_out_report.md`; keep "No false compromise detected" when the catalyst finds none. |
| **6: Comprehension Test** | `FeatureRange` and `DetailedRange`, **no** `GoldfishContext` | `personas/comprehension.md`, **no standard** (it tests self-containment) | `comprehension_report.md`: the two paraphrase headings verbatim first, then findings. Keep the paraphrase even with no findings. |
| **7: Critic Review** | `FeatureRange` + `GoldfishContext` | `personas/design_critic.md` and `personas/structural.md` (both `standards/feature-spec-standard.md`), `personas/style.md` (no standard) | `critic_report.md` |
| **8: Intermediate Zoom Out** | full file + `GoldfishContext` + path of `zoom_out_report.md` | `personas/zoom_out.md` (`standards/zoom-out-standard.md`); ask it to audit what Stages 6-7 changed | `intermediate_zoom_out_report.md` |
| **9: Implementation Readiness** | `DetailedRange` + `GoldfishContext` | `personas/implementation_readiness.md` and `personas/codebase_details.md` (both `standards/implementation-readiness-standard.md`), `personas/style.md` (no standard) | `implementation_readiness_report.md` |

For stages with several reviewers, merge their findings into one report:
deduplicate, keep each finding's severity (🔴 Blocker, 🟡 Major, 🟢 Nit) and
scope, and name the reviewer that raised it.

### Uninterrupted Full Flow

1. Run Stages 5 -> 9 without gates, writing every stage report.
2. Consolidate all findings into prioritized tasks (🔴 Blocker, 🟡 Major,
   🟢 Nit) with a traceability matrix from raw findings to action items. Every
   Blocker and Major needs a checkable citation (target path plus a heading or a
   short quote) or the word `unverified`. If a finding cites only line numbers,
   find the heading or quote before treating it as verified.
3. Write `consolidated_review_report.md` and give its path.

### Gates (interactive presets)

After each stage, give the report path and ask "Stage N completed. How would
you like to proceed?" with:

0. Proceed to the next stage (after Stage 8 in feature-spec mode, or after
   Stage 9: conclude the review).
1. I will update the doc first (pause; tell me when edits are done to re-run).
2. Pause review (save progress and exit).

* **Resolving findings**: if the user asks you to fix findings, classify each as
  `PROPOSE FIX`, `CONTEST`, `ESCALATE` or `DECLINE` in
  `goldfish_review_report.md`, apply only the edits the user approves to
  `TargetFile`, re-read it for shifted line ranges, then continue.
* **Re-runs**: after manual edits, re-read `TargetFile`, apply Step 1.3 to new
  links, and re-run the current stage. At most one re-audit per stage; on a
  second request, record the remaining findings as accepted trade-offs and
  advance.
* **Pause**: stop immediately, keep all report files.

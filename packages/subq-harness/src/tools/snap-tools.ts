// ---------------------------------------------------------------------------
// Snap control-plane tools: snap_route_task, snap_curate_files, snap_verify_gate.
// Every call's cost goes to the process ledger through deps.addSnapCost.
// ---------------------------------------------------------------------------

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { realPath } from "../runtime/real-path.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { callSubQSnap, type SnapCallOptions, type SnapQuestion } from "../snap.ts";

/**
 * A model-supplied probability, kept inside [0, 1]. A missing, NaN or infinite
 * value falls back to the default instead of silently filtering everything
 * (NaN compares false against every relevance).
 */
export function probability(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback;
}

export interface RankedModel {
  model: string;
  pSuccess: number;
  attemptUsd: number;
  aboveFloor: boolean;
}

export interface SnapToolDeps {
  addSnapCost(usd: number): void;
  snapOptions(): SnapCallOptions;
  /** Ranked physical models for a task under the current harness mode (router engine). */
  rankModels?(ctx: ExtensionContext, task: string, signal?: AbortSignal): Promise<RankedModel[] | null>;
}

export function registerSnapTools(pi: ExtensionAPI, deps: SnapToolDeps): void {
  const ledger = { addSnapCost: (usd: number) => deps.addSnapCost(usd) };
  const snapOptions = () => deps.snapOptions();
  // -------------------------------------------------------------------------
  // Tool 1: snap_route_task
  // -------------------------------------------------------------------------
  pi.registerTool({
    name: "snap_route_task",
    label: "SubQ Snap Task Router",
    description:
      "Routes a coding subtask: picks a subagent tier with SubQ Snap 1.3 and returns rankedModels, the allowed physical models ranked by expected cost per success, to pass as the Agent model (and to fail over in order).",
    parameters: Type.Object({
      taskSpec: Type.String({
        description: "Subtask description, acceptance criteria, and known context.",
      }),
      candidateFilesSummary: Type.Optional(
        Type.String({
          description: "Optional list of touched files, line counts, or module dependencies.",
        }),
      ),
      confidenceThreshold: Type.Optional(
        Type.Number({
          description:
            "Minimum confidence required to keep a cheaper tier before auto-promoting (default 0.80).",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const threshold = probability(params.confidenceThreshold, 0.8);
      const { data, costUsd, estimatedTokens } = await callSubQSnap(
        {
          taskSpec: params.taskSpec,
          candidateFiles: params.candidateFilesSummary ?? "Not provided",
        },
        {
          recommended_agent: {
            type: "choice",
            instructions:
              "Select the single best subagent tier to execute this software engineering task.",
            criteria: {
              "coder-fast":
                "Well-scoped, mechanical implementation, boilerplate, unit tests, or isolated 1-3 file edits with clear specs",
              "coder-frontier":
                "Moderate multi-file feature logic, API integration, or standard bug fix requiring solid tool steerability",
              "coder-heavy":
                "Ambiguous concurrency/state bug, security-sensitive logic, subtle architectural edge case, or prior worker failure",
              "savant-scout":
                "Requires cross-repository exploration, massive log forensics, or reading >150K tokens before writing code",
            },
          },
          needs_deep_context: {
            type: "noul",
            instructions:
              "Does solving this task safely require global visibility across more than 150K tokens of repo or logs?",
            criteria: {
              true: "Cross-cutting monorepo refactor, unknown root cause in huge logs, or wide dependency impact",
              false: "Bounded module scope with clear local interfaces",
            },
          },
        },
        [],
        signal,
        snapOptions(),
      );

      ledger.addSnapCost(costUsd);

      const routeAns = data.answers.recommended_agent;
      const deepContextProb = Number(data.answers.needs_deep_context?.noul ?? 0);
      let finalAgent: string = routeAns?.choice ?? "coder-frontier";
      let promotedReason: string | null = null;

      if (deepContextProb >= 0.7 && finalAgent !== "savant-scout") {
        promotedReason = `Promoted to savant-scout first because needs_deep_context=${deepContextProb.toFixed(2)}`;
        finalAgent = "savant-scout";
      } else if (finalAgent === "coder-fast" && Number(routeAns?.confidence ?? 0) < threshold) {
        promotedReason = `Auto-promoted coder-fast -> coder-frontier (confidence ${Number(routeAns?.confidence ?? 0).toFixed(2)} < ${threshold})`;
        finalAgent = "coder-frontier";
      } else if (finalAgent === "coder-frontier" && Number(routeAns?.confidence ?? 0) < 0.65) {
        promotedReason = `Auto-promoted coder-frontier -> coder-heavy (low confidence ${Number(routeAns?.confidence ?? 0).toFixed(2)})`;
        finalAgent = "coder-heavy";
      }

      const payload = {
        selectedAgent: finalAgent,
        rawChoice: routeAns?.choice,
        confidence: routeAns?.confidence,
        probabilities: routeAns?.probabilities,
        needsDeepContextProbability: deepContextProb,
        promotedReason,
        snapMeta: { estimatedTokens, costUsd: Number(costUsd.toFixed(6)) },
        // Ranked physical models (cheapest per expected success first) under the
        // current harness mode: pass rankedModels[i].model as the Agent/workflow
        // `model` to fail over in order.
        rankedModels: deps.rankModels ? await deps.rankModels(ctx, params.taskSpec, signal).catch(() => null) : null,
      };

      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        details: payload,
      };
    },
  });

  // -------------------------------------------------------------------------
  // Tool 2: snap_curate_files
  // -------------------------------------------------------------------------
  pi.registerTool({
    name: "snap_curate_files",
    label: "SubQ Snap Context Curate",
    description:
      "Scores up to 128 candidate files in a single SubQ Snap 1.3 call ($0.04/M input, $0 output) to prune irrelevant files before spawning a coding worker.",
    parameters: Type.Object({
      taskSpec: Type.String({ description: "The exact task or bug specification." }),
      candidates: Type.Array(
        Type.Object({
          path: Type.String({ description: "Relative file path" }),
          preview: Type.String({
            description: "Exports, headers, symbols, or short summary of the file",
          }),
        }),
        { description: "Up to 128 candidate files to score in parallel." },
      ),
      minProbability: Type.Optional(
        Type.Number({
          description: "Minimum noul relevance probability to include file (default 0.50).",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal) {
      const minProb = probability(params.minProbability, 0.5);
      // The Snap call scores at most 128; anything past that is dropped, and the
      // dropped count must still tell the truth about it.
      const batch = params.candidates.slice(0, 128);
      if (batch.length === 0) {
        // Nothing to score: do not spend a Snap call on an empty question set.
        const empty = { selectedPaths: [], keptCount: 0, droppedCount: 0, scores: [], snapMeta: { estimatedTokens: 0, costUsd: 0 } };
        return { content: [{ type: "text" as const, text: JSON.stringify(empty, null, 2) }], details: empty };
      }

      const questions: Record<string, SnapQuestion> = {};
      batch.forEach((file, idx) => {
        questions[`file_${idx}`] = {
          type: "noul",
          instructions: `Is file '${file.path}' directly needed (either to edit or to read its types/contracts) to complete the task in state.taskSpec?`,
          criteria: {
            true: "Contains target implementation, direct callers, shared types, or tests needed for this task",
            false: "Unrelated module, transitive noise, or unnecessary context",
          },
        };
      });

      const { data, costUsd, estimatedTokens } = await callSubQSnap(
        { taskSpec: params.taskSpec, candidateIndex: batch },
        questions,
        [],
        signal,
        snapOptions(),
      );

      ledger.addSnapCost(costUsd);

      const scored = batch
        .map((file, idx) => ({
          path: file.path,
          relevance: Number(data.answers[`file_${idx}`]?.noul ?? 0),
        }))
        .sort((a, b) => b.relevance - a.relevance);

      const selectedFiles = scored.filter((f) => f.relevance >= minProb);
      const payload = {
        selectedPaths: selectedFiles.map((f) => f.path),
        keptCount: selectedFiles.length,
        droppedCount: params.candidates.length - selectedFiles.length,
        scores: scored,
        snapMeta: { estimatedTokens, costUsd: Number(costUsd.toFixed(6)) },
      };

      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        details: payload,
      };
    },
  });

  // -------------------------------------------------------------------------
  // Tool 3: snap_verify_gate
  // -------------------------------------------------------------------------
  pi.registerTool({
    name: "snap_verify_gate",
    label: "SubQ Snap Verification Gate",
    description:
      "Evaluates test/CI logs, git diff, and up to 4 UI screenshots via SubQ Snap 1.3 to decide pass, local retry, heavy escalation, or abort without burning generative LLM tokens.",
    parameters: Type.Object({
      taskSpec: Type.String({ description: "Acceptance criteria for the task." }),
      gitDiffSummary: Type.String({
        description: "Git diff or list of changes produced by the worker.",
      }),
      testOrCiLogs: Type.String({
        description: "Raw stdout/stderr from tests, typecheck, or build.",
      }),
      attemptNumber: Type.Number({ description: "Current worker retry count (1-based)." }),
      screenshotPaths: Type.Optional(
        Type.Array(Type.String(), {
          description: "Optional up to 4 PNG/JPEG/WebP screenshot paths for UI checks.",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const resolvedImages = (params.screenshotPaths ?? [])
        .slice(0, 4)
        .map((p) => path.resolve(ctx.cwd, p));
      for (const image of resolvedImages) {
        let stat: fs.Stats | undefined;
        try {
          stat = fs.statSync(image);
        } catch {
          stat = undefined;
        }
        if (!stat) throw new Error(`Screenshot not found: ${image}`);
        // A directory named shot.png exists but cannot be read as an image.
        if (!stat.isFile()) throw new Error(`Screenshot is not a regular file: ${image}`);
        // Follow symlinks, then require the real file to be inside the working
        // tree or the temp dir: a link named shot.png must not exfiltrate
        // ~/.ssh/id_rsa to the Snap endpoint.
        const real = realPath(image);
        const roots = [realPath(ctx.cwd), realPath(os.tmpdir())];
        if (!roots.some((root) => real === root || real.startsWith(root + path.sep))) {
          throw new Error(`Screenshot is outside the working tree and the temp dir: ${image}`);
        }
      }

      const attemptNumber = Number.isFinite(params.attemptNumber) ? Math.max(1, Math.trunc(params.attemptNumber)) : 1;
      const { data, costUsd, estimatedTokens } = await callSubQSnap(
        {
          acceptanceCriteria: params.taskSpec,
          attemptNumber,
          gitDiff: params.gitDiffSummary,
          testLogs: params.testOrCiLogs,
        },
        {
          requirements_met: {
            type: "noul",
            instructions:
              "Do the diff, test outputs, and optional screenshots satisfy all acceptance criteria with zero regressions?",
            criteria: {
              true: "All relevant tests/builds pass and acceptance criteria are visibly fulfilled",
              false:
                "Tests fail, build breaks, acceptance criteria are incomplete, or UI shows regression",
            },
          },
          gate_action: {
            type: "choice",
            instructions: "Choose the next control-flow action for the harness.",
            criteria: {
              pass_complete: "Task succeeded cleanly and is ready for merge/handoff",
              retry_same_worker:
                "Minor localized error (lint, missing import, small assertion) fixable in 1 turn by same worker",
              escalate_coder_heavy:
                "Repeated failure (attempt >= 2) or complex logic/type failure needing Opus 5.5 / Kimi K3.1 Pro",
              escalate_savant_scout:
                "Failure stems from missing cross-repo context or huge trace requiring Savant forensics",
              abort_blocked:
                "Task is unexecutable due to missing credentials, external outage, or contradictory spec",
            },
          },
        },
        resolvedImages,
        signal,
        snapOptions(),
      );

      ledger.addSnapCost(costUsd);

      const payload = {
        requirementsMetProbability: data.answers.requirements_met?.noul,
        gateAction: data.answers.gate_action?.choice,
        confidence: data.answers.gate_action?.confidence,
        probabilities: data.answers.gate_action?.probabilities,
        snapMeta: { estimatedTokens, costUsd: Number(costUsd.toFixed(6)) },
      };

      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        details: payload,
      };
    },
  });
}

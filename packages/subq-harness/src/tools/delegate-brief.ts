// ---------------------------------------------------------------------------
// delegate_distilled_brief: hand a self-contained brief (goal + curated
// context) to the best allowed model for a one-shot answer, without switching
// the conversation's model. Typical use: a hard sub-problem inside a huge
// Savant session, answered by a frontier model on a 10K-60K token slice.
//
// The router ranks physical models (mode-aware, optional minimum tier); this
// tool tries them in order with its own failover loop (no tools, one call
// each). Spend goes straight to the process ledger and is also returned as
// the tool result's usage so Pi's own totals include it.
// ---------------------------------------------------------------------------

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { classifyFailure } from "../router/failover.ts";
import { textTokens } from "../router/messages.ts";

export const DELEGATE_TOOL = "delegate_distilled_brief";

const SYSTEM = [
  "You are a specialist consulted with a self-contained brief.",
  "Answer only from the provided context; say exactly what is missing if it is not enough.",
  "Be concrete: cite file paths and lines from the context, give the fix or design, and list the checks that would confirm it.",
].join(" ");

export interface DelegateDeps {
  rank(ctx: ExtensionContext, goal: string, contextTokens: number, minTier: "cheap" | "mid" | "frontier" | undefined, signal?: AbortSignal): Promise<Array<{ provider: string; modelId: string; key: string }>>;
  /** Record spend (already price-adjusted) in the process ledger and Pi's totals. */
  addSpend(usage: any, provider: string, modelId: string): any;
}

/**
 * Prompt tokens for the brief: the goal, the context and the system prompt.
 * The estimate is the router's own (textTokens, rounded UP per part) plus the
 * system text - an undercount would rank a model that cannot hold the brief.
 */
export function briefContextTokens(goal: string, context: string, system = SYSTEM): number {
  return textTokens(goal) + textTokens(context) + textTokens(system) + 64;
}

export function registerDelegateBrief(pi: ExtensionAPI, deps: DelegateDeps): void {
  pi.registerTool({
    name: DELEGATE_TOOL,
    label: "Delegate a distilled brief",
    description:
      "Ask the best available specialist model a hard, self-contained question without switching this conversation's model. Put everything it needs in `context` (exact file slices, symbols, failing output; ideally 10K-60K tokens). Use `minTier: \"frontier\"` for subtle bugs or architecture.",
    parameters: Type.Object({
      goal: Type.String({ description: "The question or task, stated precisely." }),
      context: Type.String({ description: "Self-contained context: code slices with paths, types, logs, constraints." }),
      minTier: Type.Optional(Type.Union([Type.Literal("cheap"), Type.Literal("mid"), Type.Literal("frontier")], { description: "Minimum capability tier (default: router decides)." })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const contextTokens = briefContextTokens(params.goal, params.context);
      const chain = await deps.rank(ctx, params.goal, contextTokens, params.minTier, signal);
      const attempts: Array<{ model: string; outcome: string }> = [];
      for (const entry of chain.slice(0, 4)) {
        const model = ctx.modelRegistry.find(entry.provider, entry.modelId);
        if (!model) continue;
        let message: any;
        try {
          message = await ctx.modelRegistry.complete(
            model,
            { systemPrompt: SYSTEM, messages: [{ role: "user", content: `Goal:\n${params.goal}\n\nContext:\n${params.context}`, timestamp: Date.now() }] },
            { signal } as any,
          );
        } catch (error) {
          message = { stopReason: "error", errorMessage: (error as Error).message };
        }
        const name = `${entry.provider}/${entry.modelId}`;
        if (message?.stopReason === "error" || message?.stopReason === "aborted") {
          const kind = classifyFailure(message.errorMessage);
          attempts.push({ model: name, outcome: `${kind}: ${String(message.errorMessage ?? "").slice(0, 160)}` });
          if (signal?.aborted || message?.stopReason === "aborted") break;
          continue;
        }
        const text = (message.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n").trim();
        const usage = deps.addSpend(message.usage, entry.provider, entry.modelId);
        attempts.push({ model: name, outcome: "answered" });
        return {
          content: [{ type: "text" as const, text: text || "(empty answer)" }],
          details: { model: name, attempts, estimatedInputTokens: contextTokens, cacheRead: message.usage?.cacheRead ?? 0, costUsd: usage?.cost?.total ?? 0 },
          ...(usage ? { usage } : {}),
        };
      }
      return {
        content: [{ type: "text" as const, text: `No model could answer the brief. Attempts: ${attempts.map((a) => `${a.model} (${a.outcome})`).join("; ") || "none available under the current harness mode"}` }],
        details: { model: null, attempts, estimatedInputTokens: contextTokens },
        isError: true,
      };
    },
  });
}

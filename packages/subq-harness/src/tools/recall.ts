import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as path from "node:path";
import { Type } from "typebox";

import { recallFromSpills } from "../runtime/recall.ts";

/** `recall`: search the full text of old tool results that context editing cleared. */
export function registerRecallTool(pi: ExtensionAPI, agentDir: string): void {
  pi.registerTool({
    name: "recall",
    label: "Recall",
    description:
      "Search the full text of old tool results that context editing cleared or truncated (read-only, bounded). Use it instead of re-running a command that may not be safe to repeat.",
    parameters: Type.Object({
      query: Type.String({ description: "Text to find (literal, or a regular expression when regex is true)." }),
      regex: Type.Optional(Type.Boolean({ description: "Treat query as a regular expression (case-insensitive)." })),
      handle: Type.Optional(Type.String({ description: "Only this spill file, e.g. the name in a cleared-result marker." })),
      maxMatches: Type.Optional(Type.Number({ description: "Cap on returned matches (default 20, max 200)." })),
    }),
    async execute(_toolCallId, params) {
      const result = recallFromSpills(path.join(agentDir, "state", "tool-results"), {
        query: params.query,
        regex: params.regex,
        handle: params.handle,
        maxMatches: params.maxMatches,
      });
      const text = result.matches.length
        ? [
            `${result.matches.length} match(es) in ${result.filesMatched}/${result.filesScanned} file(s)${result.truncated ? " (truncated)" : ""}`,
            ...result.matches.map((m) => `${m.file}:${m.line}: ${m.text}`),
          ].join("\n")
        : `no match (${result.filesScanned} file(s) scanned)`;
      return { content: [{ type: "text" as const, text }], details: result };
    },
  });
}

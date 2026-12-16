// ---------------------------------------------------------------------------
// TEST FIXTURE (end-to-end only): two always-failing models ranked ahead of
// Haiku 5.5, to exercise router failover through real Pi retries.
//
//   pi -e <this file> --model subq-router/auto ...
//
// - routertest-dead/dead-haiku: a closed port (network error → provider cooldown)
// - routertest-429/ratelimited-haiku: SUBQ_ROUTER_TEST_STUB (default
//   http://127.0.0.1:18929/v1), e.g. a stub answering 429 (→ model cooldown)
// Both reuse Haiku 5.5's roster description so Snap scores them alike, and are
// priced lower so the router tries them first.
// ---------------------------------------------------------------------------

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { processState } from "../../src/runtime/process-state.ts";
import { DEFAULT_ROSTER } from "../../src/router/roster.ts";

export default function routerFaults(pi: ExtensionAPI) {
  const haiku = DEFAULT_ROSTER.find((e) => e.key === "haiku55")!;
  const stub = process.env.SUBQ_ROUTER_TEST_STUB ?? "http://127.0.0.1:18929/v1";
  const model = (id: string, name: string, input: number) => ({
    id,
    name,
    reasoning: false,
    input: ["text", "image"] as ("text" | "image")[],
    cost: { input, output: input * 5, cacheRead: input / 10, cacheWrite: input },
    contextWindow: 1_000_000,
    maxTokens: 32_000,
  });
  pi.registerProvider("routertest-dead", {
    name: "Router test (closed port)",
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "test-key",
    api: "openai-completions",
    models: [model("dead-haiku", "Dead Haiku (test)", 0.01)],
  } as any);
  pi.registerProvider("routertest-429", {
    name: "Router test (429 stub)",
    baseUrl: stub,
    apiKey: "test-key",
    api: "openai-completions",
    models: [model("ratelimited-haiku", "Rate-limited Haiku (test)", 0.02)],
  } as any);

  const ps = processState();
  if (!ps.extraRoster.some((e) => e.key === "test-dead")) {
    ps.extraRoster.push(
      { key: "test-dead", provider: "routertest-dead", modelId: "dead-haiku", description: haiku.description, prior: haiku.prior, tier: "cheap" },
      { key: "test-429", provider: "routertest-429", modelId: "ratelimited-haiku", description: haiku.description, prior: haiku.prior, tier: "cheap" },
    );
  }
}

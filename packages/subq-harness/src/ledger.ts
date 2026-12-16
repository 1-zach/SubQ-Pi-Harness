// ---------------------------------------------------------------------------
// Session ledger: parent LLM spend, nested (subagent/advisor) spend, Snap spend,
// and turn count. Pure data handling so it can be unit tested outside Pi.
// ---------------------------------------------------------------------------

export interface LedgerSnapshot {
  turns: number;
  llmCostUsd: number;
  nestedCostUsd: number;
  snapCostUsd: number;
}

interface UsageLike {
  cost?: { total?: unknown };
}

/** Extract a dollar cost from a Pi usage object, or 0 when absent/invalid. */
export function costFromUsage(usage: unknown): number {
  const total = (usage as UsageLike | undefined)?.cost?.total;
  return typeof total === "number" && Number.isFinite(total) && total > 0 ? total : 0;
}

/** A restored counter must be a real non-negative amount: NaN or -1 would break the cap. */
function restoredAmount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export class HarnessLedger {
  llmCostUsd = 0;
  nestedCostUsd = 0;
  snapCostUsd = 0;
  turns = 0;

  addParentUsage(usage: unknown): number {
    const cost = costFromUsage(usage);
    this.llmCostUsd += cost;
    return cost;
  }

  /** Subagent, advisor, and other nested model usage reported on tool results. */
  addNestedUsage(usage: unknown): number {
    const cost = costFromUsage(usage);
    this.nestedCostUsd += cost;
    return cost;
  }

  addSnapCost(costUsd: number): void {
    if (Number.isFinite(costUsd) && costUsd > 0) this.snapCostUsd += costUsd;
  }

  total(): number {
    return this.llmCostUsd + this.nestedCostUsd + this.snapCostUsd;
  }

  /** Start a fresh session ledger (the process ledger is reused across /new and /reload). */
  reset(): void {
    this.llmCostUsd = 0;
    this.nestedCostUsd = 0;
    this.snapCostUsd = 0;
    this.turns = 0;
  }

  snapshot(): LedgerSnapshot {
    return {
      turns: this.turns,
      llmCostUsd: Number(this.llmCostUsd.toFixed(6)),
      nestedCostUsd: Number(this.nestedCostUsd.toFixed(6)),
      snapCostUsd: Number(this.snapCostUsd.toFixed(6)),
    };
  }

  /**
   * Restore the most recent ledger snapshot from session entries so a resumed
   * session keeps its budget and turn counters.
   */
  restoreFromEntries(entries: readonly any[]): boolean {
    let restored = false;
    for (const entry of entries) {
      if (entry?.type !== "custom" || entry?.customType !== "subq-harness-ledger") continue;
      const data = entry.data as Partial<LedgerSnapshot> | undefined;
      if (!data) continue;
      const turns = restoredAmount(data.turns);
      const llm = restoredAmount(data.llmCostUsd);
      const nested = restoredAmount(data.nestedCostUsd) ?? restoredAmount((data as any).subagentCostUsd);
      const snap = restoredAmount(data.snapCostUsd);
      if (turns !== undefined) this.turns = turns;
      if (llm !== undefined) this.llmCostUsd = llm;
      if (nested !== undefined) this.nestedCostUsd = nested;
      if (snap !== undefined) this.snapCostUsd = snap;
      restored = true;
    }
    return restored;
  }
}

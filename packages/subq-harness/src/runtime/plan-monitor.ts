// Plan-compliance monitor (Part C item 9, the inform form): read the agent's
// own todo list and notice when it has stopped moving, then say so at the tail
// of the next request. Opt-in, no blocking - a bad plan should be re-planned,
// not obeyed harder.

export const PLAN_MARKER = "<!-- subq-plan -->";

export interface TodoState {
  open: string[];
  done: string[];
}

/** `- [ ] item` / `- [x] item` lines, as agents write them. */
export function parseTodo(text: string): TodoState {
  const open: string[] = [];
  const done: string[] = [];
  for (const line of String(text ?? "").split("\n")) {
    const m = /^\s*[-*]\s+\[([ xX])\]\s+(.*\S)\s*$/.exec(line);
    if (!m) continue;
    (/[xX]/.test(m[1] ?? "") ? done : open).push((m[2] ?? "").trim());
  }
  return { open, done };
}

export interface PlanObservation {
  changed: boolean;
  stalledTurns: number;
  reminder?: string;
}

export class PlanMonitor {
  private signature = "";
  private stalled = 0;
  private readonly threshold: number;

  constructor(options: { threshold?: number } = {}) {
    this.threshold = Math.max(1, options.threshold ?? 6);
  }

  /** Call once per completed turn with the current todo text. */
  observe(todoText: string): PlanObservation {
    const { open, done } = parseTodo(todoText);
    if (open.length === 0) {
      this.signature = "";
      this.stalled = 0;
      return { changed: false, stalledTurns: 0 };
    }
    const signature = `${done.length}/${open.join("|")}`;
    const changed = signature !== this.signature;
    if (changed) {
      this.signature = signature;
      this.stalled = 0;
    } else {
      this.stalled += 1;
    }
    if (this.stalled < this.threshold) return { changed, stalledTurns: this.stalled };
    return {
      changed,
      stalledTurns: this.stalled,
      reminder: `PLAN: ${open.length} open item(s) and the todo has not changed for ${this.stalled} turns. Tick one off, re-plan, or say why. Next: ${open[0]}`,
    };
  }
}

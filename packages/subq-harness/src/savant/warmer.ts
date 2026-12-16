// ---------------------------------------------------------------------------
// Bounded Savant prompt-cache warmer (workaround for Pi issue #10536: Pi's own
// cache warming does nothing while a virtual model is selected).
//
// After a run settles, if the last Savant prompt was large (>= 500K tokens),
// re-send that exact request every 10 minutes with max_tokens 1 so the cached
// prefix stays warm, at most 4 times (40 minutes). The next real request, or
// session shutdown, cancels it. If a ping shows no cache read, warming stops
// for the session (the cache is not being hit, so pings only cost money).
// ---------------------------------------------------------------------------

export const WARM_MIN_PROMPT_TOKENS = 500_000;
/** SubQ input prices for a warm ping, USD per million tokens. */
export const WARM_INPUT_USD_PER_M = 0.1;
export const WARM_CACHED_USD_PER_M = 0.01;

/** USD for one warm ping: uncached input at the full price, cached input at the cache price. */
export function warmPingUsd(promptTokens: number, cachedTokens: number, factor = 1): number {
  const cached = Math.max(0, Math.min(promptTokens, cachedTokens));
  const uncached = Math.max(0, promptTokens - cached);
  return ((uncached * WARM_INPUT_USD_PER_M + cached * WARM_CACHED_USD_PER_M) / 1_000_000) * factor;
}
export const WARM_INTERVAL_MS = 10 * 60_000;
export const WARM_MAX_PINGS = 4;

export interface WarmPingResult {
  ok: boolean;
  promptTokens: number;
  cachedTokens: number;
}

export interface WarmerDeps {
  /** Send the captured payload with max_tokens 1; resolve with token counts. */
  ping(payload: Record<string, unknown>): Promise<WarmPingResult>;
  onPing?(result: WarmPingResult, count: number): void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * The prompt size the warmer should judge: every billed input token,
 * including a cold cache write (a fresh 600K prompt writes the cache and
 * reports few "input" tokens, which used to look like a small prompt).
 */
export function warmerPromptTokens(usage: { input?: unknown; cacheRead?: unknown; cacheWrite?: unknown } | undefined): number {
  return Number(usage?.input ?? 0) + Number(usage?.cacheRead ?? 0) + Number(usage?.cacheWrite ?? 0);
}

export class SavantWarmer {
  private payload?: Record<string, unknown>;
  private lastPromptTokens = 0;
  private timer: unknown;
  private pings = 0;
  private disabled = false;
  /** Bumped on every cancel/schedule so an in-flight ping cannot re-arm warming. */
  private generation = 0;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  private readonly deps: WarmerDeps;

  constructor(deps: WarmerDeps, enabled = true) {
    this.deps = deps;
    this.disabled = !enabled;
    this.setTimer =
      deps.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        (t as { unref?: () => void }).unref?.();
        return t;
      });
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  /** A real Savant request is about to be sent: remember it, stop any warming. */
  onRequest(payload: Record<string, unknown>): void {
    this.cancel();
    this.payload = payload;
    this.pings = 0;
    // A failed request never calls onResponse: do not warm the new prompt with
    // the previous one's size.
    this.lastPromptTokens = 0;
  }

  /** The response arrived: record how big the prompt was. */
  onResponse(promptTokens: number): void {
    this.lastPromptTokens = promptTokens;
  }

  /** The run settled: start warming if the prompt is big enough. */
  onSettled(): void {
    if (this.disabled || !this.payload || this.lastPromptTokens < WARM_MIN_PROMPT_TOKENS) return;
    this.schedule();
  }

  cancel(): void {
    this.generation += 1;
    if (this.timer !== undefined) this.clearTimer(this.timer);
    this.timer = undefined;
  }

  get pingsSent(): number {
    return this.pings;
  }

  get active(): boolean {
    return this.timer !== undefined;
  }

  private schedule(): void {
    this.cancel();
    if (this.pings >= WARM_MAX_PINGS || this.disabled) return;
    this.timer = this.setTimer(() => void this.fire(), WARM_INTERVAL_MS);
  }

  private async fire(): Promise<void> {
    this.timer = undefined;
    if (!this.payload) return;
    const generation = this.generation;
    this.pings += 1;
    let result: WarmPingResult;
    try {
      result = await this.deps.ping(this.payload);
    } catch {
      result = { ok: false, promptTokens: 0, cachedTokens: 0 };
    }
    // A real request, a new schedule, or shutdown cancelled this ping while it
    // was in flight: do not report it and do not re-arm warming.
    if (generation !== this.generation) return;
    try {
      this.deps.onPing?.(result, this.pings);
    } catch {
      // A reporting callback must never break warming (fire() runs as void).
    }
    if (!result.ok || result.cachedTokens === 0) {
      this.disabled = true; // not hitting the cache: stop spending on pings
      return;
    }
    this.schedule();
  }
}

/** The request Pi would send, reduced to a 1-token, non-streaming ping. */
export function pingPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...payload, max_tokens: 1, stream: false };
  delete out.stream_options;
  delete out.max_completion_tokens;
  out.reasoning_effort = "low";
  return out;
}

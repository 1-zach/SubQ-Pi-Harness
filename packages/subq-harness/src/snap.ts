import * as fs from "node:fs";
import * as path from "node:path";

// ---------------------------------------------------------------------------
// SubQ Snap 1.3 (/v1/systemone) types, key resolution, and resilient client.
// This module imports only Node built-ins so it can be unit tested outside Pi.
// ---------------------------------------------------------------------------

export type SnapQuestion =
  | {
      type: "noul";
      instructions: string;
      criteria?: { true: string; false: string };
    }
  | {
      type: "choice";
      instructions: string;
      criteria: Record<string, string | null>;
    }
  | {
      type: "score";
      instructions: string;
      /** Ordered levels, lowest first. Snap rejects an object here (HTTP 422). */
      criteria: string[];
    };

export interface SnapImageInput {
  mediaType: "image/png" | "image/jpeg" | "image/webp";
  base64: string;
}

export interface SnapResponse {
  model: string;
  answers: Record<string, any>;
  usage?: {
    prompt_tokens?: number;
    input_tokens?: number;
    total_tokens?: number;
  };
}

export const SNAP_ENDPOINT = "https://api.subq.ai/v1/systemone";
/** The one Snap model id used everywhere in the harness. */
export const SNAP_MODEL = "subq-snap-1.3";
export const SNAP_PRICE_PER_M_INPUT = 0.04; // $0.04 / 1M input tokens, $0 output
export const MAX_SNAP_CHARS = 1_100_000; // Safe guard below 384K token (393,216) hard cap
export const DEFAULT_SNAP_TIMEOUT_MS = 120_000;
export const DEFAULT_SNAP_RETRIES = 2;

// 429 is uncharged and SubQ sends no Retry-After, so back off client-side.
// 529 is "overloaded_error". 400/422 are never retried.
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 520, 524, 529]);

/**
 * Resolve the SubQ API key from the environment first, then from a Pi
 * `auth.json` file. Values stored as `!command` are ignored on purpose: this
 * extension never executes shell commands to obtain credentials.
 */
export function resolveSubqApiKey(options: {
  env?: NodeJS.ProcessEnv;
  authJsonPath?: string;
} = {}): string | undefined {
  const env = options.env ?? process.env;
  const fromEnv = env.SUBQ_API_KEY?.trim();
  if (fromEnv) return fromEnv;

  if (!options.authJsonPath) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(options.authJsonPath, "utf8")) as {
      subq?: { key?: unknown };
    };
    const key = parsed?.subq?.key;
    if (typeof key === "string" && key.trim() && !key.trim().startsWith("!")) {
      return key.trim();
    }
  } catch {
    // Missing or unreadable auth.json is not fatal: the caller reports the key.
  }
  return undefined;
}

export function sanitizeBase64Image(filePath: string): SnapImageInput {
  const ext = path.extname(filePath).toLowerCase();
  // Never label an unknown format as jpeg: the API would reject the bytes and
  // the error would blame the wrong thing.
  const mediaType: SnapImageInput["mediaType"] | undefined =
    ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : undefined;
  if (!mediaType) throw new Error(`Unsupported image type '${ext || filePath}': SubQ Snap accepts png, jpeg or webp.`);

  const bytes = fs.readFileSync(filePath);
  if (bytes.byteLength > 4 * 1024 * 1024) {
    throw new Error(`Image ${filePath} exceeds SubQ Snap 4 MiB per-image limit.`);
  }
  // SubQ /v1/systemone requires raw single-line base64 with NO data: prefix
  const base64 = bytes.toString("base64").replace(/\s+/g, "");
  return { mediaType, base64 };
}

export interface SnapCallOptions {
  apiKey?: string;
  endpoint?: string;
  model?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Source of jitter in [0, 1); injectable for tests. */
  random?: () => number;
}

/** Exponential backoff with full jitter around the base delay: 0.5x–1.5x of 500ms·2^attempt. */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
  return Math.round(500 * 2 ** attempt * (0.5 + random()));
}

export interface SnapCallResult {
  data: SnapResponse;
  costUsd: number;
  estimatedTokens: number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** HTTP-level failure from /v1/systemone; only transient statuses are retried. */
export class SnapHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "SnapHttpError";
    this.status = status;
  }
}

function combineSignals(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function isRetryableError(error: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted) return false;
  if (error instanceof SnapHttpError) return RETRYABLE_STATUS.has(error.status);
  // Network-level failures and timeouts are worth one or two retries.
  return true;
}

export async function callSubQSnap(
  statePayload: unknown,
  questions: Record<string, SnapQuestion>,
  imagePaths: string[] = [],
  signal?: AbortSignal,
  options: SnapCallOptions = {},
): Promise<SnapCallResult> {
  // The key is always passed explicitly (callers use resolveSubqApiKey), so
  // this module never reads the environment on its own.
  const apiKey = options.apiKey;
  if (!apiKey) {
    throw new Error(
      "Missing SubQ API key: set SUBQ_API_KEY or store a subq key in ~/.pi/agent/auth.json.",
    );
  }

  let serializedState =
    typeof statePayload === "string" ? statePayload : JSON.stringify(statePayload);
  if (serializedState.length > MAX_SNAP_CHARS) {
    // Never cut a surrogate pair in half: a lone surrogate is not valid text
    // and JSON.stringify would send it as an escape the API may reject.
    const last = serializedState.charCodeAt(MAX_SNAP_CHARS - 1);
    const cut = last >= 0xd800 && last <= 0xdbff ? MAX_SNAP_CHARS - 1 : MAX_SNAP_CHARS;
    serializedState = serializedState.slice(0, cut) + "\n...[TRUNCATED FOR 384K SNAP WINDOW]";
  }

  const images = imagePaths.slice(0, 4).map(sanitizeBase64Image);
  const body: Record<string, unknown> = {
    model: options.model ?? SNAP_MODEL,
    state: serializedState,
    questions,
  };
  if (images.length > 0) body.images = images;

  const endpoint = options.endpoint ?? SNAP_ENDPOINT;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SNAP_TIMEOUT_MS;
  const maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_SNAP_RETRIES);
  const sleep = options.sleep ?? defaultSleep;

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const attemptSignal = combineSignals(signal, timeoutMs);
    try {
      const res = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: attemptSignal,
      });

      if (!res.ok) {
        const errText = await res.text();
        throw new SnapHttpError(
          res.status,
          `SubQ Snap /v1/systemone failed (${res.status}): ${errText.slice(0, 500)}`,
        );
      }

      const data = (await res.json()) as SnapResponse;
      const estimatedTokens =
        data.usage?.prompt_tokens ??
        data.usage?.input_tokens ??
        Math.ceil((serializedState.length + JSON.stringify(questions).length) / 4);
      const costUsd = (estimatedTokens / 1_000_000) * SNAP_PRICE_PER_M_INPUT;
      return { data, costUsd, estimatedTokens };
    } catch (error) {
      lastError = error;
      if (signal?.aborted) throw error;
      if (attempt < maxRetries && isRetryableError(error, signal)) {
        await sleep(backoffMs(attempt, options.random));
        continue;
      }
      throw error;
    }
  }

  throw lastError instanceof Error ? lastError : new Error("SubQ Snap request failed.");
}

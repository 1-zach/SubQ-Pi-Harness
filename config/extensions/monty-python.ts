/**
 * monty-python: a `run_python` tool backed by pydantic/monty, a Python sandbox written in Rust.
 *
 * Pinned: @pydantic/monty@1.7.0 (MIT; Node >= 22.18; native napi binding plus a `monty` worker
 * binary per platform, chosen through optionalDependencies).
 *
 * The sandbox has no filesystem, no environment variables and no network: code reaches the
 * host only through host functions passed in, and this extension passes none. The model hands
 * values in through `inputs` (bound as globals) and gets back the value of the snippet's last
 * expression plus anything it printed. Use it for calculations, data reshaping and scorers,
 * not for touching the repo (use the normal tools for that). Monty runs a Python subset; see
 * https://pydantic.dev/docs/monty/limitations/.
 *
 * Optional. The package is not installed by the harness installer. Install it where the
 * extension can import it, e.g.:
 *   npm install --prefix ~/.pi/agent @pydantic/monty@1.7.0
 * or point PI_MONTY_MODULE at the package (a name or an absolute path to its entry file).
 * If the import fails, the extension registers nothing and logs one line.
 *
 * Limits per call: 64 MB of sandbox memory and 10 s of run time (Monty enforces both), 50,000
 * characters of returned text.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { Type } from "typebox";

export const MONTY_VERSION = "1.7.0";
const MAX_TEXT = 50_000;
const LIMITS = { maxMemory: 64 * 1024 * 1024, maxFeedDurationSecs: 10 };

let warned = false;

interface RunDetails {
  result?: unknown;
  printed: string;
  error?: string;
}

/** JSON-safe view of a value converted from Python (Map, Set, BigInt, Buffer, markers). */
export function toPlain(value: unknown, depth = 0): unknown {
  if (depth > 50) return "<too deep>";
  if (typeof value === "bigint") return value.toString();
  if (value === undefined) return null;
  if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [String(k), toPlain(v, depth + 1)]));
  if (value instanceof Set) return [...value].map((v) => toPlain(v, depth + 1));
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(value)) return { bytes_base64: value.toString("base64") };
  if (Array.isArray(value)) return value.map((v) => toPlain(v, depth + 1));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toPlain(v, depth + 1)]));
  return value;
}

const clip = (s: string) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}\n... (${s.length - MAX_TEXT} more characters cut)` : s);

async function loadMonty(): Promise<any | null> {
  const spec = process.env.PI_MONTY_MODULE?.trim() || "@pydantic/monty";
  try {
    const mod: any = await import(isAbsolute(spec) ? pathToFileURL(spec).href : spec);
    if (typeof mod?.Monty?.create !== "function") throw new Error(`${spec} has no Monty.create()`);
    return mod;
  } catch (err) {
    // Silent by default: most fleet boxes do not install monty, and a warning on every Pi
    // start is noise. Set PI_MONTY_DEBUG=1 to see why run_python is missing.
    if (!warned && process.env.PI_MONTY_DEBUG) {
      warned = true;
      console.warn(`[monty-python] run_python not registered: cannot load ${spec} (${(err as Error).message.split("\n")[0]}). Install @pydantic/monty@${MONTY_VERSION} to enable it.`);
    }
    return null;
  }
}

export default async function (pi: ExtensionAPI) {
  const monty = await loadMonty();
  if (!monty) return;

  let pool: any = null;
  const getPool = async () => (pool ??= await monty.Monty.create());

  pi.on("session_shutdown", async () => {
    const p = pool;
    pool = null;
    try {
      await p?.close?.();
    } catch {
      // already closed
    }
  });

  pi.registerTool({
    name: "run_python",
    label: "Run Python (sandboxed)",
    description:
      "Run a Python snippet in the Monty sandbox (a Python subset; no files, no network, no environment, no imports beyond the standard subset). " +
      "Returns the value of the last expression and anything printed. Pass data in through `inputs` (JSON values bound as globals). " +
      "Use it for arithmetic, statistics, parsing and reshaping data; it cannot read or change the repository.",
    parameters: Type.Object({
      code: Type.String({ description: "Python source. The value of the final expression is returned." }),
      inputs: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "Values bound as global variables before the code runs." })),
    }),
    async execute(_toolCallId, params, signal) {
      const p = await getPool();
      const session = await p.checkout({ limits: LIMITS, scriptName: "run_python.py" });
      const onAbort = () => {
        session.close?.().catch?.(() => {});
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const printer = new monty.CollectString();
      try {
        const result = await session.feedRun(params.code, { inputs: params.inputs ?? {}, externalLookup: {}, printCallback: printer });
        const printed = String(printer.output ?? "");
        const plain = toPlain(result);
        const text = [printed ? `stdout:\n${printed.trimEnd()}` : "", `result: ${JSON.stringify(plain)}`].filter(Boolean).join("\n\n");
        return { content: [{ type: "text" as const, text: clip(text) }], details: { result: plain, printed: clip(printed) } as RunDetails };
      } catch (err) {
        const printed = String(printer.output ?? "");
        const message = `${(err as Error)?.name ?? "Error"}: ${(err as Error)?.message ?? String(err)}`;
        return {
          content: [{ type: "text" as const, text: clip([printed ? `stdout:\n${printed.trimEnd()}` : "", message].filter(Boolean).join("\n\n")) }],
          details: { error: message, printed: clip(printed) } as RunDetails,
          isError: true,
        };
      } finally {
        signal?.removeEventListener("abort", onAbort);
        try {
          await session.close?.();
        } catch {
          // closed by an abort
        }
      }
    },
  });
}

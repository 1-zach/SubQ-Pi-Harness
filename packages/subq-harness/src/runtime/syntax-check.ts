// Syntax check on edit (round-3 research, Part C item 2: lint/compile-on-edit
// that rejects).
//
// After a successful write or edit the file is parsed by a fast per-file
// checker; no project build runs. Opt-in: subqHarness.syntaxCheck, or the env
// PI_SUBQ_SYNTAX_CHECK (which wins, for A/B runs) = "off" (default) | "warn" |
// "reject".
//
//   warn    a failing check appends the error to the tool result.
//   reject  an edit that BROKE a file which parsed before is undone: the exact
//           old bytes go back and the result becomes an error naming the line.
//           A new file, or one that failed the check before the edit, only
//           gets the note: only errors the edit introduced are rejected, never
//           pre-existing ones, so a refactor that passes through a broken
//           state is not blocked by an error it did not cause.
//
// Evidence: SWE-agent's ACI ablation (arXiv 2405.15793) - an edit tool whose
// lint gate rejects syntax-breaking edits scored 18.0% vs 15.0% without it,
// and once an edit fails, later edits succeed far less often.
//
// Parsers, by extension:
//   .ts .mts .cts  node:module stripTypeScriptTypes in strip mode. Node 26
//                  dropped transform mode, and strip mode reports every parse
//                  error before it refuses an enum, a namespace or a parameter
//                  property, so ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX means "it
//                  parsed". It runs in a worker thread: input nested ~1,000
//                  deep overflows its wasm stack, after which that parser
//                  fails every call - in the main thread that would include
//                  Node's own loading of .ts files.
//   .cjs           V8 itself: vm.compileFunction with the CommonJS wrapper's
//                  parameters is the grammar Node runs (top-level return too).
//   .mjs           the TypeScript parser, the one ES module parser available
//                  without a flag (vm.SourceTextModule needs one). Modules are
//                  strict code, where its extra rules (no octal, no with) hold
//                  for JavaScript too.
//   .js            Node's own module detection: CommonJS first, and the module
//                  parser when V8 fails on ESM-only syntax (import, export,
//                  import.meta, top-level await).
//   .json          JSON.parse. JSON with comments by convention (tsconfig,
//                  jsconfig, .vscode, ...) is skipped.
//   .py            python3 (else python) -I -S: ast.parse of stdin, 5 s.
//   .sh .bash      bash -O extglob -n on stdin, 5 s.
// Skipped: JSX (.jsx, .tsx, and a failing .js that has tags), Flow files,
// files over 2 MB, a missing interpreter, and anything else. A checker that
// cannot answer skips; it never counts as a failure.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vm from "node:vm";
import { MessageChannel, type MessagePort, receiveMessageOnPort, Worker } from "node:worker_threads";

export type SyntaxCheckMode = "off" | "warn" | "reject";
export interface SyntaxFailure {
  ok: false;
  message: string;
  line?: number;
  column?: number;
}
export type SyntaxCheckResult = { ok: true } | SyntaxFailure | { skipped: string };

export interface RunResult {
  status: number | null;
  stdout?: string | null;
  stderr?: string | null;
  error?: Error;
}
/** Runs an interpreter with the file's bytes on stdin. */
export type SyntaxRunner = (command: string, args: readonly string[], input: Buffer, timeoutMs: number) => RunResult;
/** What the TypeScript parser did with some code: parsed it, or threw this. */
export type TypeScriptReply = { parsed: true } | { parsed: false; code: string; name: string; message: string; stack: string };
/** Parses TypeScript (or an ES module); undefined when it did not answer in time. */
export type TypeScriptParser = (code: string) => TypeScriptReply | undefined;

export interface SyntaxCheckDeps {
  /** The TypeScript parser; null stands for a Node without one. Default: a worker thread. */
  typescript?: TypeScriptParser | null;
  run?: SyntaxRunner;
}

const CHECK_TIMEOUT_MS = 5_000;
/** Files above this size are neither checked nor kept for a restore. */
export const MAX_SYNTAX_CHECK_BYTES = 2 * 1024 * 1024;
/** The file name both parsers put in front of the error line ("<name>:<line>"). */
const SOURCE_NAME = "syntax-check-input";

type Language = "typescript" | "javascript" | "json" | "python" | "shell";
const LANGUAGES: Readonly<Record<string, Language>> = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".json": "json",
  ".py": "python",
  ".sh": "shell",
  ".bash": "shell",
};

/** The checker a file gets, by extension (undefined: none). */
export function syntaxLanguage(file: string): Language | undefined {
  return LANGUAGES[path.extname(file).toLowerCase()];
}

/** "warn" and "reject" turn the check on; anything else (and the default) is off. */
export function parseSyntaxCheckMode(raw: unknown): SyntaxCheckMode {
  const text = String(raw ?? "").trim().toLowerCase();
  return text === "warn" || text === "reject" ? text : "off";
}

export function isSyntaxFailure(result: SyntaxCheckResult | undefined): result is SyntaxFailure {
  return result !== undefined && "ok" in result && !result.ok;
}

/** One line of at most 240 characters: a parser message may quote the source. */
function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 240 ? `${flat.slice(0, 239)}…` : flat;
}

function failure(message: string, at: { line?: number | null; column?: number | null }): SyntaxFailure {
  return {
    ok: false,
    message: oneLine(message),
    ...(at.line ? { line: at.line } : {}),
    ...(at.line && at.column ? { column: at.column } : {}),
  };
}

/**
 * Line and column of a V8 or TypeScript-parser SyntaxError, from its stack:
 * "<name>:<line>", the source line, a caret line under the error.
 */
function stackLocation(stack: string, text: string): { line?: number; column?: number } {
  const line = Number(/^[^\n]*:(\d+)[ \t\r]*(?:\n|$)/.exec(stack)?.[1]);
  if (!line) return {};
  const lines = stack.split("\n");
  const source = text.split("\n")[line - 1]?.replace(/\r$/, "");
  // Trust the caret only under the file's own line: the TypeScript parser
  // expands tabs, which shifts it.
  for (let i = 2; i < Math.min(lines.length, 9); i++) {
    if (/^\s*\^+\s*$/.test(lines[i]!) && lines[i - 1]!.replace(/\r$/, "") === source) return { line, column: lines[i]!.indexOf("^") + 1 };
  }
  return { line };
}

// ---------------------------------------------------------------------------
// TypeScript, in a worker thread
// ---------------------------------------------------------------------------

const PARSER_WORKER = `
process.emitWarning = () => {};
const { workerData } = require("node:worker_threads");
const nodeModule = require("node:module");
const flag = new Int32Array(workerData.flag);
workerData.port.on("message", (code) => {
  let reply;
  try {
    nodeModule.stripTypeScriptTypes(code, { mode: "strip", sourceUrl: ${JSON.stringify(SOURCE_NAME)} });
    reply = { parsed: true };
  } catch (error) {
    const e = Object(error);
    reply = { parsed: false, code: String(e.code), name: String(e.name), message: String(e.message), stack: String(e.stack) };
  }
  workerData.port.postMessage(reply);
  Atomics.store(flag, 0, 1);
  Atomics.notify(flag, 0);
});
`;

interface ParserWorker {
  worker: Worker;
  port: MessagePort;
  flag: Int32Array;
}
let parserWorker: ParserWorker | undefined;

function startParserWorker(): ParserWorker {
  const { port1, port2 } = new MessageChannel();
  const flag = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(PARSER_WORKER, { eval: true, workerData: { port: port2, flag: flag.buffer }, transferList: [port2] });
  // Never what keeps Pi (or a test run) alive.
  worker.unref();
  return { worker, port: port1, flag };
}

function retireParserWorker(current: ParserWorker): void {
  void current.worker.terminate();
  parserWorker = undefined;
}

/** The default TypeScript parser: stripTypeScriptTypes in a worker, answered synchronously. */
export function workerTypeScriptParser(code: string, timeoutMs = CHECK_TIMEOUT_MS): TypeScriptReply | undefined {
  const current = (parserWorker ??= startParserWorker());
  Atomics.store(current.flag, 0, 0);
  current.port.postMessage(code);
  if (Atomics.wait(current.flag, 0, 0, timeoutMs) === "timed-out") {
    retireParserWorker(current);
    return undefined;
  }
  const reply = (receiveMessageOnPort(current.port) as { message: TypeScriptReply }).message;
  // A wasm trap leaves that parser failing every later call: the next check gets a fresh one.
  if (!reply.parsed && reply.code === "ERR_INTERNAL_ASSERTION") retireParserWorker(current);
  return reply;
}

function parseTypeScript(text: string, parser: TypeScriptParser): SyntaxCheckResult {
  const reply = parser(text);
  if (!reply) return { skipped: "the TypeScript parser did not answer in time" };
  // An enum, a namespace or a parameter property is valid TypeScript that strip
  // mode will not erase: every parse error is reported before it, so the file parsed.
  if (reply.parsed || reply.code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") return { ok: true };
  // Anything but a SyntaxError (no stripTypeScriptTypes on this Node, a wasm
  // trap) is the parser failing, not the file.
  if (reply.name !== "SyntaxError") return { skipped: `the TypeScript parser failed: ${oneLine(reply.message)}` };
  return failure(reply.message, stackLocation(reply.stack, text));
}

// ---------------------------------------------------------------------------
// JavaScript
// ---------------------------------------------------------------------------

/** V8's messages for CommonJS code that is fine as an ES module (Node's own module detection uses them). */
const ESM_ONLY = new Set([
  "Cannot use import statement outside a module",
  "Unexpected token 'export'",
  "Cannot use 'import.meta' outside a module",
  "await is only valid in async functions and the top level bodies of modules",
  "Identifier 'module' has already been declared",
  "Identifier 'exports' has already been declared",
  "Identifier 'require' has already been declared",
  "Identifier '__filename' has already been declared",
  "Identifier '__dirname' has already been declared",
]);
const COMMONJS_PARAMS = ["exports", "require", "module", "__filename", "__dirname"];
/** Closing or self-closing tags and fragments: what every JSX element has. */
const JSX_HINT = /<\/[A-Za-z]|\/>|<>/;

function parseCommonJs(text: string): SyntaxCheckResult {
  try {
    // Compiles, never runs.
    vm.compileFunction(text, COMMONJS_PARAMS, { filename: SOURCE_NAME });
    return { ok: true };
  } catch (error) {
    const e = Object(error) as { name?: unknown; message?: unknown; stack?: unknown };
    // Valid code nested deeper than V8's stack is a RangeError: not the file's fault.
    if (e.name !== "SyntaxError") return { skipped: `V8 could not parse it: ${oneLine(String(error))}` };
    return failure(String(e.message), stackLocation(String(e.stack), text));
  }
}

function checkJavaScript(file: string, text: string, parser: TypeScriptParser | null | undefined): SyntaxCheckResult {
  if (/@flow\b/.test(text.slice(0, 4_096))) return { skipped: "Flow-annotated JavaScript" };
  const ext = path.extname(file).toLowerCase();
  let result = ext === ".mjs" ? undefined : parseCommonJs(text);
  if (result === undefined || (ext === ".js" && isSyntaxFailure(result) && ESM_ONLY.has(result.message))) {
    result = parser ? parseTypeScript(text, parser) : { skipped: "no ES module parser on this Node" };
  }
  // Nothing here reads JSX: a failing file with tags is not judged.
  return isSyntaxFailure(result) && JSX_HINT.test(text) ? { skipped: "looks like JSX" } : result;
}

// ---------------------------------------------------------------------------
// JSON, Python, shell
// ---------------------------------------------------------------------------

/** JSON that takes comments by convention: strict JSON.parse would cry wolf. */
const JSONC_FILE = /(?:^|[\\/])(?:\.vscode[\\/][^\\/]+|(?:ts|js)config[^\\/]*|\.?devcontainer|\.eslintrc|\.babelrc|deno|biome|tslint)\.json$/i;

function lineColumn(text: string, offset: number): { line: number; column: number } {
  const before = text.slice(0, offset);
  return { line: before.split("\n").length, column: offset - (before.lastIndexOf("\n") + 1) + 1 };
}

function checkJson(file: string, text: string): SyntaxCheckResult {
  if (JSONC_FILE.test(file)) return { skipped: "JSON with comments by convention (tsconfig, .vscode, ...)" };
  const body = text.startsWith("﻿") ? text.slice(1) : text;
  try {
    JSON.parse(body);
    return { ok: true };
  } catch (error) {
    const message = String((error as Error).message);
    // Most messages carry "at position N"; "Unexpected token" ones do not.
    const at = /\bat position (\d+)/.exec(message);
    const offset = at ? Number(at[1]) : /end of JSON input/.test(message) ? body.length : undefined;
    return failure(message.replace(/ \(line \d+ column \d+\)/, ""), offset === undefined ? {} : lineColumn(body, offset));
  }
}

/** Prints one marked JSON line, so a missing interpreter (or the Windows Store stub) never reads as a verdict. */
const PYTHON_CHECK = [
  "import ast, json, sys",
  "try:",
  "    ast.parse(sys.stdin.buffer.read())",
  "    r = {'ok': True}",
  "except SyntaxError as e:",
  "    r = {'ok': False, 'message': e.msg, 'line': e.lineno, 'column': e.offset}",
  "except ValueError as e:",
  "    r = {'ok': False, 'message': str(e)}",
  "r['python'] = sys.version.split()[0]",
  "print('SYNTAX-CHECK ' + json.dumps(r))",
].join("\n");

function checkPython(bytes: Buffer, run: SyntaxRunner): SyntaxCheckResult {
  for (const command of ["python3", "python"]) {
    // -I: the file's directory (a planted ast.py) is not on sys.path; -S: no site hooks.
    const result = run(command, ["-I", "-S", "-c", PYTHON_CHECK], bytes, CHECK_TIMEOUT_MS);
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") return { skipped: `${command} timed out` };
    const marked = /^SYNTAX-CHECK (\{.*\})\s*$/m.exec(result.stdout ?? "");
    // Not installed, the Store stub, Python 2 (no -I): try the next name.
    if (!marked) continue;
    const out = JSON.parse(marked[1]!) as { ok: boolean; message?: string; line?: number | null; column?: number | null; python?: string };
    // The version matters: an older python3 than the project's rejects newer syntax.
    return out.ok ? { ok: true } : failure(`${out.message} (python ${out.python})`, { line: out.line, column: out.column });
  }
  return { skipped: "no python3 or python to check it with" };
}

function checkShell(bytes: Buffer, run: SyntaxRunner): SyntaxCheckResult {
  // extglob on: -n never runs a script's own `shopt -s extglob`, so its patterns would not parse.
  const result = run("bash", ["-O", "extglob", "-n"], bytes, CHECK_TIMEOUT_MS);
  if (!result.error && result.status === 0) return { ok: true };
  const found = /\bline (\d+): (.+)/.exec(result.stderr ?? "");
  if (result.error || !found) return { skipped: `bash -n did not run (${result.error ? result.error.message : `exit ${result.status}`})` };
  return failure(found[2]!, { line: Number(found[1]) });
}

const defaultRun: SyntaxRunner = (command, args, input, timeoutMs) =>
  spawnSync(command, args, { input, encoding: "utf8", timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true });

/** Parse one file's content with the checker its extension calls for. */
export function checkSyntax(file: string, content: string | Buffer, deps: SyntaxCheckDeps = {}): SyntaxCheckResult {
  const language = syntaxLanguage(file);
  if (!language) return { skipped: `no syntax checker for '${path.basename(file)}'` };
  const text = typeof content === "string" ? content : content.toString("utf8");
  const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  const parser = "typescript" in deps ? deps.typescript : workerTypeScriptParser;
  const run = deps.run ?? defaultRun;
  try {
    if (language === "typescript") return parser ? parseTypeScript(text, parser) : { skipped: "no TypeScript parser on this Node" };
    if (language === "javascript") return checkJavaScript(file, text, parser);
    if (language === "json") return checkJson(file, text);
    if (language === "python") return checkPython(bytes, run);
    return checkShell(bytes, run);
  } catch (error) {
    // A checker that breaks must never turn into a rejected edit.
    return { skipped: `the checker failed: ${oneLine(String(error))}` };
  }
}

// ---------------------------------------------------------------------------
// The rule and the messages
// ---------------------------------------------------------------------------

/** What the file was before the edit, as far as the check goes. */
export type PreviousState = "ok" | "new-file" | "failing" | "unchecked";
export type SyntaxDecision = { action: "none" } | { action: "revert" | "warn"; failure: SyntaxFailure; was: PreviousState };

/**
 * Revert only when the file existed, its old content passed and the new one
 * fails (reject mode). A new file, an old content that already failed (or
 * could not be checked), and warn mode keep the edit with a note.
 */
export function decideSyntax(mode: SyntaxCheckMode, before: SyntaxCheckResult | undefined, after: SyntaxCheckResult): SyntaxDecision {
  if (mode === "off" || !isSyntaxFailure(after)) return { action: "none" };
  const was: PreviousState = before === undefined ? "new-file" : isSyntaxFailure(before) ? "failing" : "ok" in before ? "ok" : "unchecked";
  return { action: mode === "reject" && was === "ok" ? "revert" : "warn", failure: after, was };
}

const WHY: Readonly<Record<PreviousState, string>> = {
  ok: "this edit introduced it",
  "new-file": "a new file",
  failing: "the file failed this check before the edit too",
  unchecked: "the previous content could not be checked",
};

/** Numbered lines around `line` (">" marks it), with a caret under the column when known. */
export function numberedExcerpt(text: string, line: number, column: number | undefined, radius: number): string {
  const from = Math.max(1, line - radius);
  const shown = text.split("\n").slice(from - 1, line + radius);
  const width = String(from + shown.length - 1).length;
  const out: string[] = [];
  shown.forEach((raw, i) => {
    const n = from + i;
    const body = raw.replace(/\r$/, "");
    out.push(`${n === line ? ">" : " "} ${String(n).padStart(width)} | ${body.length > 200 ? `${body.slice(0, 200)}…` : body}`);
    // Tabs stay tabs, so the caret lines up under them.
    if (n === line && column && column <= 200) out.push(`  ${" ".repeat(width)} | ${body.slice(0, column - 1).replace(/[^\t]/g, " ")}^`);
  });
  return out.join("\n");
}

const where = (display: string, f: SyntaxFailure): string => [display, f.line, f.column].filter((part) => part !== undefined).join(":");

/** The whole tool result of a reverted edit. */
export function revertMessage(display: string, f: SyntaxFailure, text: string): string {
  return [
    `EDIT REVERTED (syntax check): ${where(display, f)} ${f.message}`,
    ...(f.line ? [numberedExcerpt(text, f.line, f.column, 2)] : []),
    "The file is back to its previous content. Fix the edit and retry.",
  ].join("\n");
}

function syntaxNote(display: string, f: SyntaxFailure, text: string, why: string): string {
  return [
    `SYNTAX CHECK: ${where(display, f)} ${f.message} (${why}; the edit was kept)`,
    ...(f.line ? [numberedExcerpt(text, f.line, f.column, 1)] : []),
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Lazy placeholders: a write that replaced code with "... existing code ..."
// ---------------------------------------------------------------------------

const PLACEHOLDER_START = /^(?:\/\/|#|\/\*|\*|<!--|--|;|\.\.\.|…)/;
const PLACEHOLDER_WORDS = /\b(?:existing|unchanged|rest of|remains?|same as|omitted|previous)\b/i;
const REST_UNCHANGED = /\brest of (?:the )?(?:file|code|module|class|function|implementation)\b.*\b(?:unchanged|the same|omitted)\b/i;

/** The first line of `after` that stands in for code ("// ... existing code ...") and was not in `before`. */
export function placeholderLine(after: string, before: string): string | undefined {
  for (const raw of after.split("\n")) {
    const line = raw.trim();
    if (line.length > 160 || !PLACEHOLDER_START.test(line) || before.includes(line)) continue;
    if ((/\.\.\.|…/.test(line) && PLACEHOLDER_WORDS.test(line)) || REST_UNCHANGED.test(line)) return line;
  }
  return undefined;
}

/** A warning (never a reject) for a write that shrank a file below 70% and left a placeholder. */
export function lazyWriteNote(display: string, before: Buffer, after: Buffer): string | undefined {
  if (after.length >= before.length * 0.7) return undefined;
  const line = placeholderLine(after.toString("utf8"), before.toString("utf8"));
  return line === undefined
    ? undefined
    : `LAZY WRITE? ${display} shrank from ${before.length} to ${after.length} bytes and contains the placeholder "${line}". write replaces the WHOLE file, so the code it stands for is now deleted: put it back (from your earlier read, or git), or use edit for partial changes.`;
}

// ---------------------------------------------------------------------------
// The gate: tool_call keeps the old bytes, tool_result decides
// ---------------------------------------------------------------------------

/** The file a write/edit `path` names, resolved the way Pi's tools do ("@" dropped, "~/" expanded). */
export function resolveToolPath(cwd: string, raw: string): string {
  const name = raw.startsWith("@") ? raw.slice(1) : raw;
  return path.resolve(cwd, /^~[\\/]/.test(name) ? path.join(os.homedir(), name.slice(2)) : name);
}

export interface SyntaxGateOptions extends SyntaxCheckDeps {
  /** Puts the old bytes back (injectable: a failing restore must stay a note). */
  restore?: (file: string, bytes: Buffer) => void;
  maxBytes?: number;
}

interface Snapshot {
  file: string;
  /** The real path: two in-flight edits of one file share it. */
  key: string;
  bytes: Buffer;
  /** Another write/edit of this file was in flight too: its change is in the file as well, so no restore. */
  shared: boolean;
}

/** Snapshots normally leave at tool_result or tool_execution_end; this bounds any that do not. */
const MAX_PENDING = 32;
const isFileEdit = (tool: string): boolean => tool === "write" || tool === "edit";

function readBounded(file: string, maxBytes: number): { bytes: Buffer; key: string } | undefined {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > maxBytes) return undefined;
    return { bytes: fs.readFileSync(file), key: fs.realpathSync.native(file) };
  } catch {
    return undefined;
  }
}

export class EditSyntaxGate {
  mode: SyntaxCheckMode;
  private readonly options: SyntaxGateOptions;
  private readonly pending = new Map<string, Snapshot>();

  constructor(mode: SyntaxCheckMode = "off", options: SyntaxGateOptions = {}) {
    this.mode = mode;
    this.options = options;
  }

  /** tool_call, once every guard has allowed a write or edit: keep the file's exact bytes. */
  beforeEdit(toolCallId: string, toolName: string, input: Record<string, unknown>, cwd: string): void {
    if (this.mode === "off" || !isFileEdit(toolName) || typeof input.path !== "string") return;
    const file = resolveToolPath(cwd, input.path);
    // An edit no checker reads has nothing to restore; a write still gets the placeholder check.
    if (toolName === "edit" && !syntaxLanguage(file)) return;
    const old = readBounded(file, this.maxBytes);
    if (!old) return; // a new file: there is nothing to restore
    let shared = false;
    for (const other of this.pending.values()) {
      if (other.key !== old.key) continue;
      other.shared = true;
      shared = true;
    }
    this.pending.set(toolCallId, { file, key: old.key, bytes: old.bytes, shared });
    if (this.pending.size > MAX_PENDING) this.pending.delete(this.pending.keys().next().value as string);
  }

  /** tool_execution_end: a blocked call never reaches tool_result, so its snapshot goes here. */
  drop(toolCallId: string): void {
    this.pending.delete(toolCallId);
  }

  /**
   * tool_result of a write or edit. `revert`: the old bytes are back and this
   * text is the whole (error) result. `note`: append it; the edit stands.
   */
  afterResult(
    event: { toolName: string; toolCallId: string; input?: Record<string, unknown>; isError?: boolean },
    cwd: string,
  ): { revert: string } | { note: string } | undefined {
    const snapshot = this.pending.get(event.toolCallId);
    this.pending.delete(event.toolCallId);
    const target = event.input?.path;
    if (this.mode === "off" || event.isError || !isFileEdit(event.toolName) || typeof target !== "string") return undefined;
    const file = resolveToolPath(cwd, target);
    const current = readBounded(file, this.maxBytes);
    if (!current) return undefined;
    // A handler after ours may have changed the path: that snapshot is of another file.
    const old = snapshot?.file === file ? snapshot : undefined;
    const notes: string[] = [];
    const after = syntaxLanguage(file) ? this.check(file, current.bytes) : undefined;
    if (isSyntaxFailure(after)) {
      const text = current.bytes.toString("utf8");
      // The old content is checked only now, when it matters: most edits parse.
      const before = !old ? undefined : old.shared ? { skipped: "another edit of this file ran at the same time" } : this.check(file, old.bytes);
      const decision = decideSyntax(this.mode, before, after);
      if (decision.action === "revert" && old) {
        try {
          this.restore(file, old.bytes);
          return { revert: revertMessage(target, after, text) };
        } catch (error) {
          notes.push(syntaxNote(target, after, text, `${WHY.ok}, and restoring the previous content failed (${oneLine(String(error))})`));
        }
      } else if (decision.action === "warn") {
        notes.push(syntaxNote(target, after, text, WHY[decision.was]));
      }
    }
    if (event.toolName === "write" && old) {
      const lazy = lazyWriteNote(target, old.bytes, current.bytes);
      if (lazy) notes.push(lazy);
    }
    return notes.length > 0 ? { note: notes.join("\n") } : undefined;
  }

  private get maxBytes(): number {
    return this.options.maxBytes ?? MAX_SYNTAX_CHECK_BYTES;
  }

  private check(file: string, bytes: Buffer): SyntaxCheckResult {
    return checkSyntax(file, bytes, this.options);
  }

  private restore(file: string, bytes: Buffer): void {
    if (this.options.restore) this.options.restore(file, bytes);
    else fs.writeFileSync(file, bytes);
  }
}

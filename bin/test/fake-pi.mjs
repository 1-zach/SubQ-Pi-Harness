#!/usr/bin/env node
// Fake `pi --mode rpc` for pi-rpc-worker tests. No network, no model calls: it replays a
// canned RPC transcript chosen by FAKE_PI_SCENARIO and appends what it sees (argv, stdin
// records, stdin EOF, signals) as JSON lines to FAKE_PI_LOG.
//
// Scenarios:
//   full         UI requests of every kind, U+2028/U+2029 payloads, two models, writes hello.txt
//   late-settle  agent_end (willRetry) arrives long before the final message and agent_settled
//   quick        one assistant message, then settles
//   hang         starts a run, ignores abort, exits on stdin EOF
//   hang-hard    starts a run, ignores abort, stdin EOF and SIGTERM
//   hang-orphan  starts a "shell" with a long-lived child; abort kills only the shell (as Pi's
//                bash tool does on Windows), orphaning the child
//   hang-msys    like hang-orphan, but the shell is Git Bash (FAKE_PI_BASH) running `sleep`, whose
//                Windows parent link is lost at fork/exec, exactly as with Pi's bash tool
//   exit-early   prints an error to stderr and exits 3 before reading stdin
//   exit-split-stderr  writes one multibyte character across two stderr writes, then exits 3

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

const scenario = process.env.FAKE_PI_SCENARIO;
// Without a scenario (e.g. collected by a bare `node --test` glob) do nothing.
if (!scenario) process.exit(0);

const logPath = process.env.FAKE_PI_LOG;
const log = (kind, data = {}) => {
  if (logPath) fs.appendFileSync(logPath, `${JSON.stringify({ kind, t: Date.now(), ...data })}\n`);
};
const write = (data) => new Promise((resolve) => process.stdout.write(data, resolve));
const emit = (record) => write(`${JSON.stringify(record)}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

log("argv", { argv: process.argv.slice(2), cwd: process.cwd() });
log("env", { mark: process.env.FAKE_PI_MARK ?? null });

if (scenario === "exit-early") {
  process.stderr.write("Error: Unknown option: --harness-mode\n");
  process.exit(3);
}

if (scenario === "exit-split-stderr") {
  const bytes = Buffer.from("Error: café-flag\n", "utf8");
  const cut = bytes.indexOf(0xc3) + 1; // inside the two-byte é
  fs.writeSync(2, bytes.subarray(0, cut));
  // Block long enough that the parent reads the first chunk on its own.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  fs.writeSync(2, bytes.subarray(cut));
  process.exit(3);
}

const usage = (input, output, cacheRead, cacheWrite, total) => ({
  input,
  output,
  cacheRead,
  cacheWrite,
  totalTokens: input + output + cacheRead + cacheWrite,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
});
const assistant = (provider, model, content, u, stopReason = "stop", extra = {}) => ({
  role: "assistant",
  content: typeof content === "string" ? [{ type: "text", text: content }] : content,
  api: "fake-api",
  provider,
  model,
  usage: u,
  stopReason,
  timestamp: Date.now(),
  ...extra,
});

const uiWaiters = new Map();
const ask = (request) =>
  new Promise((resolve) => {
    uiWaiters.set(request.id, resolve);
    emit({ type: "extension_ui_request", ...request });
  });

const scenarios = {
  async full(prompt) {
    await emit({ type: "agent_start" });
    await emit({ type: "turn_start" });
    await emit({ type: "message_start", message: { role: "user", content: prompt.message, timestamp: Date.now() } });
    await emit({ type: "extension_ui_request", id: "n-1", method: "notify", message: "budget 1% used", notifyType: "info" });
    await emit({ type: "extension_ui_request", id: "st-1", method: "setStatus", statusKey: "subq-router", statusText: "auto→subq/subq-savant-1.4" });
    const confirm = await ask({ id: "c-1", method: "confirm", title: "Allow rm -rf?", message: "bash wants to run: rm -rf build/" });
    const select = await ask({ id: "sel-1", method: "select", title: "Pick a target", options: ["a", "b"] });
    const input = await ask({ id: "in-1", method: "input", title: "Enter a value", placeholder: "..." });
    const editor = await ask({ id: "ed-1", method: "editor", title: "Edit text", prefill: "x" });
    log("ui-answers", { confirm, select, input, editor });

    await emit({ type: "message_start", message: assistant("subq", "subq-savant-1.4", [], usage(0, 0, 0, 0, 0), "pending") });
    await emit({
      type: "message_update",
      usage: usage(100, 5, 5, 1, 0),
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Step one line two" },
    });
    const toolArgs = { path: "hello.txt", content: "hi\n" };
    await emit({
      type: "message_end",
      message: assistant(
        "subq",
        "subq-savant-1.4",
        [
          { type: "text", text: "Step one line two" },
          { type: "toolCall", id: "call-1", name: "write", arguments: toolArgs },
        ],
        usage(100, 20, 5, 1, 0.001),
        "toolUse",
      ),
    });
    await emit({ type: "tool_execution_start", toolCallId: "call-1", toolName: "write", args: toolArgs });
    fs.writeFileSync(path.join(process.cwd(), "hello.txt"), "hi\n");
    await emit({
      type: "tool_execution_end",
      toolCallId: "call-1",
      toolName: "write",
      result: { content: [{ type: "text", text: "wrote hello.txt" }], details: {} },
      isError: false,
      durationMs: 3,
    });
    await emit({ type: "turn_end", message: {}, toolResults: [] });

    // Final message, written in two chunks split inside the UTF-8 bytes of U+2028.
    const final = assistant("anthropic", "claude-sonnet-5-5", "Done. Created hello.txt ok", usage(200, 40, 50, 0, 0.002));
    const bytes = Buffer.from(`${JSON.stringify({ type: "message_end", message: final })}\n`, "utf8");
    const cut = bytes.indexOf(Buffer.from(" ", "utf8")) + 1;
    await write(bytes.subarray(0, cut));
    await sleep(60);
    await write(bytes.subarray(cut));
    await emit({ type: "turn_end", message: final, toolResults: [] });
    await emit({ type: "agent_end", messages: [], willRetry: false });
    await emit({ type: "agent_settled", aborted: false });
    log("emitted", { what: "agent_settled" });
  },

  async "late-settle"() {
    await emit({ type: "agent_start" });
    await emit({
      type: "message_end",
      message: assistant("subq", "subq-savant-1.4", [], usage(10, 1, 0, 0, 0.0001), "error", { errorMessage: "529 overloaded" }),
    });
    await emit({ type: "agent_end", messages: [], willRetry: true });
    log("emitted", { what: "agent_end" });
    await emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 800, errorMessage: "529 overloaded" });
    await sleep(800);
    await emit({ type: "agent_start" });
    await emit({ type: "message_end", message: assistant("subq", "subq-savant-1.4", "final answer after agent_end", usage(10, 2, 0, 0, 0.0002)) });
    await emit({ type: "auto_retry_end", success: true, attempt: 2 });
    await emit({ type: "agent_end", messages: [], willRetry: false });
    await sleep(300);
    await emit({ type: "agent_settled", aborted: false });
    log("emitted", { what: "agent_settled" });
  },

  async quick() {
    await emit({ type: "agent_start" });
    await emit({ type: "message_end", message: assistant("subq", "subq-savant-1.4", "quick done", usage(1, 1, 0, 0, 0)) });
    await emit({ type: "agent_end", messages: [], willRetry: false });
    await emit({ type: "agent_settled", aborted: false });
  },

  async hang() {
    await emit({ type: "agent_start" });
  },

  async "hang-hard"() {
    await emit({ type: "agent_start" });
  },

  async "hang-orphan"() {
    await emit({ type: "agent_start" });
    // detached: a non-detached child of a Node process sits in libuv's kill-on-close job and
    // would die with the "shell"; a real shell's children (e.g. Git Bash's sleep.exe) do not.
    const shellSource = [
      'const { spawn } = require("node:child_process");',
      'const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", detached: true });',
      'process.stdout.write(c.pid + "\\n");',
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const shell = spawn(process.execPath, ["-e", shellSource], { stdio: ["ignore", "pipe", "ignore"] });
    const grandchildPid = await new Promise((resolve) => shell.stdout.once("data", (d) => resolve(Number(String(d).trim()))));
    orphanShell = shell;
    log("spawned", { shellPid: shell.pid, grandchildPid });
  },

  async "hang-msys"() {
    await emit({ type: "agent_start" });
    const shell = spawn(process.env.FAKE_PI_BASH, ["-c", "sleep 60 & cat /proc/$!/winpid; wait"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    const grandchildPid = await new Promise((resolve) => shell.stdout.once("data", (d) => resolve(Number(String(d).trim()))));
    orphanShell = shell;
    log("spawned", { shellPid: shell.pid, grandchildPid });
  },
};

let orphanShell = null;

if (scenario === "hang-hard") {
  process.on("SIGTERM", () => log("signal", { signal: "SIGTERM" }));
  setInterval(() => {}, 1_000);
}

function onRecord(record) {
  log("in", { record });
  switch (record.type) {
    case "get_state":
      if (scenario === "state-fails") {
        emit({ id: record.id, type: "response", command: "get_state", success: false, error: "no session yet" });
        break;
      }
      emit({
        id: record.id,
        type: "response",
        command: "get_state",
        success: true,
        data: {
          model: { provider: "fake", id: "fake-model" },
          thinkingLevel: "medium",
          isStreaming: false,
          sessionFile: "/fake/session.jsonl",
          sessionId: "fake-session",
        },
      });
      break;
    case "prompt":
      if (scenario === "handled-prompt") {
        emit({ id: record.id, type: "response", command: "prompt", success: true, data: { disposition: "handled" } });
        break;
      }
      if (scenario === "reject-prompt") {
        emit({ id: record.id, type: "response", command: "prompt", success: false, error: "model not found" });
        break;
      }
      emit({ id: record.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }).then(() =>
        scenarios[scenario](record),
      );
      break;
    case "abort":
      if (scenario === "hang-orphan" || scenario === "hang-msys") {
        orphanShell?.kill(); // kills the shell only; its child lives on
        emit({ id: record.id, type: "response", command: "abort", success: true })
          .then(() => emit({ type: "agent_end", messages: [], willRetry: false }))
          .then(() => emit({ type: "agent_settled", aborted: true }));
        return;
      }
      if (scenario.startsWith("hang")) return; // simulate a stuck run
      emit({ id: record.id, type: "response", command: "abort", success: true });
      break;
    case "extension_ui_response": {
      const waiter = uiWaiters.get(record.id);
      if (waiter) {
        uiWaiters.delete(record.id);
        waiter(record);
      }
      break;
    }
    default:
      emit({ id: record.id, type: "response", command: record.type, success: false, error: `Unknown command: ${record.type}` });
  }
}

scenarios["state-fails"] = scenarios.quick; // same prompt flow; only get_state differs

const decoder = new StringDecoder("utf8");
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += decoder.write(chunk);
  let nl;
  while ((nl = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    if (line.trim()) onRecord(JSON.parse(line));
  }
});
process.stdin.on("end", () => {
  log("stdin-end");
  if (scenario === "hang-hard") return;
  setTimeout(() => process.exit(0), 20);
});

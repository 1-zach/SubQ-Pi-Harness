import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import {
  checkSyntax,
  decideSyntax,
  EditSyntaxGate,
  isSyntaxFailure,
  lazyWriteNote,
  numberedExcerpt,
  parseSyntaxCheckMode,
  placeholderLine,
  resolveToolPath,
  revertMessage,
  syntaxLanguage,
  workerTypeScriptParser,
  type RunResult,
  type SyntaxCheckResult,
  type SyntaxFailure,
  type TypeScriptReply,
} from "../src/runtime/syntax-check.ts";

const failed = (result: SyntaxCheckResult): SyntaxFailure => {
  assert.ok(isSyntaxFailure(result), `expected a failure, got ${JSON.stringify(result)}`);
  return result;
};
const skippedWhy = (result: SyntaxCheckResult): string => {
  assert.ok("skipped" in result, `expected a skip, got ${JSON.stringify(result)}`);
  return result.skipped;
};
/** A runner that answers from a script and records what it was asked to run. */
const scripted = (...answers: RunResult[]) => {
  const calls: string[] = [];
  const run = (command: string, args: readonly string[]): RunResult => {
    calls.push([command, ...args.filter((a) => a.startsWith("-") && a.length < 4)].join(" "));
    return answers.shift() as RunResult;
  };
  return { calls, run };
};
const answer = (reply: TypeScriptReply | undefined) => () => reply;

test("the knob: warn and reject turn it on, anything else is off", () => {
  assert.equal(parseSyntaxCheckMode("warn"), "warn");
  assert.equal(parseSyntaxCheckMode(" REJECT "), "reject");
  for (const off of [undefined, null, "", "off", "on", "1", true, 0]) assert.equal(parseSyntaxCheckMode(off), "off", String(off));
});

test("each extension gets its checker; JSX and everything else get none", () => {
  assert.equal(syntaxLanguage(path.join("src", "a.ts")), "typescript");
  assert.equal(syntaxLanguage("types.d.mts"), "typescript");
  assert.equal(syntaxLanguage("A.CTS"), "typescript");
  assert.equal(syntaxLanguage("a.js"), "javascript");
  assert.equal(syntaxLanguage("a.mjs"), "javascript");
  assert.equal(syntaxLanguage("a.cjs"), "javascript");
  assert.equal(syntaxLanguage("package.json"), "json");
  assert.equal(syntaxLanguage("a.py"), "python");
  assert.equal(syntaxLanguage("a.sh"), "shell");
  assert.equal(syntaxLanguage("a.bash"), "shell");
  for (const none of ["a.tsx", "a.jsx", "main.go", "Makefile", "README.md"]) assert.equal(syntaxLanguage(none), undefined, none);
  assert.match(skippedWhy(checkSyntax("App.tsx", "export const A = () => <div/>;")), /no syntax checker for 'App\.tsx'/);
});

test("TypeScript: valid code passes, enums and namespaces included; an error has its line", () => {
  const valid = "export const a: number = 1;\nenum E { A }\nnamespace N { export const x = 1; }\nclass P { constructor(private x: number) {} }\n";
  assert.deepEqual(checkSyntax("a.ts", valid), { ok: true });
  const bad = failed(checkSyntax("a.ts", "const a = 1;\nconst b = ;\n"));
  assert.equal(bad.line, 2);
  if (bad.column !== undefined) assert.equal(bad.column, 11, "the caret sits under the ';'");
  assert.match(bad.message, /expected/i);
  assert.equal(failed(checkSyntax("a.mts", "const a = 1;\r\nconst b = ;\r\n")).line, 2, "CRLF counts lines the same");
  assert.equal(failed(checkSyntax("a.cts", "enum E { A }\nconst b = ;\n")).line, 2, "an enum before the error does not hide it");
});

test("TypeScript parser replies map to ok, failure and skip", () => {
  const text = "const a = 1;\nconst b = ;\n";
  const syntax = (stack: string): TypeScriptReply => ({ parsed: false, code: "ERR_INVALID_TYPESCRIPT_SYNTAX", name: "SyntaxError", message: "Expression\n expected", stack });
  assert.deepEqual(checkSyntax("a.ts", text, { typescript: answer({ parsed: false, code: "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX", name: "SyntaxError", message: "enum", stack: "" }) }), { ok: true });
  assert.match(skippedWhy(checkSyntax("a.ts", text, { typescript: answer({ parsed: false, code: "ERR_INTERNAL_ASSERTION", name: "Error", message: "memory access out of bounds\nThis is caused by", stack: "" }) })), /^the TypeScript parser failed: memory access out of bounds This/);
  assert.match(skippedWhy(checkSyntax("a.ts", text, { typescript: answer(undefined) })), /did not answer in time/);
  assert.match(skippedWhy(checkSyntax("a.ts", text, { typescript: null })), /no TypeScript parser/);
  // The location comes from the stack: the header line, and the caret only under the file's own line.
  assert.deepEqual(checkSyntax("a.ts", text, { typescript: answer(syntax("syntax-check-input:2\nconst a = 1;\nconst b = ;\n          ^\n\nSyntaxError: x")) }), { ok: false, message: "Expression expected", line: 2, column: 11 });
  assert.deepEqual(checkSyntax("a.ts", text, { typescript: answer(syntax("syntax-check-input:2\nconst b = ;\n      ^\n")) }), { ok: false, message: "Expression expected", line: 2, column: 7 });
  assert.deepEqual(checkSyntax("a.ts", "\tconst b = ;\n", { typescript: answer(syntax("syntax-check-input:1\n    const b = ;\n              ^\n")) }), { ok: false, message: "Expression expected", line: 1 }, "an expanded tab hides the column");
  assert.deepEqual(checkSyntax("a.ts", text, { typescript: answer(syntax("syntax-check-input:99\nnope\n")) }), { ok: false, message: "Expression expected", line: 99 });
  assert.deepEqual(checkSyntax("a.ts", text, { typescript: answer(syntax("SyntaxError: Expression expected\n    at parse")) }), { ok: false, message: "Expression expected" });
});

test("the TypeScript parser lives in a worker: a stack overflow there is a skip, and the next check still works", () => {
  const deep = `export const x = ${"[".repeat(100_000)}${"]".repeat(100_000)};\n`;
  assert.ok(!isSyntaxFailure(checkSyntax("deep.ts", deep)), "valid code is never a failure");
  assert.deepEqual(checkSyntax("after.ts", "const a: number = 1;\n"), { ok: true });
  assert.equal(failed(checkSyntax("after.ts", "const a = ;\n")).line, 1);
  // V8 overflows on it too, with a RangeError: not the file's fault either.
  assert.match(skippedWhy(checkSyntax("deep.cjs", deep.replace("export const x", "module.exports"))), /^V8 could not parse it: RangeError/);
});

test("a worker that does not answer in time is retired; the next call gets a fresh one", () => {
  // A megabyte cannot be parsed in 0 ms.
  assert.equal(workerTypeScriptParser("export const x = 1;\n".repeat(50_000), 0), undefined);
  assert.deepEqual(workerTypeScriptParser("const a: number = 1;\n"), { parsed: true });
});

test("CommonJS is parsed by V8 itself, with the exact column after tabs", () => {
  assert.deepEqual(checkSyntax("a.cjs", "if (!module.parent) return;\nmodule.exports = 010;\n"), { ok: true }, "top-level return and sloppy octal are CommonJS");
  const bad = failed(checkSyntax("a.cjs", "const a = 1;\n\t\tconst b = ;\n"));
  assert.equal(bad.line, 2);
  assert.equal(bad.column, 13);
  assert.match(bad.message, /Unexpected token ';'/);
  assert.match(failed(checkSyntax("a.cjs", "import x from 'y';\n")).message, /Cannot use import statement outside a module/, "a .cjs file is never a module");
});

test(".js follows Node's module detection; .mjs is always a module", () => {
  assert.deepEqual(checkSyntax("a.js", "module.exports = 1;\n"), { ok: true });
  assert.deepEqual(checkSyntax("a.js", "import x from 'y';\nexport const z = await x;\n"), { ok: true });
  assert.deepEqual(checkSyntax("a.js", "const require = () => 1;\nexport default require;\n"), { ok: true }, "a module may declare require");
  assert.equal(failed(checkSyntax("a.js", "import x from 'y';\nexport const z = ;\n")).line, 2);
  const cjs = failed(checkSyntax("a.js", "const a = 1;\nconst b = ;\n"));
  assert.deepEqual([cjs.line, cjs.column], [2, 11]);
  assert.deepEqual(checkSyntax("a.mjs", "export const a = 1;\n"), { ok: true });
  assert.equal(failed(checkSyntax("a.mjs", "export const a = ;\n")).line, 1);
  assert.ok(isSyntaxFailure(checkSyntax("a.mjs", "return 1;\n")), "module code is strict code: no top-level return");
  assert.match(skippedWhy(checkSyntax("a.mjs", "export const a = 1;\n", { typescript: null })), /no ES module parser/);
  assert.match(skippedWhy(checkSyntax("a.js", "export const a = 1;\n", { typescript: null })), /no ES module parser/);
});

test("JSX and Flow are skipped, not judged", () => {
  assert.equal(skippedWhy(checkSyntax("App.js", "import React from 'react';\nexport const App = () => <div>hi</div>;\n")), "looks like JSX");
  assert.equal(skippedWhy(checkSyntax("App.cjs", "module.exports = () => <App />;\n")), "looks like JSX");
  assert.equal(skippedWhy(checkSyntax("f.js", "// @flow\nfunction f(x: number): string { return ''; }\n")), "Flow-annotated JavaScript");
  assert.ok(isSyntaxFailure(checkSyntax("a.js", "if (a <) b();\n")), "a stray '<' is no tag");
});

test("JSON: JSON.parse, with the line and column from the error position", () => {
  assert.deepEqual(checkSyntax("p.json", '{\n  "a": 1\n}\n'), { ok: true });
  assert.deepEqual(checkSyntax("p.json", '\uFEFF{"a": 1}'), { ok: true }, "a BOM is not an error");
  const trailing = failed(checkSyntax("p.json", '{\r\n  "a": 1,\r\n}\r\n'));
  assert.deepEqual([trailing.line, trailing.column], [3, 1]);
  assert.doesNotMatch(trailing.message, /\(line \d/, "the location is not said twice");
  const empty = failed(checkSyntax("p.json", ""));
  assert.deepEqual([empty.line, empty.column], [1, 1]);
  const token = failed(checkSyntax("p.json", '{\n  "a": undefined\n}'));
  assert.match(token.message, /^Unexpected token 'u', "\{ "a": undefined \}" is not valid JSON$/, "one line");
  assert.equal(token.line, undefined, "no position in that message");
  for (const jsonc of ["tsconfig.json", "tsconfig.build.json", path.join("x", ".vscode", "settings.json"), "jsconfig.json", ".devcontainer.json"]) {
    assert.match(skippedWhy(checkSyntax(jsonc, "{ // comment\n}")), /JSON with comments/, jsonc);
  }
});

test("Python: python3, else python; a missing interpreter or the Store stub is a skip", () => {
  const ok = scripted({ status: 0, stdout: 'SYNTAX-CHECK {"ok": true, "python": "3.12.3"}\n', stderr: "" });
  assert.deepEqual(checkSyntax("a.py", "x = 1\n", { run: ok.run }), { ok: true });
  assert.deepEqual(ok.calls, ["python3 -I -S -c"]);
  const stub = scripted(
    { status: 9009, stdout: "", stderr: "Python was not found; run without arguments to install from the Microsoft Store" },
    { status: 0, stdout: 'SYNTAX-CHECK {"ok": false, "message": "invalid syntax", "line": 2, "column": 7, "python": "3.10.12"}\n', stderr: "" },
  );
  assert.deepEqual(checkSyntax("a.py", "x = 1\ny = = 2\n", { run: stub.run }), { ok: false, message: "invalid syntax (python 3.10.12)", line: 2, column: 7 });
  assert.deepEqual(stub.calls, ["python3 -I -S -c", "python -I -S -c"]);
  const none = scripted({ status: null, error: new Error("spawn python3 ENOENT") }, { status: null, error: new Error("spawn python ENOENT") });
  assert.match(skippedWhy(checkSyntax("a.py", "x = 1\n", { run: none.run })), /no python3 or python/);
  const slow = scripted({ status: null, stdout: "", error: Object.assign(new Error("spawnSync python3 ETIMEDOUT"), { code: "ETIMEDOUT" }) });
  assert.equal(skippedWhy(checkSyntax("a.py", "x = 1\n", { run: slow.run })), "python3 timed out");
  assert.deepEqual(slow.calls, ["python3 -I -S -c"], "a timeout does not try the next name");
  const nul = scripted({ status: 0, stdout: `SYNTAX-CHECK {"ok": false, "message": "${"x".repeat(300)}", "line": null, "column": null, "python": "3.12.3"}` });
  const long = failed(checkSyntax("a.py", "x = 1\0\n", { run: nul.run }));
  assert.equal(long.message.length, 240);
  assert.ok(long.message.endsWith("…"));
  assert.equal(long.line, undefined);
});

test("Python, for real when an interpreter is installed", (t) => {
  const probe = checkSyntax("probe.py", "x = 1\n");
  if ("skipped" in probe) return t.skip(`no Python here: ${probe.skipped}`);
  assert.deepEqual(probe, { ok: true });
  assert.deepEqual(checkSyntax("a.py", "# -*- coding: utf-8 -*-\r\nname = f'{1 + 1}é'\r\n"), { ok: true });
  const bad = failed(checkSyntax("a.py", "def f(x):\r\n    return x +\r\n"));
  assert.equal(bad.line, 2);
  assert.match(bad.message, /\(python 3\.\d+/);
  assert.equal(failed(checkSyntax("a.py", Buffer.from("x = 1\0\n"))).line, undefined, "a null byte has no line");
});

test("shell: bash -n; a missing bash is a skip", () => {
  assert.deepEqual(checkSyntax("a.sh", "echo hi\n", { run: scripted({ status: 0, stdout: "", stderr: "" }).run }), { ok: true });
  const bad = scripted({ status: 2, stdout: "", stderr: "bash: line 2: syntax error near unexpected token `fi'\nbash: line 2: `fi'\n" });
  assert.deepEqual(checkSyntax("a.bash", "echo hi\nfi\n", { run: bad.run }), { ok: false, message: "syntax error near unexpected token `fi'", line: 2 });
  assert.deepEqual(bad.calls, ["bash -O -n"]);
  assert.match(skippedWhy(checkSyntax("a.sh", "echo\n", { run: scripted({ status: null, error: new Error("spawnSync bash ENOENT") }).run })), /bash -n did not run \(spawnSync bash ENOENT\)/);
  assert.match(skippedWhy(checkSyntax("a.sh", "echo\n", { run: scripted({ status: 1, stdout: "", stderr: "something else" }).run })), /bash -n did not run \(exit 1\)/);
});

test("shell, for real when bash is installed", (t) => {
  const probe = checkSyntax("probe.sh", "echo ok\n");
  if ("skipped" in probe) return t.skip(`no bash here: ${probe.skipped}`);
  assert.deepEqual(probe, { ok: true });
  assert.deepEqual(checkSyntax("glob.sh", "shopt -s extglob\ncase $1 in\n  @(a|b)) echo ab ;;\nesac\n"), { ok: true }, "extglob patterns parse");
  const bad = failed(checkSyntax("a.sh", "echo ok\nfi\n"));
  assert.equal(bad.line, 2);
  assert.match(bad.message, /syntax error/);
});

test("a checker that throws is a skip, never a failure", () => {
  const run = () => {
    throw new Error("boom");
  };
  assert.equal(skippedWhy(checkSyntax("a.py", "x = 1\n", { run })), "the checker failed: Error: boom");
});

test("the rule: reject only an error the edit introduced", () => {
  const ok = { ok: true } as const;
  const bad: SyntaxFailure = { ok: false, message: "x", line: 1 };
  const skip = { skipped: "no python" };
  assert.deepEqual(decideSyntax("reject", ok, bad), { action: "revert", failure: bad, was: "ok" });
  assert.deepEqual(decideSyntax("warn", ok, bad), { action: "warn", failure: bad, was: "ok" });
  assert.deepEqual(decideSyntax("reject", bad, bad), { action: "warn", failure: bad, was: "failing" });
  assert.deepEqual(decideSyntax("reject", undefined, bad), { action: "warn", failure: bad, was: "new-file" });
  assert.deepEqual(decideSyntax("reject", skip, bad), { action: "warn", failure: bad, was: "unchecked" });
  assert.deepEqual(decideSyntax("off", ok, bad), { action: "none" });
  assert.deepEqual(decideSyntax("reject", ok, ok), { action: "none" });
  assert.deepEqual(decideSyntax("reject", ok, skip), { action: "none" });
});

test("the excerpt numbers lines, marks the error line and puts a caret under the column", () => {
  const text = "one\r\ntwo\r\n\t\tthree();\r\nfour\r\nfive\r\n";
  assert.equal(numberedExcerpt(text, 3, 9, 1), ["  2 | two", "> 3 | \t\tthree();", "    | \t\t      ^", "  4 | four"].join("\n"));
  assert.equal(numberedExcerpt(text, 1, undefined, 1), ["> 1 | one", "  2 | two"].join("\n"));
  const long = numberedExcerpt(`${"a".repeat(300)}\n`, 1, 250, 0);
  assert.equal(long, `> 1 | ${"a".repeat(200)}…`, "a long line is cut and the far caret dropped");
  assert.equal(numberedExcerpt("x\n".repeat(12), 10, 1, 1).split("\n")[0], "   9 | x", "numbers are padded to the widest");
});

test("the revert message names the place, shows the lines and says the file is back", () => {
  const text = "a\nb = ;\nc\n";
  assert.equal(
    revertMessage("src/b.ts", { ok: false, message: "Expression expected", line: 2, column: 5 }, text),
    ["EDIT REVERTED (syntax check): src/b.ts:2:5 Expression expected", "  1 | a", "> 2 | b = ;", "    |     ^", "  3 | c", "  4 | ", "The file is back to its previous content. Fix the edit and retry."].join("\n"),
  );
  assert.equal(revertMessage("p.json", { ok: false, message: "Unexpected token" }, "{"), "EDIT REVERTED (syntax check): p.json Unexpected token\nThe file is back to its previous content. Fix the edit and retry.");
});

test("tool paths resolve the way Pi's tools resolve them", () => {
  const cwd = path.join(os.tmpdir(), "proj");
  assert.equal(resolveToolPath(cwd, "src/a.ts"), path.join(cwd, "src", "a.ts"));
  assert.equal(resolveToolPath(cwd, "@src/a.ts"), path.join(cwd, "src", "a.ts"));
  assert.equal(resolveToolPath(cwd, "~/notes/a.py"), path.join(os.homedir(), "notes", "a.py"));
  const abs = path.join(os.tmpdir(), "abs.ts");
  assert.equal(resolveToolPath(cwd, abs), abs);
});

test("a lazy placeholder is a line that stands in for code and was not there before", () => {
  assert.equal(placeholderLine("a\n  // ... existing code ...\r\nb", "a\nb"), "// ... existing code ...");
  assert.equal(placeholderLine("# rest of the file unchanged\n", ""), "# rest of the file unchanged");
  assert.equal(placeholderLine("... (unchanged)\n", ""), "... (unchanged)");
  assert.equal(placeholderLine("<!-- … previous content … -->\n", ""), "<!-- … previous content … -->");
  assert.equal(placeholderLine("// ... existing code ...\n", "// ... existing code ...\n"), undefined, "it was in the file already");
  assert.equal(placeholderLine("// TODO ...\n", ""), undefined, "an ellipsis alone is no placeholder");
  assert.equal(placeholderLine(`// ... existing ${"x".repeat(200)}\n`, ""), undefined, "too long to be a placeholder");
  assert.equal(placeholderLine("const a = 1; // unchanged ...\n", ""), undefined, "code first");
  const before = Buffer.from("line of real code\n".repeat(20));
  assert.match(String(lazyWriteNote("a.py", before, Buffer.from("x = 1\n# ... rest of the file unchanged\n"))), /^LAZY WRITE\? a\.py shrank from 360 to 39 bytes and contains the placeholder "# \.\.\. rest of the file unchanged"/);
  assert.equal(lazyWriteNote("a.py", before, Buffer.from(`${"y".repeat(300)}\n# ... existing code ...\n`)), undefined, "not shrunk below 70%");
  assert.equal(lazyWriteNote("a.py", before, Buffer.from("x = 1\n")), undefined, "shrunk, but no placeholder");
});

// ---- the gate, on real files ----------------------------------------------

const project = (t: TestContext): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syntax-gate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const done = (toolName: string, toolCallId: string, file: string, isError = false) => ({ toolName, toolCallId, input: { path: file }, isError });

test("reject: an edit that breaks a file which parsed is undone byte for byte", (t) => {
  const cwd = project(t);
  const file = path.join(cwd, "src.ts");
  const original = Buffer.from("\uFEFFexport const a: number = 1;\r\nexport const b = 2;\r\n", "utf8");
  fs.writeFileSync(file, original);
  const gate = new EditSyntaxGate("reject");
  gate.beforeEdit("e1", "edit", { path: "src.ts" }, cwd);
  fs.writeFileSync(file, "\uFEFFexport const a: number = 1;\r\nexport const b = ;\r\n"); // what the edit tool wrote
  const out = gate.afterResult(done("edit", "e1", "src.ts"), cwd);
  assert.ok(out && "revert" in out, JSON.stringify(out));
  assert.match(out.revert, /^EDIT REVERTED \(syntax check\): src\.ts:2(:\d+)? \S/);
  assert.match(out.revert, /^> 2 \| export const b = ;$/m);
  assert.match(out.revert, /The file is back to its previous content\. Fix the edit and retry\.$/);
  assert.ok(fs.readFileSync(file).equals(original), "the exact old bytes, BOM and CRLF included");
  // The snapshot is spent: a second result for the same call finds none.
  fs.writeFileSync(file, "export const b = ;\n");
  assert.match(JSON.stringify(gate.afterResult(done("edit", "e1", "src.ts"), cwd)), /a new file/);
});

test("warn keeps the broken edit and says whether this edit caused it", (t) => {
  const cwd = project(t);
  fs.writeFileSync(path.join(cwd, "p.json"), '{"a": 1}\n');
  const gate = new EditSyntaxGate("warn");
  gate.beforeEdit("w1", "write", { path: "p.json" }, cwd);
  fs.writeFileSync(path.join(cwd, "p.json"), '{\n  "a": 1,\n}\n');
  const out = gate.afterResult(done("write", "w1", "p.json"), cwd) as { note: string };
  const [head, ...excerpt] = out.note.split("\n");
  assert.match(String(head), /^SYNTAX CHECK: p\.json:3:1 \S.* \(this edit introduced it; the edit was kept\)$/);
  assert.deepEqual(excerpt, ['  2 |   "a": 1,', "> 3 | }", "    | ^", "  4 | "]);
  assert.equal(fs.readFileSync(path.join(cwd, "p.json"), "utf8"), '{\n  "a": 1,\n}\n', "warn never touches the file");
  // An error without a position is one line.
  fs.writeFileSync(path.join(cwd, "q.json"), '{"a": 1}');
  gate.beforeEdit("w2", "edit", { path: "q.json" }, cwd);
  fs.writeFileSync(path.join(cwd, "q.json"), '{"a": undefined}');
  assert.match(String((gate.afterResult(done("edit", "w2", "q.json"), cwd) as { note: string }).note), /^SYNTAX CHECK: q\.json Unexpected token 'u'[^\n]* \(this edit introduced it; the edit was kept\)$/);
});

test("reject keeps a new file, a file that was already broken, and a file two edits touched at once", (t) => {
  const cwd = project(t);
  const gate = new EditSyntaxGate("reject");
  const file = path.join(cwd, "p.json");
  // New: nothing to go back to.
  gate.beforeEdit("n1", "write", { path: "p.json" }, cwd);
  fs.writeFileSync(file, "{");
  assert.match(JSON.stringify(gate.afterResult(done("write", "n1", "p.json"), cwd)), /\(a new file; the edit was kept\)/);
  // Already broken: the error is not this edit's.
  gate.beforeEdit("b1", "edit", { path: "p.json" }, cwd);
  fs.writeFileSync(file, "{]");
  assert.match(JSON.stringify(gate.afterResult(done("edit", "b1", "p.json"), cwd)), /the file failed this check before the edit too; the edit was kept/);
  assert.equal(fs.readFileSync(file, "utf8"), "{]");
  // Two in-flight edits of one file: either snapshot predates the other edit.
  fs.writeFileSync(file, "{}");
  gate.beforeEdit("c1", "edit", { path: "p.json" }, cwd);
  gate.beforeEdit("c2", "edit", { path: path.join(cwd, "p.json") }, cwd);
  fs.writeFileSync(file, "{,}");
  assert.match(JSON.stringify(gate.afterResult(done("edit", "c1", "p.json"), cwd)), /the previous content could not be checked/);
  assert.match(JSON.stringify(gate.afterResult(done("edit", "c2", "p.json"), cwd)), /the previous content could not be checked/);
  assert.equal(fs.readFileSync(file, "utf8"), "{,}");
});

test("a restore that fails leaves a note, not an exception", (t) => {
  const cwd = project(t);
  fs.writeFileSync(path.join(cwd, "a.json"), "{}");
  const gate = new EditSyntaxGate("reject", {
    restore: () => {
      throw new Error("EACCES: permission denied");
    },
  });
  gate.beforeEdit("r1", "edit", { path: "a.json" }, cwd);
  fs.writeFileSync(path.join(cwd, "a.json"), "{");
  assert.match(JSON.stringify(gate.afterResult(done("edit", "r1", "a.json"), cwd)), /this edit introduced it, and restoring the previous content failed \(Error: EACCES: permission denied\); the edit was kept/);
});

test("the gate stays out of the way: off, failed or other tools, no path, big files, directories, valid edits", (t) => {
  const cwd = project(t);
  const file = path.join(cwd, "a.json");
  fs.writeFileSync(file, "{}");
  const off = new EditSyntaxGate();
  off.beforeEdit("o1", "edit", { path: "a.json" }, cwd);
  fs.writeFileSync(file, "{");
  assert.equal(off.afterResult(done("edit", "o1", "a.json"), cwd), undefined, "off");
  const gate = new EditSyntaxGate("reject", { maxBytes: 64 });
  assert.equal(gate.afterResult(done("edit", "x1", "a.json", true), cwd), undefined, "the tool failed: nothing changed");
  assert.equal(gate.afterResult(done("read", "x2", "a.json"), cwd), undefined, "not a write or edit");
  assert.equal(gate.afterResult({ toolName: "edit", toolCallId: "x3", input: {} }, cwd), undefined, "no path");
  assert.equal(gate.afterResult(done("edit", "x4", "."), cwd), undefined, "a directory");
  fs.writeFileSync(file, `{${" ".repeat(100)}`);
  assert.equal(gate.afterResult(done("edit", "x5", "a.json"), cwd), undefined, "over maxBytes");
  fs.writeFileSync(file, "{}");
  gate.beforeEdit("x6", "edit", { path: "a.json" }, cwd);
  assert.equal(gate.afterResult(done("edit", "x6", "a.json"), cwd), undefined, "a valid edit");
  gate.beforeEdit("x7", "bash", { path: "a.json" }, cwd);
  gate.beforeEdit("x8", "edit", {}, cwd);
  gate.beforeEdit("x9", "edit", { path: "gone.json" }, cwd);
  fs.writeFileSync(path.join(cwd, "notes.md"), "# notes\n");
  gate.beforeEdit("x10", "edit", { path: "notes.md" }, cwd);
  assert.equal(gate.afterResult(done("edit", "x10", "notes.md"), cwd), undefined, "no checker and no placeholder check for an edit");
});

test("a dropped, evicted or mismatched snapshot means no restore", (t) => {
  const cwd = project(t);
  const gate = new EditSyntaxGate("reject");
  for (const name of ["a", "b"]) fs.writeFileSync(path.join(cwd, `${name}.json`), "{}");
  // tool_execution_end of a call that was blocked after our hook.
  gate.beforeEdit("d1", "edit", { path: "a.json" }, cwd);
  gate.drop("d1");
  fs.writeFileSync(path.join(cwd, "a.json"), "{");
  assert.match(JSON.stringify(gate.afterResult(done("edit", "d1", "a.json"), cwd)), /a new file/);
  // A later handler changed the path: the snapshot is of another file.
  gate.beforeEdit("m1", "edit", { path: "b.json" }, cwd);
  assert.match(JSON.stringify(gate.afterResult(done("edit", "m1", "a.json"), cwd)), /a new file/);
  assert.equal(fs.readFileSync(path.join(cwd, "a.json"), "utf8"), "{");
  // At most 32 snapshots: the oldest goes first.
  for (let i = 0; i < 33; i++) {
    fs.writeFileSync(path.join(cwd, `f${i}.json`), "{}");
    gate.beforeEdit(`p${i}`, "edit", { path: `f${i}.json` }, cwd);
  }
  fs.writeFileSync(path.join(cwd, "f0.json"), "{");
  fs.writeFileSync(path.join(cwd, "f32.json"), "{");
  assert.match(JSON.stringify(gate.afterResult(done("edit", "p0", "f0.json"), cwd)), /a new file/);
  assert.ok("revert" in (gate.afterResult(done("edit", "p32", "f32.json"), cwd) ?? {}));
  assert.equal(fs.readFileSync(path.join(cwd, "f32.json"), "utf8"), "{}");
});

test("a write that shrinks a file and leaves a placeholder gets a warning, whatever the language", (t) => {
  const cwd = project(t);
  const file = path.join(cwd, "notes.md");
  fs.writeFileSync(file, "# Notes\n".concat("A real paragraph of notes.\n".repeat(10)));
  const gate = new EditSyntaxGate("reject");
  gate.beforeEdit("l1", "write", { path: "notes.md" }, cwd);
  fs.writeFileSync(file, "# Notes\n<!-- ... rest of the file unchanged ... -->\n");
  assert.match(String((gate.afterResult(done("write", "l1", "notes.md"), cwd) as { note: string }).note), /^LAZY WRITE\? notes\.md shrank from 278 to 52 bytes/);
  // Both notes when the placeholder also broke the syntax.
  fs.writeFileSync(path.join(cwd, "a.json"), JSON.stringify({ name: "x", items: Array.from({ length: 20 }, (_, i) => i) }, null, 2));
  gate.beforeEdit("l2", "write", { path: "a.json" }, cwd);
  fs.writeFileSync(path.join(cwd, "a.json"), '{\n  "name": "x",\n  // ... existing items ...\n}\n');
  const both = gate.afterResult(done("write", "l2", "a.json"), cwd);
  assert.ok(both && "revert" in both, "a JSON file that parsed is restored; the placeholder note is moot");
});

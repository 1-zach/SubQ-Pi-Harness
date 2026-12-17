import assert from "node:assert/strict";
import { test } from "node:test";
import { applyBashTimeout, DEFAULT_BASH_TIMEOUT_SEC, resolveBashTimeoutSec } from "../src/runtime/bash-timeout.ts";

test("the bash timeout setting: default, explicit seconds, off, and junk falls back", () => {
  assert.equal(resolveBashTimeoutSec(undefined), DEFAULT_BASH_TIMEOUT_SEC);
  assert.equal(resolveBashTimeoutSec(""), DEFAULT_BASH_TIMEOUT_SEC);
  assert.equal(resolveBashTimeoutSec(null), DEFAULT_BASH_TIMEOUT_SEC);
  assert.equal(resolveBashTimeoutSec(600), 600);
  assert.equal(resolveBashTimeoutSec("90"), 90);
  for (const off of [0, "0", "off", "OFF", "false", false, "none"]) assert.equal(resolveBashTimeoutSec(off), undefined, String(off));
  assert.equal(resolveBashTimeoutSec("soon"), DEFAULT_BASH_TIMEOUT_SEC);
  assert.equal(resolveBashTimeoutSec(-5), DEFAULT_BASH_TIMEOUT_SEC);
});

test("a bash call without a timeout gets the default; the model's own timeout and other tools are untouched", () => {
  const plain: Record<string, unknown> = { command: "python3 test_fastcdc.py" };
  assert.equal(applyBashTimeout("bash", plain, 1800), true);
  assert.equal(plain.timeout, 1800);
  const own: Record<string, unknown> = { command: "npm test", timeout: 7200 };
  assert.equal(applyBashTimeout("bash", own, 1800), false);
  assert.equal(own.timeout, 7200);
  const read: Record<string, unknown> = { path: "a.ts" };
  assert.equal(applyBashTimeout("read", read, 1800), false);
  assert.equal(read.timeout, undefined);
  const disabled: Record<string, unknown> = { command: "ls" };
  assert.equal(applyBashTimeout("bash", disabled, undefined), false);
  assert.equal(disabled.timeout, undefined);
});

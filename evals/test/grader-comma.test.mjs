import assert from "node:assert/strict";
import { test } from "node:test";
import { grade } from "../lib/graders.mjs";

test("the exact grader ignores the space after a comma", async () => {
  const spec = { type: "exact", expected: "26, 62, 29, 94" };
  assert.equal((await grade(spec, { answer: "ANSWER: 26,62,29,94" })).pass, true);
  assert.equal((await grade(spec, { answer: "ANSWER: 26, 62, 29, 94" })).pass, true);
  assert.equal((await grade(spec, { answer: "ANSWER: 26,62,94,29" })).pass, false, "order still matters");
});

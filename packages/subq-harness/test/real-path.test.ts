import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { realPath } from "../src/runtime/real-path.ts";

function tree(t: any) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "real-path-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const real = path.join(root, "real");
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, "file.txt"), "x");
  try {
    fs.symlinkSync(real, path.join(root, "link"), "dir");
  } catch {
    return undefined;
  }
  return root;
}

test("an existing path resolves through a symlink", (t) => {
  const root = tree(t);
  if (!root) return t.skip("symlinks need privileges here");
  assert.equal(realPath(path.join(root, "link", "file.txt")), fs.realpathSync(path.join(root, "real", "file.txt")));
});

test("a not-yet-created file resolves through its linked parent", (t) => {
  const root = tree(t);
  if (!root) return t.skip("symlinks need privileges here");
  assert.equal(realPath(path.join(root, "link", "new.txt")), path.join(fs.realpathSync(path.join(root, "real")), "new.txt"));
});

test("a plain path stays itself and a relative one becomes absolute", (t) => {
  const root = tree(t);
  if (!root) return t.skip("symlinks need privileges here");
  assert.equal(realPath(root), fs.realpathSync(root));
  assert.equal(realPath("."), process.cwd());
});

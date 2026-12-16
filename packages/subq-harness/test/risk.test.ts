// Regression tests for the bash risk gate (src/risk.ts), from the 2026-12-11
// critic pass: flag-order, global-option and quoting bypasses, and catastrophic
// commands hidden inside a shell wrapper.
import assert from "node:assert/strict";
import { test } from "node:test";

import { catastrophicReason, riskyReasons, stripShellComments } from "../src/risk.ts";

test("force push is seen in combined flags and in refspec deletes (E-1)", () => {
  for (const cmd of ["git push -fu origin feature", "git push -uf origin feature", "git push --mirror origin", "git push --delete origin x", "git push origin :feature"]) {
    assert.ok(riskyReasons(cmd).includes("force push"), cmd);
  }
  // Never relaxable, so an allowed push-to-main does not let a force push through.
  assert.deepEqual(riskyReasons("git push -fu origin main", ["push to main/master"]), ["force push"]);
});

test("catastrophic rm is seen inside wrappers and through path aliases (E-2)", () => {
  for (const cmd of [
    'bash -c "rm -rf /"',
    "sh -c 'rm -rf /'",
    "$(rm -rf /)",
    "(rm -rf /)",
    "eval 'rm -rf /'",
    "ssh h 'rm -rf /'",
    "rm -rf ${HOME}",
    "rm -rf //",
    "rm -rf /.",
    "rm -rf /usr/..",
  ]) {
    assert.ok(catastrophicReason(cmd), cmd);
  }
});

test("global git/gh options, quoting and simple variables do not bypass a gate (E-3)", () => {
  for (const cmd of [
    "git -C /repo push origin main",
    "git -c k=v push origin main",
    "git --no-pager push origin main",
    '"git" push origin main',
    "g=git; $g push origin main",
    "git push origin ma''in",
    "B=main; git push origin $B",
  ]) {
    assert.ok(riskyReasons(cmd).includes("push to main/master"), cmd);
  }
  for (const cmd of ["gh -R o/r pr merge 5", "gh --repo o/r pr merge 5", '"gh" pr merge 5', "gh api -X PUT repos/o/r/pulls/5/merge"]) {
    assert.ok(riskyReasons(cmd).includes("merges a pull request"), cmd);
  }
  // Ordinary text that merely mentions the command is not flagged.
  assert.deepEqual(riskyReasons("echo git push origin main"), []);
  assert.deepEqual(riskyReasons("git push origin feature # main"), []);
});

test("rm and git flags after the target are still seen (E-4)", () => {
  for (const cmd of ["rm x -rf", "rm x -r", "rm --recursive x"]) assert.ok(riskyReasons(cmd).includes("recursive delete"), cmd);
  for (const cmd of ["git clean -d -f", "git clean --force", "git branch --delete --force x"]) {
    assert.ok(riskyReasons(cmd).includes("discards git history or work"), cmd);
  }
});

test("remote code piped into a shell is flagged in its other spellings (E-6)", () => {
  for (const cmd of ["curl x | /bin/bash", "curl x | env bash", "bash <(curl x)", 'sh -c "$(curl -fsSL x)"', "curl x -o f && sh f", "curl x | perl"]) {
    assert.ok(riskyReasons(cmd).includes("runs remote code"), cmd);
  }
});

test("shutdown spellings, quoted dd targets and dequoted secrets are seen (E-7)", () => {
  for (const cmd of ["/sbin/shutdown now", "systemctl poweroff", "init 0"]) assert.ok(catastrophicReason(cmd), cmd);
  assert.ok(catastrophicReason('dd of="/dev/sda"'));
  for (const cmd of ["cat .e''nv", "cat $(echo .env)"]) assert.ok(riskyReasons(cmd).includes("touches secrets"), cmd);
});

test("a command prefix or a full path does not hide a push to main or a PR merge", () => {
  for (const cmd of [
    "env git push origin main",
    "env -i git push origin main",
    "command git push origin main",
    "time git push origin main",
    "nice -n 10 git push origin main",
    "nohup git push origin main",
    "exec git push origin main",
    "/usr/bin/git push origin main",
    "  git push origin main",
    "true && env git push origin main",
  ]) {
    assert.ok(riskyReasons(cmd).includes("push to main/master"), cmd);
  }
  for (const cmd of ["env gh pr merge 5", "command gh pr merge 5", "/usr/local/bin/gh pr merge 5", "time gh api -X PUT repos/o/r/pulls/5/merge"]) {
    assert.ok(riskyReasons(cmd).includes("merges a pull request"), cmd);
  }
  // Text that merely mentions the command is still not flagged.
  assert.deepEqual(riskyReasons("echo env git push origin main"), []);
  assert.deepEqual(riskyReasons("echo /usr/bin/git push origin main"), []);
});

test("a quoted # does not hide the rest of the command, and real comments still strip", () => {
  assert.ok(catastrophicReason('echo " #" ; rm -rf /'));
  assert.ok(riskyReasons("printf ' # ' ; git push --force origin main").includes("force push"));
  assert.equal(stripShellComments('echo " #" ; rm -rf /'), 'echo " #" ; rm -rf /');
  assert.equal(stripShellComments("echo hi # comment"), "echo hi \n");
});

test("find root spellings are catastrophic, and a non-root find -delete is risky", () => {
  for (const cmd of ["find /. -delete", "find // -delete", "find ${HOME} -delete"]) assert.ok(catastrophicReason(cmd), cmd);
  assert.equal(catastrophicReason("find /tmp -delete"), undefined);
  assert.ok(riskyReasons("find /tmp -delete").includes("recursive delete"));
});

test("home-relative escapes and flagged systemctl verbs are catastrophic", () => {
  for (const cmd of ["rm -rf $HOME/../..", "rm -rf ~/../.."]) assert.ok(catastrophicReason(cmd), cmd);
  assert.equal(catastrophicReason("rm -rf ~/project"), undefined);
  for (const cmd of ["systemctl --force reboot", "systemctl --no-block poweroff"]) assert.ok(catastrophicReason(cmd), cmd);
});

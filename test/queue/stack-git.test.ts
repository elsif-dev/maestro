import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createStackGitBoundary } from "../../src/queue/stack-git.ts";
import { tempDir } from "../helpers/tmp.ts";

test("S8: git stack adapter rejects a relative worktree before creating it", t => {
  const root = tempDir("f4-stack-absolute-");
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Test");
  writeFileSync(join(root, "base.txt"), "base\n");
  git(root, "add", "."); git(root, "commit", "-qm", "base");
  const boundary = createStackGitBoundary({ repo: root, mainRef: "main", currentRun: { id: "run", emptySandboxStubs: [] } });
  assert.throws(() => boundary.prepareStack(1, ".maestro/worktrees/merge-queue-stack-1", git(root, "rev-parse", "HEAD^{tree}")));
  assert.equal(git(root, "worktree", "list", "--porcelain").includes("merge-queue-stack-1"), false);
});

function git(root: string, ...args: string[]): string { return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim(); }

test("S3/S5 local adapter records real clean trees, reports conflicts, resets and removes its stack", t => {
  const root = tempDir("stack-git-");
  git(root, "init", "-q", "-b", "main"); git(root, "config", "user.email", "test@example.invalid"); git(root, "config", "user.name", "Test");
  writeFileSync(join(root, "one.txt"), "base\n"); git(root, "add", "."); git(root, "commit", "-qm", "base");
  const baseCommit = git(root, "rev-parse", "HEAD"), baseTree = git(root, "rev-parse", "HEAD^{tree}");
  for (const [branch, file, value] of [["one", "one.txt", "one\n"], ["two", "two.txt", "two\n"], ["conflict", "one.txt", "conflict\n"]]) {
    git(root, "checkout", "-qb", branch); writeFileSync(join(root, file), value); git(root, "add", "."); git(root, "commit", "-qm", branch); git(root, "checkout", "-q", "main");
  }
  const stack = join(root, ".maestro", "worktrees", "merge-queue-stack-12"); mkdirSync(join(root, ".maestro", "worktrees"), { recursive: true });
  const boundary = createStackGitBoundary({ repo: root, mainRef: "main", currentRun: { id: "run", emptySandboxStubs: [] } });
  t.after(() => { try { rmSync(stack, { recursive: true, force: true }); } catch {} });
  boundary.prepareStack(12, stack, baseTree);
  const one = boundary.apply({ id: 1, branch: "one", worktree: root }, stack);
  const two = boundary.apply({ id: 2, branch: "two", worktree: root }, stack);
  assert.equal(one.class, "clean"); assert.equal(two.class, "clean"); assert.notEqual(one.tree, two.tree);
  const stackedHead = git(stack, "rev-parse", "HEAD");
  const conflict = boundary.apply({ id: 3, branch: "conflict", worktree: root }, stack);
  assert.equal(conflict.class, "non_trivial"); assert.deepEqual(conflict.paths, ["one.txt"]);
  assert.equal(git(stack, "rev-parse", "HEAD"), stackedHead);
  boundary.resetStack(12, stack, baseTree);
  assert.equal(git(stack, "rev-parse", "HEAD"), baseCommit);
  const restackedOne = boundary.apply({ id: 1, branch: "one", worktree: root }, stack);
  const restackedTwo = boundary.apply({ id: 2, branch: "two", worktree: root }, stack);
  assert.equal(restackedOne.class, "clean"); assert.equal(restackedTwo.class, "clean");
  assert.equal(restackedOne.tree, one.tree); assert.equal(restackedTwo.tree, two.tree);
  boundary.removeStack(12, stack);
  assert.equal(git(root, "worktree", "list", "--porcelain").includes(stack), false);
});

test("S4 missing local branch fails without fabricating a tree or touching a remote", t => {
  const root = tempDir("stack-git-failure-");
  git(root, "init", "-q", "-b", "main"); git(root, "config", "user.email", "test@example.invalid"); git(root, "config", "user.name", "Test");
  writeFileSync(join(root, "base.txt"), "base\n"); git(root, "add", "."); git(root, "commit", "-qm", "base");
  const baseTree = git(root, "rev-parse", "HEAD^{tree}");
  const stack = join(root, ".maestro", "worktrees", "merge-queue-stack-13");
  mkdirSync(join(root, ".maestro", "worktrees"), { recursive: true });
  const boundary = createStackGitBoundary({ repo: root, mainRef: "main", currentRun: { id: "run", emptySandboxStubs: [] } });
  t.after(() => { try { rmSync(stack, { recursive: true, force: true }); } catch {} });
  boundary.prepareStack(13, stack, baseTree);
  assert.throws(() => boundary.apply({ id: 1, branch: "missing-local-branch", worktree: root }, stack));
  assert.deepEqual(git(root, "remote", "-v"), "");
  assert.equal(git(stack, "rev-parse", "HEAD^{tree}"), baseTree);
});

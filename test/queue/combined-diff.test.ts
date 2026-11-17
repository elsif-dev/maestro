import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { combinedDiffPaths, stackTipTree } from "../../src/queue/combined-diff.ts";
import { initRepo } from "../helpers/git.ts";
import { tempDir } from "../helpers/tmp.ts";

function git(repo: string, ...args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
}

function commit(repo: string, message: string): void {
  git(repo, "add", "--all");
  git(repo, "commit", "-qm", message);
}

test("combined diff reports exact paths between local trees, including spaces", () => {
  const repo = tempDir("combined-diff-");
  initRepo(repo);
  git(repo, "config", "user.email", "test@example.invalid");
  git(repo, "config", "user.name", "Test");
  writeFileSync(join(repo, "modified.txt"), "before\n");
  writeFileSync(join(repo, "removed.txt"), "remove me\n");
  commit(repo, "A");
  const treeA = git(repo, "rev-parse", "HEAD^{tree}");

  writeFileSync(join(repo, "modified.txt"), "after\n");
  writeFileSync(join(repo, "added.txt"), "new file\n");
  writeFileSync(join(repo, "with space.txt"), "spaced name\n");
  unlinkSync(join(repo, "removed.txt"));
  commit(repo, "B");
  const treeB = git(repo, "rev-parse", "HEAD^{tree}");

  assert.equal(stackTipTree(repo), treeB);
  assert.deepEqual(combinedDiffPaths(treeA, treeB, repo), ["added.txt", "modified.txt", "removed.txt", "with space.txt"]);
  assert.deepEqual(combinedDiffPaths(treeB, treeB, repo), []);
});

test("combined diff rejects invalid and nonexistent tree ids and an empty cwd", () => {
  const repo = tempDir("combined-diff-invalid-");
  initRepo(repo);
  assert.throws(() => combinedDiffPaths("invalid", "0".repeat(40), repo), /base tree.*invalid/i);
  assert.throws(() => combinedDiffPaths("0".repeat(40), "invalid", repo), /tip tree.*invalid/i);
  assert.throws(() => combinedDiffPaths("a".repeat(40), "0".repeat(40), repo), /combined diff/i);
  assert.throws(() => combinedDiffPaths("0".repeat(40), "0".repeat(40), ""), /stack worktree/i);
});

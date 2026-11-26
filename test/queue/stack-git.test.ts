import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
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

test("F5 S12: stackCommitAt uses current survivor index after a middle-member removal", async t => {
  const root = tempDir("stack-commit-at-");
  git(root, "init", "-q", "-b", "main"); git(root, "config", "user.email", "test@example.invalid"); git(root, "config", "user.name", "Test");
  writeFileSync(join(root, "base.txt"), "base\n"); git(root, "add", "."); git(root, "commit", "-qm", "base");
  const base = git(root, "rev-parse", "HEAD");
  for (const name of ["first", "middle", "last"]) {
    writeFileSync(join(root, `${name}.txt`), `${name}\n`); git(root, "add", "."); git(root, "commit", "-qm", `original-${name}`);
  }
  git(root, "reset", "--hard", base);
  const commits: string[] = [];
  for (const name of ["first", "last"]) {
    writeFileSync(join(root, `${name}.txt`), `${name}\n`); git(root, "add", "."); git(root, "commit", "-qm", name);
    commits.push(git(root, "rev-parse", "HEAD"));
  }
  const stackGit = await import("../../src/queue/stack-git.ts") as Record<string, unknown>;
  assert.equal(typeof stackGit.stackCommitAt, "function", "F5 stackCommitAt export is required");
  const at = stackGit.stackCommitAt as (path: string, base: string, index: number, env: Record<string, string>) => string;
  const env = { PATH: dirname(execFileSync("which", ["git"], { encoding: "utf8" }).trim()) };
  assert.equal(at(root, base, 1, env), commits[0]);
  assert.equal(at(root, base, 2, env), commits[1]);
});

test("F5 S12: pushStackHead uses leased exact branch ref and surfaces bare-origin rejection", async t => {
  const root = tempDir("stack-push-"); const origin = tempDir("stack-origin-");
  git(origin, "init", "-q", "--bare");
  git(root, "init", "-q", "-b", "main"); git(root, "config", "user.email", "test@example.invalid"); git(root, "config", "user.name", "Test");
  writeFileSync(join(root, "base.txt"), "base\n"); git(root, "add", "."); git(root, "commit", "-qm", "base");
  git(root, "remote", "add", "origin", origin);
  git(root, "checkout", "-qb", "feature");
  const old = git(root, "rev-parse", "HEAD");
  git(root, "push", "-q", "origin", "HEAD:refs/heads/feature");
  writeFileSync(join(root, "feature.txt"), "feature\n"); git(root, "add", "."); git(root, "commit", "-qm", "feature");
  const next = git(root, "rev-parse", "HEAD");
  const stackGit = await import("../../src/queue/stack-git.ts") as Record<string, unknown>;
  assert.equal(typeof stackGit.pushStackHead, "function", "F5 pushStackHead export is required");
  const push = stackGit.pushStackHead as (repo: string, branch: string, commit: string, lease: string, env: Record<string, string>) => Promise<void>;
  const bin = tempDir("stack-git-bin-"); const log = join(bin, "git-args");
  const systemGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${systemGit}' "$@"\n`, { mode: 0o755 });
  const env = { PATH: `${bin}:${dirname(systemGit)}` };
  await push(root, "feature", next, old, env);
  assert.equal(git(origin, "rev-parse", "refs/heads/feature"), next);
  assert.match(readFileSync(log, "utf8"), new RegExp(`push --force-with-lease=feature:${old} origin ${next}:refs/heads/feature`));
  writeFileSync(join(origin, "hooks", "pre-receive"), "#!/bin/sh\necho protected ref >&2\nexit 1\n", { mode: 0o755 });
  await assert.rejects(push(root, "feature", old, next, env), /protected ref|rejected/i);
  assert.equal(git(origin, "rev-parse", "refs/heads/feature"), next);
});

test("F5 S12: recorded source commits omit a bounced middle member after owner branches move", t => {
  const root = tempDir("source-head-restack-"); const origin = tempDir("source-head-origin-");
  git(origin, "init", "-q", "--bare");
  git(root, "init", "-q", "-b", "main"); git(root, "config", "user.email", "test@example.invalid"); git(root, "config", "user.name", "Test");
  writeFileSync(join(root, "base.txt"), "base\n"); git(root, "add", "."); git(root, "commit", "-qm", "base");
  git(root, "remote", "add", "origin", origin);
  const baseTree = git(root, "rev-parse", "HEAD^{tree}");
  const sources = new Map<string, string>();
  for (const name of ["a", "b", "c"]) {
    git(root, "checkout", "-qb", name, "main");
    writeFileSync(join(root, `${name}.txt`), `${name}-own-change\n`);
    git(root, "add", "."); git(root, "commit", "-qm", name);
    sources.set(name, git(root, "rev-parse", "HEAD"));
    git(root, "checkout", "-q", "main");
  }
  const stack = join(root, ".maestro", "worktrees", "merge-queue-stack-31");
  mkdirSync(join(root, ".maestro", "worktrees"), { recursive: true });
  const boundary = createStackGitBoundary({ repo: root, mainRef: "main", currentRun: { id: "run", emptySandboxStubs: [] } });
  t.after(() => { try { boundary.removeStack(31, stack); } catch {} });
  boundary.prepareStack(31, stack, baseTree);
  for (const [i, name] of ["a", "b", "c"].entries()) {
    assert.equal(boundary.apply({ id: i + 1, branch: name, worktree: root }, stack).class, "clean");
    const pushed = git(stack, "rev-parse", "HEAD");
    git(root, "push", "-q", "origin", `${pushed}:refs/heads/${name}`);
    git(root, "update-ref", `refs/heads/${name}`, pushed);
  }
  boundary.resetStack(31, stack, baseTree);
  assert.equal(boundary.apply({ id: 1, branch: "a", worktree: root, sourceSha: sources.get("a")! } as never, stack).class, "clean");
  assert.equal(boundary.apply({ id: 3, branch: "c", worktree: root, sourceSha: sources.get("c")! } as never, stack).class, "clean");
  assert.equal(existsSync(join(stack, "b.txt")), false, "bounced member's content must not return");
  assert.equal(readFileSync(join(stack, "a.txt"), "utf8"), "a-own-change\n");
  assert.equal(readFileSync(join(stack, "c.txt"), "utf8"), "c-own-change\n");
});

test("F6 finding 3: reprepareStack checks out a stored historical base after main advanced", t => {
  const root = tempDir("stack-historical-base-");
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Test");
  writeFileSync(join(root, ".gitignore"), ".maestro/\n");
  writeFileSync(join(root, "base.txt"), "base\n");
  git(root, "add", "."); git(root, "commit", "-qm", "base");
  const baseCommit = git(root, "rev-parse", "HEAD");
  const baseTree = git(root, "rev-parse", "HEAD^{tree}");
  const stack = join(root, ".maestro", "worktrees", "merge-queue-stack-51");
  mkdirSync(join(root, ".maestro", "worktrees"), { recursive: true });
  const boundary = createStackGitBoundary({ repo: root, mainRef: "main", currentRun: { id: "run", emptySandboxStubs: [] } });
  t.after(() => { try { boundary.removeStack(51, stack); } catch {} });
  boundary.prepareStack(51, stack, baseTree);
  writeFileSync(join(root, "advanced.txt"), "advanced\n");
  git(root, "add", "."); git(root, "commit", "-qm", "advanced");
  const advancedTree = git(root, "rev-parse", "HEAD^{tree}");
  // Main has moved on, but the original base is still a stored historical commit. QA-only
  // preparation at that base must check it out instead of demanding main equal it.
  boundary.reprepareStack(51, stack, baseTree);
  assert.equal(git(stack, "rev-parse", "HEAD"), baseCommit);
  assert.equal(boundary.preparedBaseCommit?.(51), baseCommit);
  boundary.resetStack(51, stack, baseTree);
  assert.equal(git(stack, "rev-parse", "HEAD^{tree}"), baseTree);
  // Retargeting to the current main still works after the historical detour.
  boundary.reprepareStack(51, stack, advancedTree);
  assert.equal(git(stack, "rev-parse", "HEAD^{tree}"), advancedTree);
  // An unregistered tree is still refused.
  assert.throws(() => boundary.reprepareStack(51, stack, "not-a-tree"), /main tree changed before stacking/);
});

test("F6 finding 3: reprepareStack finds the merge commit whose tree is an earlier advanced prefix", t => {
  const root = tempDir("stack-prefix-commit-");
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Test");
  writeFileSync(join(root, ".gitignore"), ".maestro/\n");
  writeFileSync(join(root, "base.txt"), "base\n");
  git(root, "add", "."); git(root, "commit", "-qm", "base");
  const stack = join(root, ".maestro", "worktrees", "merge-queue-stack-52");
  mkdirSync(join(root, ".maestro", "worktrees"), { recursive: true });
  const boundary = createStackGitBoundary({ repo: root, mainRef: "main", currentRun: { id: "run", emptySandboxStubs: [] } });
  t.after(() => { try { boundary.removeStack(52, stack); } catch {} });
  const baseTree = git(root, "rev-parse", "HEAD^{tree}");
  boundary.prepareStack(52, stack, baseTree);
  writeFileSync(join(root, "a.txt"), "a\n"); git(root, "add", "."); git(root, "commit", "-qm", "merge A");
  const prefixCommit = git(root, "rev-parse", "HEAD");
  const prefixTree = git(root, "rev-parse", "HEAD^{tree}");
  writeFileSync(join(root, "b.txt"), "b\n"); git(root, "add", "."); git(root, "commit", "-qm", "merge B");
  const latestTree = git(root, "rev-parse", "HEAD^{tree}");
  // The stack was prepared at base, but main has since advanced through two merges. Moving to
  // the latest tree is fine (it is main's tree); moving back to the first merge's prefix must
  // find that merge commit in history, even though main has moved again.
  boundary.reprepareStack(52, stack, latestTree);
  boundary.reprepareStack(52, stack, prefixTree);
  assert.equal(git(stack, "rev-parse", "HEAD"), prefixCommit);
  assert.equal(boundary.preparedBaseCommit?.(52), prefixCommit);
  boundary.resetStack(52, stack, prefixTree);
  assert.equal(git(stack, "rev-parse", "HEAD^{tree}"), prefixTree);
});

test("S11: checkoutTree matches resetStack at the prepared base, resets to a later first-parent tree, throws on a missing tree, and never fetches", t => {
  const root = tempDir("stack-checkout-tree-");
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Test");
  writeFileSync(join(root, "base.txt"), "base\n"); git(root, "add", "."); git(root, "commit", "-qm", "base");
  const baseCommit = git(root, "rev-parse", "HEAD");
  const baseTree = git(root, "rev-parse", "HEAD^{tree}");
  const stack = join(root, ".maestro", "worktrees", "merge-queue-stack-61");
  mkdirSync(join(root, ".maestro", "worktrees"), { recursive: true });
  const boundary = createStackGitBoundary({ repo: root, mainRef: "main", currentRun: { id: "run", emptySandboxStubs: [] } });
  t.after(() => { try { boundary.removeStack(61, stack); } catch {} });
  boundary.prepareStack(61, stack, baseTree);
  writeFileSync(join(stack, "survivor-1.txt"), "one\n"); git(stack, "add", "."); git(stack, "commit", "-qm", "survivor-1");
  const firstCommit = git(stack, "rev-parse", "HEAD");
  const firstTree = git(stack, "rev-parse", "HEAD^{tree}");
  writeFileSync(join(stack, "survivor-2.txt"), "two\n"); git(stack, "add", "."); git(stack, "commit", "-qm", "survivor-2");
  assert.notEqual(git(stack, "rev-parse", "HEAD"), firstCommit);
  boundary.checkoutTree(61, stack, baseTree);
  assert.equal(git(stack, "rev-parse", "HEAD"), baseCommit);
  writeFileSync(join(stack, "survivor-1.txt"), "one\n"); git(stack, "add", "."); git(stack, "commit", "-qm", "survivor-1-again");
  const replayedFirstCommit = git(stack, "rev-parse", "HEAD");
  assert.equal(git(stack, "rev-parse", "HEAD^{tree}"), firstTree);
  writeFileSync(join(stack, "survivor-2.txt"), "two\n"); git(stack, "add", "."); git(stack, "commit", "-qm", "survivor-2-again");
  boundary.checkoutTree(61, stack, firstTree);
  assert.equal(git(stack, "rev-parse", "HEAD"), replayedFirstCommit);
  assert.throws(() => boundary.checkoutTree(61, stack, "0".repeat(40)), /no commit in stack for batch 61 has tree/);
  assert.deepEqual(git(root, "remote", "-v"), "");
  assert.deepEqual(git(stack, "remote", "-v"), "");
});

test("reprepareStack retargets an existing stack to current main and resetStack still rejects any other base", t => {
  const root = tempDir("stack-reprepare-");
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Test");
  writeFileSync(join(root, ".gitignore"), ".maestro/\n");
  writeFileSync(join(root, "base.txt"), "base\n");
  git(root, "add", "."); git(root, "commit", "-qm", "base");
  const baseCommit = git(root, "rev-parse", "HEAD");
  const baseTree = git(root, "rev-parse", "HEAD^{tree}");
  const stack = join(root, ".maestro", "worktrees", "merge-queue-stack-41");
  mkdirSync(join(root, ".maestro", "worktrees"), { recursive: true });
  const boundary = createStackGitBoundary({ repo: root, mainRef: "main", currentRun: { id: "run", emptySandboxStubs: [] } });
  t.after(() => { try { boundary.removeStack(41, stack); } catch {} });
  boundary.prepareStack(41, stack, baseTree);
  assert.equal(boundary.preparedBaseCommit?.(41), baseCommit);
  assert.throws(() => boundary.resetStack(41, stack, "other-tree"), /not prepared at this base/);
  writeFileSync(join(root, "advanced.txt"), "advanced\n");
  git(root, "add", "."); git(root, "commit", "-qm", "advanced");
  const advancedCommit = git(root, "rev-parse", "HEAD");
  const advancedTree = git(root, "rev-parse", "HEAD^{tree}");
  assert.notEqual(advancedTree, baseTree);
  assert.throws(() => boundary.reprepareStack(41, stack, "other-tree"), /main tree changed before stacking/);
  boundary.resetStack(41, stack, baseTree);
  assert.equal(git(stack, "rev-parse", "HEAD"), baseCommit);
  assert.throws(() => boundary.resetStack(41, stack, advancedTree), /not prepared at this base/);
  boundary.reprepareStack(41, stack, advancedTree);
  assert.equal(boundary.preparedBaseCommit?.(41), advancedCommit);
  boundary.resetStack(41, stack, advancedTree);
  assert.equal(git(stack, "rev-parse", "HEAD"), advancedCommit);
  assert.equal(git(stack, "rev-parse", "HEAD^{tree}"), advancedTree);
  assert.throws(() => boundary.resetStack(41, stack, baseTree), /not prepared at this base/);
});

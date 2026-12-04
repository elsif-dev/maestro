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

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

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

function setupBatchRepo(prefix: string, t: { after(fn: () => void): void }): { root: string; stack: string; baseTree: string } {
  const root = tempDir(prefix);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Test");
  writeFileSync(join(root, "base.txt"), "base\n");
  git(root, "add", "."); git(root, "commit", "-qm", "base");
  const baseTree = git(root, "rev-parse", "HEAD^{tree}");
  const stack = join(root, ".maestro", "worktrees", "merge-queue-stack-90");
  mkdirSync(join(root, ".maestro", "worktrees"), { recursive: true });
  t.after(() => { try { rmSync(stack, { recursive: true, force: true }); } catch {} });
  return { root, stack, baseTree };
}

function branchFrom(root: string, branch: string, mutate: () => void): void {
  git(root, "checkout", "-qb", branch, "main");
  mutate();
  git(root, "add", ".");
  git(root, "commit", "-qm", branch);
  git(root, "checkout", "-q", "main");
}

test("S7: lockfile conflict is regenerated by the stubbed package manager and recorded as trivial", t => {
  const { root, stack, baseTree } = setupBatchRepo("stack-git-lockfile-", t);
  writeFileSync(join(root, "package-lock.json"), '{"version": 0}\n');
  git(root, "add", "."); git(root, "commit", "-qm", "lockfile base");
  const rebasedBaseTree = git(root, "rev-parse", "HEAD^{tree}");
  branchFrom(root, "one", () => writeFileSync(join(root, "package-lock.json"), '{"version": 1}\n'));
  branchFrom(root, "two", () => writeFileSync(join(root, "package-lock.json"), '{"version": 2}\n'));
  const bin = tempDir("stack-git-npm-stub-");
  const log = join(bin, "npm-args");
  writeFileSync(
    join(bin, "npm"),
    `#!/bin/sh\nprintf '%s\\t%s\\n' "$PWD" "$*" >> '${log}'\nprintf '{"version": "regenerated"}\\n' > package-lock.json\n`,
    { mode: 0o755 },
  );
  const systemGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const env = { PATH: `${bin}:${dirname(systemGit)}` };
  const boundary = createStackGitBoundary({ repo: root, mainRef: "main", currentRun: { id: "run", emptySandboxStubs: [] }, env });
  boundary.prepareStack(90, stack, rebasedBaseTree);
  boundary.apply({ id: 1, branch: "one", worktree: root }, stack);
  const result = boundary.apply({ id: 2, branch: "two", worktree: root }, stack);
  assert.equal(result.class, "trivial");
  assert.equal(git(stack, "diff", "--name-only", "--diff-filter=U").trim(), "");
  assert.equal(readFileSync(log, "utf8").includes(`${stack}\tinstall --package-lock-only --ignore-scripts --no-audit --no-fund`), true);
  assert.equal(result.tree, git(stack, "rev-parse", "HEAD^{tree}"));
});

test("S8: a same-spot append on both sides resolves main-then-branch and stays trivial", t => {
  const { root, stack, baseTree } = setupBatchRepo("stack-git-append-", t);
  branchFrom(root, "one", () => writeFileSync(join(root, "base.txt"), "base\nmain-line\n"));
  branchFrom(root, "two", () => writeFileSync(join(root, "base.txt"), "base\nbranch-line\n"));
  const boundary = createStackGitBoundary({ repo: root, mainRef: "main", currentRun: { id: "run", emptySandboxStubs: [] } });
  boundary.prepareStack(90, stack, baseTree);
  boundary.apply({ id: 1, branch: "one", worktree: root }, stack);
  const result = boundary.apply({ id: 2, branch: "two", worktree: root }, stack);
  assert.equal(result.class, "trivial");
  assert.equal(readFileSync(join(stack, "base.txt"), "utf8"), "base\nmain-line\nbranch-line\n");
  assert.notEqual(readFileSync(join(stack, "base.txt"), "utf8"), "base\nbranch-line\nmain-line\n");
  assert.equal(result.tree, git(stack, "rev-parse", "HEAD^{tree}"));
});

test("S8: appends at two different spots in the same file are non_trivial", t => {
  const { root, stack, baseTree } = setupBatchRepo("stack-git-two-spots-", t);
  writeFileSync(join(root, "two-spots.txt"), "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\nl11\nl12\n");
  git(root, "add", "."); git(root, "commit", "-qm", "two-spots base");
  const twoSpotsBase = git(root, "rev-parse", "HEAD^{tree}");
  branchFrom(root, "one", () => writeFileSync(join(root, "two-spots.txt"), "l1\nl2\nl3\nMAIN-A\nl4\nl5\nl6\nl7\nl8\nl9\nMAIN-B\nl10\nl11\nl12\n"));
  branchFrom(root, "two", () => writeFileSync(join(root, "two-spots.txt"), "l1\nl2\nl3\nBRANCH-A\nl4\nl5\nl6\nl7\nl8\nl9\nBRANCH-B\nl10\nl11\nl12\n"));
  const boundary = createStackGitBoundary({ repo: root, mainRef: "main", currentRun: { id: "run", emptySandboxStubs: [] } });
  boundary.prepareStack(90, stack, twoSpotsBase);
  boundary.apply({ id: 1, branch: "one", worktree: root }, stack);
  const result = boundary.apply({ id: 2, branch: "two", worktree: root }, stack);
  assert.equal(result.class, "non_trivial");
});

test("S9: an import-list union, a docs reorder, a mixed hunk, and an uncertain hunk are non_trivial with repo-relative paths", t => {
  const { root, stack, baseTree } = setupBatchRepo("stack-git-non-trivial-", t);
  writeFileSync(join(root, "imports.ts"), 'import "a";\nimport "b";\n');
  writeFileSync(join(root, "docs.md"), "one\ntwo\nthree\n");
  writeFileSync(join(root, "mixed.txt"), "keep\nedit-me\nappend-base\n");
  writeFileSync(join(root, "uncertain.txt"), "keep\nshared\n");
  git(root, "add", "."); git(root, "commit", "-qm", "fixtures base");
  const fixturesBase = git(root, "rev-parse", "HEAD^{tree}");

  branchFrom(root, "imports-main", () => writeFileSync(join(root, "imports.ts"), 'import "a";\nimport "b";\nimport "c";\n'));
  branchFrom(root, "imports-branch", () => writeFileSync(join(root, "imports.ts"), 'import "a";\nimport "b";\nimport "d";\n'));
  branchFrom(root, "docs-main", () => writeFileSync(join(root, "docs.md"), "one\ntwo\nthree\nfour\n"));
  branchFrom(root, "docs-branch", () => writeFileSync(join(root, "docs.md"), "one\ntwo\nthree-edited\n"));
  branchFrom(root, "mixed-main", () => writeFileSync(join(root, "mixed.txt"), "keep\nedit-me\nappend-base\nappended\n"));
  branchFrom(root, "mixed-branch", () => writeFileSync(join(root, "mixed.txt"), "keep\nedit-me\nappend-based\n"));
  branchFrom(root, "uncertain-main", () => writeFileSync(join(root, "uncertain.txt"), "keep\nshared-main\n"));
  branchFrom(root, "uncertain-branch", () => writeFileSync(join(root, "uncertain.txt"), "keep\nshared-branch\n"));

  const cases: Array<[string, string, string]> = [
    ["imports-main", "imports-branch", "imports.ts"],
    ["docs-main", "docs-branch", "docs.md"],
    ["mixed-main", "mixed-branch", "mixed.txt"],
    ["uncertain-main", "uncertain-branch", "uncertain.txt"],
  ];
  for (const [mainBranch, branchBranch, path] of cases) {
    const caseStack = join(root, ".maestro", "worktrees", `merge-queue-stack-${path.replace(/\W/g, "")}`);
    t.after(() => { try { rmSync(caseStack, { recursive: true, force: true }); } catch {} });
    const boundary = createStackGitBoundary({ repo: root, mainRef: mainBranch, currentRun: { id: "run", emptySandboxStubs: [] } });
    const batchId = Math.abs([...path].reduce((h, c) => h * 31 + c.charCodeAt(0), 7)) % 10000 + 1;
    const realCaseStack = join(root, ".maestro", "worktrees", `merge-queue-stack-${batchId}`);
    t.after(() => { try { rmSync(realCaseStack, { recursive: true, force: true }); } catch {} });
    boundary.prepareStack(batchId, realCaseStack, git(root, "rev-parse", `${mainBranch}^{tree}`));
    const headBefore = git(realCaseStack, "rev-parse", "HEAD");
    const result = boundary.apply({ id: 1, branch: branchBranch, worktree: root }, realCaseStack);
    assert.equal(result.class, "non_trivial", path);
    assert.deepEqual(result.paths, [path], path);
    assert.equal(git(realCaseStack, "rev-parse", "HEAD"), headBefore, path);
    assert.equal(git(realCaseStack, "diff", "--name-only", "--diff-filter=U").trim(), "", path);
  }
});

test("S9: a failed package-manager regeneration stays non_trivial and records that the stub was invoked", t => {
  const { root, stack, baseTree } = setupBatchRepo("stack-git-lockfile-fail-", t);
  writeFileSync(join(root, "package-lock.json"), '{"version": 0}\n');
  git(root, "add", "."); git(root, "commit", "-qm", "lockfile base");
  const rebasedBaseTree = git(root, "rev-parse", "HEAD^{tree}");
  branchFrom(root, "one", () => writeFileSync(join(root, "package-lock.json"), '{"version": 1}\n'));
  branchFrom(root, "two", () => writeFileSync(join(root, "package-lock.json"), '{"version": 2}\n'));
  const bin = tempDir("stack-git-npm-fail-stub-");
  const log = join(bin, "npm-args");
  writeFileSync(join(bin, "npm"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexit 1\n`, { mode: 0o755 });
  const systemGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const env = { PATH: `${bin}:${dirname(systemGit)}` };
  const boundary = createStackGitBoundary({ repo: root, mainRef: "main", currentRun: { id: "run", emptySandboxStubs: [] }, env });
  boundary.prepareStack(90, stack, rebasedBaseTree);
  boundary.apply({ id: 1, branch: "one", worktree: root }, stack);
  const result = boundary.apply({ id: 2, branch: "two", worktree: root }, stack);
  assert.equal(result.class, "non_trivial");
  assert.deepEqual(result.paths, ["package-lock.json"]);
  assert.equal(existsSync(log), true, "the npm stub must run so a failed regeneration is observed");
  assert.equal(readFileSync(log, "utf8").trim().length > 0, true);
});

test("S9: a lockfile conflict paired with another conflicted path stays non_trivial and never invokes npm", t => {
  const { root, stack, baseTree } = setupBatchRepo("stack-git-lockfile-plus-", t);
  writeFileSync(join(root, "package-lock.json"), '{"version": 0}\n');
  writeFileSync(join(root, "other.txt"), "base\n");
  git(root, "add", "."); git(root, "commit", "-qm", "paired base");
  const pairedBase = git(root, "rev-parse", "HEAD^{tree}");
  branchFrom(root, "one", () => {
    writeFileSync(join(root, "package-lock.json"), '{"version": 1}\n');
    writeFileSync(join(root, "other.txt"), "one\n");
  });
  branchFrom(root, "two", () => {
    writeFileSync(join(root, "package-lock.json"), '{"version": 2}\n');
    writeFileSync(join(root, "other.txt"), "two\n");
  });
  const bin = tempDir("stack-git-npm-unused-stub-");
  const log = join(bin, "npm-args");
  writeFileSync(join(bin, "npm"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nprintf '{}\\n' > package-lock.json\n`, { mode: 0o755 });
  const systemGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const env = { PATH: `${bin}:${dirname(systemGit)}` };
  const boundary = createStackGitBoundary({ repo: root, mainRef: "main", currentRun: { id: "run", emptySandboxStubs: [] }, env });
  boundary.prepareStack(90, stack, pairedBase);
  boundary.apply({ id: 1, branch: "one", worktree: root }, stack);
  const result = boundary.apply({ id: 2, branch: "two", worktree: root }, stack);
  assert.equal(result.class, "non_trivial");
  assert.deepEqual(result.paths, ["other.txt", "package-lock.json"]);
  assert.equal(existsSync(log), false);
});

test("S9: a same-anchor append paired with an auto-mergeable earlier edit is non_trivial", t => {
  const { root, stack, baseTree } = setupBatchRepo("stack-git-anchor-edit-", t);
  writeFileSync(join(root, "anchor.txt"), "first\nsecond\nthird\n");
  git(root, "add", "."); git(root, "commit", "-qm", "anchor base");
  const anchorBase = git(root, "rev-parse", "HEAD^{tree}");
  branchFrom(root, "one", () => writeFileSync(join(root, "anchor.txt"), "first\nsecond\nthird\nmain-append\n"));
  branchFrom(root, "two", () => writeFileSync(join(root, "anchor.txt"), "first-changed\nsecond\nthird\nbranch-append\n"));
  const boundary = createStackGitBoundary({ repo: root, mainRef: "main", currentRun: { id: "run", emptySandboxStubs: [] } });
  boundary.prepareStack(90, stack, anchorBase);
  boundary.apply({ id: 1, branch: "one", worktree: root }, stack);
  const result = boundary.apply({ id: 2, branch: "two", worktree: root }, stack);
  assert.equal(result.class, "non_trivial");
  assert.deepEqual(result.paths, ["anchor.txt"]);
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

function hasMergeHead(cwd: string): boolean {
  try {
    git(cwd, "rev-parse", "--verify", "MERGE_HEAD");
    return true;
  } catch {
    return false;
  }
}

test("#426: a recorded rerere resolution does not replay over the queue's own merge", t => {
  const { root, stack } = setupBatchRepo("stack-git-rerere-", t);
  writeFileSync(join(root, "f"), "a\nb\nc\n");
  git(root, "add", "."); git(root, "commit", "-qm", "f base");
  git(root, "config", "rerere.enabled", "true");
  git(root, "config", "rerere.autoupdate", "true");
  const baseTree = git(root, "rev-parse", "HEAD^{tree}");
  branchFrom(root, "one", () => writeFileSync(join(root, "f"), "a\nONE\nc\n"));
  branchFrom(root, "two", () => writeFileSync(join(root, "f"), "a\nTWO\nc\n"));
  const boundary = createStackGitBoundary({ repo: root, mainRef: "main", currentRun: { id: "run", emptySandboxStubs: [] } });
  const one = { id: 1, branch: "one", worktree: root };
  const two = { id: 2, branch: "two", worktree: root };
  boundary.prepareStack(90, stack, baseTree);
  const firstOne = boundary.apply(one, stack);
  assert.equal(firstOne.class, "clean");
  const firstTwo = boundary.apply(two, stack);
  if (firstTwo.class === "non_trivial") {
    assert.deepEqual(firstTwo.paths, ["f"]);
    assert.equal(hasMergeHead(stack), false, "a non-trivial apply aborts before the resolution is seeded");
    let conflicted = false;
    try { git(stack, "merge", "--no-ff", "--no-edit", "two"); }
    catch { conflicted = true; }
    assert.equal(conflicted, true, "seeding the rr-cache requires a real conflict");
    writeFileSync(join(stack, "f"), "a\nONE\nTWO\nc\n");
    git(stack, "add", "f");
    git(stack, "commit", "--no-edit");
  } else {
    assert.equal(firstTwo.class, "trivial");
  }
  boundary.resetStack(90, stack, baseTree);
  const secondOne = boundary.apply(one, stack);
  assert.equal(secondOne.class, "clean");
  const secondTwo = boundary.apply(two, stack);
  assert.equal(secondTwo.class, firstTwo.class);
  if (firstTwo.class === "trivial" && secondTwo.class === "trivial") assert.equal(secondTwo.tree, firstTwo.tree);
  if (secondTwo.class === "non_trivial") assert.deepEqual(secondTwo.paths, ["f"]);
  assert.equal(hasMergeHead(stack), false);
});

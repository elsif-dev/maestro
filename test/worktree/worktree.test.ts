import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { addWorktree, commitAll, commitMessage, fetchOriginAsync, git, gitAsync, headOf, isDirty, readdWorktree, removeWorktree, worktreeTree, WorktreeError } from "../../src/worktree/worktree.ts";
import { commitInit } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";
import { initRepo } from "../helpers/git.ts";

function repo() {
  const root = tempDir("maestro-worktree-");
  initRepo(root);
  writeFileSync(join(root, "initial.txt"), "initial");
  const base = commitInit(root);
  const env = { PATH: process.env.PATH ?? "", HOME: root, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env }).trim();
  return { root, base, env, git };
}

test("git returns more than 1 MiB of stdout instead of throwing ENOBUFS", () => {
  const { root, env, git: rawGit } = repo();
  const size = 3 * 1024 * 1024;
  writeFileSync(join(root, "large.txt"), "x".repeat(size));
  rawGit(root, "add", "large.txt");
  rawGit(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "large file");
  const blob = rawGit(root, "rev-parse", "HEAD:large.txt");
  assert.equal(git(root, env, "cat-file", "-p", blob).length, size);
});

test("git preserves the cause when a command fails with empty stderr", () => {
  const { root, env } = repo();
  writeFileSync(join(root, "initial.txt"), "changed");
  assert.throws(() => git(root, env, "diff", "--quiet"), (error: unknown) =>
    error instanceof WorktreeError && error.status === 1,
  );
});

test("gitAsync keeps the event loop free while git runs", async () => {
  const bin = tempDir("maestro-async-git-");
  writeFileSync(join(bin, "git"), "#!/bin/sh\nsleep 0.3\nprintf 'async-ok\\n'\n");
  chmodSync(join(bin, "git"), 0o755);
  let settled = false;
  const pending = gitAsync("/unused", { PATH: `${bin}:${process.env.PATH ?? ""}` }, "status").then((value) => {
    settled = true;
    return value;
  });
  let timerFired = false;
  await new Promise<void>((resolve) => setTimeout(() => { timerFired = true; resolve(); }, 25));
  assert.equal(timerFired, true, "the timer must run while git is still running");
  assert.equal(settled, false, "gitAsync must not block the event loop");
  assert.equal(await pending, "async-ok");
});

test("gitAsync rejects with WorktreeError carrying stderr and the exit status", async () => {
  const bin = tempDir("maestro-async-git-fail-");
  writeFileSync(join(bin, "git"), "#!/bin/sh\necho 'fatal: nope' >&2\nexit 7\n");
  chmodSync(join(bin, "git"), 0o755);
  await assert.rejects(gitAsync("/unused", { PATH: `${bin}:${process.env.PATH ?? ""}` }, "status"), (error: unknown) =>
    error instanceof WorktreeError && error.status === 7 && /fatal: nope/.test(error.message),
  );
});

test("fetchOriginAsync fetches the main ref asynchronously", async () => {
  const { root, env, git: rawGit } = repo();
  const origin = tempDir("maestro-async-origin-");
  initRepo(origin);
  writeFileSync(join(origin, "remote.txt"), "remote");
  const remoteHead = commitInit(origin);
  rawGit(origin, "branch", "-m", "main");
  rawGit(root, "remote", "add", "origin", origin);
  await fetchOriginAsync(root, env, "main");
  assert.equal(rawGit(root, "rev-parse", "origin/main"), remoteHead);
});

test("addWorktree makes maestro/<id> at base", () => {
  const { root, base, env, git } = repo();
  const w = addWorktree(root, "r1", headOf(root, env), [], env);
  assert.equal(w.path, join(root, ".maestro/worktrees/r1"));
  assert.equal(w.branch, "maestro/r1");
  assert.equal(w.base, base);
  assert.equal(git(w.path, "rev-parse", "HEAD"), base);
});

test("addWorktree from a linked worktree", () => {
  const { root, base, env, git } = repo();
  const other = join(root, "other");
  git(root, "worktree", "add", "-qb", "other", other, base);
  writeFileSync(join(other, "second.txt"), "second");
  git(other, "add", "-A");
  git(other, "commit", "-qm", "second");
  const head = headOf(other, env);
  const w = addWorktree(root, "r1", head, [], env);
  assert.equal(git(w.path, "rev-parse", "HEAD"), head);
});

test("addWorktree throws WorktreeError when the path exists", () => {
  const { root, base, env } = repo();
  mkdirSync(join(root, ".maestro/worktrees/r1"), { recursive: true });
  writeFileSync(join(root, ".maestro/worktrees/r1/occupied"), "x");
  assert.throws(() => addWorktree(root, "r1", base, [], env), WorktreeError);
});

test("links existing paths and skips missing ones", () => {
  const { root, base, env } = repo();
  mkdirSync(join(root, "node_modules/x"), { recursive: true });
  const w = addWorktree(root, "r1", base, ["node_modules", "missing"], env);
  assert.deepEqual(w.links, ["node_modules"]);
  assert.equal(lstatSync(join(w.path, "node_modules")).isSymbolicLink(), true);
  assert.equal(readlinkSync(join(w.path, "node_modules")), join(root, "node_modules"));
});

test("add and readd preserve a tracked dangling symlink", () => {
  const { root, env, git } = repo();
  symlinkSync("payload", join(root, "shared"));
  writeFileSync(join(root, "payload"), "main checkout only");
  git(root, "add", "shared");
  git(root, "commit", "-qm", "tracked symlink");
  const w = addWorktree(root, "r1", headOf(root, env), ["shared"], env);
  assert.deepEqual(w.links, []);
  assert.equal(readlinkSync(join(w.path, "shared")), "payload");
  removeWorktree(root, w, env);
  const restored = readdWorktree(root, w, ["shared"], env);
  assert.deepEqual(restored.links, []);
  assert.equal(readlinkSync(join(restored.path, "shared")), "payload");
});

test("commitAll commits new and changed files, never links", () => {
  const { root, base, env, git } = repo();
  mkdirSync(join(root, "node_modules/x"), { recursive: true });
  const w = addWorktree(root, "r1", base, ["node_modules"], env);
  writeFileSync(join(w.path, "a.txt"), "new");
  writeFileSync(join(w.path, "initial.txt"), "changed");
  const message = commitMessage("ts-writer", "r1", "fix \"x\"\n-y");
  const sha = commitAll(w, message, env);
  assert.equal(sha, git(w.path, "rev-parse", "HEAD"));
  const names = git(w.path, "show", "--pretty=format:", "--name-only").split("\n").filter(Boolean);
  assert.deepEqual(names.sort(), ["a.txt", "initial.txt"]);
  assert.equal(git(w.path, "log", "-1", "--format=%B"), message);
  assert.equal(message.endsWith("Maestro-Run: r1"), true);
});

test("commitAll skips a linked path ignored by info/exclude and allows removal", () => {
  const { root, base, env, git } = repo();
  mkdirSync(join(root, "node_modules/x"), { recursive: true });
  writeFileSync(join(root, ".git/info/exclude"), "node_modules\n");
  const w = addWorktree(root, "r1", base, ["node_modules"], env);
  writeFileSync(join(w.path, "a.txt"), "new");
  const sha = commitAll(w, "message", env);
  assert.equal(sha, git(w.path, "rev-parse", "HEAD"));
  assert.deepEqual(git(w.path, "show", "--pretty=format:", "--name-only").split("\n").filter(Boolean), ["a.txt"]);
  removeWorktree(root, w, env);
  assert.equal(existsSync(w.path), false);
});

test("commitAll returns null when clean", () => {
  const { root, base, env } = repo();
  const w = addWorktree(root, "r1", base, [], env);
  assert.equal(commitAll(w, "no change", env), null);
});

test("commitAll throws WorktreeError when pre-commit hook exits 1", () => {
  const { root, base, env } = repo();
  const w = addWorktree(root, "r1", base, [], env);
  const hook = join(root, ".git/hooks/pre-commit");
  writeFileSync(hook, "#!/bin/sh\necho blocked >&2\nexit 1\n");
  chmodSync(hook, 0o755);
  writeFileSync(join(w.path, "a.txt"), "new");
  assert.throws(() => commitAll(w, "message", env), (e: unknown) => e instanceof WorktreeError && e.message === "blocked");
});

test("removeWorktree with a link present keeps branch", () => {
  const { root, base, env, git } = repo();
  mkdirSync(join(root, "node_modules/x"), { recursive: true });
  const w = addWorktree(root, "r1", base, ["node_modules"], env);
  removeWorktree(root, w, env);
  assert.equal(existsSync(w.path), false);
  assert.equal(git(root, "branch", "--list", "maestro/r1"), "maestro/r1");
});

test("removeWorktree throws when an untracked file remains", () => {
  const { root, base, env } = repo();
  const w = addWorktree(root, "r1", base, [], env);
  writeFileSync(join(w.path, "untracked.txt"), "x");
  assert.throws(() => removeWorktree(root, w, env), WorktreeError);
});

test("readdWorktree restores the path at the branch head", () => {
  const { root, base, env, git } = repo();
  const w = addWorktree(root, "r1", base, [], env);
  writeFileSync(join(w.path, "a.txt"), "new");
  const head = commitAll(w, "message", env);
  removeWorktree(root, w, env);
  const restored = readdWorktree(root, w, [], env);
  assert.equal(restored.path, w.path);
  assert.equal(git(restored.path, "rev-parse", "HEAD"), head);
});

test("isDirty detects untracked files", () => {
  const { root, env } = repo();
  assert.equal(isDirty(root, env), false);
  writeFileSync(join(root, "untracked.txt"), "x");
  assert.equal(isDirty(root, env), true);
});

test("worktreeTree matches HEAD on a clean checkout", () => {
  const { root, env, git } = repo();
  assert.deepEqual(worktreeTree(root, env), { tree: git(root, "rev-parse", "HEAD^{tree}"), head: git(root, "rev-parse", "HEAD") });
});

test("worktreeTree includes uncommitted contents without changing the real index", () => {
  const { root, env, git } = repo();
  writeFileSync(join(root, "initial.txt"), "staged version");
  git(root, "add", "initial.txt");
  writeFileSync(join(root, "initial.txt"), "working version");
  writeFileSync(join(root, "untracked.txt"), "new");
  const before = git(root, "status", "--porcelain");
  const headTree = git(root, "rev-parse", "HEAD^{tree}");
  const snapshot = worktreeTree(root, env);
  assert.notEqual(snapshot?.tree, headTree);
  assert.equal(snapshot?.head, git(root, "rev-parse", "HEAD"));
  assert.equal(git(root, "status", "--porcelain"), before);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "snapshot");
  assert.equal(git(root, "rev-parse", "HEAD^{tree}"), snapshot?.tree);
});

test("worktreeTree returns null outside git", () => {
  const root = tempDir("maestro-not-git-");
  assert.equal(worktreeTree(root, { PATH: process.env.PATH ?? "" }), null);
});

test("worktreeTree uses and removes a linked worktree's git index without changing either real index", () => {
  const { root, base, env, git } = repo();
  const linked = join(root, "linked");
  git(root, "worktree", "add", "-qb", "linked", linked, base);
  writeFileSync(join(root, "main.txt"), "main edit");
  writeFileSync(join(linked, "linked.txt"), "linked edit");
  const mainStatus = git(root, "status", "--porcelain");
  const linkedStatus = git(linked, "status", "--porcelain");
  const toolsDir = tempDir("maestro-git-wrapper-");
  const binDir = join(toolsDir, "bin");
  mkdirSync(binDir);
  const log = join(toolsDir, "git-index-paths.log");
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const wrapper = join(binDir, "git");
  writeFileSync(wrapper, `#!/bin/sh\nif [ -n "$GIT_INDEX_FILE" ]; then printf '%s\\n' "$GIT_INDEX_FILE" >> "$GIT_INDEX_LOG"; fi\nexec "${realGit}" "$@"\n`);
  chmodSync(wrapper, 0o755);
  const snapshot = worktreeTree(linked, { ...env, PATH: `${binDir}:${env.PATH}`, GIT_INDEX_LOG: log });
  assert.equal(snapshot?.head, git(linked, "rev-parse", "HEAD"));
  assert.notEqual(snapshot?.tree, git(linked, "rev-parse", "HEAD^{tree}"));
  const linkedGitDir = git(linked, "rev-parse", "--absolute-git-dir");
  const indexPaths = readFileSync(log, "utf8").trim().split("\n");
  assert.equal(indexPaths.length, 3);
  for (const path of indexPaths) {
    assert.ok(path.startsWith(`${linkedGitDir}/maestro-tree-index-`), path);
    assert.equal(existsSync(path), false);
  }
  assert.equal(git(root, "status", "--porcelain"), mainStatus);
  assert.equal(git(linked, "status", "--porcelain"), linkedStatus);
  git(linked, "add", "-A");
  assert.equal(snapshot?.tree, git(linked, "write-tree"));
});

test("worktreeTree excludes ignored files", () => {
  const { root, env, git } = repo();
  writeFileSync(join(root, ".gitignore"), "ignored.txt\n");
  git(root, "add", ".gitignore");
  git(root, "commit", "-qm", "ignore file");
  const before = worktreeTree(root, env);
  writeFileSync(join(root, "ignored.txt"), "ignored");
  assert.deepEqual(worktreeTree(root, env), before);
  assert.equal(git(root, "status", "--porcelain"), "");
});

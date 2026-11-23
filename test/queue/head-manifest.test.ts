import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { CreateHeadManifest } from "../../src/queue/boundaries.ts";
import { createStackGitBoundary } from "../../src/queue/stack-git.ts";
import { createFakeDrain } from "../helpers/fake-drain.ts";
import { tempDir } from "../helpers/tmp.ts";

function git(path: string, ...args: string[]): string {
  return execFileSync("git", ["-C", path, ...args], { encoding: "utf8" }).trim();
}

test("pushAndRecord and validateHead use an explicit derived tree when it differs from the stored expected tree", async t => {
  const repo = tempDir("f6-head-repo-");
  const origin = tempDir("f6-head-origin-");
  git(origin, "init", "-q", "--bare");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.invalid");
  git(repo, "config", "user.name", "Test");
  writeFileSync(join(repo, ".gitignore"), ".maestro/\n");
  writeFileSync(join(repo, "base.txt"), "base\n");
  git(repo, "add", "."); git(repo, "commit", "-qm", "base");
  const baseCommit = git(repo, "rev-parse", "HEAD");
  const baseTree = git(repo, "rev-parse", "HEAD^{tree}");
  git(repo, "remote", "add", "origin", origin);
  const owner = join(repo, ".maestro", "worktrees", "owner");
  mkdirSync(dirname(owner), { recursive: true });
  git(repo, "worktree", "add", "-qb", "f6-head-manifest", owner);
  writeFileSync(join(owner, "feature.txt"), "own-change\n");
  git(owner, "add", "."); git(owner, "commit", "-qm", "feature");
  const source = git(owner, "rev-parse", "HEAD");
  git(owner, "push", "-q", "origin", "HEAD:refs/heads/f6-head-manifest");
  const f = createFakeDrain();
  const entry = f.store.mergeQueue.insert({
    pr: 6101, branch: "f6-head-manifest", worktree: owner, report_to: "o", enqueued_at: 1, state: "integrating", updated_at: 1,
  });
  const batch = f.store.mergeQueue.batches.open({ base_tree: baseTree, entry_ids: [entry.id], at: 2 });
  const stackPath = join(repo, ".maestro", "worktrees", `merge-queue-stack-${batch.id}`);
  const stack = createStackGitBoundary({ repo, mainRef: "main", currentRun: { id: "run", emptySandboxStubs: [] } });
  t.after(() => { f.close(); try { stack.removeStack(batch.id, stackPath); } catch { /* already removed */ } });
  stack.prepareStack(batch.id, stackPath, baseTree);
  const applied = stack.apply(entry, stackPath);
  assert.equal(applied.class, "clean");
  const derived = applied.tree!;
  assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, [{ entry_id: entry.id, expected_tree: "stored-full-batch-tree" }], 3), true);
  assert.notEqual(derived, "stored-full-batch-tree");
  assert.equal(f.store.mergeQueue.batches.recordSourceSha(batch.id, entry.id, source, 4), true);
  const { createHeadManifest } = await import("../../src/queue/head-manifest.ts");
  const factory: CreateHeadManifest = createHeadManifest;
  const gitBin = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const env = { PATH: `${dirname(gitBin)}:${process.env.PATH ?? ""}` };
  const remoteHead = async () => git(origin, "rev-parse", "refs/heads/f6-head-manifest");
  const manifest = factory({ store: f.store, stack, repo, remoteHead, clock: { now: () => 5 }, env });
  await assert.rejects(
    manifest.pushAndRecord(batch, entry, 1, stackPath, baseCommit, env),
    /stack head tree changed/,
  );
  assert.equal(f.store.mergeQueue.batches.headOf(batch.id, entry.id), undefined);
  await manifest.pushAndRecord(batch, entry, 1, stackPath, baseCommit, env, derived);
  const pushed = git(stackPath, "rev-parse", "HEAD");
  assert.equal(f.store.mergeQueue.batches.headOf(batch.id, entry.id), pushed);
  assert.equal(git(owner, "rev-parse", "HEAD"), pushed);
  assert.equal(manifest.headOf(entry.id)?.tree, derived);
  assert.notEqual(manifest.headOf(entry.id)?.tree, "stored-full-batch-tree");
  await assert.rejects(manifest.validateHead(batch, entry), /recorded head tree changed/);
  await manifest.validateHead(batch, entry, derived);
});

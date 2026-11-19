import type { QueueEntry, Store } from "../store/store.ts";
import type { StackBoundary } from "./boundaries.ts";
import { git } from "../worktree/worktree.ts";
import { addStackToRunAllowlist, applySurvivors, canonicalPath, type Clock, type StackLockIdentity } from "./stack.ts";

export function restackSurvivors(
  store: Store,
  batchId: number,
  _newBaseTree: string,
  boundary: StackBoundary<QueueEntry & { sourceSha?: string }>,
  lockIdentity: StackLockIdentity,
  checkoutRoot: string,
  clock: Clock,
  main: { repo: string; mainRef: string; env: Record<string, string> },
): { expectedTrees: { entry_id: number; expected_tree: string }[] } {
  const batch = store.mergeQueue.batches.readOpen({ id: batchId });
  if (!batch) throw new Error(`merge queue: batch ${batchId} is not open`);
  const path = batch.stack_worktree;
  if (!path || path !== canonicalPath(batchId, checkoutRoot)) {
    throw new Error(`merge queue: batch ${batchId} has a non-canonical stack path`);
  }
  git(main.repo, main.env, "fetch", "origin", main.mainRef);
  const newBaseTree = git(main.repo, main.env, "rev-parse", "--verify", `origin/${main.mainRef}^{tree}`);
  if (!/^[0-9a-f]{40,64}$/.test(newBaseTree) || boundary.mainTree() !== newBaseTree) {
    throw new Error("merge queue: main tree changed before restack");
  }

  const survivors = batch.members.flatMap(member => {
    const entry = store.mergeQueue.get(member.entry_id);
    if (!entry) throw new Error(`merge queue: active batch entry ${member.entry_id} is unavailable`);
    return entry.state === "merged" || entry.state === "failed" ? [] : [entry];
  });
  for (const entry of survivors) {
    if (!store.mergeQueue.batches.sourceShaOf(batchId, entry.id)) {
      throw new Error(`merge queue: missing recorded source SHA for entry ${entry.id}`);
    }
  }

  boundary.removeStack(batchId, path);
  boundary.prepareStack(batchId, path, newBaseTree);
  if (!addStackToRunAllowlist(store, batchId, path, lockIdentity, checkoutRoot, clock)) {
    throw new Error("merge queue: current run lock does not allow this stack");
  }
  const { expectedTrees } = applySurvivors(store, batchId, survivors, path, newBaseTree, boundary, clock);
  if (!store.mergeQueue.batches.replaceBaseAndExpectedTrees(batchId, batch.base_tree, newBaseTree, expectedTrees, clock.now())) {
    throw new Error(`merge queue: could not replace base and expected trees for batch ${batchId}`);
  }
  return { expectedTrees };
}

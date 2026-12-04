import type { QueueEntry, Store } from "../store/store.ts";
import type { StackBoundary } from "./boundaries.ts";
import { gitMergedDiff } from "./merged-diff.ts";
import { fetchOriginAsync, git } from "../worktree/worktree.ts";
import { addStackToRunAllowlist, applySurvivors, canonicalPath, type Clock, type StackLockIdentity } from "./stack.ts";

type RestackResult = { expectedTrees: { entry_id: number; expected_tree: string }[] };
type RestackMain = { repo: string; mainRef: string; env: Record<string, string> };

/** Fetches origin, then runs the sync restack. Both the worker and the driver call this. */
export async function restackSurvivors(
  store: Store,
  batchId: number,
  newBaseTree: string,
  boundary: StackBoundary<QueueEntry & { sourceSha?: string }>,
  lockIdentity: StackLockIdentity,
  checkoutRoot: string,
  clock: Clock,
  main: RestackMain,
): Promise<RestackResult> {
  await fetchOriginAsync(main.repo, main.env, main.mainRef);
  return restackSurvivorsOnFetchedMain(store, batchId, newBaseTree, boundary, lockIdentity, checkoutRoot, clock, main);
}

function restackSurvivorsOnFetchedMain(
  store: Store,
  batchId: number,
  _newBaseTree: string,
  boundary: StackBoundary<QueueEntry & { sourceSha?: string }>,
  lockIdentity: StackLockIdentity,
  checkoutRoot: string,
  clock: Clock,
  main: RestackMain,
): RestackResult {
  const batch = store.mergeQueue.batches.readOpen({ id: batchId });
  if (!batch) throw new Error(`merge queue: batch ${batchId} is not open`);
  const previousBase = batch.base_tree;
  const path = batch.stack_worktree;
  if (!path || path !== canonicalPath(batchId, checkoutRoot)) {
    throw new Error(`merge queue: batch ${batchId} has a non-canonical stack path`);
  }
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

  // The before diff keeps the stored base as its parent. Taking it against the fetched tree
  // would fold the external main change into the member's own diff and void a valid approve.
  const diff = gitMergedDiff(main.repo, main.env);
  const beforeIds = new Map<number, string>();
  let beforeParent = previousBase;
  for (const member of batch.members) {
    if (!survivors.some(entry => entry.id === member.entry_id)) continue;
    if (!member.expected_tree?.trim()) {
      throw new Error(`merge queue: missing expected tree for entry ${member.entry_id} before restack`);
    }
    beforeIds.set(member.entry_id, diff.patchId(beforeParent, member.expected_tree));
    beforeParent = member.expected_tree;
  }

  boundary.removeStack(batchId, path);
  boundary.prepareStack(batchId, path, newBaseTree);
  if (!addStackToRunAllowlist(store, batchId, path, lockIdentity, checkoutRoot, clock)) {
    throw new Error("merge queue: current run lock does not allow this stack");
  }
  const { expectedTrees } = applySurvivors(store, batchId, survivors, path, newBaseTree, boundary, clock);
  const clearReviewEntryIds: number[] = [];
  let afterParent = newBaseTree;
  const committedTrees = expectedTrees.map(tree => {
    const mergedDiffId = diff.patchId(afterParent, tree.expected_tree);
    const beforeId = beforeIds.get(tree.entry_id);
    if (!beforeId || beforeId !== mergedDiffId) clearReviewEntryIds.push(tree.entry_id);
    afterParent = tree.expected_tree;
    return { ...tree, merged_diff_id: mergedDiffId };
  });
  if (!store.mergeQueue.batches.commitRestack(batchId, previousBase, newBaseTree, committedTrees, clearReviewEntryIds, clock.now(), false)) {
    throw new Error(`merge queue: could not commit restack for batch ${batchId}`);
  }
  return { expectedTrees };
}

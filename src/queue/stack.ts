import type { MergeQueueBatch, QueueEntry, Store } from "../store/store.ts";
import type { StackApplyResult, StackBoundary } from "./boundaries.ts";

export type StackLockIdentity = { run_id: string; generation: number };
export type StackResult = {
  batch: MergeQueueBatch;
  path: string;
  expectedTrees: { entry_id: number; expected_tree: string }[];
};

function canonicalPath(batchId: number): string {
  return `.maestro/worktrees/merge-queue-stack-${batchId}`;
}

export function addStackToRunAllowlist(
  store: Store,
  batchId: number,
  path: string,
  identity: StackLockIdentity,
): boolean {
  return store.tx(() => {
    const canonical = canonicalPath(batchId);
    const batch = store.mergeQueue.batches.readOpen({ id: batchId });
    const lock = store.mergeQueue.lock();
    const registeredCanonical = path === canonical || path.endsWith(`/${canonical}`);
    if (!registeredCanonical || path.split("/").includes("..") || batch?.stack_worktree !== path ||
      lock?.state !== "running" || lock.run_id !== identity.run_id || lock.generation !== identity.generation) return false;
    const allowlist = [...new Set([...(lock.run_allowlist ?? []), canonical])];
    store.mergeQueue.setLock({ ...lock, run_allowlist: allowlist });
    return true;
  });
}

function pathsOf(paths: readonly string[], kind: string): string[] {
  const normalized = [...new Set(paths)].sort();
  if (normalized.length === 0 || normalized.some((path) => !path.trim() || path.startsWith("/") || path.split("/").includes(".."))) {
    throw new Error(`merge queue: ${kind} paths are missing or invalid`);
  }
  return normalized;
}

function reasonFor(result: StackApplyResult | { class: "dirty"; paths: string[] }): string | undefined {
  if (result.class === "dirty") {
    return `dirty-worktree: ${pathsOf(result.paths, "dirty-worktree").join(", ")}; commit or discard changes, then merge_queue_enqueue again`;
  }
  if (result.class === "non_trivial") {
    return `conflict: ${pathsOf(result.paths, "conflict").join(", ")}; resolve the conflict, then merge_queue_enqueue again`;
  }
  return undefined;
}

function bounce(store: Store, entry: QueueEntry, batchId: number, reason: string, at: number): void {
  const updated = store.tx(() => {
    if (!store.mergeQueue.cas(entry.id, { state: entry.state }, { state: "bounced", reason, updated_at: at })) return false;
    if (!store.mergeQueue.batches.removeMember(batchId, entry.id, at)) throw new Error("merge queue: could not remove bounced batch member");
    return true;
  });
  if (!updated) throw new Error(`merge queue: could not bounce entry ${entry.id}`);
}

export function buildStack(
  store: Store,
  batchId: number,
  boundary: StackBoundary<QueueEntry>,
  lockIdentity: StackLockIdentity,
): StackResult {
  const batch = store.mergeQueue.batches.readOpen({ id: batchId });
  if (!batch) throw new Error(`merge queue: batch ${batchId} is not open`);
  if (boundary.mainTree() !== batch.base_tree) throw new Error("merge queue: main tree changed since batch claim");

  const path = batch.stack_worktree ?? canonicalPath(batchId);
  if (path !== canonicalPath(batchId) && !path.endsWith(`/${canonicalPath(batchId)}`)) {
    throw new Error(`merge queue: batch ${batchId} has a non-canonical stack path`);
  }
  boundary.prepareStack(batchId, path, batch.base_tree);
  if (!batch.stack_worktree && !store.mergeQueue.batches.setStack(batchId, { stack_worktree: path, base_tree: batch.base_tree, updated_at: Date.now() })) {
    throw new Error(`merge queue: could not persist stack path for batch ${batchId}`);
  }
  if (!addStackToRunAllowlist(store, batchId, path, lockIdentity)) {
    throw new Error("merge queue: current run lock does not allow this stack");
  }

  const maxPasses = batch.members.length;
  for (let pass = 0; pass < maxPasses; pass++) {
    const current = store.mergeQueue.batches.readOpen({ id: batchId });
    if (!current) throw new Error(`merge queue: batch ${batchId} closed unexpectedly`);
    const expectedTrees: { entry_id: number; expected_tree: string }[] = [];
    let bounced = false;
    for (const member of current.members) {
      const entry = store.mergeQueue.get(member.entry_id);
      if (!entry || entry.state !== "integrating") throw new Error(`merge queue: active batch entry ${member.entry_id} is unavailable`);
      const owner = boundary.ownerDirty(entry);
      if (owner.dirty) {
        const reason = reasonFor({ class: "dirty", paths: owner.paths })!;
        bounce(store, entry, batchId, reason, Date.now());
        bounced = true;
        break;
      }
      const applied = boundary.apply(entry, path);
      if (applied.class !== "clean" && applied.class !== "trivial" && applied.class !== "non_trivial") {
        throw new Error(`merge queue: unsupported stack result for entry ${entry.id}`);
      }
      if (applied.class === "non_trivial") {
        const reason = reasonFor(applied)!;
        bounce(store, entry, batchId, reason, Date.now());
        bounced = true;
        break;
      }
      if (typeof applied.tree !== "string" || !applied.tree.trim()) throw new Error(`merge queue: missing tree for entry ${entry.id}`);
      expectedTrees.push({ entry_id: entry.id, expected_tree: applied.tree });
    }
    if (bounced) {
      boundary.resetStack(batchId, path, batch.base_tree);
      continue;
    }
    if (!store.mergeQueue.batches.setExpectedTrees(batchId, expectedTrees, Date.now())) {
      throw new Error(`merge queue: could not persist complete expected trees for batch ${batchId}`);
    }
    return { batch: store.mergeQueue.batches.readOpen({ id: batchId })!, path, expectedTrees };
  }

  const closedAt = Date.now();
  if (!store.mergeQueue.batches.closeEmpty(batchId, closedAt)) throw new Error(`merge queue: could not close empty batch ${batchId}`);
  boundary.removeStack(batchId, path);
  return { batch, path, expectedTrees: [] };
}

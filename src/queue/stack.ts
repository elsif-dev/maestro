import type { MergeQueueBatch, QueueEntry, Store } from "../store/store.ts";
import type { StackApplyResult, StackBoundary } from "./boundaries.ts";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

export type Clock = { now(): number };

export type StackLockIdentity = { run_id: string; generation: number };
export type StackResult = {
  batch: MergeQueueBatch;
  path: string;
  expectedTrees: { entry_id: number; expected_tree: string }[];
};

export function canonicalPath(batchId: number, checkoutRoot: string): string {
  return join(realpathSync(checkoutRoot), ".maestro", "worktrees", `merge-queue-stack-${batchId}`);
}

function isCanonicalPath(path: string, canonical: string): boolean {
  if (resolve(path) !== canonical) return false;
  const parent = join(canonical, "..");
  if (existsSync(parent) && realpathSync(parent) !== parent) return false;
  return !existsSync(path) || realpathSync(path) === canonical;
}

export function addStackToRunAllowlist(
  store: Store,
  batchId: number,
  path: string,
  identity: StackLockIdentity,
  checkoutRoot: string,
  _clock: Clock,
): boolean {
  return store.tx(() => {
    const canonical = canonicalPath(batchId, checkoutRoot);
    const batch = store.mergeQueue.batches.readOpen({ id: batchId });
    const lock = store.mergeQueue.lock();
    if (!isCanonicalPath(path, canonical) || batch?.stack_worktree !== path ||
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

export function applySurvivors(
  store: Store,
  batchId: number,
  members: readonly QueueEntry[],
  path: string,
  baseTree: string,
  boundary: StackBoundary<QueueEntry & { sourceSha?: string }>,
  clock: Clock,
): { expectedTrees: { entry_id: number; expected_tree: string }[]; bouncedAny: boolean } {
  let bouncedAny = false;
  for (let pass = 0; pass < Math.max(1, members.length); pass++) {
    const current = store.mergeQueue.batches.readOpen({ id: batchId });
    if (!current) throw new Error(`merge queue: batch ${batchId} closed unexpectedly`);
    const active = new Set(current.members.map(member => member.entry_id));
    const expectedTrees: { entry_id: number; expected_tree: string }[] = [];
    let bounced = false;
    for (const selected of members) {
      if (!active.has(selected.id)) continue;
      const entry = store.mergeQueue.get(selected.id);
      if (!entry) throw new Error(`merge queue: active batch entry ${selected.id} is unavailable`);
      const owner = boundary.ownerDirty(entry);
      if (owner.dirty) {
        bounce(store, entry, batchId, reasonFor({ class: "dirty", paths: owner.paths })!, clock.now());
        bounced = bouncedAny = true;
        break;
      }
      let sourceSha = store.mergeQueue.batches.sourceShaOf(batchId, entry.id);
      const sourceHead = (boundary as StackBoundary<QueueEntry> & { sourceHead?: (entry: QueueEntry) => string }).sourceHead;
      if (!sourceSha && sourceHead) {
        sourceSha = sourceHead(entry);
        if (!sourceSha.trim() || !store.mergeQueue.batches.recordSourceSha(batchId, entry.id, sourceSha, clock.now())) {
          throw new Error(`merge queue: could not record source SHA for entry ${entry.id}`);
        }
      }
      const applied = boundary.apply(sourceSha ? { ...entry, sourceSha } : entry, path);
      if (applied.class !== "clean" && applied.class !== "trivial" && applied.class !== "non_trivial") {
        throw new Error(`merge queue: unsupported stack result for entry ${entry.id}`);
      }
      if (applied.class === "non_trivial") {
        bounce(store, entry, batchId, reasonFor(applied)!, clock.now());
        bounced = bouncedAny = true;
        break;
      }
      if (typeof applied.tree !== "string" || !applied.tree.trim()) throw new Error(`merge queue: missing tree for entry ${entry.id}`);
      expectedTrees.push({ entry_id: entry.id, expected_tree: applied.tree });
    }
    if (!bounced) return { expectedTrees, bouncedAny };
    boundary.resetStack(batchId, path, baseTree);
  }
  return { expectedTrees: [], bouncedAny };
}

export function buildStack(
  store: Store,
  batchId: number,
  boundary: StackBoundary<QueueEntry>,
  lockIdentity: StackLockIdentity,
  checkoutRoot: string,
  clock: Clock,
): StackResult {
  let batch = store.mergeQueue.batches.readOpen({ id: batchId });
  if (!batch) throw new Error(`merge queue: batch ${batchId} is not open`);
  if (boundary.mainTree() !== batch.base_tree) throw new Error("merge queue: main tree changed since batch claim");
  // A batch opened before this column existed still has a null original base. Record the claim
  // base only while no member has merged, so a later prefix is not stored as the original.
  if (batch.original_base_tree === undefined && !batch.members.some(member => store.mergeQueue.get(member.entry_id)?.state === "merged")) {
    if (store.mergeQueue.batches.recordOriginalBaseIfAbsent(batchId, batch.base_tree, clock.now())) {
      const filled = store.mergeQueue.batches.readOpen({ id: batchId });
      if (filled) batch = filled;
    }
  }

  const canonical = canonicalPath(batchId, checkoutRoot);
  const path = batch.stack_worktree ?? canonical;
  if (!isCanonicalPath(path, canonical)) {
    throw new Error(`merge queue: batch ${batchId} has a non-canonical stack path`);
  }
  const existingStack = Boolean(batch.stack_worktree) || existsSync(path);
  if (existingStack) {
    if (boundary.reprepareStack) {
      boundary.reprepareStack(batchId, path, batch.base_tree);
      boundary.resetStack(batchId, path, batch.base_tree);
    } else {
      boundary.prepareStack(batchId, path, batch.base_tree);
    }
  } else {
    boundary.prepareStack(batchId, path, batch.base_tree);
  }
  if (!batch.stack_worktree && !store.mergeQueue.batches.setStack(batchId, { stack_worktree: path, base_tree: batch.base_tree, updated_at: clock.now() })) {
    throw new Error(`merge queue: could not persist stack path for batch ${batchId}`);
  }
  if (!addStackToRunAllowlist(store, batchId, path, lockIdentity, checkoutRoot, clock)) {
    throw new Error("merge queue: current run lock does not allow this stack");
  }

  const entries = batch.members.map(member => {
    const entry = store.mergeQueue.get(member.entry_id);
    if (!entry || entry.state !== "integrating") throw new Error(`merge queue: active batch entry ${member.entry_id} is unavailable`);
    return entry;
  });
  const { expectedTrees } = applySurvivors(store, batchId, entries, path, batch.base_tree, boundary, clock);
  if (store.mergeQueue.batches.readOpen({ id: batchId })?.members.length) {
    if (!store.mergeQueue.batches.setExpectedTrees(batchId, expectedTrees, clock.now())) {
      throw new Error(`merge queue: could not persist complete expected trees for batch ${batchId}`);
    }
    return { batch: store.mergeQueue.batches.readOpen({ id: batchId })!, path, expectedTrees };
  }

  const closedAt = clock.now();
  if (!store.mergeQueue.batches.closeEmpty(batchId, closedAt)) throw new Error(`merge queue: could not close empty batch ${batchId}`);
  boundary.removeStack(batchId, path);
  return { batch, path, expectedTrees: [] };
}

/** Async counterpart used by queueNext boundaries; production boundaries are synchronous, while
 * injected orchestration boundaries may wait (for example, while a competing claim is tested). */
export async function buildStackAsync(
  store: Store, batchId: number, boundary: StackBoundary<QueueEntry>, lockIdentity: StackLockIdentity,
  checkoutRoot: string, clock: Clock,
): Promise<StackResult> {
  let batch = store.mergeQueue.batches.readOpen({ id: batchId });
  if (!batch) throw new Error(`merge queue: batch ${batchId} is not open`);
  if (await boundary.mainTree() !== batch.base_tree) throw new Error("merge queue: main tree changed since batch claim");
  if (batch.original_base_tree === undefined && !batch.members.some(member => store.mergeQueue.get(member.entry_id)?.state === "merged")) {
    if (store.mergeQueue.batches.recordOriginalBaseIfAbsent(batchId, batch.base_tree, clock.now())) batch = store.mergeQueue.batches.readOpen({ id: batchId }) ?? batch;
  }
  const canonical = canonicalPath(batchId, checkoutRoot);
  const path = batch.stack_worktree ?? canonical;
  const storedPath = Boolean(batch.stack_worktree);
  if (!isCanonicalPath(path, canonical) && !storedPath) throw new Error(`merge queue: batch ${batchId} has a non-canonical stack path`);
  const existing = storedPath || existsSync(path);
  if (existing) {
    if (!boundary.reprepareStack) throw new Error(`merge queue: batch ${batchId} stack cannot be recovered`);
    await boundary.reprepareStack(batchId, path, batch.base_tree);
    await boundary.resetStack(batchId, path, batch.base_tree);
  } else await boundary.prepareStack(batchId, path, batch.base_tree);
  if (!batch.stack_worktree && !store.mergeQueue.batches.setStack(batchId, { stack_worktree: path, base_tree: batch.base_tree, updated_at: clock.now() })) {
    throw new Error(`merge queue: could not persist stack path for batch ${batchId}`);
  }
  if (isCanonicalPath(path, canonical) && !addStackToRunAllowlist(store, batchId, path, lockIdentity, checkoutRoot, clock)) throw new Error("merge queue: current run lock does not allow this stack");
  const members = batch.members.map(member => store.mergeQueue.get(member.entry_id)).filter((entry): entry is QueueEntry => Boolean(entry));
  let expectedTrees: { entry_id: number; expected_tree: string }[] = [];
  for (let pass = 0; pass < Math.max(1, members.length); pass++) {
    const current = store.mergeQueue.batches.readOpen({ id: batchId });
    if (!current) throw new Error(`merge queue: batch ${batchId} closed unexpectedly`);
    const active = new Set(current.members.map(member => member.entry_id));
    expectedTrees = [];
    let bounced = false;
    for (const selected of members) {
      if (!active.has(selected.id)) continue;
      const entry = store.mergeQueue.get(selected.id);
      if (!entry || entry.state !== "integrating") throw new Error(`merge queue: active batch entry ${selected.id} is unavailable`);
      const owner = await boundary.ownerDirty(entry);
      if (owner.dirty) {
        bounce(store, entry, batchId, reasonFor({ class: "dirty", paths: owner.paths })!, clock.now());
        bounced = true;
        break;
      }
      let sourceSha = store.mergeQueue.batches.sourceShaOf(batchId, entry.id);
      const sourceHead = (boundary as StackBoundary<QueueEntry> & { sourceHead?: (entry: QueueEntry) => string }).sourceHead;
      if (!sourceSha && sourceHead) {
        sourceSha = sourceHead(entry);
        if (!sourceSha.trim() || !store.mergeQueue.batches.recordSourceSha(batchId, entry.id, sourceSha, clock.now())) {
          throw new Error(`merge queue: could not record source SHA for entry ${entry.id}`);
        }
      }
      const applied = await boundary.apply(sourceSha ? { ...entry, sourceSha } as QueueEntry & { sourceSha: string } : entry, path);
      if (applied.class === "non_trivial") {
        bounce(store, entry, batchId, reasonFor(applied)!, clock.now());
        bounced = true;
        break;
      }
      if (applied.class !== "clean" && applied.class !== "trivial") throw new Error(`merge queue: unsupported stack result for entry ${entry.id}`);
      if (!applied.tree?.trim()) throw new Error(`merge queue: missing tree for entry ${entry.id}`);
      expectedTrees.push({ entry_id: entry.id, expected_tree: applied.tree });
    }
    if (!bounced) break;
    await boundary.resetStack(batchId, path, batch.base_tree);
  }
  if (store.mergeQueue.batches.readOpen({ id: batchId })?.members.length) {
    if (!store.mergeQueue.batches.setExpectedTrees(batchId, expectedTrees, clock.now())) throw new Error(`merge queue: could not persist complete expected trees for batch ${batchId}`);
    return { batch: store.mergeQueue.batches.readOpen({ id: batchId })!, path, expectedTrees };
  }
  if (!store.mergeQueue.batches.closeEmpty(batchId, clock.now())) throw new Error(`merge queue: could not close empty batch ${batchId}`);
  await boundary.removeStack(batchId, path);
  return { batch, path, expectedTrees: [] };
}

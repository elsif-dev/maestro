import { classifyReviewerResult, reviewerVerdict } from "../pr/gates.ts";
import { realpathSync } from "node:fs";
import type { MergeQueueBatch, QueueEntry, Store } from "../store/store.ts";
import type { StackBoundary } from "./boundaries.ts";
import type { MergedDiffPort } from "./merged-diff.ts";
import { transition } from "./queue.ts";
import { batchAttemptFingerprint } from "./retest-dispatch.ts";
import { applySurvivors, canonicalPath, type Clock, type StackLockIdentity } from "./stack.ts";

export type RemovalOutcome = { kind: "bounced"; reason: string } | { kind: "dequeued" };
export type RemovalResult =
  | { kind: "closed" }
  | { kind: "retest" }
  | { kind: "pending"; error: string }
  | { kind: "refused"; reason: "incident" | "uncertain_merge" | "not_member" | "terminal" | "merging" | "missing_expected_tree" };

type RemovalRefusal = Extract<RemovalResult, { kind: "refused" }>["reason"];
type RemovalStack = StackBoundary<QueueEntry & { sourceSha?: string }>;

export interface RemovalDeps {
  store: Store;
  clock: Clock;
  stack: RemovalStack;
  diff: MergedDiffPort;
  lockIdentity: StackLockIdentity;
  checkoutRoot: string;
  stop?(ids: readonly string[]): unknown;
}

const refused = (reason: RemovalRefusal): RemovalResult => ({ kind: "refused", reason });
const closed: RemovalResult = { kind: "closed" };
const retest: RemovalResult = { kind: "retest" };
const PENDING_ERROR_CAP = 500;

function stderrText(error: unknown): string {
  if (!error || typeof error !== "object" || !("stderr" in error)) return "";
  const stderr = (error as { stderr?: unknown }).stderr;
  if (typeof stderr === "string") return stderr;
  if (stderr instanceof Uint8Array) return Buffer.from(stderr).toString("utf8");
  return "";
}

/** Collapse a thrown git or store error, keeping stderr when the message does not already. */
function errorDetail(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const stderr = stderrText(error).trim();
  return stderr && !message.includes(stderr) ? `${message} ${stderr}` : message;
}

function pendingError(text: string): RemovalResult {
  return { kind: "pending", error: text.replace(/\s+/g, " ").trim().slice(0, PENDING_ERROR_CAP) };
}

function pendingStep(step: string, error: unknown): RemovalResult {
  return pendingError(`${step}: ${errorDetail(error)}`);
}

function terminal(state: string | undefined): boolean {
  return state === "merged" || state === "failed" || state === "bounced" || state === "dequeued";
}

function stopBestEffort(deps: RemovalDeps, ids: readonly string[]): void {
  const live = ids.filter(Boolean);
  if (!live.length || !deps.stop) return;
  try { deps.stop(live); }
  catch { /* A late report cannot attach once the store row is gone. */ }
}

/** The k-prefix: each verified merge advances the base to that member's own expected tree. */
function derivedBase(store: Store, batch: MergeQueueBatch): string | undefined {
  let base = batch.base_tree;
  for (const member of batch.members) {
    if (store.mergeQueue.get(member.entry_id)?.state !== "merged") continue;
    const tree = member.expected_tree?.trim();
    if (!tree) return undefined;
    base = tree;
  }
  return base;
}

function activeSurvivors(store: Store, batch: MergeQueueBatch): QueueEntry[] {
  const survivors: QueueEntry[] = [];
  for (const member of batch.members) {
    const entry = store.mergeQueue.get(member.entry_id);
    if (entry && !terminal(entry.state)) survivors.push(entry);
  }
  return survivors;
}

function stopReason(store: Store, batch: MergeQueueBatch): RemovalRefusal | undefined {
  if (store.mergeQueue.batches.latestUnresolvedIncident()?.batchId === batch.id) return "incident";
  if (batch.resolve_cursor?.startsWith("uncertain_merge:")) return "uncertain_merge";
  return undefined;
}

function stackPath(batch: MergeQueueBatch, deps: RemovalDeps): string {
  return batch.stack_worktree ?? canonicalPath(batch.id, deps.checkoutRoot);
}

/**
 * Finish the git work and transaction 2 for an already recorded removal. The before ids are
 * read back from the member rows, so a retry after transaction 1 does not need to recompute
 * them against a worktree that may already have moved.
 */
async function finishRestack(
  batch: MergeQueueBatch,
  base: string,
  removedPr: number,
  deps: RemovalDeps,
): Promise<RemovalResult> {
  const { store, clock } = deps;
  const path = stackPath(batch, deps);
  try { deps.stack.checkoutTree(batch.id, path, base); }
  catch (error) { return pendingStep(`checkout base ${base}`, error); }

  const current = store.mergeQueue.batches.readOpen({ id: batch.id });
  if (!current) return closed;
  let applied: ReturnType<typeof applySurvivors>;
  try {
    applied = applySurvivors(store, current.id, activeSurvivors(store, current), path, base, deps.stack, clock);
  } catch (error) { return pendingStep("apply survivors", error); }

  const afterApply = store.mergeQueue.batches.readOpen({ id: batch.id });
  if (!afterApply) return closed;
  if (!applied.expectedTrees.length) {
    return store.mergeQueue.batches.closeAfterRemoval(afterApply.id, clock.now()) ? closed : pendingError("could not close batch after removal");
  }

  const survivors: { entry_id: number; expected_tree: string; merged_diff_id: string }[] = [];
  const clearReviewEntryIds: number[] = [];
  let parent = base;
  for (const tree of applied.expectedTrees) {
    const member = afterApply.members.find(row => row.entry_id === tree.entry_id);
    if (!member) return pendingError(`member row missing for entry ${tree.entry_id}`);
    let afterId: string;
    try { afterId = deps.diff.patchId(parent, tree.expected_tree); }
    catch (error) { return pendingStep(`patch-id for entry ${tree.entry_id}`, error); }
    const beforeId = member.merged_diff_id?.trim();
    if (!beforeId || beforeId !== afterId) clearReviewEntryIds.push(tree.entry_id);
    survivors.push({ entry_id: tree.entry_id, expected_tree: tree.expected_tree, merged_diff_id: afterId });
    parent = tree.expected_tree;
  }

  const reason = `restacked after PR #${removedPr} removal; new QA required`;
  const at = clock.now();
  const previousBase = afterApply.base_tree;
  try {
    store.tx(() => {
      if (!store.mergeQueue.batches.commitRestack(afterApply.id, previousBase, base, survivors, clearReviewEntryIds, at, true)) {
        throw new Error(`merge queue: could not commit removal restack for batch ${afterApply.id}`);
      }
      for (const survivor of survivors) {
        const entry = store.mergeQueue.get(survivor.entry_id);
        if (!entry || !store.mergeQueue.cas(entry.id, { state: entry.state }, { reason, updated_at: at })) {
          throw new Error(`merge queue: could not record removal reason for entry ${survivor.entry_id}`);
        }
      }
    });
  } catch (error) { return pendingStep("commit restack", error); }
  return retest;
}

function isActiveMember(store: Store, batch: MergeQueueBatch, entryId: number): boolean {
  const entry = store.mergeQueue.get(entryId);
  if (!entry || terminal(entry.state) || entry.state === "merging") return false;
  return batch.members.some(row => row.entry_id === entryId);
}

export function reviewerRejection(store: Store, batch: MergeQueueBatch, entry: QueueEntry): string | undefined {
  const current = store.mergeQueue.batches.readOpen({ id: batch.id });
  const runId = current?.members.find(member => member.entry_id === entry.id)?.review_run_id?.trim();
  if (!runId) return undefined;
  const run = store.getRun(runId);
  if (!run || run.concluded_at === undefined || run.role !== "reviewer" || run.cwd !== entry.worktree) return undefined;
  const report = run.report as { result?: unknown } | undefined;
  const result = typeof report?.result === "string" ? report.result : "";
  if (reviewerVerdict(result)) return undefined;
  const classification = classifyReviewerResult(report?.result);
  const realpath = (path: string) => {
    try { return realpathSync(path); }
    catch { return path; }
  };
  const memberPath = realpath(entry.worktree);
  const attemptTags = {
    queue_batch_id: String(batch.id),
    queue_attempt: batchAttemptFingerprint(batch),
  };
  const taggedRuns = store.listRuns({ tags: attemptTags });
  const concludedReviewers = taggedRuns.filter(candidate => candidate.role === "reviewer" && candidate.concluded_at !== undefined && realpath(candidate.cwd) === memberPath);
  if ((classification === "inconclusive" || classification === "sandbox") && concludedReviewers.length < 2) return undefined;

  const trimmed = result.replace(/\s+/g, " ").trim();
  if (classification === "inconclusive" || classification === "sandbox") {
    return (`reviewer inconclusive: ${trimmed || "reviewer verdict is not approve"}`).slice(0, 500);
  }
  return trimmed.slice(0, 500) || "reviewer verdict is not approve";
}

export async function removeMemberAndRetest(
  batch: MergeQueueBatch,
  entryId: number,
  outcome: RemovalOutcome,
  deps: RemovalDeps,
): Promise<RemovalResult> {
  const { store, clock } = deps;
  let current = store.mergeQueue.batches.readOpen({ id: batch.id });
  if (!current) return refused("terminal");

  const stop = stopReason(store, current);
  if (stop) return refused(stop);

  let skipBeforeIds = false;
  if (current.removal_entry_id !== undefined && current.removal_entry_id !== null) {
    const pendingId = current.removal_entry_id;
    const pendingBase = derivedBase(store, current);
    if (pendingBase === undefined) return refused("missing_expected_tree");
    const pendingPr = store.mergeQueue.get(pendingId)?.pr ?? 0;
    const finished = await finishRestack(current, pendingBase, pendingPr, deps);
    const dequeuePastPending = finished.kind === "pending"
      && outcome.kind === "dequeued"
      && entryId !== pendingId;
    if (finished.kind === "retest") {
      const resumed = store.mergeQueue.batches.readOpen({ id: batch.id });
      if (!resumed?.members.some(member => member.entry_id === entryId)) return finished;
      current = resumed;
    } else if (dequeuePastPending) {
      // The first removal already stored every survivor's merged_diff_id. Expected trees are
      // stale until this checkout finishes, so do not recompute them against the worktree.
      const resumed = store.mergeQueue.batches.readOpen({ id: batch.id });
      if (!resumed || !isActiveMember(store, resumed, entryId)) return finished;
      current = resumed;
      skipBeforeIds = true;
    } else {
      return finished;
    }
  }

  const entry = store.mergeQueue.get(entryId);
  const member = current.members.find(row => row.entry_id === entryId);
  if (!entry || !member || terminal(entry.state)) {
    return refused(entry && terminal(entry.state) ? "terminal" : "not_member");
  }
  if (outcome.kind === "dequeued" && entry.state === "merging") return refused("merging");

  const base = derivedBase(store, current);
  if (base === undefined) return refused("missing_expected_tree");

  const beforeIds = new Map<number, string>();
  if (!skipBeforeIds) {
    let parent = base;
    for (const survivor of activeSurvivors(store, current)) {
      if (survivor.id === entryId) continue;
      const tree = current.members.find(row => row.entry_id === survivor.id)?.expected_tree?.trim();
      if (!tree) return refused("missing_expected_tree");
      beforeIds.set(survivor.id, deps.diff.patchId(parent, tree));
      parent = tree;
    }
  }

  const previousQaRunId = current.qa_run_id;
  let closedInTransaction = false;
  store.tx(() => {
    const at = clock.now();
    if (outcome.kind === "bounced") {
      transition(store, at, entry.pr, "bounced", { reason: outcome.reason });
    } else if (!store.mergeQueue.cas(entry.id, { state: entry.state }, { state: "dequeued", updated_at: at })) {
      throw new Error(`merge queue: could not dequeue batch member ${entry.id}`);
    }
    if (!store.mergeQueue.batches.removeMember(batch.id, entryId, at)) {
      throw new Error(`merge queue: could not remove batch member ${entryId}`);
    }
    const remaining = store.mergeQueue.batches.readOpen({ id: batch.id })!;
    const terminalOnly = remaining.members.every(row => {
      const state = store.mergeQueue.get(row.entry_id)?.state;
      return state === "merged" || state === "failed";
    });
    if (terminalOnly) {
      if (!store.mergeQueue.batches.closeTerminal(batch.id, at)) {
        throw new Error(`merge queue: could not close batch ${batch.id} after final removal`);
      }
      closedInTransaction = true;
      return;
    }
    store.mergeQueue.batches.deleteQaMemos(batch.id);
    if (!store.mergeQueue.batches.invalidateRemovedStack(batch.id, entryId, at)) {
      throw new Error(`merge queue: could not invalidate the removed stack for batch ${batch.id}`);
    }
    for (const [survivorId, beforeId] of beforeIds) {
      const stored = store.mergeQueue.batches.readOpen({ id: batch.id })!.members
        .find(row => row.entry_id === survivorId)?.merged_diff_id;
      if (!stored && !store.mergeQueue.batches.recordMergedDiffIfAbsent(batch.id, survivorId, beforeId, at)) {
        throw new Error(`merge queue: could not record merged diff for entry ${survivorId}`);
      }
    }
  });
  if (closedInTransaction) return closed;

  stopBestEffort(deps, previousQaRunId ? [previousQaRunId] : []);
  const afterTransaction = store.mergeQueue.batches.readOpen({ id: batch.id })!;
  return finishRestack(afterTransaction, base, entry.pr, deps);
}

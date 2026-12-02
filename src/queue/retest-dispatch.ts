import { createHash } from "node:crypto";
import { MERGE_QUEUE_LEASE_PRIORITY } from "../dispatch/launch.ts";
import type { DispatchRequest, DispatchReturn } from "./boundaries.ts";
import type { MergeQueueBatch, Store } from "../store/store.ts";

/** Options shared by the worker's batch dispatch tool and the removal retest. */
export type BatchDispatchInput = {
  brief: string;
  cwd: string;
  generationRunId: string;
  label?: string;
  tags?: Record<string, string>;
};

export type RetestDispatchRequest = DispatchRequest & {
  detach: true;
  worktree: false;
  queueChildOf: string;
};

function withGeneration(input: BatchDispatchInput, role: "qa" | "reviewer"): RetestDispatchRequest {
  const opts: RetestDispatchRequest = {
    role, brief: input.brief, cwd: input.cwd, detach: true, worktree: false,
    queueChildOf: input.generationRunId,
  };
  // Launch stamps queue_child_of from queueChildOf and drops a caller copy of that tag.
  if (input.tags !== undefined) opts.tags = input.tags;
  if (input.label !== undefined) opts.label = input.label;
  return opts;
}

export function batchQaDispatchOptions(input: BatchDispatchInput & { setup: boolean }): RetestDispatchRequest {
  return {
    ...withGeneration(input, "qa"),
    test: true,
    setup: input.setup,
    leasePriority: MERGE_QUEUE_LEASE_PRIORITY,
  };
}

export function batchReviewerDispatchOptions(input: BatchDispatchInput): RetestDispatchRequest {
  return withGeneration(input, "reviewer");
}

export type StackedReviewScope = {
  cwd: string;
  head: string;
  sourceSha?: string;
  firstParent?: (head: string) => string | undefined;
};

/**
 * A batch member's branch carries the whole stack. Scope its reviewer to the member's own
 * merge commit, so a predecessor's code cannot block this member.
 */
export function reviewerBriefWithStackScope(brief: string, scope: StackedReviewScope): string {
  let parent: string;
  try {
    parent = scope.firstParent?.(scope.head) ?? `${scope.head}^1`;
  } catch {
    parent = `${scope.head}^1`;
  }
  const source = scope.sourceSha ? ` The member's pre-stack source SHA was ${scope.sourceSha}.` : "";
  return `${brief}

## Review scope
This PR's branch was pushed as a stacked batch head, so \`origin/main...HEAD\` also contains earlier batch members' changes, which are reviewed separately. The recorded stacked head is \`${scope.head}\`; its first parent is \`${parent}\`. Review only this member's own delta with \`git -C ${scope.cwd} diff ${parent} ${scope.head}\`; findings outside that range must not block.${source}`;
}

export type RetestDeps = {
  store: Store;
  clock: { now(): number };
  dispatch(req: RetestDispatchRequest): DispatchReturn | Promise<DispatchReturn>;
  stackCwd: string;
  generationRunId: string;
  setup: boolean;
  qaBrief: string;
  reviewerBrief(entryId: number): string;
};

const terminalStates = new Set(["merged", "failed", "bounced", "dequeued"]);

/** Same bytes the batch dispatch tool stamps as `queue_attempt`: id, base tree, then members. */
export function batchAttemptFingerprint(batch: MergeQueueBatch): string {
  const trees = batch.members.map(member => ({ entry_id: member.entry_id, expected_tree: member.expected_tree ?? "" }));
  return createHash("sha256").update(JSON.stringify([batch.id, batch.base_tree, trees])).digest("hex");
}

/**
 * The removal restack's qa and its missing reviewers use F4's batch child path.
 * The caller's snapshot is not trusted: the gate is re-read from the store.
 */
export async function dispatchRetest(batch: MergeQueueBatch, deps: RetestDeps): Promise<void> {
  const current = deps.store.mergeQueue.batches.readOpen({ id: batch.id });
  if (!current) return;
  const pendingRemoval = current.removal_entry_id !== undefined && current.removal_entry_id !== null;
  if ((current.needs_retest ?? 0) !== 1 || current.qa_run_id || pendingRemoval || current.aborted_at !== undefined) return;
  const members = current.members.filter(member => !member.removed_at);
  if (!members.every(member => !!member.expected_tree?.trim())) return;

  const trees = members.map(member => ({ entry_id: member.entry_id, expected_tree: member.expected_tree! }));
  const tags = { queue_batch_id: String(current.id), queue_attempt: batchAttemptFingerprint(current) };
  const reviewers = members.filter(member => !member.review_run_id).flatMap(member => {
    const entry = deps.store.mergeQueue.get(member.entry_id);
    if (!entry?.worktree || terminalStates.has(entry.state)) return [];
    return [{ entryId: member.entry_id, cwd: entry.worktree }];
  });
  for (const reviewer of reviewers) {
    const result = await deps.dispatch(batchReviewerDispatchOptions({
      brief: deps.reviewerBrief(reviewer.entryId), cwd: reviewer.cwd, generationRunId: deps.generationRunId, tags,
    }));
    if (!deps.store.mergeQueue.batches.attachReviewRun(current.id, reviewer.entryId, result.run_id, deps.clock.now())) {
      throw new Error(`retest: reviewer run was not attached for entry ${reviewer.entryId}`);
    }
  }
  const qa = await deps.dispatch(batchQaDispatchOptions({
    brief: deps.qaBrief, cwd: deps.stackCwd, generationRunId: deps.generationRunId, setup: deps.setup, tags,
  }));
  if (!deps.store.mergeQueue.batches.attachQaRun(current.id, trees, qa.run_id, deps.clock.now())) {
    throw new Error("retest: qa run was not attached to the batch");
  }
}

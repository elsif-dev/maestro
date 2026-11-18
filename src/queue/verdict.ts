import { UsageError } from "../dispatch/launch.ts";
import type { ClassifiedQa } from "./boundaries.ts";
import { QueueError, transition } from "./queue.ts";
import type { MergeQueueBatch, QueueEntry, QueueState, Store } from "../store/store.ts";

export function realRedReason(qa: { failures: number; failure_names: readonly string[] }): string {
  return qa.failures === 1
    ? `real_red: 1 failure: ${qa.failure_names[0] ?? ""}`
    : `real_red: ${qa.failures} failures: ${qa.failure_names.join(", ")}`;
}

function nonempty(value: string | undefined, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (!value.trim()) throw new UsageError(`${field} must be nonempty`);
  return value;
}

function soloTarget(qa: ClassifiedQa): { target: "bounced" | "failed"; reason: string } | undefined {
  if (qa.class === "green") return undefined;
  return qa.class === "real_red" ? { target: "bounced", reason: realRedReason(qa) } : { target: "failed", reason: qa.reason };
}

function validateFields(qa: ClassifiedQa, solo: boolean, entry: QueueEntry, stateField: QueueState | undefined, reasonField: string | undefined): void {
  if (!solo) {
    if (stateField !== undefined) throw new QueueError("illegal_transition: merge queue: cannot move multi-member batch with explicit state", "illegal_transition");
    return;
  }
  const effect = soloTarget(qa);
  if (effect === undefined) {
    if (stateField !== undefined && stateField !== entry.state && stateField !== "reviewing") {
      throw new QueueError(`illegal_transition: merge queue: state ${stateField} conflicts with the green qa verdict for pr ${entry.pr}; a green qa result allows only reviewing; to ${stateField} for another reason, omit qa and pass state and reason`, "illegal_transition");
    }
    return;
  }
  const { target, reason } = effect;
  if (stateField !== undefined && stateField !== target) {
    throw new QueueError(`illegal_transition: merge queue: state ${stateField} conflicts with the ${qa.class} qa verdict for pr ${entry.pr}, which moves it to ${target}; omit state or pass ${target}, or omit qa and pass state and reason`, "illegal_transition");
  }
  if (reasonField !== undefined && reasonField !== reason) {
    throw new QueueError(`illegal_transition: merge queue: reason conflicts with the ${qa.class} qa verdict for pr ${entry.pr}, which sets reason ${JSON.stringify(reason)}; omit reason to store that, or omit qa and pass state ${target} with your own reason`, "illegal_transition");
  }
  if (entry.state === target && entry.reason !== reason) {
    throw new QueueError(`illegal_transition: merge queue: pr ${entry.pr} already ${target} for different reason`, "illegal_transition");
  }
}

function applySoloEffect(
  store: Store, now: number, solo: boolean, entry: QueueEntry, qa: ClassifiedQa, stateField: QueueState | undefined, testedTree: string | undefined,
): QueueEntry {
  if (!solo) return entry;
  const effect = soloTarget(qa);
  if (effect === undefined) {
    if (stateField === "reviewing" && entry.state !== "reviewing") {
      return transition(store, now, entry.pr, "reviewing", testedTree === undefined ? {} : { tested_tree: testedTree });
    }
    return entry;
  }
  const { target, reason } = effect;
  if (entry.state === target && entry.reason === reason) return entry;
  return transition(store, now, entry.pr, target, { reason, ...(testedTree === undefined ? {} : { tested_tree: testedTree }) });
}

export function recordQaVerdict(
  store: Store,
  target: { entry: QueueEntry; baseTree?: string } | { batchId: number; entryId?: number },
  qa: ClassifiedQa,
  now: number,
  fields?: { testedTree?: string; qaRunId?: string; state?: QueueState; reason?: string },
): { batch: MergeQueueBatch; entry: QueueEntry } {
  const testedTree = nonempty(fields?.testedTree, "tested_tree");
  const qaRunId = nonempty(fields?.qaRunId, "qa_run_id");
  const stateField = fields?.state;
  const reasonField = fields?.reason;

  return store.tx(() => {
    let batch: MergeQueueBatch;
    let entry: QueueEntry;

    if ("batchId" in target) {
      const open = store.mergeQueue.batches.readOpen({ id: target.batchId });
      if (!open) throw new QueueError("illegal_transition: merge queue: cannot move from closed to verdict", "illegal_transition");
      if (open.members.length === 0) throw new QueueError("illegal_transition: merge queue: cannot record verdict with no active members", "illegal_transition");
      batch = open;
      const member = target.entryId === undefined ? batch.members[0] : batch.members.find(item => item.entry_id === target.entryId);
      if (!member) throw new QueueError("illegal_transition: merge queue: member is not active in batch", "illegal_transition");
      entry = store.mergeQueue.get(member.entry_id)!;
    } else {
      const fresh = store.mergeQueue.get(target.entry.id);
      if (!fresh) throw new QueueError(`merge queue: no entry ${target.entry.id}`, "no_entry");
      entry = fresh;
      const open = store.mergeQueue.batches.readOpen({ entry_id: entry.id });
      if (open) {
        if (target.baseTree !== undefined && target.baseTree.trim() !== open.base_tree) {
          throw new QueueError("merge queue: base_tree conflicts with the open batch", "illegal_transition");
        }
        batch = open;
      } else {
        const base = target.baseTree?.trim();
        if (!base) throw new QueueError("merge queue: base_tree is required", "illegal_transition");
        batch = store.mergeQueue.batches.open({ base_tree: base, entry_ids: [entry.id], at: now });
      }
    }

    const solo = store.mergeQueue.batches.claimedMemberCount(batch.id) === 1;
    if (solo) entry = store.mergeQueue.get(batch.members[0]!.entry_id) ?? entry;

    // F1 class-only batches have no expected trees; F4 validates a prepared stack attempt.
    if (!solo && "batchId" in target && batch.members.some(member => member.expected_tree !== undefined)) {
      const members = batch.members;
      const finalTree = members.at(-1)?.expected_tree;
      if (!qaRunId || qaRunId !== batch.qa_run_id || !testedTree || !finalTree
        || members.some(member => !member.expected_tree) || testedTree !== finalTree) {
        throw new QueueError("illegal_transition: merge queue: qa run or final expected tree does not match batch", "illegal_transition");
      }
    }

    const storedClass = batch.qa_class;
    const storedRun = batch.qa_run_id;
    const storedTree = batch.tested_tree;

    const classMatches = qa.class === storedClass;
    const runMatches = qaRunId === undefined || qaRunId === storedRun;
    const treeMatches = testedTree === undefined || testedTree === storedTree;

    let kind: "first" | "same-run" | "retry";
    if (storedClass === undefined) {
      kind = "first";
    } else if (classMatches && runMatches && treeMatches) {
      kind = "same-run";
    } else if (storedClass === "inconclusive" && typeof storedRun === "string" && storedRun.length > 0
      && typeof qaRunId === "string" && qaRunId.length > 0 && qaRunId !== storedRun) {
      kind = "retry";
    } else {
      throw new QueueError("illegal_transition: merge queue: consumed qa verdict", "illegal_transition");
    }

    validateFields(qa, solo, entry, stateField, reasonField);

    if (kind !== "same-run") {
      const rec: { qa_class: ClassifiedQa["class"]; tested_tree?: string | null; qa_run_id?: string | null; updated_at: number; inconclusive_retries?: number; previousQaRunId?: string } = {
        qa_class: qa.class, updated_at: now,
      };
      if (testedTree !== undefined) rec.tested_tree = testedTree;
      if (qaRunId !== undefined) rec.qa_run_id = qaRunId;
      if (kind === "retry") {
        rec.inconclusive_retries = batch.inconclusive_retries + 1;
        rec.previousQaRunId = storedRun;
      }
      const ok = store.mergeQueue.batches.recordQa(batch.id, rec);
      if (!ok) throw new QueueError("illegal_transition: merge queue: cannot move batch to verdict", "illegal_transition");
      batch = store.mergeQueue.batches.readOpen({ id: batch.id })!;
    }

    if (kind !== "retry") {
      entry = applySoloEffect(store, now, solo, entry, qa, stateField, testedTree);
    }

    const outEntry = store.mergeQueue.get(entry.id) ?? entry;
    return { batch, entry: outEntry };
  });
}

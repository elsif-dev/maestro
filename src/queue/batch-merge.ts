import type { MergeQueueBatch, MergeQueueBatchMember, QueueEntry } from "../store/store.ts";
import type { BatchMergeDeps, BatchMergeResult, MergeBoundary } from "./boundaries.ts";
import { transition } from "./queue.ts";

type Deps = MergeBoundary & BatchMergeDeps;
const precondition: BatchMergeResult = { kind: "handoff", reason: "precondition" };

function activeMembers(batch: MergeQueueBatch, deps: Deps) {
  return batch.members.filter(member => {
    const state = deps.store.mergeQueue.get(member.entry_id)?.state;
    return state !== "merged" && state !== "failed" && state !== "bounced" && state !== "dequeued";
  });
}

async function validMember(batch: MergeQueueBatch, member: MergeQueueBatchMember, deps: Deps): Promise<QueueEntry | undefined> {
  const entry = deps.store.mergeQueue.get(member.entry_id);
  if (!entry || !member.expected_tree?.trim() || !member.review_run_id?.trim() || !deps.approvalOf(entry)) return undefined;
  if (entry.state !== "integrating" && entry.state !== "merging") return undefined;
  if (entry.merge_sha) return undefined;
  try { await deps.headManifest.validateHead(batch, entry); }
  catch { return undefined; }
  return entry;
}

function green(batch: MergeQueueBatch): BatchMergeResult | undefined {
  if (batch.qa_class === "real_red" || batch.qa_class === "inconclusive") return { kind: "handoff", reason: "not_green" };
  if (batch.qa_class !== "green" || !batch.qa_run_id?.trim() ||
      !batch.members.length || batch.members.some(member => !member.expected_tree?.trim()) ||
      batch.tested_tree !== batch.members.at(-1)?.expected_tree) return precondition;
  return undefined;
}

function incident(deps: Deps, batchId: number): BatchMergeResult | undefined {
  const latest = deps.store.mergeQueue.batches.latestUnresolvedIncident();
  if (latest?.batchId === batchId) return { kind: "stop", reason: latest.state };
  return undefined;
}

function readMain(deps: Deps): string | undefined {
  try { return deps.mainTree()?.trim() || undefined; }
  catch { return undefined; }
}

function recordRestackReason(batchId: number, deps: Deps, reason: string): void {
  const batch = deps.store.mergeQueue.batches.readOpen({ id: batchId });
  if (!batch) throw new Error(`merge queue: batch ${batchId} is not open after restack`);
  deps.store.tx(() => {
    for (const member of activeMembers(batch, deps)) {
      const entry = deps.store.mergeQueue.get(member.entry_id);
      if (!entry || !deps.store.mergeQueue.cas(entry.id, { state: entry.state }, {
        state: entry.state, reason, updated_at: deps.clock.now(),
      })) throw new Error(`merge queue: could not record restack reason for entry ${member.entry_id}`);
    }
  });
}

export async function mergeBatch(batch: MergeQueueBatch, boundaries: Deps): Promise<BatchMergeResult> {
  const { store, clock } = boundaries;
  let current = store.mergeQueue.batches.readOpen({ id: batch.id });
  if (!current) return precondition;
  const stopped = incident(boundaries, batch.id);
  if (stopped) return stopped;
  if (current.resolve_cursor?.startsWith("uncertain_merge:")) return { kind: "stop", reason: "uncertain_merge" };
  const verdict = green(current);
  if (verdict) return verdict;
  const qaRunId = current.qa_run_id;
  for (const member of activeMembers(current, boundaries)) {
    if (!await validMember(current, member, boundaries)) return precondition;
  }
  if (typeof boundaries.mainTree !== "function" || !readMain(boundaries)) return precondition;

  let base = current.base_tree;
  for (const member of current.members) {
    current = store.mergeQueue.batches.readOpen({ id: batch.id });
    if (!current) return precondition;
    const fresh = current.members.find(row => row.entry_id === member.entry_id);
    if (!fresh) continue;
    const state = store.mergeQueue.get(fresh.entry_id)?.state;
    if (state === "merged") { base = fresh.expected_tree ?? base; continue; }
    if (state === "failed" || state === "bounced" || state === "dequeued") continue;
    if (green(current) || current.qa_run_id !== qaRunId) return precondition;
    const entry = await validMember(current, fresh, boundaries);
    if (!entry) return precondition;
    const actual = readMain(boundaries);
    if (!actual) return precondition;
    if (actual !== base) {
      if (!boundaries.restackSurvivors) return precondition;
      try { boundaries.restackSurvivors(batch.id, actual); }
      catch { return precondition; }
      recordRestackReason(batch.id, boundaries, "restacked on external main tree; new QA required");
      return { kind: "handoff", reason: "external_move" };
    }
    if (entry.state !== "merging") transition(store, clock.now(), entry.pr, "merging");
    const result = await boundaries.prMerge(entry);
    const failed = result.gates.filter(gate => !gate.ok);
    if (failed.some(gate => gate.error?.op === "merge") || (result.merged && !result.merge_sha?.trim())) {
      if (!store.mergeQueue.batches.setResolveCursor(batch.id, `uncertain_merge:${entry.id}:${clock.now()}`, clock.now())) {
        return { kind: "stop", reason: "uncertain_merge" };
      }
      return { kind: "stop", reason: "uncertain_merge" };
    }
    if (failed.some(gate => gate.error?.op === "read")) return { kind: "handoff", reason: "read_error" };
    if (!result.merged) {
      const reason = failed.map(gate => `${gate.name}: ${gate.detail}`).join("; ") || "pr_merge refused";
      store.tx(() => {
        transition(store, clock.now(), entry.pr, "bounced", { reason });
        if (!store.mergeQueue.batches.removeMember(batch.id, entry.id, clock.now())) {
          throw new Error(`merge queue: could not remove refused member ${entry.id}`);
        }
      });
      if (!activeMembers(store.mergeQueue.batches.readOpen({ id: batch.id })!, boundaries).length) {
        if (!store.mergeQueue.batches.closeTerminal(batch.id, clock.now())) return precondition;
        return { kind: "closed" };
      }
      try { boundaries.restackSurvivors?.(batch.id, base); }
      catch { return { kind: "handoff", reason: "gate_refused" }; }
      if (boundaries.restackSurvivors) recordRestackReason(batch.id, boundaries, `restacked after PR #${entry.pr} removal; new QA required`);
      return { kind: "handoff", reason: "gate_refused" };
    }
    const mergeSha = result.merge_sha!.trim();
    const after = readMain(boundaries);
    const incidentBase = {
      batchId: batch.id, entryId: entry.id, landedPr: entry.pr, mergeSha,
      expectedTree: fresh.expected_tree!, drain: "stopped" as const,
      nextStep: "inspect the incident and reconcile main before deciding what to do next", at: clock.now(),
    };
    if (!after) {
      store.tx(() => {
        if (!store.mergeQueue.cas(entry.id, { state: "merging" }, { state: "merging", merge_sha: mergeSha, updated_at: clock.now() })) {
          throw new Error(`merge queue: could not record pending merge SHA for entry ${entry.id}`);
        }
        store.mergeQueue.batches.recordIncident({ ...incidentBase, actualTree: null, state: "pending_comparison" });
      });
      return { kind: "stop", reason: "pending_comparison" };
    }
    if (after !== fresh.expected_tree) {
      store.tx(() => {
        transition(store, clock.now(), entry.pr, "merged", { merge_sha: mergeSha });
        for (const survivor of current!.members) {
          if (survivor.entry_id === entry.id) continue;
          const other = store.mergeQueue.get(survivor.entry_id);
          if (other && other.state !== "merged" && other.state !== "failed" && other.state !== "bounced" && other.state !== "dequeued") {
            transition(store, clock.now(), other.pr, "failed", {
              reason: `batch stopped after tree mismatch; expected_tree=${survivor.expected_tree}; actual_tree=${after}`,
            });
          }
        }
        store.mergeQueue.batches.recordIncident({ ...incidentBase, actualTree: after, state: "confirmed_mismatch" });
      });
      return { kind: "stop", reason: "confirmed_mismatch" };
    }
    transition(store, clock.now(), entry.pr, "merged", { merge_sha: mergeSha });
    base = fresh.expected_tree!;
  }
  if (!store.mergeQueue.batches.closeTerminal(batch.id, clock.now())) return precondition;
  return { kind: "closed" };
}

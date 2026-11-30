import { realpathSync } from "node:fs";
import type { Ctx } from "../dispatch/launch.ts";
import type { QaClass } from "./boundaries.ts";
import { removeMemberAndRetest, reviewerRejection, type RemovalDeps } from "./member-removal.ts";
import type { PullView } from "./pull-view.ts";
import { transition } from "./queue.ts";
import { batchAttemptFingerprint } from "./retest-dispatch.ts";
import type { BatchIncident, BatchQaPhase, MergeQueueBatch, MergeQueueBatchMember, QueueEntry, Run, Store } from "../store/store.ts";

export type ContinuationHold =
  | "aborted"
  | "confirmed_mismatch"
  | "pending_comparison"
  | "uncertain_merge"
  | "orphan_ambiguous";

export type ContinuationResult = { kind: "resume" } | { kind: "hold"; reason: ContinuationHold };

type ContinuationDeps = {
  pull(pr: number): Promise<PullView | "unavailable">;
  mainTree(): string | undefined;
  wait(runId: string): Promise<"live" | "concluded" | "gone">;
  readRunQaResult(runId: string): { qa_result: string } | undefined;
  now(): number;
  removalDeps(batch: MergeQueueBatch): RemovalDeps;
};

type WaitStatus = "live" | "concluded" | "gone";

const TERMINAL = new Set(["merged", "failed", "bounced", "dequeued"]);
const INCIDENT_NEXT = "inspect the incident and reconcile main before deciding what to do next";

const resume: ContinuationResult = { kind: "resume" };
const hold = (reason: ContinuationHold): ContinuationResult => ({ kind: "hold", reason });

/**
 * Derives each open multi-member batch's step from the columns already stored.
 * A one-entry batch is skipped. The first hold is the result.
 */
export async function continueBatch(ctx: Ctx, deps: ContinuationDeps): Promise<ContinuationResult> {
  const ids = ctx.store.mergeQueue.batches.listOpen()
    .filter(batch => ctx.store.mergeQueue.batches.claimedMemberCount(batch.id) >= 2)
    .map(batch => batch.id)
    .sort((left, right) => left - right);
  for (const id of ids) {
    const result = await continueOne(ctx, deps, id);
    if (result.kind === "hold") return result;
  }
  return resume;
}

async function continueOne(ctx: Ctx, deps: ContinuationDeps, batchId: number): Promise<ContinuationResult> {
  const store = ctx.store;
  let batch = store.mergeQueue.batches.readOpen({ id: batchId });
  if (!batch) return resume;
  // Abort and a confirmed mismatch write nothing and do not call clearAborted.
  if (batch.aborted_at != null) return hold("aborted");
  const incident = incidentFor(store, batch.id);
  if (incident?.state === "confirmed_mismatch") return hold("confirmed_mismatch");

  const reconciled = await reconcile(store, deps, batch);
  if (reconciled.kind !== "continue") return reconciled.result;
  batch = store.mergeQueue.batches.readOpen({ id: batchId });
  if (!batch) return resume;
  // A pending F7 checkout is finished by the driver drain, not here.
  if (batch.removal_entry_id != null) return resume;
  // Retest pending is before orphan attach. attachQaRun would clear needs_retest.
  if ((batch.needs_retest ?? 0) === 1 && !batch.qa_run_id) return resume;

  const orphan = attachOrphans(store, deps, batch);
  if (orphan.kind === "hold") return orphan;
  batch = store.mergeQueue.batches.readOpen({ id: batchId });
  if (!batch) return resume;

  const rejection = predecessorRejection(store, batch);
  if (rejection) {
    await removeMemberAndRetest(batch, rejection.entryId, { kind: "bounced", reason: rejection.reason }, deps.removalDeps(batch));
    return resume;
  }

  // A live recorded qa is still in flight. Do not restack or advance this batch on this call.
  if (await adoptRecordedQa(store, deps, batch) === "live") return resume;
  batch = store.mergeQueue.batches.readOpen({ id: batchId });
  if (!batch) return resume;

  const main = reconciled.mainRead ? reconciled.main : readMain(deps);
  batch = advanceUnstackedBase(store, batch, main, deps.now());
  if (batch) applyExternalMove(ctx, deps, batch, main);
  return resume;
}

function incidentFor(store: Store, batchId: number): BatchIncident | undefined {
  return store.mergeQueue.batches.incidentFor(batchId);
}

function holdFor(incident: BatchIncident | undefined): ContinuationHold {
  return incident?.state === "pending_comparison" ? "pending_comparison" : "uncertain_merge";
}

function readMain(deps: ContinuationDeps): string | undefined {
  try {
    const value = deps.mainTree()?.trim();
    return value ? value : undefined;
  } catch {
    return undefined;
  }
}

async function readPull(deps: ContinuationDeps, pr: number): Promise<PullView | "unavailable"> {
  try {
    const view = await deps.pull(pr);
    if (view === "unavailable") return "unavailable";
    if (typeof view?.merged !== "boolean" || (view.state !== "open" && view.state !== "closed")) return "unavailable";
    return { merged: view.merged, state: view.state, mergeSha: view.mergeSha ?? null };
  } catch {
    // A thrown read is unavailable. It is not merged: false.
    return "unavailable";
  }
}

type ReconcileFollow = { kind: "continue"; main: string | undefined; mainRead: boolean };

async function reconcile(store: Store, deps: ContinuationDeps, initial: MergeQueueBatch): Promise<ReconcileFollow | { kind: "stop"; result: ContinuationResult }> {
  let main: string | undefined;
  let mainRead = false;
  const cachedMain = (): string | undefined => {
    if (!mainRead) {
      main = readMain(deps);
      mainRead = true;
    }
    return main;
  };
  for (let guard = 0; guard < 32; guard++) {
    const batch = store.mergeQueue.batches.readOpen({ id: initial.id });
    if (!batch) return { kind: "continue", main, mainRead };
    const incident = incidentFor(store, batch.id);
    if (incident?.state === "confirmed_mismatch") return { kind: "stop", result: hold("confirmed_mismatch") };
    const targets = reconcileTargets(store, batch, incident);
    if (!needsReconcile(batch, incident, targets)) return { kind: "continue", main, mainRead };
    const target = targets[0];
    if (!target) return { kind: "stop", result: hold(holdFor(incident)) };
    const view = await readPull(deps, target.entry.pr);
    if (view === "unavailable") return { kind: "stop", result: hold(holdFor(incident)) };
    if (!view.merged) {
      if (batch.resolve_cursor?.startsWith("uncertain_merge:")) {
        store.mergeQueue.batches.setResolveCursor(batch.id, null, deps.now());
      }
      return { kind: "stop", result: resume };
    }
    const remoteSha = view.mergeSha?.trim() ?? "";
    if (shaDisagrees(target.entry, incident, remoteSha)) return { kind: "stop", result: hold("uncertain_merge") };
    const observed = cachedMain();
    if (!remoteSha || observed === undefined) {
      if (remoteSha && !incident) recordPending(store, batch, target, remoteSha, deps.now());
      return { kind: "stop", result: hold(remoteSha && !incident ? "pending_comparison" : holdFor(incident)) };
    }
    const expected = target.member.expected_tree?.trim() ?? "";
    if (expected && observed === expected) {
      settleMatch(store, batch, target, remoteSha, observed, incident, deps.now());
      continue;
    }
    settleMismatch(store, batch, target, remoteSha, observed, incident, deps.now());
    return { kind: "stop", result: hold("confirmed_mismatch") };
  }
  return { kind: "continue", main, mainRead };
}

function reconcileTargets(
  store: Store,
  batch: MergeQueueBatch,
  incident: BatchIncident | undefined,
): { member: MergeQueueBatchMember; entry: QueueEntry }[] {
  const seen = new Set<number>();
  const targets: { member: MergeQueueBatchMember; entry: QueueEntry }[] = [];
  const add = (entryId: number, requireMerging: boolean): void => {
    if (seen.has(entryId)) return;
    const member = batch.members.find(row => row.entry_id === entryId);
    const entry = store.mergeQueue.get(entryId);
    if (!member || !entry) return;
    if (requireMerging && entry.state !== "merging") return;
    seen.add(entryId);
    targets.push({ member, entry });
  };
  for (const member of batch.members) add(member.entry_id, true);
  if (incident?.state === "pending_comparison") add(incident.entryId, false);
  const cursor = batch.resolve_cursor;
  if (cursor?.startsWith("uncertain_merge:")) {
    const entryId = Number(cursor.slice("uncertain_merge:".length).split(":")[0]);
    if (Number.isSafeInteger(entryId)) add(entryId, false);
  }
  return targets;
}

function needsReconcile(batch: MergeQueueBatch, incident: BatchIncident | undefined, targets: readonly { entry: QueueEntry }[]): boolean {
  if (incident?.state === "pending_comparison") return true;
  if (batch.resolve_cursor?.startsWith("uncertain_merge:")) return true;
  if (incident) return false;
  return targets.some(target => target.entry.state === "merging");
}

function shaDisagrees(entry: QueueEntry, incident: BatchIncident | undefined, remoteSha: string): boolean {
  if (!remoteSha) return false;
  const stored = entry.merge_sha?.trim();
  if (stored && stored !== remoteSha) return true;
  const recorded = incident?.mergeSha.trim();
  return Boolean(recorded && recorded !== remoteSha);
}

function recordPending(store: Store, batch: MergeQueueBatch, target: { member: MergeQueueBatchMember; entry: QueueEntry }, mergeSha: string, now: number): void {
  store.tx(() => {
    const current = store.mergeQueue.get(target.entry.id);
    if (current?.state === "merging") {
      store.mergeQueue.cas(current.id, { state: "merging" }, { merge_sha: mergeSha, updated_at: now });
    }
    store.mergeQueue.batches.recordIncident({
      batchId: batch.id, entryId: target.entry.id, landedPr: target.entry.pr, mergeSha,
      expectedTree: target.member.expected_tree ?? "", actualTree: null, state: "pending_comparison",
      drain: "stopped", nextStep: INCIDENT_NEXT, at: now,
    });
  });
}

function settleMatch(
  store: Store,
  batch: MergeQueueBatch,
  target: { member: MergeQueueBatchMember; entry: QueueEntry },
  mergeSha: string,
  main: string,
  incident: BatchIncident | undefined,
  now: number,
): void {
  store.tx(() => {
    landMerged(store, target.entry, mergeSha, now);
    const open = store.mergeQueue.batches.readOpen({ id: batch.id });
    if (!open) throw new Error(`merge queue: batch ${batch.id} is not open`);
    if (open.base_tree !== main && !store.mergeQueue.batches.advanceBase(batch.id, open.base_tree, main, now)) {
      throw new Error(`merge queue: could not advance base for batch ${batch.id}`);
    }
    if (incident?.state === "pending_comparison" && !store.mergeQueue.batches.settlePendingComparison(batch.id, { kind: "matched", at: now })) {
      throw new Error(`merge queue: could not settle pending comparison for batch ${batch.id}`);
    }
    if (open.resolve_cursor?.startsWith("uncertain_merge:")) {
      store.mergeQueue.batches.setResolveCursor(batch.id, null, now);
    }
  });
}

function settleMismatch(
  store: Store,
  batch: MergeQueueBatch,
  target: { member: MergeQueueBatchMember; entry: QueueEntry },
  mergeSha: string,
  main: string,
  incident: BatchIncident | undefined,
  now: number,
): void {
  store.tx(() => {
    landMerged(store, target.entry, mergeSha, now);
    const open = store.mergeQueue.batches.readOpen({ id: batch.id });
    if (!open) throw new Error(`merge queue: batch ${batch.id} is not open`);
    for (const member of open.members) {
      if (member.entry_id === target.entry.id) continue;
      const other = store.mergeQueue.get(member.entry_id);
      if (!other || TERMINAL.has(other.state)) continue;
      transition(store, now, other.pr, "failed", {
        reason: `batch stopped after tree mismatch; expected_tree=${member.expected_tree}; actual_tree=${main}`,
      });
    }
    if (incident?.state === "pending_comparison") {
      if (!store.mergeQueue.batches.settlePendingComparison(batch.id, { kind: "mismatched", actualTree: main, at: now })) {
        throw new Error(`merge queue: could not confirm pending comparison for batch ${batch.id}`);
      }
      return;
    }
    if (!incident && !store.mergeQueue.batches.recordIncident({
      batchId: batch.id, entryId: target.entry.id, landedPr: target.entry.pr, mergeSha,
      expectedTree: target.member.expected_tree ?? "", actualTree: main, state: "confirmed_mismatch",
      drain: "stopped", nextStep: INCIDENT_NEXT, at: now,
    })) {
      throw new Error(`merge queue: could not record confirmed mismatch for batch ${batch.id}`);
    }
  });
}

function landMerged(store: Store, entry: QueueEntry, mergeSha: string, now: number): void {
  const current = store.mergeQueue.get(entry.id);
  if (!current) throw new Error(`merge queue: entry ${entry.id} is unavailable`);
  if (current.state === "merged") return;
  if (current.state !== "merging") throw new Error(`merge queue: entry ${entry.id} is ${current.state}`);
  transition(store, now, current.pr, "merged", { merge_sha: mergeSha });
}

/**
 * A `queue_child_of` tag names a predecessor only when that parent run id actually has a run
 * row. A tag naming a not-yet-dispatched id (this generation's own role, chosen ahead of its own
 * dispatch by a caller) is not a predecessor: the in-loop `generationRejections` path still owns
 * it once that role is live, exactly as before continuation existed.
 */
function isPredecessorRun(store: Store, parentId: string | undefined, currentRunId: string | undefined): boolean {
  if (!parentId || parentId === currentRunId) return false;
  return store.getRun(parentId) !== undefined;
}

/**
 * Candidates are gathered for every member before any attach: an ambiguous match anywhere (more
 * than one current-fingerprint qa, or more than one current-fingerprint reviewer for a member
 * with an empty slot) holds the whole batch rather than silently attaching nothing for that one
 * member while others still attach.
 */
function attachOrphans(store: Store, deps: ContinuationDeps, batch: MergeQueueBatch): ContinuationResult {
  const fresh = store.mergeQueue.batches.readOpen({ id: batch.id }) ?? batch;
  const fingerprint = batchAttemptFingerprint(fresh);
  const lockRunId = store.mergeQueue.lock()?.run_id;
  const runs = store.listRuns({ tags: { queue_batch_id: String(fresh.id) } })
    .filter(run => isPredecessorRun(store, run.tags.queue_child_of, lockRunId) && run.tags.queue_attempt === fingerprint);
  const ordinary = runs.filter(run => run.tags.queue_review_extra !== "1");

  const qa = fresh.qa_run_id ? [] : ordinary.filter(run => run.role === "qa");
  if (qa.length > 1) return hold("orphan_ambiguous");

  const reviewerMatches: { entryId: number; reviewer: Run }[] = [];
  for (const member of fresh.members) {
    if (member.review_run_id) continue;
    const entry = store.mergeQueue.get(member.entry_id);
    if (!entry) continue;
    const reviewers = ordinary.filter(run => run.role === "reviewer" && sameRealpath(run.cwd, entry.worktree));
    if (reviewers.length > 1) return hold("orphan_ambiguous");
    if (reviewers.length === 1) reviewerMatches.push({ entryId: member.entry_id, reviewer: reviewers[0]! });
  }

  const extraMatches: { entryId: number; fromRunId: string; reviewer: Run }[] = [];
  for (const member of fresh.members) {
    const entry = store.mergeQueue.get(member.entry_id);
    if (!entry) continue;
    const extras = runs.filter(run => run.role === "reviewer" && run.tags.queue_review_extra === "1" &&
      run.tags.queue_review_entry === String(member.entry_id) && sameRealpath(run.cwd, entry.worktree));
    if (extras.length > 1) return hold("orphan_ambiguous");
    const extra = extras[0];
    if (!extra) continue;
    const attached = member.review_run_id;
    if (attached && attached !== extra.id) extraMatches.push({ entryId: member.entry_id, fromRunId: attached, reviewer: extra });
  }

  const orphan = qa[0];
  if (orphan) {
    const trees = fresh.members.map(member => ({ entry_id: member.entry_id, expected_tree: member.expected_tree ?? "" }));
    store.mergeQueue.batches.attachQaRun(fresh.id, trees, orphan.id, deps.now());
  }
  for (const { entryId, reviewer } of reviewerMatches) {
    store.mergeQueue.batches.attachReviewRun(fresh.id, entryId, reviewer.id, deps.now());
  }
  for (const { entryId, fromRunId, reviewer } of extraMatches) {
    store.mergeQueue.batches.replaceReviewRun(fresh.id, entryId, fromRunId, reviewer.id, deps.now());
  }
  return resume;
}

function sameRealpath(left: string, right: string): boolean {
  try { return realpathSync(left) === realpathSync(right); }
  catch { return false; }
}

function predecessorRejection(store: Store, batch: MergeQueueBatch): { entryId: number; reason: string } | undefined {
  const lockRunId = store.mergeQueue.lock()?.run_id;
  for (const member of batch.members) {
    const entry = store.mergeQueue.get(member.entry_id);
    if (!entry || TERMINAL.has(entry.state)) continue;
    if (!member.review_run_id) continue;
    const parent = store.getRun(member.review_run_id)?.tags.queue_child_of;
    if (!isPredecessorRun(store, parent, lockRunId)) continue;
    const reason = reviewerRejection(store, batch, entry);
    if (reason) return { entryId: entry.id, reason };
  }
  return undefined;
}

async function adoptRecordedQa(store: Store, deps: ContinuationDeps, batch: MergeQueueBatch): Promise<"live" | "done"> {
  const runId = batch.qa_run_id;
  if (!runId) return "done";
  const status = await qaDisposition(deps, runId);
  if (status === "live") return "live";
  const parsed = parsedClass(deps.readRunQaResult(runId)?.qa_result);
  if (parsed || batch.qa_class) {
    if (status === "concluded" && parsed && !batch.qa_class) recordStoredClass(store, batch, runId, parsed, deps.now());
    return "done";
  }
  await vanishLostQa(store, deps, batch, runId, deps.now());
  return "done";
}

/** The injected `wait` port is the liveness authority (the same host-side wait F6's resolve and
 *  the driver's `qaWaitStatus` wrapper use), not `store.getRun`: a dispatched run's row may not
 *  exist in a test's store even though the run itself is live. */
async function qaDisposition(deps: ContinuationDeps, runId: string): Promise<WaitStatus> {
  return deps.wait(runId);
}

function parsedClass(json: string | undefined): QaClass | undefined {
  if (!json) return undefined;
  try {
    const value = JSON.parse(json) as { class?: unknown };
    if (value.class === "green" || value.class === "real_red" || value.class === "inconclusive") return value.class;
  } catch { /* not a qa class */ }
  return undefined;
}

function recordStoredClass(store: Store, batch: MergeQueueBatch, runId: string, qaClass: QaClass, now: number): void {
  const complete = batch.members.length > 0 && batch.members.every(member => Boolean(member.expected_tree?.trim()));
  const tested = complete ? batch.members[batch.members.length - 1]?.expected_tree : undefined;
  store.mergeQueue.batches.recordQa(batch.id, {
    qa_class: qaClass, qa_run_id: runId, updated_at: now, ...(tested ? { tested_tree: tested } : {}),
  });
}

function openPair(batch: MergeQueueBatch): { key: string; base: string } {
  const cursor = batch.resolve_cursor;
  if (cursor?.startsWith("bisect:")) {
    const body = cursor.slice("bisect:".length);
    const at = body.lastIndexOf("@");
    if (at > 0 && body.slice(at + 1)) return { key: body.slice(0, at), base: body.slice(at + 1) };
  }
  return { key: batch.members.map(member => member.entry_id).join(","), base: batch.base_tree };
}

function openPhase(store: Store, batchId: number, key: string, base: string): BatchQaPhase {
  const confirm = store.mergeQueue.batches.qaFor(batchId, key, base, "confirm");
  if (confirm.some(row => row.state === "dispatched" && row.class === undefined)) return "confirm";
  return "classify";
}

async function vanishLostQa(store: Store, deps: ContinuationDeps, batch: MergeQueueBatch, runId: string, now: number): Promise<void> {
  const { key, base } = openPair(batch);
  const phase = openPhase(store, batch.id, key, base);
  const rows = store.mergeQueue.batches.qaFor(batch.id, key, base, phase);
  const attempt1 = rows.find(row => row.attempt === 1);
  const attempt2 = rows.find(row => row.attempt === 2);
  const batches = store.mergeQueue.batches;
  if (!attempt1) {
    if (!batches.insertQa({ batchId: batch.id, memberKey: key, baseTree: base, phase, attempt: 1, at: now })) return;
    batches.attachQaMemoRun(batch.id, key, base, phase, 1, runId, now);
    batches.vanishQa(batch.id, key, base, phase, 1, now);
    return;
  }
  if (attempt1.state === "vanished" || attempt1.state === "classified") {
    if (attempt2?.state === "dispatched" && await lostWithoutClass(deps, attempt2.qaRunId)) {
      batches.vanishQa(batch.id, key, base, phase, 2, now);
    }
    return;
  }
  if (!attempt1.qaRunId) batches.attachQaMemoRun(batch.id, key, base, phase, 1, runId, now);
  batches.vanishQa(batch.id, key, base, phase, 1, now);
}

/** The injected `wait` port is the liveness authority here too (see `qaDisposition`): a run that
 *  is live is never "lost" even if its store row is absent or already shows concluded. */
async function lostWithoutClass(deps: ContinuationDeps, runId: string | undefined): Promise<boolean> {
  if (!runId) return false;
  if (parsedClass(deps.readRunQaResult(runId)?.qa_result)) return false;
  return (await deps.wait(runId)) !== "live";
}

function advanceUnstackedBase(store: Store, batch: MergeQueueBatch, main: string | undefined, now: number): MergeQueueBatch | undefined {
  if (!main || main === batch.base_tree) return batch;
  const anyExpected = batch.members.some(member => Boolean(member.expected_tree?.trim()));
  const anyMerged = batch.members.some(member => store.mergeQueue.get(member.entry_id)?.state === "merged");
  if (anyExpected || anyMerged) return batch;
  store.mergeQueue.batches.advanceBase(batch.id, batch.base_tree, main, now);
  return store.mergeQueue.batches.readOpen({ id: batch.id }) ?? batch;
}

/**
 * An external main move is F5's to restack, not continuation's: continuation runs before the
 * generation's role run id is attached, so a real `restackSurvivors` call here would fail
 * `addStackToRunAllowlist` (no valid run identity yet) and throw. The only write continuation
 * makes for a moved main is `advanceVerifiedMerge` — a member already merged onto exactly that
 * tree is a base advance, not a restack. Otherwise this returns without writing, so the driver
 * dispatches the role and `mergeBatch` restacks there under a real identity.
 */
function applyExternalMove(ctx: Ctx, deps: ContinuationDeps, batch: MergeQueueBatch, main: string | undefined): void {
  if (!main || main === batch.base_tree) return;
  if (incidentFor(ctx.store, batch.id)) return;
  const fresh = ctx.store.mergeQueue.batches.readOpen({ id: batch.id });
  if (!fresh || fresh.resolve_cursor?.startsWith("uncertain_merge:")) return;
  if (!survivorsReady(ctx.store, fresh)) return;
  advanceVerifiedMerge(ctx.store, fresh, main, deps.now());
}

function survivorsReady(store: Store, batch: MergeQueueBatch): boolean {
  let active = false;
  for (const member of batch.members) {
    const state = store.mergeQueue.get(member.entry_id)?.state;
    if (!state || TERMINAL.has(state)) continue;
    if (!member.expected_tree?.trim()) return false;
    active = true;
  }
  return active;
}

function advanceVerifiedMerge(store: Store, batch: MergeQueueBatch, main: string, now: number): boolean {
  let landed: string | undefined;
  for (const member of batch.members) {
    if (store.mergeQueue.get(member.entry_id)?.state !== "merged") continue;
    const expected = member.expected_tree?.trim();
    if (expected) landed = expected;
  }
  if (!landed || landed !== main) return false;
  if (batch.base_tree !== main) store.mergeQueue.batches.advanceBase(batch.id, batch.base_tree, main, now);
  return true;
}


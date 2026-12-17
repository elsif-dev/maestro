import type { BatchQa, BatchQaPhase, MergeQueueBatch, QueueEntry, Store } from "../store/store.ts";
import type { BatchMergeResult, HeadManifest, MergeStackResult, QaClass, StackBoundary } from "./boundaries.ts";
import { StackNotReadyError } from "./stack-git.ts";
import { realRedReason } from "./verdict.ts";

export type ResolveResult =
  | { kind: "done" }
  | { kind: "stop"; reason: "confirmed_mismatch" | "pending_comparison" | "uncertain_merge" | "aborted" | "awaiting_human_merge" }
  | { kind: "handoff"; reason: "external_move" | "gate_refused" | "read_error" | "precondition" | "checks_pending" };

type DispatchQa = {
  entryIds: readonly number[];
  base: string;
  phase: BatchQaPhase;
  attempt: 1 | 2;
  testedTree: string;
  memoKey: string;
};

/**
 * Ports from the resolve tests. `dispatchQa` is the resolve-level qa request: Task 6's driver
 * builds the stack and calls the real dispatch. This module does not add a brief or read `report.qa`.
 */
export type ResolvePorts = {
  store: Store;
  clock: { now(): number };
  deadlineAt?: number;
  dispatchQa(req: DispatchQa): { runId: string } | Promise<{ runId: string }>;
  wait(runId: string): "gone" | "concluded" | "live" | Promise<"gone" | "concluded" | "live">;
  readRunQaResult(runId: string): { qa_result: string } | undefined;
  f4Evidence(qaRunId?: string | null): { failures: number; failure_names: readonly string[] } | undefined;
  mergeBatch(batch: MergeQueueBatch): Promise<BatchMergeResult>;
  mergeStack(batch: MergeQueueBatch, entryIds: readonly number[], base: string, testedTree: string): Promise<MergeStackResult>;
  stack: StackBoundary<QueueEntry & { sourceSha?: string }>;
  headManifest: HeadManifest;
  isAborted(): boolean;
  originalBaseTreeOf(batchId: number): string | undefined;
  bounce(entryId: number, reason: string, at: number): unknown;
  fail(entryId: number, reason: string, at: number): unknown;
};

type MemoClass = {
  class: QaClass;
  testedTree?: string;
  failures?: number;
  failureNames?: string[];
  reason?: string;
  qaRunId?: string;
};

type StepResult =
  | ResolveResult
  | { kind: "class"; value: MemoClass }
  | { kind: "second-inconclusive"; reason: string };

type AttemptResult = { kind: "attempt"; inconclusive: boolean; value: MemoClass };

const terminal = new Set(["merged", "bounced", "failed", "dequeued"]);

function memberKey(ids: readonly number[]): string {
  return ids.join(",");
}

function openBatch(ports: ResolvePorts, batchId: number): MergeQueueBatch | undefined {
  return ports.store.mergeQueue.batches.readOpen({ id: batchId });
}

function stateOf(ports: ResolvePorts, entryId: number): string | undefined {
  return ports.store.mergeQueue.get(entryId)?.state;
}

function isTerminal(state: string | undefined): boolean {
  return state !== undefined && terminal.has(state);
}

/** A spent budget stops new work; a run that already concluded still settles from its qa row. */
function deadlinePassed(ports: ResolvePorts): boolean {
  return ports.deadlineAt !== undefined && ports.clock.now() >= ports.deadlineAt;
}

function hasOriginal(ports: ResolvePorts, batchId: number): boolean {
  const original = ports.originalBaseTreeOf(batchId);
  return typeof original === "string" && original.trim().length > 0;
}

/** Abort, or a bounced/dequeued member of this subset, ends the split before the next qa or merge. */
function boundary(ports: ResolvePorts, ids: readonly number[]): ResolveResult | undefined {
  if (ports.isAborted()) return { kind: "stop", reason: "aborted" };
  for (const id of ids) {
    const state = stateOf(ports, id);
    if (state === "bounced" || state === "dequeued") return { kind: "handoff", reason: "precondition" };
  }
  return undefined;
}

function failIds(ports: ResolvePorts, ids: readonly number[], reason: string): void {
  const at = ports.clock.now();
  for (const id of ids) {
    if (isTerminal(stateOf(ports, id))) continue;
    ports.fail(id, reason, at);
  }
}

/**
 * The cursor names the open `(S, base)` for status and F8, not a program counter. Every entry
 * that can dispatch or merge — `resolve`, `classify` (halves, leaf re-qa, confirm), and
 * `mergeGreen` — records its own pair before doing so. F5's `uncertain_merge:` handoff is never
 * replaced; `finish` clears only `bisect:` cursors when the batch closes.
 */
function recordBisectCursor(ports: ResolvePorts, batchId: number, ids: readonly number[], base: string): void {
  const open = openBatch(ports, batchId);
  if (!open || open.resolve_cursor?.startsWith("uncertain_merge:")) return;
  const cursor = `bisect:${memberKey(ids)}@${base}`;
  if (open.resolve_cursor !== cursor) {
    ports.store.mergeQueue.batches.setResolveCursor(open.id, cursor, ports.clock.now());
  }
}

function finish(ports: ResolvePorts, batchId: number): ResolveResult {
  const open = openBatch(ports, batchId);
  if (!open) return { kind: "done" };
  if (!open.members.every(member => isTerminal(stateOf(ports, member.entry_id)))) return { kind: "done" };
  // `closeTerminal` only accepts merged/failed, so a batch of bounces stays open. Clear an F6
  // cursor while the row is still open. Never clear `uncertain_merge:`.
  if (open.resolve_cursor?.startsWith("bisect:")) {
    ports.store.mergeQueue.batches.setResolveCursor(open.id, null, ports.clock.now());
  }
  ports.store.mergeQueue.batches.closeTerminal(open.id, ports.clock.now());
  return { kind: "done" };
}

function fullList(ports: ResolvePorts, batch: MergeQueueBatch, ids: readonly number[]): boolean {
  const unfinished = batch.members.filter(member => !isTerminal(stateOf(ports, member.entry_id)));
  return ids.length === unfinished.length && ids.every((id, index) => id === unfinished[index]?.entry_id);
}

function inconclusiveReasonOf(ports: ResolvePorts, batch: MergeQueueBatch): string {
  const runId = batch.qa_run_id?.trim();
  if (runId) {
    const row = ports.readRunQaResult(runId);
    if (row) {
      const parsed = parseQa(row.qa_result);
      if (parsed?.class === "inconclusive" && parsed.reason) return parsed.reason;
    }
  }
  return "timeout";
}

/** Copy a fresh F4 run once for the full list; historical runs on older bases do not consume it. */
function copyF4(ports: ResolvePorts, batch: MergeQueueBatch, ids: readonly number[], base: string, key: string): void {
  if (!fullList(ports, batch, ids) || !batch.qa_class || base !== batch.base_tree) return;
  if (ports.store.mergeQueue.batches.hasClassifyRow(batch.id, key, batch.qa_run_id)) return;
  const evidence = batch.qa_class === "real_red" ? ports.f4Evidence(batch.qa_run_id) : undefined;
  const attempt: 1 | 2 = batch.qa_class === "inconclusive" && batch.inconclusive_retries >= 1 ? 2 : 1;
  ports.store.mergeQueue.batches.insertQa({
    batchId: batch.id,
    memberKey: key,
    baseTree: base,
    phase: "classify",
    attempt,
    at: ports.clock.now(),
    qaRunId: batch.qa_run_id,
    class: batch.qa_class,
    testedTree: batch.tested_tree,
    failureCount: evidence?.failures,
    failureNames: evidence ? [...evidence.failure_names] : undefined,
    inconclusiveReason: batch.qa_class === "inconclusive" ? inconclusiveReasonOf(ports, batch) : undefined,
  });
}

function rowsFor(ports: ResolvePorts, batchId: number, key: string, base: string, phase: BatchQaPhase): BatchQa[] {
  return ports.store.mergeQueue.batches.qaFor(batchId, key, base, phase);
}

function knownAttempt(row: BatchQa): AttemptResult {
  const inconclusive = row.class !== "green" && row.class !== "real_red";
  const value: MemoClass = {
    class: row.class === "real_red" ? "real_red" : row.class === "green" ? "green" : "inconclusive",
    testedTree: row.testedTree,
    failures: row.failureCount,
    failureNames: row.failureNames,
    reason: row.inconclusiveReason,
    qaRunId: row.qaRunId,
  };
  return { kind: "attempt", inconclusive, value };
}

function testedTreeFor(ports: ResolvePorts, batch: MergeQueueBatch, ids: readonly number[], base: string): string | undefined {
  const path = batch.stack_worktree;
  if (!path) return undefined;
  try {
    ports.stack.reprepareStack?.(batch.id, path, base);
    ports.stack.resetStack(batch.id, path, base);
    let tree = "";
    for (const id of ids) {
      const entry = ports.store.mergeQueue.get(id);
      if (!entry) return undefined;
      const sourceSha = ports.store.mergeQueue.batches.sourceShaOf(batch.id, entry.id);
      const applied = ports.stack.apply(sourceSha ? { ...entry, sourceSha } : entry, path);
      if (applied.class === "non_trivial") return undefined;
      tree = applied.tree.trim();
      if (!tree) return undefined;
    }
    return tree;
  } catch (error) {
    // A missing/unprepared stack worktree is not a "no qa needed" signal: let the driver hand the
    // batch back rather than polling an impossible setup. Other diff errors stay classifiable.
    if (error instanceof StackNotReadyError) throw error;
    return undefined;
  }
}

type ParsedQa = {
  class: QaClass;
  failures?: number;
  failureNames?: string[];
  reason?: string;
};

function parseQa(json: string): ParsedQa | undefined {
  try {
    const value = JSON.parse(json) as { class?: unknown; failures?: unknown; failure_names?: unknown; reason?: unknown };
    if (value.class !== "green" && value.class !== "real_red" && value.class !== "inconclusive") return undefined;
    const names = Array.isArray(value.failure_names) ? value.failure_names.filter((name): name is string => typeof name === "string") : undefined;
    return {
      class: value.class,
      failures: typeof value.failures === "number" ? value.failures : undefined,
      failureNames: names,
      reason: typeof value.reason === "string" && value.reason.length > 0 ? value.reason : undefined,
    };
  } catch {
    return undefined;
  }
}

async function settle(
  ports: ResolvePorts,
  batch: MergeQueueBatch,
  ids: readonly number[],
  base: string,
  phase: BatchQaPhase,
  attempt: 1 | 2,
  key: string,
  hint: string | undefined,
): Promise<AttemptResult | ResolveResult> {
  const load = () => rowsFor(ports, batch.id, key, base, phase).find(row => row.attempt === attempt);
  const row = load();
  if (!row) return { kind: "handoff", reason: "precondition" };
  if (row.state !== "dispatched") return knownAttempt(row);
  let runId = row.qaRunId;
  if (!runId) {
    const memoKey = `${batch.id}:${key}@${base}:${phase}:${attempt}`;
    const found = ports.store.listRuns({ tags: { f6_memo: memoKey } })[0];
    if (found) {
      ports.store.mergeQueue.batches.attachQaMemoRun(batch.id, key, base, phase, attempt, found.id, ports.clock.now());
      runId = rowsFor(ports, batch.id, key, base, phase).find(item => item.attempt === attempt)?.qaRunId;
    } else {
      const tree = hint ?? testedTreeFor(ports, batch, ids, base);
      if (!tree) return { kind: "handoff", reason: "precondition" };
      const dispatched = await ports.dispatchQa({ entryIds: ids, base, phase, attempt, testedTree: tree, memoKey });
      ports.store.mergeQueue.batches.attachQaMemoRun(batch.id, key, base, phase, attempt, dispatched.runId, ports.clock.now());
      runId = rowsFor(ports, batch.id, key, base, phase).find(item => item.attempt === attempt)?.qaRunId;
    }
  }
  if (!runId) return { kind: "handoff", reason: "precondition" };
  const status = await ports.wait(runId);
  // A concluded or gone run is the attempt even when the clock is already past `deadlineAt`
  // (a deadline of 0 must not freeze the class). A still-live run is the deadline handoff.
  if (ports.isAborted()) return { kind: "stop", reason: "aborted" };
  if (status === "live") return { kind: "handoff", reason: "precondition" };
  const at = ports.clock.now();
  if (status === "gone") {
    ports.store.mergeQueue.batches.vanishQa(batch.id, key, base, phase, attempt, at);
  } else {
    const stored = ports.readRunQaResult(runId);
    const parsed = stored ? parseQa(stored.qa_result) : undefined;
    const tree = hint ?? testedTreeFor(ports, batch, ids, base);
    if (!parsed) {
      ports.store.mergeQueue.batches.classifyQa(batch.id, key, base, phase, attempt, {
        class: "inconclusive", testedTree: tree, qaRunId: runId, inconclusiveReason: "missing_qa_result",
      }, at);
    } else if (parsed.class === "real_red") {
      ports.store.mergeQueue.batches.classifyQa(batch.id, key, base, phase, attempt, {
        class: "real_red", testedTree: tree, qaRunId: runId, failureCount: parsed.failures, failureNames: parsed.failureNames,
      }, at);
    } else if (parsed.class === "green") {
      ports.store.mergeQueue.batches.classifyQa(batch.id, key, base, phase, attempt, {
        class: "green", testedTree: tree, qaRunId: runId,
      }, at);
    } else {
      ports.store.mergeQueue.batches.classifyQa(batch.id, key, base, phase, attempt, {
        class: "inconclusive", testedTree: tree, qaRunId: runId, inconclusiveReason: parsed.reason ?? "timeout",
      }, at);
    }
  }
  const saved = load();
  if (!saved || saved.state === "dispatched") return { kind: "handoff", reason: "precondition" };
  return knownAttempt(saved);
}

async function dispatchAttempt(
  ports: ResolvePorts,
  batch: MergeQueueBatch,
  ids: readonly number[],
  base: string,
  phase: BatchQaPhase,
  attempt: 1 | 2,
  key: string,
): Promise<AttemptResult | ResolveResult> {
  const blocked = boundary(ports, ids);
  if (blocked) return blocked;
  if (deadlinePassed(ports)) return { kind: "handoff", reason: "precondition" };
  const tree = testedTreeFor(ports, batch, ids, base);
  if (!tree) {
    // Step 4: original base unknown, and this base is not one the stack can qa. Do not dispatch.
    if (ids.length === 1 && base !== batch.base_tree && !hasOriginal(ports, batch.id)) {
      failIds(ports, ids, "original base was not recorded");
      return finish(ports, batch.id);
    }
    return { kind: "handoff", reason: "precondition" };
  }
  const memoKey = `${batch.id}:${key}@${base}:${phase}:${attempt}`;
  if (!ports.store.mergeQueue.batches.insertQa({ batchId: batch.id, memberKey: key, baseTree: base, phase, attempt, at: ports.clock.now() })) {
    const existing = rowsFor(ports, batch.id, key, base, phase).find(row => row.attempt === attempt);
    return existing?.qaRunId
      ? settle(ports, batch, ids, base, phase, attempt, key, tree)
      : { kind: "handoff", reason: "precondition" };
  }
  const dispatched = await ports.dispatchQa({ entryIds: ids, base, phase, attempt, testedTree: tree, memoKey });
  ports.store.mergeQueue.batches.attachQaMemoRun(batch.id, key, base, phase, attempt, dispatched.runId, ports.clock.now());
  return settle(ports, batch, ids, base, phase, attempt, key, tree);
}

async function classify(
  ports: ResolvePorts,
  batch: MergeQueueBatch,
  ids: readonly number[],
  base: string,
  phase: BatchQaPhase,
  consumeF4 = false,
): Promise<StepResult> {
  const fresh = openBatch(ports, batch.id) ?? batch;
  const blocked = boundary(ports, ids);
  if (blocked) return blocked;
  recordBisectCursor(ports, fresh.id, ids, base);
  const key = memberKey(ids);
  if (phase === "classify" && consumeF4) copyF4(ports, fresh, ids, base, key);
  const existing = rowsFor(ports, fresh.id, key, base, phase);
  const attempts: Array<1 | 2> = existing.some(row => row.attempt === 2) && !existing.some(row => row.attempt === 1) ? [2] : [1, 2];
  let sawInconclusive = false;
  for (const attempt of attempts) {
    const row = rowsFor(ports, fresh.id, key, base, phase).find(item => item.attempt === attempt);
    let outcome: AttemptResult | ResolveResult;
    if (!row) {
      if (attempt === 2 && !sawInconclusive) break;
      outcome = await dispatchAttempt(ports, fresh, ids, base, phase, attempt, key);
    } else if (row.state === "dispatched") {
      outcome = await settle(ports, fresh, ids, base, phase, attempt, key, undefined);
    } else {
      outcome = knownAttempt(row);
    }
    if (outcome.kind !== "attempt") return outcome;
    if (!outcome.inconclusive) return { kind: "class", value: outcome.value };
    sawInconclusive = true;
    if (attempt === 2) return { kind: "second-inconclusive", reason: outcome.value.reason ?? "timeout" };
  }
  return { kind: "handoff", reason: "precondition" };
}

/**
 * The members of `ids` still to merge when its leading members already merged on a green class
 * classified on `base`, and that merged prefix advanced the batch base to its current tree. A
 * merge that ended between members (a dead drain, a host restart) leaves exactly this, and the
 * continuation replays the original `(ids, base)`; `mergeStack` only merges from the current base
 * (#408). Undefined when `base` is still current or the prefix does not account for the move.
 */
function remainderAfterMergedPrefix(ports: ResolvePorts, batch: MergeQueueBatch, ids: readonly number[], base: string): number[] | undefined {
  if (batch.base_tree === base) return undefined;
  let merged = 0;
  while (merged < ids.length && stateOf(ports, ids[merged]!) === "merged") merged++;
  if (merged === 0 || merged === ids.length) return undefined;
  const last = batch.members.find(member => member.entry_id === ids[merged - 1]);
  if (!last?.expected_tree?.trim() || last.expected_tree !== batch.base_tree) return undefined;
  return ids.slice(merged);
}

async function mergeGreen(
  ports: ResolvePorts,
  batchId: number,
  ids: readonly number[],
  base: string,
  testedTree: string | undefined,
): Promise<ResolveResult> {
  const blocked = boundary(ports, ids);
  if (blocked) return blocked;
  recordBisectCursor(ports, batchId, ids, base);
  if (deadlinePassed(ports)) return { kind: "handoff", reason: "precondition" };
  if (!testedTree?.trim()) return { kind: "handoff", reason: "precondition" };
  const batch = openBatch(ports, batchId);
  if (!batch) return { kind: "done" };
  if (ids.every(id => stateOf(ports, id) === "merged")) return { kind: "done" };
  const remaining = remainderAfterMergedPrefix(ports, batch, ids, base);
  if (remaining) {
    // The green class still covers the rest: it tested the whole stack on `base`, and the merged
    // prefix is exactly what carried the batch base from `base` to its current tree.
    recordBisectCursor(ports, batchId, remaining, batch.base_tree);
    const result = await ports.mergeStack(batch, remaining, batch.base_tree, testedTree);
    if (result.kind === "stop" || result.kind === "handoff") return result;
    return finish(ports, batchId);
  }
  const result = await ports.mergeStack(batch, ids, base, testedTree);
  if (result.kind === "stop" || result.kind === "handoff") return result;
  return finish(ports, batchId);
}

function redNames(value: MemoClass): { failures: number; failure_names: string[] } | undefined {
  if (value.class !== "real_red" || value.failures === undefined || !value.failureNames || value.failureNames.length !== value.failures) return undefined;
  if (value.failureNames.length === 0) return undefined;
  return { failures: value.failures, failure_names: value.failureNames };
}

function bounceOrMissing(ports: ResolvePorts, batch: MergeQueueBatch, entryId: number, value: MemoClass, allowBatchEvidence: boolean): ResolveResult {
  const direct = redNames(value);
  const evidence = !direct && allowBatchEvidence ? ports.f4Evidence(batch.qa_run_id) : undefined;
  const names = direct ?? (evidence && evidence.failure_names.length > 0
    ? { failures: evidence.failures, failure_names: [...evidence.failure_names] }
    : undefined);
  if (names) {
    if (!isTerminal(stateOf(ports, entryId))) ports.bounce(entryId, realRedReason(names), ports.clock.now());
    return finish(ports, batch.id);
  }
  const runId = (allowBatchEvidence ? batch.qa_run_id : value.qaRunId)?.trim();
  failIds(ports, [entryId], runId ? `qa report missing for run ${runId}` : "qa report missing");
  return finish(ports, batch.id);
}

async function leaf(ports: ResolvePorts, batchId: number, entryId: number, base: string, value: MemoClass): Promise<ResolveResult> {
  const batch = openBatch(ports, batchId);
  if (!batch) return { kind: "done" };
  if (deadlinePassed(ports)) return { kind: "handoff", reason: "precondition" };
  const original = ports.originalBaseTreeOf(batchId);
  if (typeof original !== "string" || !original.trim()) {
    failIds(ports, [entryId], "original base was not recorded");
    return finish(ports, batchId);
  }
  if (base === original) return bounceOrMissing(ports, batch, entryId, value, true);
  const again = await classify(ports, batch, [entryId], original, "classify");
  // The original-base retest may have concluded after the budget expired. Its class is still
  // recorded on the memo (a concluded run always settles), but the mark belongs to the next
  // budget, so hand off now rather than bounce/fail here.
  if (deadlinePassed(ports)) return { kind: "handoff", reason: "precondition" };
  if (again.kind === "second-inconclusive") {
    failIds(ports, [entryId], again.reason);
    return finish(ports, batchId);
  }
  if (again.kind !== "class") return again;
  if (again.value.class === "real_red") return bounceOrMissing(ports, batch, entryId, again.value, false);
  if (again.value.class === "green") {
    failIds(ports, [entryId], `combination: real_red on ${base}; green on original base ${original}`);
    return finish(ports, batchId);
  }
  failIds(ports, [entryId], again.value.reason ?? "timeout");
  return finish(ports, batchId);
}

async function applyClass(
  ports: ResolvePorts,
  batch: MergeQueueBatch,
  ids: readonly number[],
  base: string,
  value: MemoClass,
): Promise<ResolveResult> {
  if (deadlinePassed(ports)) return { kind: "handoff", reason: "precondition" };
  if (value.class === "green") return mergeGreen(ports, batch.id, ids, base, value.testedTree);
  if (value.class !== "real_red") {
    failIds(ports, ids, value.reason ?? "timeout");
    return finish(ports, batch.id);
  }
  const only = ids[0];
  if (ids.length === 1 && only !== undefined) return leaf(ports, batch.id, only, base, value);
  return split(ports, batch.id, ids, base);
}

async function confirm(ports: ResolvePorts, batchId: number, ids: readonly number[], base: string): Promise<ResolveResult> {
  const batch = openBatch(ports, batchId);
  if (!batch) return { kind: "done" };
  const blocked = boundary(ports, ids);
  if (blocked) return blocked;
  const result = await classify(ports, batch, ids, base, "confirm");
  // An aborted stop (or any other terminal result from classify) must survive the clock check
  // unchanged. The deadline handoff applies only to the class/second-inconclusive outcomes below.
  if (result.kind === "stop" || result.kind === "handoff" || result.kind === "done") return result;
  if (deadlinePassed(ports)) return { kind: "handoff", reason: "precondition" };
  if (result.kind === "second-inconclusive") {
    failIds(ports, ids, result.reason);
    return finish(ports, batchId);
  }
  if (result.kind !== "class") return result;
  if (result.value.class === "green") return mergeGreen(ports, batchId, ids, base, result.value.testedTree);
  if (result.value.class === "real_red") {
    failIds(ports, ids, `red did not isolate; base=${base}; tested_tree=${result.value.testedTree ?? ""}`);
    return finish(ports, batchId);
  }
  failIds(ports, ids, result.value.reason ?? "timeout");
  return finish(ports, batchId);
}

async function applyKnown(
  ports: ResolvePorts,
  batch: MergeQueueBatch,
  ids: readonly number[],
  base: string,
  outcome: Extract<StepResult, { kind: "class" | "second-inconclusive" }>,
): Promise<ResolveResult> {
  if (outcome.kind === "second-inconclusive") {
    if (deadlinePassed(ports)) return { kind: "handoff", reason: "precondition" };
    failIds(ports, ids, outcome.reason);
    return finish(ports, batch.id);
  }
  if (outcome.value.class === "real_red") return resolveStep(batch, ids, base, ports, false);
  return applyClass(ports, batch, ids, base, outcome.value);
}

async function split(ports: ResolvePorts, batchId: number, ids: readonly number[], base: string): Promise<ResolveResult> {
  const batch = openBatch(ports, batchId);
  if (!batch) return { kind: "done" };
  const half = Math.ceil(ids.length / 2);
  const earlier = ids.slice(0, half);
  const later = ids.slice(half);
  const classA = await classify(ports, batch, earlier, base, "classify");
  if (classA.kind !== "class" && classA.kind !== "second-inconclusive") return classA;
  const classB = await classify(ports, batch, later, base, "classify");
  if (classB.kind !== "class" && classB.kind !== "second-inconclusive") return classB;
  if (classA.kind === "class" && classA.value.class === "green" && classB.kind === "class" && classB.value.class === "green") {
    return confirm(ports, batchId, ids, base);
  }
  const afterA = openBatch(ports, batchId) ?? batch;
  // classify(B) left the cursor on B, but A is handled first: name A before any deadline or
  // boundary handoff can return from applyKnown, then name B before taking the sibling step.
  recordBisectCursor(ports, batchId, earlier, base);
  const aResult = await applyKnown(ports, afterA, earlier, base, classA);
  if (aResult.kind !== "done") return aResult;
  const blocked = boundary(ports, later);
  if (blocked) return blocked;
  const fresh = openBatch(ports, batchId);
  if (!fresh) return { kind: "done" };
  recordBisectCursor(ports, batchId, later, fresh.base_tree);
  // B's memo is valid only while the durable base is still the base that memo was classified on.
  if (fresh.base_tree !== base) return resolveStep(fresh, later, fresh.base_tree, ports, false);
  return applyKnown(ports, fresh, later, base, classB);
}

async function resolveStep(
  batch: MergeQueueBatch,
  entryIds: readonly number[],
  base: string,
  ports: ResolvePorts,
  consumeF4: boolean,
): Promise<ResolveResult> {
  const ids = [...entryIds];
  const open = openBatch(ports, batch.id);
  if (!open) return { kind: "handoff", reason: "precondition" };
  if (open.resolve_cursor?.startsWith("uncertain_merge:")) return { kind: "stop", reason: "uncertain_merge" };
  const blocked = boundary(ports, ids);
  if (blocked) return blocked;
  recordBisectCursor(ports, open.id, ids, base);
  if (ids.length > 0 && ids.every(id => isTerminal(stateOf(ports, id)))) return finish(ports, open.id);
  const classified = await classify(ports, open, ids, base, "classify", consumeF4);
  if (classified.kind === "second-inconclusive") {
    if (deadlinePassed(ports)) return { kind: "handoff", reason: "precondition" };
    failIds(ports, ids, classified.reason);
    return finish(ports, open.id);
  }
  if (classified.kind !== "class") return classified;
  return applyClass(ports, open, ids, base, classified.value);
}

export function resolve(batch: MergeQueueBatch, entryIds: readonly number[], base: string, ports: ResolvePorts): Promise<ResolveResult> {
  return resolveStep(batch, entryIds, base, ports, true);
}

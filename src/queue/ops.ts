import { randomUUID } from "node:crypto";
import { fetchOriginAsync } from "../worktree/worktree.ts";
import { resolveQueueGitPaths, UsageError, type Ctx } from "../dispatch/launch.ts";
import { WAIT_DEFAULT_SEC, WAIT_MAX_SEC } from "../dispatch/wait-bounds.ts";
import { stop } from "../dispatch/stop.ts";
import { runInFlight } from "../dispatch/live.ts";
import { prClient } from "../pr/github-pr.ts";
import { resolveRepo } from "../pr/repo.ts";
import { readPr, worktreeOf } from "../pr/state.ts";
import type { MergeQueueBatch, QueueEntry, QueueLock, QueueState, Store } from "../store/store.ts";
import { batchAttemptFingerprint } from "./retest-dispatch.ts";
import { classifyQa, type StackBoundary } from "./boundaries.ts";
import { mirror } from "./labels.ts";
import { gitMergedDiff } from "./merged-diff.ts";
import { removeMemberAndRetest } from "./member-removal.ts";
import { ACTIVE, claimBatch, claimNext, closeSoloBatchOf, dequeueEntry, enqueueEntry, position, QueueError, resetActive, transition } from "./queue.ts";
import { buildStackAsync, canonicalPath } from "./stack.ts";
import { effectiveWindow, hasSoloLabel } from "./window.ts";
import { createStackGitBoundary } from "./stack-git.ts";
import { assignBatches, claimedBatchId, etaSeconds, projectedBatchId, RETAINED_DURATION_CAP, type LiveEntry } from "./eta.ts";
import { BUSY_NEXT_STEP, continueGeneration, DRIVER_STALE_HEARTBEAT_MS, driverProcessAlive, ensureQueueDriver, hasLiveBisectSurvivor, queueDriverHealth, type DriverDeps } from "./driver.ts";
import { recordQaVerdict } from "./verdict.ts";
import { procStart } from "../runner/procs.ts";

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const recoveryEpoch = randomUUID();

export type QueueNextDeps = { labels?: (pr: number) => Promise<readonly string[]>; stack?: StackBoundary<QueueEntry>; processAlive?: DriverDeps["processAlive"] };
type BatchClaimResult = { entry: QueueEntry | null; warnings: string[]; batch_id?: string; members?: { pr: number; worktree: string; branch: string }[]; stack_worktree?: string };
type QueueNextResult = BatchClaimResult | { disabled: true; next_step: string };

function requireRun(ctx: Ctx, session: string | undefined): QueueLock {
  const lock = ctx.store.mergeQueue.lock();
  if (lock?.state !== "running" || !session || lock.run_id !== session) {
    throw new UsageError("stale_queue_run: queue run no longer owns the lock");
  }
  return lock;
}

function validateReportTo(reportTo: string): void {
  if (!reportTo.trim() || /[\r\n\0]/.test(reportTo) || reportTo.length > 300) {
    throw new UsageError("reportTo must be nonempty, contain no newline or NUL byte, and be at most 300 characters");
  }
}

function withQueueErrors<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof QueueError) throw new UsageError(e.message);
    throw e;
  }
}

async function withQueueErrorsAsync<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof QueueError) throw new UsageError(e.message);
    throw e;
  }
}

export const QUEUE_DISABLED_NEXT_STEP = "the merge queue is disabled (features.merge_queue: false); use pr_merge (maestro pr merge) directly";

/** Short-circuits every queue op (enqueue/status/dequeue/next/wait/resume) while the merge queue is turned off. */
export function queueDisabledResult(ctx: Ctx): { disabled: true; next_step: string } | undefined {
  return ctx.cfg.featureFlags?.merge_queue === false ? { disabled: true, next_step: QUEUE_DISABLED_NEXT_STEP } : undefined;
}

/** The default branch of any owner worktree, matching the driver's batch main ref. */
function removalMainRef(ctx: Ctx, entries: readonly QueueEntry[]): string {
  for (const entry of entries) {
    const candidate = entry.worktree;
    try {
      const ref = resolveQueueGitPaths(ctx.cfg.mainCheckout, [candidate]).gitPaths[0]?.defaultBranch;
      if (ref) return ref;
    } catch { /* not a usable owner worktree; try the next one */ }
  }
  return "main";
}

/**
 * Same process check as queueDriverHealth: a confirmed-alive pid owns the stack even when the
 * heartbeat is stale (busy). An unknown identity owns it only while the heartbeat is fresh.
 */
async function liveDriverOwnsStack(ctx: Ctx, processAlive: DriverDeps["processAlive"]): Promise<boolean> {
  const lock = ctx.store.mergeQueue.lock();
  if (!lock?.driver_pid || !lock.driver_start) return false;
  const alive = await processAlive(lock.driver_pid, lock.driver_start);
  if (alive === true) return true;
  if (alive === false) return false;
  return Math.max(0, ctx.now() - lock.heartbeat_at) <= DRIVER_STALE_HEARTBEAT_MS;
}

/** Checkout throws so removal records transaction 1 and leaves the restack pending for the driver. */
function stackHeldByLiveDriver(batchId: number): StackBoundary<QueueEntry & { sourceSha?: string }> {
  const owned = (): never => {
    throw new Error(`merge queue: driver owns the stack for batch ${batchId}`);
  };
  return {
    mainTree: owned, prepareStack: owned, ownerDirty: owned, apply: owned,
    resetStack: owned, checkoutTree: owned, removeStack: owned,
  };
}

async function dequeueBatchMember(
  ctx: Ctx, entry: QueueEntry, batch: MergeQueueBatch, processAlive: DriverDeps["processAlive"],
): Promise<QueueEntry> {
  const repo = ctx.cfg.mainCheckout;
  const members = batch.members.map(member => ctx.store.mergeQueue.get(member.entry_id)).filter((member): member is QueueEntry => Boolean(member));
  const lock = ctx.store.mergeQueue.lock();
  const runId = lock?.run_id ?? "dequeue";
  const live = await liveDriverOwnsStack(ctx, processAlive);
  const stack = live
    ? stackHeldByLiveDriver(batch.id)
    : createStackGitBoundary({
      repo, mainRef: `origin/${removalMainRef(ctx, members)}`,
      currentRun: { id: runId, emptySandboxStubs: [] }, env: ctx.env,
    });
  if (!live) {
    const path = batch.stack_worktree ?? canonicalPath(batch.id, repo);
    try { stack.reprepareStack?.(batch.id, path, batch.base_tree); }
    catch { /* An unprepared stack fails closed inside checkout and the removal stays pending. */ }
  }
  const result = await removeMemberAndRetest(batch, entry.id, { kind: "dequeued" }, {
    store: ctx.store, clock: { now: ctx.now }, stack, diff: gitMergedDiff(repo, ctx.env),
    lockIdentity: { run_id: runId, generation: lock?.generation ?? 0 }, checkoutRoot: repo,
    stop: (ids) => { void stop(ctx, [...ids]).catch(() => undefined); },
  });
  if (result.kind === "refused") {
    if (result.reason === "merging") throw new QueueError(`merge queue: pr ${entry.pr} is merging`, "merging");
    if (result.reason === "not_member" || result.reason === "terminal") {
      throw new QueueError(`merge queue: no open entry for pr ${entry.pr}`, "no_entry");
    }
    throw new QueueError(`merge queue: cannot move pr ${entry.pr} from ${entry.state} to dequeued: ${result.reason}`, "illegal_transition");
  }
  if (result.kind === "pending") {
    const dequeued = ctx.store.mergeQueue.get(entry.id);
    if (dequeued?.state === "dequeued") return dequeued;
    throw new QueueError(
      `merge queue: cannot dequeue pr ${entry.pr}: batch ${batch.id} has a pending removal that cannot finish: ${result.error}`,
      "illegal_transition",
    );
  }
  const updated = ctx.store.mergeQueue.get(entry.id);
  if (!updated) throw new QueueError(`merge queue: no open entry for pr ${entry.pr}`, "no_entry");
  return updated;
}

function clientFor(ctx: Ctx, worktree: string, bin?: string) {
  return prClient({ repo: resolveRepo(ctx.cfg, worktree, ctx.env), env: ctx.env, bin });
}

export async function queueEnqueue(
  ctx: Ctx, o: { cwd: string; reportTo: string; bin?: string },
): Promise<{ entry: QueueEntry; entry_id: number; position: number; created: boolean; queue: Awaited<ReturnType<typeof ensureQueueDriver>>; notify?: string; warnings: string[]; status: string }
  | { disabled: true; next_step: string }> {
  const disabled = queueDisabledResult(ctx);
  if (disabled) return disabled;
  validateReportTo(o.reportTo);
  const worktree = worktreeOf(o.cwd, ctx.env);
  const state = readPr(ctx.store, worktree);
  if (!state) throw new UsageError("no PR for this worktree; run pr_create first");
  const { entry, created, position } = withQueueErrors(() => enqueueEntry(ctx.store, ctx.now(), {
    pr: state.number, branch: state.branch, worktree, report_to: o.reportTo,
  }));
  const client = clientFor(ctx, worktree, o.bin);
  const warnings = await mirror(client, entry.pr, entry.state);
  const queue = await ensureQueueDriver(ctx, undefined, { restartStalled: created });
  return { entry, entry_id: entry.id, position, created, queue, ...queue, warnings };
}

export type StatusEntry = QueueEntry & { batch_id?: string; position?: number; eta_s?: number; batch_progress?: { member_index: number; total: number; merged: number }; batch_activity?: string; next_step?: string };
export type QueueStatus = { entries: StatusEntry[]; queue: StatusEntry[]; lock: QueueLock | null;
  driver: Awaited<ReturnType<typeof queueDriverHealth>> | { state: "stopped"; reason: "tree mismatch" | "aborted" } | { state: "disabled"; next_step: string };
  incident: { batch_id: string; landed_pr: number; merge_sha: string; expected_tree: string; actual_tree: string | null;
    state: "pending_comparison" | "confirmed_mismatch"; drain: "stopped"; next_step: string } | null };

function bisectActivity(store: Store, cursor: string): string | undefined {
  const parsed = /^bisect:(\d+(?:,\d+)*)@(.+)$/.exec(cursor);
  if (!parsed) return undefined;
  const prs: string[] = [];
  for (const id of parsed[1]!.split(",")) {
    // `get` still finds removed members: their entry rows outlive their batch membership.
    const member = store.mergeQueue.get(Number(id));
    if (!member) return undefined;
    prs.push(`#${member.pr}`);
  }
  return `bisect PRs ${prs.join(" ")} on ${parsed[2]}`;
}

function batchActivity(store: Store, batch: MergeQueueBatch, entry: QueueEntry): string | undefined {
  if (batch.resolve_cursor && !batch.resolve_cursor.startsWith("recover:")) return bisectActivity(store, batch.resolve_cursor) ?? batch.resolve_cursor;
  if (entry.state !== "testing" && entry.state !== "integrating") return undefined;
  if (!batch.qa_class && entry.reason?.includes("restack")) return entry.reason;
  if (batch.stack_worktree && !batch.qa_class) return "stack ready; new QA required";
  return undefined;
}

function batchDetails(store: Store, entry: QueueEntry, open?: Map<number, MergeQueueBatch>): { id?: number; fields: { batch_id?: string; batch_activity?: string } } {
  const batchId = store.mergeQueue.batches.forEntry(entry.id);
  if (batchId === undefined) return { fields: {} };
  const batch = open ? open.get(batchId) : store.mergeQueue.batches.readOpen({ id: batchId });
  const activity = batch && batchActivity(store, batch, entry);
  return { id: batchId, fields: { batch_id: `batch-${batchId}`, ...(activity ? { batch_activity: activity } : {}) } };
}

type StackedHead = { sha: string; source_sha: string; note: string };

const STACKED_HEAD_NOTE =
  "The merge queue pushed your branch as a stacked batch head containing earlier batch members and reset your worktree HEAD to it. Do not commit or push while queued. If bounced or failed, fetch first: when every earlier member has merged, the head is your change merged with main, so continue from it; otherwise ask the starting session, because dropping their commits needs a force-push. source_sha is your pre-stack head, for comparison.";

function stackedHead(store: Store, entry: QueueEntry, openOnly: boolean): StackedHead | undefined {
  const batchId = store.mergeQueue.batches.forEntry(entry.id);
  if (batchId === undefined) return undefined;
  // Pending: the batch must be open and the entry still an unremoved member (readOpen lists only those).
  // A bounced-and-requeued entry can leave an open batch behind; its old head is stale (#409).
  if (openOnly && !store.mergeQueue.batches.readOpen({ id: batchId })?.members.some(member => member.entry_id === entry.id)) return undefined;
  const sha = store.mergeQueue.batches.headOf(batchId, entry.id);
  const source = store.mergeQueue.batches.sourceShaOf(batchId, entry.id);
  return sha && source && sha !== source ? { sha, source_sha: source, note: STACKED_HEAD_NOTE } : undefined;
}

function isLiveQueueState(state: QueueState): boolean {
  return state === "queued" || state === "integrating" || state === "testing" || state === "reviewing" || state === "merging";
}

type BatchEta = {
  entries: QueueEntry[];
  open: Map<number, MergeQueueBatch>;
  batchOf(entry: QueueEntry): { batch_id: string; eta_s: number };
};

// One read for queueStatus and the pending arm of queueWait. It does not call ctx.now().
function readBatchEta(ctx: Ctx): BatchEta {
  const batches = ctx.store.mergeQueue.batches;
  const open = new Map(batches.listOpen().map(batch => [batch.id, batch]));
  const entries = ctx.store.mergeQueue.list({ all: true });
  const keyByEntryId = new Map<number, string>();
  const etaByKey = new Map<string, number>();
  if (entries.length > 0) {
    const openIds = new Set(open.keys());
    const live: LiveEntry[] = [];
    for (const entry of entries) {
      if (!isLiveQueueState(entry.state)) continue;
      const membership = batches.forEntry(entry.id);
      live.push(membership !== undefined && openIds.has(membership)
        ? { id: entry.id, claimedBatchId: claimedBatchId(membership) }
        : { id: entry.id });
    }
    const durations = batches.recentDurations(RETAINED_DURATION_CAP);
    const assigned = assignBatches(live, ctx.cfg.merge_queue.batch_size);
    for (const key of assigned.order) {
      etaByKey.set(key, etaSeconds(durations, ctx.cfg.merge_queue.eta_fallback_s, assigned.order.indexOf(key) + 1));
    }
    for (const [id, key] of assigned.keyByEntryId) keyByEntryId.set(id, key);
  }
  return {
    entries,
    open,
    batchOf(entry) {
      // A bounced row is not live. forEntry still names a closed batch; a miss stays projected-<entry id>.
      if (entry.state === "bounced") {
        const membership = batches.forEntry(entry.id);
        const batchId = membership === undefined ? projectedBatchId(entry.id) : claimedBatchId(membership);
        return { batch_id: batchId, eta_s: etaByKey.get(batchId) ?? 0 };
      }
      const key = keyByEntryId.get(entry.id);
      if (key === undefined) return { batch_id: projectedBatchId(entry.id), eta_s: 0 };
      return { batch_id: key, eta_s: etaByKey.get(key) ?? 0 };
    },
  };
}

export const AWAITING_HUMAN_MERGE_NEXT_STEP = `ready for human merge; wait with pr_watch {until: "merged"}`;

/**
 * Re-checks a PR awaiting a human merge: a confirmed merge promotes the entry and closes its
 * batch, then re-kicks the driver if anything is still queued behind it. A thrown `get` or a
 * merged PR with no recorded sha leaves the entry unchanged (still awaiting).
 */
export async function promoteIfMerged(ctx: Ctx, entry: QueueEntry, bin?: string): Promise<QueueEntry> {
  if (entry.state !== "awaiting_human_merge") return entry;
  let pull: { merged: boolean; mergeSha: string | null };
  try { pull = await clientFor(ctx, entry.worktree, bin).get(entry.pr); }
  catch { return entry; }
  if (!pull.merged || !pull.mergeSha?.trim()) return entry;
  const updated = transition(ctx.store, ctx.now(), entry.pr, "merged", { merge_sha: pull.mergeSha });
  const batchId = ctx.store.mergeQueue.batches.forEntry(updated.id);
  // closeTerminal only closes when every member is terminal (sqlite.ts); awaiting_human_merge
  // is produced only for one-member batches, so this cannot close a batch with unsettled siblings.
  if (batchId !== undefined) ctx.store.mergeQueue.batches.closeTerminal(batchId, ctx.now());
  const entries = ctx.store.mergeQueue.list({});
  if (entries.some(e => e.state === "queued") && !entries.some(e => e.state === "awaiting_human_merge")) await ensureQueueDriver(ctx);
  return updated;
}

export async function queueStatus(ctx: Ctx, deps?: Partial<DriverDeps>): Promise<QueueStatus> {
  const disabled = queueDisabledResult(ctx);
  if (disabled) return { entries: [], queue: [], lock: null, driver: { state: "disabled", next_step: disabled.next_step }, incident: null };
  for (const entry of ctx.store.mergeQueue.list({}).filter(e => e.state === "awaiting_human_merge")) {
    await promoteIfMerged(ctx, entry);
  }
  const read = readBatchEta(ctx);
  const byId = new Map(read.entries.map(entry => [entry.id, entry]));
  const entries: StatusEntry[] = read.entries.map(entry => {
    const details = batchDetails(ctx.store, entry, read.open);
    const terminal = entry.state === "merged" || entry.state === "failed" || entry.state === "dequeued";
    if (details.id === undefined && terminal) return entry;
    const row: StatusEntry = { ...entry, ...details.fields };
    const batch = details.id === undefined ? undefined : read.open.get(details.id);
    if (batch) {
      const member = batch.members.find(item => item.entry_id === entry.id);
      if (entry.state === "merging" && member) {
        row.batch_progress = { member_index: member.position + 1, total: Math.max(...batch.members.map(item => item.position)) + 1,
          merged: batch.members.filter(item => byId.get(item.entry_id)?.state === "merged").length };
      }
    }
    if (entry.state === "awaiting_human_merge") row.next_step = AWAITING_HUMAN_MERGE_NEXT_STEP;
    if (terminal) return row;
    const eta = read.batchOf(entry);
    row.position = position(ctx.store, entry.pr);
    row.batch_id = eta.batch_id;
    row.eta_s = eta.eta_s;
    return row;
  });
  const lock = ctx.store.mergeQueue.lock();
  const incidentRow = ctx.store.mergeQueue.batches.latestUnresolvedIncident();
  const incident = incidentRow ? { batch_id: `batch-${incidentRow.batchId}`, landed_pr: incidentRow.landedPr,
    merge_sha: incidentRow.mergeSha, expected_tree: incidentRow.expectedTree, actual_tree: incidentRow.actualTree,
    state: incidentRow.state, drain: incidentRow.drain, next_step: incidentRow.nextStep } : null;
  let driver: QueueStatus["driver"];
  if (incident) driver = { state: "stopped", reason: "tree mismatch" };
  else if ([...read.open.values()].some(batch => batch.aborted_at !== undefined)) driver = { state: "stopped", reason: "aborted" };
  else {
    const health = await queueDriverHealth(ctx, deps);
    driver = health.state === "running" && !health.reason && entries.some(entry => entry.batch_activity?.startsWith("bisect PRs "))
      ? { ...health, reason: "bisect" } : health;
  }
  return { entries, queue: entries, lock: lock ?? null, driver, incident };
}

export async function queueDequeue(
  ctx: Ctx, o: { pr?: number; cwd: string; bin?: string }, deps?: Pick<DriverDeps, "processAlive">,
): Promise<{ entry: QueueEntry; warnings: string[] } | { disabled: true; next_step: string }> {
  const disabled = queueDisabledResult(ctx);
  if (disabled) return disabled;
  const worktree = worktreeOf(o.cwd, ctx.env);
  let pr = o.pr;
  if (pr === undefined) {
    const state = readPr(ctx.store, worktree);
    if (!state) throw new UsageError("no PR for this worktree; run pr_create first");
    pr = state.number;
  }
  const open = ctx.store.mergeQueue.open(pr!);
  const found = open ? ctx.store.mergeQueue.batches.readOpen({ entry_id: open.id }) : undefined;
  // A claimed multi-member batch restacks its survivors (F7). A one-entry batch has none, so it
  // keeps the solo dequeue and closes once the entry settles (#325).
  const batch = found && ctx.store.mergeQueue.batches.claimedMemberCount(found.id) >= 2 ? found : undefined;
  const entry = open && batch
    ? await withQueueErrorsAsync(() => dequeueBatchMember(ctx, open, batch, deps?.processAlive ?? driverProcessAlive))
    : withQueueErrors(() => ctx.store.tx(() => {
      const dequeued = dequeueEntry(ctx.store, ctx.now(), pr!);
      closeSoloBatchOf(ctx.store, ctx.now(), dequeued.id);
      return dequeued;
    }));
  const client = clientFor(ctx, worktree, o.bin);
  const warnings = await mirror(client, entry.pr, entry.state);
  return { entry, warnings };
}

export async function queueNext(
  ctx: Ctx, o: { session: string; bin?: string },
  deps: QueueNextDeps = {},
): Promise<QueueNextResult> {
  const disabled = queueDisabledResult(ctx);
  if (disabled) return disabled;
  const lock = requireRun(ctx, o.session);
  if (!Number.isFinite(lock.generation)) throw new UsageError("stale_queue_run: queue generation is invalid");
  const heartbeat = () => {
    const now = ctx.now();
    const empty = ctx.store.mergeQueue.list({}).every(e => e.state === "bounced");
    ctx.store.mergeQueue.setLock({ ...lock, heartbeat_at: now, empty_seen_at: empty ? now : undefined });
  };
  const stackCheckoutRoot = (members: readonly QueueEntry[]) => {
    if (deps.stack) {
      const worktree = members[0]?.worktree;
      const marker = `${"/"}.maestro/worktrees/`;
      const index = worktree?.indexOf(marker) ?? -1;
      if (index >= 0) return worktree!.slice(0, index);
    }
    return ctx.cfg.mainCheckout;
  };
  const token = () => `recover:${lock.run_id}:${lock.generation}:${process.pid}:${recoveryEpoch}:${randomUUID()}`;
  const takeRecovery = async (batch: MergeQueueBatch, value: string): Promise<boolean> => {
    const cursor = ctx.store.tx(() => ctx.store.mergeQueue.batches.readOpen({ id: batch.id })?.resolve_cursor ?? null);
    if (cursor === null) return ctx.store.tx(() => ctx.store.mergeQueue.batches.casResolveCursor(batch.id, null, value, ctx.now()));
    if (cursor === value) return true;
    const parts = /^recover:[^:]+:\d+:(\d+):([^:]+):[^:]+$/.exec(cursor);
    if (!parts) throw new Error(`merge queue: batch ${batch.id} has an active resolver cursor`);
    const pid = Number(parts[1]);
    if (pid === process.pid && parts[2] === recoveryEpoch) return false;
    if (pid === process.pid) {
      return ctx.store.tx(() => ctx.store.mergeQueue.batches.readOpen({ id: batch.id })?.resolve_cursor === cursor
        && ctx.store.mergeQueue.batches.casResolveCursor(batch.id, cursor, value, ctx.now()));
    }
    const alive = await (deps.processAlive ?? driverProcessAlive)(pid, procStart(pid) ?? "");
    if (alive !== false) throw new Error(`merge queue: resolver pid ${pid} is alive or its liveness is unknown`);
    return ctx.store.tx(() => ctx.store.mergeQueue.batches.readOpen({ id: batch.id })?.resolve_cursor === cursor
      && ctx.store.mergeQueue.batches.casResolveCursor(batch.id, cursor, value, ctx.now()));
  };
  const build = async (batch: MergeQueueBatch, boundary: StackBoundary<QueueEntry>) => {
    const entriesToBuild = batch.members.map(member => ctx.store.mergeQueue.get(member.entry_id)).filter((entry): entry is QueueEntry => Boolean(entry));
    const result = await buildStackAsync(ctx.store, batch.id, boundary, { run_id: lock.run_id!, generation: lock.generation! }, stackCheckoutRoot(entriesToBuild), { now: ctx.now });
    const current = ctx.store.mergeQueue.batches.readOpen({ id: batch.id });
    if (!current) return { entry: null, warnings: [] } as BatchClaimResult;
    const members = current.members.map(member => ctx.store.mergeQueue.get(member.entry_id)).filter((entry): entry is QueueEntry => Boolean(entry));
    return { entry: null, batch_id: `batch-${batch.id}`, members: members.map(({ pr, worktree, branch }) => ({ pr, worktree, branch })), stack_worktree: result.path } as BatchClaimResult;
  };
  // A built stack that no QA was ever dispatched or recorded for (the drain died between the
  // claim and its qa dispatch, #392). Nothing else picks it up: the continuation only adopts a
  // recorded or tagged qa run, and a pending retest or removal belongs to the driver drain.
  const awaitingFirstQa = (batch: MergeQueueBatch) => Boolean(batch.stack_worktree)
    && batch.members.every(member => member.expected_tree)
    && !batch.qa_run_id && !batch.qa_class && !batch.resolve_cursor
    && batch.aborted_at === undefined && batch.removal_entry_id == null && (batch.needs_retest ?? 0) === 0
    && !ctx.store.listRuns({ tags: { queue_batch_id: String(batch.id), queue_attempt: batchAttemptFingerprint(batch) } })
      .some(run => run.role === "qa" && runInFlight(ctx.store, run.id));
  const open = ctx.store.mergeQueue.batches.listOpen();
  const incomplete = open.filter(batch => ctx.store.mergeQueue.batches.claimedMemberCount(batch.id) >= 2
    && (!batch.members.some(member => member.expected_tree) || awaitingFirstQa(batch))
    && !batch.members.some(member => ctx.store.mergeQueue.get(member.entry_id)?.state === "merged")
    && batch.members.every(member => ctx.store.mergeQueue.get(member.entry_id)?.state === "integrating"));
  if (incomplete.length > 1) throw new Error("merge queue: multiple incomplete batches need recovery");
  if (incomplete.length === 1) {
    const batch = incomplete[0]!;
    const otherActive = ctx.store.mergeQueue.list({}).some(entry => ACTIVE.includes(entry.state) && !batch.members.some(member => member.entry_id === entry.id));
    if (otherActive) { heartbeat(); return { entry: null, warnings: [] }; }
    const recoveryToken = token();
    if (!await takeRecovery(batch, recoveryToken)) { heartbeat(); return { entry: null, warnings: [] }; }
    try {
      const memberEntries = batch.members.map(member => ctx.store.mergeQueue.get(member.entry_id)).filter((entry): entry is QueueEntry => Boolean(entry));
      const mainRef = removalMainRef(ctx, memberEntries);
      const boundary = deps.stack ?? createStackGitBoundary({ repo: ctx.cfg.mainCheckout, mainRef: `origin/${mainRef}`, currentRun: { id: lock.run_id!, emptySandboxStubs: [] }, env: ctx.env });
      if (!deps.stack) await fetchOriginAsync(ctx.cfg.mainCheckout, ctx.env, mainRef);
      const main = boundary.mainTree();
      if (!main.trim()) throw new Error("merge queue: main tree is empty during recovery");
      if (main !== batch.base_tree && !ctx.store.mergeQueue.batches.advanceBase(batch.id, batch.base_tree, main, ctx.now())) throw new Error("merge queue: could not advance incomplete batch base");
      // A rebuild on a moved base can change a member's stacked diff; an approval of the old
      // stack no longer vouches for it, so each member is reviewed again.
      if (main !== batch.base_tree) {
        for (const member of batch.members) {
          if (member.review_run_id) ctx.store.mergeQueue.batches.clearReviewRun(batch.id, member.entry_id, member.review_run_id, ctx.now());
        }
      }
      const result = await build(batch, boundary);
      heartbeat();
      return result;
    } finally { ctx.store.mergeQueue.batches.casResolveCursor(batch.id, recoveryToken, null, ctx.now()); }
  }
  for (const awaiting of ctx.store.mergeQueue.list({}).filter(entry => entry.state === "awaiting_human_merge")) {
    await promoteIfMerged(ctx, awaiting, o.bin);
  }
  const entries = ctx.store.mergeQueue.list({});
  if (entries.some(entry => ACTIVE.includes(entry.state) || entry.state === "awaiting_human_merge")) { heartbeat(); return { entry: null, warnings: [] }; }
  const queued = entries.filter(entry => entry.state === "queued");
  // Never stack a second PR on top of one that cannot yet be confirmed merged (#505).
  const batchSize = ctx.cfg.featureFlags?.auto_merge === false ? 1 : ctx.cfg.merge_queue.batch_size;
  if (queued.length < 2 || batchSize < 2) {
    const entry = ctx.store.tx(() => { const claimed = claimNext(ctx.store, ctx.now(), lock.run_allowlist ?? []); heartbeat(); return claimed; });
    const warnings = entry ? await mirror(clientFor(ctx, entry.worktree, o.bin), entry.pr, entry.state) : [];
    return { entry, warnings };
  }
  const labels = deps.labels ?? (async (pr: number) => {
    const entry = queued.find(row => row.pr === pr)!;
    return clientFor(ctx, entry.worktree, o.bin).labels(pr);
  });
  const readWindow = async (source: readonly QueueEntry[]) => {
    const byPr = new Map<number, readonly string[]>();
    for (const entry of source.slice(0, batchSize)) byPr.set(entry.pr, await labels(entry.pr));
    return effectiveWindow(source, batchSize, entry => hasSoloLabel(byPr.get(entry.pr) ?? []));
  };
  let window = await readWindow(queued);
  const confirmed = await readWindow(window);
  window = confirmed;
  if (window.length < 2) {
    const entry = ctx.store.tx(() => { const claimed = claimNext(ctx.store, ctx.now(), lock.run_allowlist ?? []); heartbeat(); return claimed; });
    const warnings = entry ? await mirror(clientFor(ctx, entry.worktree, o.bin), entry.pr, entry.state) : [];
    return { entry, warnings };
  }
  const mainRef = removalMainRef(ctx, window);
  const boundary = deps.stack ?? createStackGitBoundary({ repo: ctx.cfg.mainCheckout, mainRef: `origin/${mainRef}`, currentRun: { id: lock.run_id!, emptySandboxStubs: [] }, env: ctx.env });
  if (!deps.stack) await fetchOriginAsync(ctx.cfg.mainCheckout, ctx.env, mainRef);
  const base = boundary.mainTree();
  if (!base.trim()) throw new Error("merge queue: main tree is empty before batch claim");
  const recoveryToken = token();
  const batch = ctx.store.tx(() => {
    const claimed = claimBatch(ctx.store, ctx.now(), window, base, lock.run_allowlist ?? []);
    if (!claimed) { heartbeat(); return null; }
    if (!ctx.store.mergeQueue.batches.casResolveCursor(claimed.id, null, recoveryToken, ctx.now())) throw new Error("merge queue: could not acquire stack recovery cursor");
    heartbeat();
    return claimed;
  });
  if (!batch) return { entry: null, warnings: [] };
  let result: BatchClaimResult;
  try { result = await build(batch, boundary); }
  finally { ctx.store.mergeQueue.batches.casResolveCursor(batch.id, recoveryToken, null, ctx.now()); }
  const warnings: string[] = [];
  for (const member of result.members ?? []) {
    const entry = ctx.store.mergeQueue.open(member.pr);
    if (entry?.state === "integrating") warnings.push(...await mirror(clientFor(ctx, entry.worktree, o.bin), entry.pr, entry.state));
  }
  return { ...result, warnings };
}

export async function queueUpdate(
  ctx: Ctx, o: { pr: number; state?: QueueState; tested_tree?: string; reason?: string; merge_sha?: string; session?: string; bin?: string; qa?: { tests_run?: unknown; failures?: unknown; failure_names?: unknown; error?: unknown }; base_tree?: string; qa_run_id?: string },
): Promise<{ entry: QueueEntry; warnings: string[] }> {
  if (o.qa !== undefined) {
    for (const key of Object.keys(o.qa)) {
      if (!["tests_run", "failures", "failure_names", "error"].includes(key)) throw new UsageError(`qa has unknown key ${key}`);
    }
  }
  const entry = withQueueErrors(() => ctx.store.tx(() => {
    const lock = requireRun(ctx, o.session);
    const now = ctx.now();
    if (o.qa === undefined) {
      if (!o.state) throw new QueueError("illegal_transition: merge queue: state required", "illegal_transition");
      const updated = transition(ctx.store, now, o.pr, o.state, { tested_tree: o.tested_tree, reason: o.reason, merge_sha: o.merge_sha });
      // The role's own qa verdict opened this entry's one-entry batch; nothing else will close it.
      // An explicit bounce, and a bounce or failure set by a qa verdict, keep it open for a verdict
      // replay; the next claim sweeps it.
      if (updated.state === "merged" || updated.state === "failed") closeSoloBatchOf(ctx.store, now, updated.id);
      ctx.store.mergeQueue.setLock({ ...lock, heartbeat_at: now });
      return updated;
    }
    const classified = classifyQa(o.qa);
    if (o.merge_sha !== undefined) throw new QueueError("illegal_transition: merge queue: qa cannot be combined with merge_sha", "illegal_transition");
    const open = ctx.store.mergeQueue.open(o.pr);
    if (!open) throw new QueueError(`merge queue: no open entry for pr ${o.pr}`, "no_entry");
    const fields: { testedTree?: string; qaRunId?: string; state?: QueueState; reason?: string } = {};
    if (o.tested_tree !== undefined) fields.testedTree = o.tested_tree;
    if (o.qa_run_id !== undefined) fields.qaRunId = o.qa_run_id;
    if (o.state !== undefined) fields.state = o.state;
    if (o.reason !== undefined) fields.reason = o.reason;
    const batch = ctx.store.mergeQueue.batches.readOpen({ entry_id: open.id });
    if (batch && o.base_tree !== undefined && o.base_tree.trim() !== batch.base_tree) {
      throw new QueueError("merge queue: base_tree conflicts with the open batch", "illegal_transition");
    }
    const multiMemberBatch = batch && ctx.store.mergeQueue.batches.claimedMemberCount(batch.id) >= 2;
    if (multiMemberBatch) {
      const finalTree = batch.members.at(-1)?.expected_tree;
      if (batch.members.some(member => !member.expected_tree) || !batch.qa_run_id
        || o.qa_run_id !== batch.qa_run_id || !finalTree || o.tested_tree !== finalTree) {
        throw new QueueError("illegal_transition: merge queue: qa run or final expected tree does not match batch", "illegal_transition");
      }
    }
    const target = multiMemberBatch
      ? { batchId: batch.id, entryId: open.id }
      : o.base_tree === undefined ? { entry: open } : { entry: open, baseTree: o.base_tree };
    const result = recordQaVerdict(ctx.store, target, classified, now, fields);
    ctx.store.mergeQueue.setLock({ ...lock, heartbeat_at: now });
    return result.entry;
  }));
  const client = clientFor(ctx, entry.worktree, o.bin);
  const warnings = await mirror(client, entry.pr, entry.state);
  if (ctx.mux.notify && ["merged", "bounced", "failed"].includes(entry.state)) {
    const lock = ctx.store.mergeQueue.lock();
    if (lock?.pane_ref !== undefined) {
      const notice = entry.state === "merged"
        ? { title: `PR #${entry.pr} merged`, body: `${entry.branch} → main at ${entry.merge_sha}`, level: "info" as const }
        : entry.state === "bounced"
          ? { title: `PR #${entry.pr} bounced`, body: `${entry.reason}; fix, then merge_queue_enqueue again`, level: "warning" as const }
          : { title: `PR #${entry.pr} failed`, body: entry.reason!, level: "error" as const };
      try { await ctx.mux.notify(lock.pane_ref, notice); } catch { /* best effort */ }
    }
  }
  return { entry, warnings };
}

export async function queueWait(ctx: Ctx, o: { pr: number; for?: number }): Promise<
  { entry_id: number; pr: number; state: "merged"; merge_sha: string }
  | { entry_id: number; pr: number; state: "bounced"; reason: string; next_step: string; stacked_head?: StackedHead }
  | { entry_id: number; pr: number; state: "failed"; reason: string; stacked_head?: StackedHead }
  | { entry_id: number; pr: number; state: "dequeued" }
  | { entry_id: number; pr: number; state: "awaiting_human_merge"; next_step: string }
  | { entry_id: number; pr: number; pending: true; state: QueueState; position: number; batch_id: string; eta_s: number; batch_activity?: string; stacked_head?: StackedHead; driver?: { status: string; reason?: string; diagnostic?: string; next_step?: string; command?: string } }
  | { disabled: true; next_step: string }
> {
  const disabled = queueDisabledResult(ctx);
  if (disabled) return disabled;
  const selected = ctx.store.mergeQueue.latest(o.pr);
  if (!selected) throw new UsageError(`no merge queue entry for pr ${o.pr}`);
  const seconds = o.for === undefined || Number.isNaN(o.for) ? WAIT_DEFAULT_SEC : o.for;
  const duration = Math.max(0, Math.min(seconds, WAIT_MAX_SEC)) * 1000;
  const deadline = ctx.now() + duration;
  for (;;) {
    let driver: { status: string; reason?: string; diagnostic?: string; next_step?: string; command?: string } | undefined;
    let uncertain: { status: string; diagnostic: string; next_step?: string } | undefined;
    if (["queued", "integrating", "testing", "reviewing", "merging"].includes(ctx.store.mergeQueue.get(selected.id)?.state ?? "")) {
      const ensured = await ensureQueueDriver(ctx);
      if (ensured.status === "stalled") driver = { status: ensured.status, reason: ensured.reason, next_step: ensured.next_step };
      else if (ensured.status === "manual") driver = { status: ensured.status, command: ensured.command, ...("diagnostic" in ensured ? { diagnostic: ensured.diagnostic } : {}) };
      else if (ensured.status === "configuration_error") driver = { status: ensured.status, diagnostic: ensured.diagnostic };
      else if (ensured.status === "pending" && "diagnostic" in ensured && ensured.diagnostic) uncertain = { status: "pending", diagnostic: ensured.diagnostic };
      // A live driver with a stale heartbeat is busy (#395): keep waiting, never advise a resume.
      else if (ensured.status === "running" && ensured.diagnostic) uncertain = { status: "busy", diagnostic: ensured.diagnostic, next_step: BUSY_NEXT_STEP };
    }
    const entry = ctx.store.mergeQueue.get(selected.id)!;
    if (entry.state === "merged") return { entry_id: entry.id, pr: entry.pr, state: "merged", merge_sha: entry.merge_sha! };
    if (entry.state === "bounced") {
      const stacked = stackedHead(ctx.store, entry, false);
      return { entry_id: entry.id, pr: entry.pr, state: "bounced", reason: entry.reason!, next_step: "fix, then merge_queue_enqueue again",
        ...(stacked ? { stacked_head: stacked } : {}) };
    }
    if (entry.state === "failed") {
      const stacked = stackedHead(ctx.store, entry, false);
      return { entry_id: entry.id, pr: entry.pr, state: "failed", reason: entry.reason!, ...(stacked ? { stacked_head: stacked } : {}) };
    }
    if (entry.state === "dequeued") return { entry_id: entry.id, pr: entry.pr, state: "dequeued" };
    if (entry.state === "awaiting_human_merge") {
      const promoted = await promoteIfMerged(ctx, entry);
      if (promoted.state === "merged") return { entry_id: promoted.id, pr: promoted.pr, state: "merged", merge_sha: promoted.merge_sha! };
      return { entry_id: entry.id, pr: entry.pr, state: "awaiting_human_merge", next_step: AWAITING_HUMAN_MERGE_NEXT_STEP };
    }
    // A launch still being confirmed is transient, so keep waiting, but explain it if the deadline arrives first.
    if (driver || ctx.now() >= deadline) {
      const reported = driver ?? uncertain;
      const eta = readBatchEta(ctx).batchOf(entry);
      const stacked = stackedHead(ctx.store, entry, true);
      return { entry_id: entry.id, pr: entry.pr, pending: true, state: entry.state, position: position(ctx.store, entry.pr),
        ...batchDetails(ctx.store, entry).fields, batch_id: eta.batch_id, eta_s: eta.eta_s,
        ...(stacked ? { stacked_head: stacked } : {}), ...(reported ? { driver: reported } : {}) };
    }
    await sleep(100);
  }
}

/** `queue resume`/`merge_queue_resume` go through this wrapper instead of calling `ensureQueueDriver` directly, so a disabled queue refuses to resume. */
export async function queueResume(
  ctx: Ctx, options?: Parameters<typeof ensureQueueDriver>[2],
): Promise<Awaited<ReturnType<typeof ensureQueueDriver>> | { disabled: true; next_step: string }> {
  const disabled = queueDisabledResult(ctx);
  if (disabled) return disabled;
  return ensureQueueDriver(ctx, undefined, options);
}

export async function queueDriverConclude(
  ctx: Ctx, o: { driverId: string; generation: number; runId: string; stopAfterRun?: boolean },
): Promise<{ action: "continue" | "cleared" }> {
  return ctx.store.tx(() => {
    const lock = ctx.store.mergeQueue.lock();
    if (lock?.driver_id !== o.driverId || lock.generation !== o.generation || lock.run_id !== o.runId || lock.state !== "running") {
      throw new UsageError("stale_queue_run: queue driver no longer owns the lock");
    }
    resetActive(ctx.store, ctx.now());
    // An open batch with a non-terminal survivor still owns a live QA row. Conclude the generation
    // the same way as queued work; never fall through to legacy and strand that row.
    const liveBatch = hasLiveBisectSurvivor(ctx);
    const anyAwaiting = ctx.store.mergeQueue.list({}).some(entry => entry.state === "awaiting_human_merge");
    const queuedClaimable = !anyAwaiting && ctx.store.mergeQueue.list({}).some(entry => entry.state === "queued");
    if (liveBatch || (!o.stopAfterRun && queuedClaimable)) {
      continueGeneration(ctx, o.driverId, o.generation);
      return { action: "continue" };
    }
    ctx.store.mergeQueue.clearLock();
    ctx.store.mergeQueue.setLock({ state: "legacy", generation: lock.generation! + 1, heartbeat_at: ctx.now(),
      pane_ref: lock.pane_ref, driver_pid: lock.driver_pid, driver_start: lock.driver_start });
    return { action: "cleared" };
  });
}

export async function queueStop(ctx: Ctx, deps?: Pick<DriverDeps, "processAlive">, o?: { reason?: string }): Promise<{ outcome: "stopped" | "already_gone" | "unknown" }> {
  const lock = ctx.store.mergeQueue.lock();
  if (!lock || lock.state === "legacy") {
    // No driver to disarm, but an open batch can still be unmarked. Mark it aborted so a later
    // generation cannot reset its members. abortOpen only writes open, unmarked rows.
    ctx.store.tx(() => { ctx.store.mergeQueue.batches.abortOpen(ctx.now()); });
    return { outcome: "already_gone" };
  }

  let alive: boolean | "unknown" = "unknown";
  if (lock.driver_pid && lock.driver_start) {
    try { alive = await (deps?.processAlive ?? driverProcessAlive)(lock.driver_pid, lock.driver_start); }
    catch { /* the process identity could not be confirmed */ }
  }

  // Disarm the driver and mark every open batch aborted in one transaction: its next generation
  // must neither continue the bisect nor reset its members. The cursor and member states survive.
  ctx.store.tx(() => {
    ctx.store.mergeQueue.batches.abortOpen(ctx.now());
    ctx.store.mergeQueue.setLock({ state: "legacy", generation: (lock.generation ?? 0) + 1,
      heartbeat_at: ctx.now(), driver_pid: lock.driver_pid, driver_start: lock.driver_start,
      pane_ref: lock.pane_ref });
  });

  if (alive !== true) return { outcome: "unknown" };
  let settled = true;
  if (lock.run_id) {
    try { await stop(ctx, [lock.run_id], o?.reason); } catch { settled = false; }
  }
  if (lock.pane_ref !== undefined) {
    try { await ctx.mux.close(lock.pane_ref); } catch { settled = false; }
  }
  return { outcome: settled ? "stopped" : "unknown" };
}

import { UsageError, type Ctx } from "../dispatch/launch.ts";
import { WAIT_DEFAULT_SEC, WAIT_MAX_SEC } from "../dispatch/wait-bounds.ts";
import { stop } from "../dispatch/stop.ts";
import { prClient } from "../pr/github-pr.ts";
import { resolveRepo } from "../pr/repo.ts";
import { readPr, worktreeOf } from "../pr/state.ts";
import type { QueueEntry, QueueLock, QueueState } from "../store/store.ts";
import { classifyQa } from "./boundaries.ts";
import { mirror } from "./labels.ts";
import { claimNext, dequeueEntry, enqueueEntry, position, QueueError, resetActive, transition } from "./queue.ts";
import { driverProcessAlive, ensureQueueDriver, queueDriverHealth, type DriverDeps } from "./driver.ts";
import { recordQaVerdict } from "./verdict.ts";

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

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

function clientFor(ctx: Ctx, worktree: string, bin?: string) {
  return prClient({ repo: resolveRepo(ctx.cfg, worktree, ctx.env), env: ctx.env, bin });
}

export async function queueEnqueue(
  ctx: Ctx, o: { cwd: string; reportTo: string; bin?: string },
): Promise<{ entry: QueueEntry; entry_id: number; position: number; created: boolean; queue: Awaited<ReturnType<typeof ensureQueueDriver>>; notify?: string; warnings: string[]; status: string }> {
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

export async function queueStatus(ctx: Ctx, deps?: Partial<DriverDeps>): Promise<{ entries: QueueEntry[]; queue: QueueEntry[]; lock: QueueLock | null; driver: Awaited<ReturnType<typeof queueDriverHealth>> }> {
  const entries = ctx.store.mergeQueue.list({ all: true });
  const lock = ctx.store.mergeQueue.lock();
  return { entries, queue: entries, lock: lock ?? null, driver: await queueDriverHealth(ctx, deps) };
}

export async function queueDequeue(
  ctx: Ctx, o: { pr?: number; cwd: string; bin?: string },
): Promise<{ entry: QueueEntry; warnings: string[] }> {
  const worktree = worktreeOf(o.cwd, ctx.env);
  let pr = o.pr;
  if (pr === undefined) {
    const state = readPr(ctx.store, worktree);
    if (!state) throw new UsageError("no PR for this worktree; run pr_create first");
    pr = state.number;
  }
  const entry = withQueueErrors(() => dequeueEntry(ctx.store, ctx.now(), pr!));
  const client = clientFor(ctx, worktree, o.bin);
  const warnings = await mirror(client, entry.pr, entry.state);
  return { entry, warnings };
}

export async function queueNext(
  ctx: Ctx, o: { session: string; bin?: string },
): Promise<{ entry: QueueEntry | null; reconciled?: string[]; warnings: string[] }> {
  const entry = ctx.store.tx(() => {
    const lock = requireRun(ctx, o.session);
    const claimed = claimNext(ctx.store, ctx.now(), lock.run_allowlist ?? []);
    const empty = ctx.store.mergeQueue.list({}).every(e => e.state === "bounced");
    ctx.store.mergeQueue.setLock({ ...lock, heartbeat_at: ctx.now(),
      empty_seen_at: empty ? ctx.now() : undefined });
    return claimed;
  });
  const warnings = entry ? await mirror(clientFor(ctx, entry.worktree, o.bin), entry.pr, entry.state) : [];
  return { entry, warnings };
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
  | { entry_id: number; pr: number; state: "bounced"; reason: string; next_step: string }
  | { entry_id: number; pr: number; state: "failed"; reason: string }
  | { entry_id: number; pr: number; state: "dequeued" }
  | { entry_id: number; pr: number; pending: true; state: QueueState; position: number; driver?: { status: string; reason?: string; diagnostic?: string; next_step?: string; command?: string } }
> {
  const selected = ctx.store.mergeQueue.latest(o.pr);
  if (!selected) throw new UsageError(`no merge queue entry for pr ${o.pr}`);
  const seconds = o.for === undefined || Number.isNaN(o.for) ? WAIT_DEFAULT_SEC : o.for;
  const duration = Math.max(0, Math.min(seconds, WAIT_MAX_SEC)) * 1000;
  const deadline = ctx.now() + duration;
  for (;;) {
    let driver: { status: string; reason?: string; diagnostic?: string; next_step?: string; command?: string } | undefined;
    let uncertain: { status: string; diagnostic: string } | undefined;
    if (["queued", "integrating", "testing", "reviewing", "merging"].includes(ctx.store.mergeQueue.get(selected.id)?.state ?? "")) {
      const ensured = await ensureQueueDriver(ctx);
      if (ensured.status === "stalled") driver = { status: ensured.status, reason: ensured.reason, next_step: ensured.next_step };
      else if (ensured.status === "manual") driver = { status: ensured.status, command: ensured.command, ...("diagnostic" in ensured ? { diagnostic: ensured.diagnostic } : {}) };
      else if (ensured.status === "configuration_error") driver = { status: ensured.status, diagnostic: ensured.diagnostic };
      else if (ensured.status === "pending" && "diagnostic" in ensured && ensured.diagnostic) uncertain = { status: "pending", diagnostic: ensured.diagnostic };
      else if (ensured.status === "running" && ensured.diagnostic) driver = { status: "hung", diagnostic: ensured.diagnostic, next_step: "check the queue tab/log, then run merge_queue_resume (maestro queue resume)" };
    }
    const entry = ctx.store.mergeQueue.get(selected.id)!;
    if (entry.state === "merged") return { entry_id: entry.id, pr: entry.pr, state: "merged", merge_sha: entry.merge_sha! };
    if (entry.state === "bounced") return { entry_id: entry.id, pr: entry.pr, state: "bounced", reason: entry.reason!, next_step: "fix, then merge_queue_enqueue again" };
    if (entry.state === "failed") return { entry_id: entry.id, pr: entry.pr, state: "failed", reason: entry.reason! };
    if (entry.state === "dequeued") return { entry_id: entry.id, pr: entry.pr, state: "dequeued" };
    // A launch still being confirmed is transient, so keep waiting, but explain it if the deadline arrives first.
    if (driver || ctx.now() >= deadline) {
      const reported = driver ?? uncertain;
      return { entry_id: entry.id, pr: entry.pr, pending: true, state: entry.state, position: position(ctx.store, entry.pr), ...(reported ? { driver: reported } : {}) };
    }
    await sleep(100);
  }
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
    if (!o.stopAfterRun && ctx.store.mergeQueue.list({}).some(entry => entry.state === "queued")) {
      ctx.store.mergeQueue.setLock({ ...lock, generation: lock.generation! + 1, run_id: undefined,
        run_allowlist: undefined, heartbeat_at: ctx.now(), empty_seen_at: undefined });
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
  if (!lock || lock.state === "legacy") return { outcome: "already_gone" };

  let alive: boolean | "unknown" = "unknown";
  if (lock.driver_pid && lock.driver_start) {
    try { alive = await (deps?.processAlive ?? driverProcessAlive)(lock.driver_pid, lock.driver_start); }
    catch { /* the process identity could not be confirmed */ }
  }

  // Disarm the driver before waiting for its run to stop; its next generation must not continue.
  ctx.store.mergeQueue.setLock({ state: "legacy", generation: (lock.generation ?? 0) + 1,
    heartbeat_at: ctx.now(), driver_pid: lock.driver_pid, driver_start: lock.driver_start,
    pane_ref: lock.pane_ref });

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

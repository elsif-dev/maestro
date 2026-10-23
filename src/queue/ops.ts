import { UsageError, type Ctx } from "../dispatch/launch.ts";
import { WAIT_DEFAULT_SEC, WAIT_MAX_SEC } from "../dispatch/wait-bounds.ts";
import { prClient } from "../pr/github-pr.ts";
import { resolveRepo } from "../pr/repo.ts";
import { readPr, worktreeOf } from "../pr/state.ts";
import type { QueueEntry, QueueLock, QueueState } from "../store/store.ts";
import { mirror } from "./labels.ts";
import { claimNext, dequeueEntry, enqueueEntry, position, QueueError, resetActive, transition } from "./queue.ts";
import { ensureQueueSession } from "./session.ts";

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
): Promise<{ entry: QueueEntry; position: number; created: boolean; queue: Awaited<ReturnType<typeof ensureQueueSession>>; notify?: string; warnings: string[] }> {
  validateReportTo(o.reportTo);
  const worktree = worktreeOf(o.cwd, ctx.env);
  const state = readPr(ctx.store, worktree);
  if (!state) throw new UsageError("no PR for this worktree; run pr_create first");
  const { entry, created, position } = withQueueErrors(() => enqueueEntry(ctx.store, ctx.now(), {
    pr: state.number, branch: state.branch, worktree, report_to: o.reportTo,
  }));
  const client = clientFor(ctx, worktree, o.bin);
  const warnings = await mirror(client, entry.pr, entry.state);
  const queue = await ensureQueueSession(ctx);
  const notify = queue.status === "running" ? queue.session : undefined;
  return { entry, position, created, queue, ...(notify !== undefined ? { notify } : {}), warnings };
}

export function queueStatus(ctx: Ctx): { entries: QueueEntry[]; lock: QueueLock | null } {
  return { entries: ctx.store.mergeQueue.list({}), lock: ctx.store.mergeQueue.lock() ?? null };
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
  ctx: Ctx, o: { pr: number; state: QueueState; tested_tree?: string; reason?: string; merge_sha?: string; session?: string; bin?: string },
): Promise<{ entry: QueueEntry; warnings: string[] }> {
  const entry = withQueueErrors(() => ctx.store.tx(() => {
    const lock = requireRun(ctx, o.session);
    const updated = transition(ctx.store, ctx.now(), o.pr, o.state, { tested_tree: o.tested_tree, reason: o.reason, merge_sha: o.merge_sha });
    ctx.store.mergeQueue.setLock({ ...lock, heartbeat_at: ctx.now() });
    return updated;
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
  | { entry_id: number; pr: number; pending: true; state: QueueState; position: number }
> {
  const selected = ctx.store.mergeQueue.latest(o.pr);
  if (!selected) throw new UsageError(`no merge queue entry for pr ${o.pr}`);
  const seconds = o.for === undefined || Number.isNaN(o.for) ? WAIT_DEFAULT_SEC : o.for;
  const duration = Math.max(0, Math.min(seconds, WAIT_MAX_SEC)) * 1000;
  const deadline = ctx.now() + duration;
  for (;;) {
    const entry = ctx.store.mergeQueue.get(selected.id)!;
    if (entry.state === "merged") return { entry_id: entry.id, pr: entry.pr, state: "merged", merge_sha: entry.merge_sha! };
    if (entry.state === "bounced") return { entry_id: entry.id, pr: entry.pr, state: "bounced", reason: entry.reason!, next_step: "fix, then merge_queue_enqueue again" };
    if (entry.state === "failed") return { entry_id: entry.id, pr: entry.pr, state: "failed", reason: entry.reason! };
    if (entry.state === "dequeued") return { entry_id: entry.id, pr: entry.pr, state: "dequeued" };
    if (ctx.now() >= deadline) return { entry_id: entry.id, pr: entry.pr, pending: true, state: entry.state, position: position(ctx.store, entry.pr) };
    await sleep(100);
  }
}

export async function queueDriverConclude(
  ctx: Ctx, o: { driverId: string; generation: number; runId: string },
): Promise<{ action: "continue" | "cleared" }> {
  return ctx.store.tx(() => {
    const lock = ctx.store.mergeQueue.lock();
    if (lock?.driver_id !== o.driverId || lock.generation !== o.generation || lock.run_id !== o.runId || lock.state !== "running") {
      throw new UsageError("stale_queue_run: queue driver no longer owns the lock");
    }
    resetActive(ctx.store, ctx.now());
    if (ctx.store.mergeQueue.list({}).some(entry => entry.state === "queued")) {
      ctx.store.mergeQueue.setLock({ ...lock, heartbeat_at: ctx.now(), empty_seen_at: undefined });
      return { action: "continue" };
    }
    ctx.store.mergeQueue.clearLock();
    return { action: "cleared" };
  });
}

import { UsageError, type Ctx } from "../dispatch/launch.ts";
import { prClient } from "../pr/github-pr.ts";
import { resolveRepo } from "../pr/repo.ts";
import { readPr, worktreeOf } from "../pr/state.ts";
import type { QueueEntry, QueueLock, QueueState } from "../store/store.ts";
import { mirror, reconcile } from "./labels.ts";
import { claimNext, dequeueEntry, enqueueEntry, QueueError, resetActive, transition } from "./queue.ts";
import { ensureQueueSession, heartbeat } from "./session.ts";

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
  const lock = ctx.store.mergeQueue.lock();
  const isNewSession = lock?.session === undefined || lock.session !== o.session;
  heartbeat(ctx, o.session);
  const warnings: string[] = [];
  let reconciled: string[] | undefined;
  if (isNewSession) {
    try { resetActive(ctx.store, ctx.now()); }
    catch (e) {
      if (!(e instanceof QueueError)) throw e;
      warnings.push(`reset: ${e.message}`);
    }
    try {
      const client = clientFor(ctx, ctx.cfg.mainCheckout, o.bin);
      const labelled = await client.labelledPrs();
      reconciled = await reconcile(client, ctx.store.mergeQueue.list({}), labelled);
      warnings.push(...reconciled);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      warnings.push(`reconcile: ${message.split(/\r?\n/, 1)[0]}`);
    }
  }
  const entry = claimNext(ctx.store, ctx.now());
  if (entry) {
    const client = clientFor(ctx, entry.worktree, o.bin);
    warnings.push(...await mirror(client, entry.pr, entry.state));
  }
  return { entry, ...(reconciled !== undefined ? { reconciled } : {}), warnings };
}

export async function queueUpdate(
  ctx: Ctx, o: { pr: number; state: QueueState; tested_tree?: string; reason?: string; session?: string; bin?: string },
): Promise<{ entry: QueueEntry; warnings: string[] }> {
  heartbeat(ctx, o.session);
  const entry = withQueueErrors(() => transition(ctx.store, ctx.now(), o.pr, o.state, { tested_tree: o.tested_tree, reason: o.reason }));
  const client = clientFor(ctx, entry.worktree, o.bin);
  const warnings = await mirror(client, entry.pr, entry.state);
  return { entry, warnings };
}

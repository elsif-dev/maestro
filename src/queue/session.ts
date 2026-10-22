import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Ctx } from "../dispatch/launch.ts";
import { runsDir } from "../dispatch/launch.ts";
import { shQuote } from "../mux/herdr.ts";
import { MuxUnavailable } from "../mux/mux.ts";
import type { QueueLock } from "../store/store.ts";
import { resetActive } from "./queue.ts";

/** How long a lock's heartbeat is trusted when the mux cannot answer `alive`. */
export const STALE_MS = 15 * 60_000;

const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** The merge-queue session prompt, read fresh so edits to the file need no rebuild. */
export function queuePrompt(): string {
  return readFileSync(join(PACKAGE_ROOT, "agents", "merge-queue.md"), "utf8");
}

async function aliveFor(ctx: Ctx, lock: QueueLock | undefined): Promise<boolean> {
  if (lock === undefined) return false;
  if (lock.workspace !== undefined) {
    let ref: unknown;
    try { ref = JSON.parse(lock.workspace); } catch { return false; }
    if (!isQueuePane(ref)) return false;
    try {
      return await ctx.mux.alive(ref);
    } catch (e) {
      if (!(e instanceof MuxUnavailable)) throw e;
    }
  } else if (lock.session === undefined) {
    // No workspace and no session: nobody has claimed this lock yet (a manual
    // fallback that was never run, or started). Its heartbeat proves only that
    // we ourselves claimed it, not that a session exists, so it is not alive.
    return false;
  }
  return ctx.now() - lock.heartbeat_at < STALE_MS;
}

function isQueuePane(ref: unknown): boolean {
  if (typeof ref !== "object" || ref === null) return false;
  const value = ref as Record<string, unknown>;
  return typeof value.workspace === "string" && ["tab", "pane", "terminal"].every(key => typeof value[key] === "string" && value[key] !== "");
}

function locksEqual(a: QueueLock | undefined, b: QueueLock | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.session === b.session && a.workspace === b.workspace && a.heartbeat_at === b.heartbeat_at;
}

/** Whether the locked queue session is still running. */
export async function queueAlive(ctx: Ctx): Promise<boolean> {
  return aliveFor(ctx, ctx.store.mergeQueue.lock());
}

/** Updates the lock's heartbeat, and its session name when given. */
export function heartbeat(ctx: Ctx, session?: string): void {
  const lock = ctx.store.mergeQueue.lock();
  ctx.store.mergeQueue.setLock({
    session: session ?? lock?.session,
    workspace: lock?.workspace,
    heartbeat_at: ctx.now(),
  });
}

function manualCommand(ctx: Ctx): string {
  const dir = runsDir(ctx.cfg);
  mkdirSync(dir, { recursive: true });
  const promptFile = join(dir, "merge-queue.prompt.md");
  writeFileSync(promptFile, queuePrompt(), { mode: 0o600 });
  return `cd ${shQuote(ctx.cfg.mainCheckout)} && claude "$(cat ${shQuote(promptFile)})"`;
}

/**
 * Starts the singleton merge-queue session when it is not already running,
 * claiming the lock inside one transaction first so concurrent callers start
 * at most one session.
 */
export async function ensureQueueSession(
  ctx: Ctx,
): Promise<{ status: "running"; session?: string } | { status: "started" } | { status: "manual"; command: string }> {
  const prior = ctx.store.mergeQueue.lock();
  if (await aliveFor(ctx, prior)) return { status: "running", session: prior?.session };
  const now = ctx.now();
  const claimedAt = ctx.store.tx(() => {
    const current = ctx.store.mergeQueue.lock();
    if (!locksEqual(current, prior)) return undefined;
    // A claim must always change the lock, even when `now` repeats the same
    // millisecond as the last write, or an identical-valued claim is
    // indistinguishable from no claim at all to the next caller's recheck.
    const heartbeat_at = Math.max(now, (current?.heartbeat_at ?? -1) + 1);
    ctx.store.mergeQueue.setLock({ heartbeat_at });
    return heartbeat_at;
  });
  if (claimedAt === undefined) {
    const lock = ctx.store.mergeQueue.lock();
    return { status: "running", session: lock?.session };
  }
  if (ctx.mux.findController) {
    try {
      const pane = await ctx.mux.findController({ cwd: ctx.cfg.mainCheckout, label: "merge-queue" });
      if (isQueuePane(pane)) {
        ctx.store.mergeQueue.setLock({ heartbeat_at: claimedAt, workspace: JSON.stringify(pane) });
        return { status: "running" };
      }
    } catch (error) {
      if (!(error instanceof MuxUnavailable)) throw error;
    }
  }
  resetActive(ctx.store, now);
  if (!ctx.mux.openWorkspace || !ctx.mux.startController) {
    return { status: "manual", command: manualCommand(ctx) };
  }
  let ref: unknown;
  try {
    ref = await ctx.mux.openWorkspace({ cwd: ctx.cfg.mainCheckout, label: "merge-queue" });
    const pane = await ctx.mux.startController(ref, { cwd: ctx.cfg.mainCheckout, argv: ["claude", queuePrompt()], env: {}, label: "merge-queue" });
    if (!isQueuePane(pane)) throw new Error("controller did not return a pane ref");
    ctx.store.mergeQueue.setLock({ heartbeat_at: claimedAt, workspace: JSON.stringify(pane) });
    return { status: "started" };
  } catch {
    if (typeof ref === "object" && ref !== null && (ref as { created?: unknown }).created === true) {
      try { await ctx.mux.closeWorktree?.(ref); } catch { /* best effort */ }
    }
    return { status: "manual", command: manualCommand(ctx) };
  }
}

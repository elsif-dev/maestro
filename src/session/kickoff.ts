import type { SessionDeps } from "./deps.ts";
import type { Ctx } from "../dispatch/launch.ts";
import { listWorktrees } from "./enumerate.ts";
import { promoteIfMerged, queueDisabledResult } from "../queue/ops.ts";

const LEASE_MS = 120_000;
const WORK_BUDGET_MS = 90_000;

type KickoffCursor = { sessionId: number; index: number };
type Reopened = { branch: string; prompt: string };
type Skipped = { branch: string; reason: string };

function decodeCursor(value: string): KickoffCursor {
  const parsed = JSON.parse(value) as Partial<KickoffCursor>;
  if (!Number.isSafeInteger(parsed.sessionId) || !Number.isSafeInteger(parsed.index) || parsed.index! < 0) {
    throw new Error("invalid kickoff cursor");
  }
  return parsed as KickoffCursor;
}

export async function kickoff(
  deps: SessionDeps, ctx: Ctx, o?: { cursor?: string },
): Promise<{ busy: true } | { done: boolean; next?: string; reopened: Reopened[]; skipped: Skipped[]; sessionId?: number;
  driver?: { state: "disabled"; next_step: string } }> {
  const owner = `kickoff:${deps.clock.now()}:${Math.random()}`;
  const acquired = ctx.store.sessionLock.acquire(owner, deps.clock.now(), LEASE_MS);
  if (!acquired) return { busy: true };

  try {
    const cursor = o?.cursor ? decodeCursor(o.cursor) : undefined;
    const sessionId = cursor?.sessionId ?? ctx.store.session.start({
      mainSha: deps.git(ctx.cfg.mainCheckout, ctx.env, "rev-parse", "HEAD"),
      startedAt: deps.clock.now(),
    });
    const worktrees = await listWorktrees(deps, ctx.cfg, ctx.env, ctx.store);
    const reopened: Reopened[] = [];
    const skipped: Skipped[] = [];
    const startedAt = deps.clock.now();
    let index = cursor?.index ?? 0;

    for (; index < worktrees.length; index++) {
      if (deps.clock.now() - startedAt >= WORK_BUDGET_MS) {
        return { done: false, next: JSON.stringify({ sessionId, index }), reopened, skipped, sessionId };
      }
      const worktree = worktrees[index]!;
      if (!worktree.eligible || worktree.status !== "absent") {
        skipped.push({ branch: worktree.branch, reason: !worktree.eligible ? worktree.reason ?? "ineligible" : worktree.status });
        continue;
      }
      const prompt = `Pick up where you left off on branch ${worktree.branch}${worktree.issue ? ` (issue ${worktree.issue})` : ""}.`;
      await deps.startWork(ctx, { branch: worktree.branch, reopen: true, prompt });
      reopened.push({ branch: worktree.branch, prompt });
    }

    const disabled = queueDisabledResult(ctx);
    if (disabled) return { done: true, reopened, skipped, sessionId, driver: { state: "disabled", next_step: disabled.next_step } };

    const queue = await deps.queueDriver.status();
    // A wrap-up stop leaves in-flight entries (testing, reviewing, ...) as well as queued ones.
    const live = ["queued", "integrating", "testing", "reviewing", "merging"];
    if (queue.entries.some(entry => live.includes(entry.state))) await deps.queueDriver.resume();
    for (const entry of queue.entries) {
      if (entry.state === "awaiting_human_merge") await promoteIfMerged(ctx, entry);
    }
    return { done: true, reopened, skipped, sessionId };
  } finally {
    ctx.store.sessionLock.release(owner);
  }
}

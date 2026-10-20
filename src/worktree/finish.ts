import { resolveMux, type Ctx } from "../dispatch/launch.ts";
import type { Report } from "../dispatch/report.ts";
import { reportWorktree, type WorktreeFinish, type WorktreeState } from "./state.ts";
import { commitAll, commitMessage, removeWorktree } from "./worktree.ts";

/** A claim older than this counts as unclaimed: its finisher crashed. */
const STALE_MS = 10 * 60_000;

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const firstLine = (e: unknown): string => message(e).split("\n")[0]!.trim();

/** True while a finisher holds a fresh claim on a worktree that has no `finished` yet. */
export function finishing(w: WorktreeState | undefined, now: number): boolean {
  return w !== undefined && w.finished === undefined && w.finishing_at !== undefined && now - w.finishing_at < STALE_MS;
}

/** Idempotent; never throws. Updates run.worktree.finished and the stored report's worktree. */
export async function finishWorktree(ctx: Ctx, runId: string): Promise<void> {
  try {
    await finish(ctx, runId);
  } catch (e) {
    process.stderr.write(`maestro: could not finish the worktree of ${runId}: ${firstLine(e)}\n`);
  }
}

async function finish(ctx: Ctx, runId: string): Promise<void> {
  const { store, cfg, env } = ctx;
  const run = store.getRun(runId);
  const cur = run?.worktree;
  if (!run || !cur || cur.finished !== undefined) return;
  if (finishing(cur, ctx.now())) return;
  const claimed: WorktreeState = { ...cur, finishing_at: ctx.now() };
  if (!store.casRun(runId, { worktree: cur }, { worktree: claimed })) return;

  let commit: string | null = null;
  let finished: WorktreeFinish;
  try {
    commit = commitAll(cur, commitMessage(run.role, run.id, run.label), env);
    if (cur.ref != null) {
      try {
        await resolveMux(ctx, cur.mux).closeWorktree?.(cur.ref);
      } catch (e) {
        process.stderr.write(`maestro: could not close the workspace of ${runId}: ${firstLine(e)}\n`);
      }
    }
    removeWorktree(cfg.mainCheckout, cur, env);
    finished = { commit, removed: true };
  } catch (e) {
    // Later steps are skipped, so nothing is removed while uncommitted work is in it.
    finished = { commit, removed: false, kept_reason: firstLine(e) };
  }

  const next: WorktreeState = { ...claimed, finished };
  store.tx(() => {
    const report = store.getRun(runId)?.report as Report | undefined;
    store.casRun(runId, { worktree: claimed }, {
      worktree: next,
      ...(report === undefined ? {} : { report: { ...report, worktree: reportWorktree(next) } }),
    });
  });
}

/** Finishes every concluded run whose worktree has no `finished`. */
export async function sweepWorktrees(ctx: Ctx): Promise<void> {
  for (const run of ctx.store.listRuns({})) {
    if (run.concluded_at !== undefined && run.worktree !== undefined && run.worktree.finished === undefined) {
      await finishWorktree(ctx, run.id);
    }
  }
}

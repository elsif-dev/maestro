import { MERGE_QUEUE_LEASE_PRIORITY, QUEUE_CHILD_TAG } from "../dispatch/launch.ts";
import { resolveToken, type TokenStore } from "../inbox/tokens.ts";
import type { Run } from "../store/store.ts";

export type LeasePriority = 0 | 1;

/**
 * F4 lease priority from the trusted run record (#235): a merge-queue child (its `queue_child_of` tag is
 * set only by the queue's own dispatch; a caller's tag of that name is dropped at launch) or a run stored
 * with `lease_priority` 1 gets priority 1. Every other run, and no run, is routine.
 */
export function runLeasePriority(run: Pick<Run, "lease_priority" | "tags"> | undefined): LeasePriority {
  if (!run) return 0;
  return run.lease_priority === MERGE_QUEUE_LEASE_PRIORITY || run.tags?.[QUEUE_CHILD_TAG] !== undefined ? 1 : 0;
}

/**
 * `maestro lease exec` learns its run from `MAESTRO_RUN_ID`, which any caller can set. Elevate only when the
 * run's secret token resolves to that same run, so a spoofed run id stays routine.
 */
export function execLeasePriority(store: TokenStore, token: string | undefined, run: Run | undefined): LeasePriority {
  if (!run || token === undefined) return 0;
  try { if (resolveToken(store, token).runId !== run.id) return 0; } catch { return 0; }
  return runLeasePriority(run);
}

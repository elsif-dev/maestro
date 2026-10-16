import { stopAttempt } from "../runner/procs.ts";
import type { Ctx } from "./launch.ts";

/** The stop reason stored for a user stop; never equal to an internal reason. */
export const userStopReason = (reason?: string): string => (reason ? `stop: ${reason}` : "stop");

/**
 * Stops each run's live attempt. `unknown` lists ids with no run;
 * `already_ended` those that had already ended, so there was nothing to stop.
 */
export async function stop(ctx: Ctx, ids: string[], reason?: string): Promise<{ stopped: string[]; unknown: string[]; already_ended: string[] }> {
  const { store } = ctx;
  const stopped: string[] = [];
  const unknown: string[] = [];
  const already_ended: string[] = [];
  const pending: Promise<void>[] = [];
  for (const id of ids) {
    const run = store.getRun(id);
    if (!run) {
      unknown.push(id);
      continue;
    }
    const a = store.attempts(id).at(-1);
    if (run.concluded_at !== undefined || !a || a.exit_code !== undefined) {
      already_ended.push(id);
      continue;
    }
    stopped.push(id);
    pending.push(stopAttempt(store, id, a.n, userStopReason(reason), ctx.now));
  }
  await Promise.all(pending);
  return { stopped, unknown, already_ended };
}

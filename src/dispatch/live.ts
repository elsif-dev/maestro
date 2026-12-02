import type { Attempt, Run, RunStatus, Store } from "../store/store.ts";
import { NEVER_STARTED } from "./report.ts";

/**
 * Run statuses under which a launched worker may be calling back. Launch records a run as `pending`
 * and only the controller's `wait` flips it to `running`, so a worker that calls before that first
 * `wait` is still `pending` (#330). `waiting_lease` has not launched its worker yet.
 */
export function workerRunLive(status: RunStatus): boolean {
  return status === "pending" || status === "running" || status === "input_required";
}

/** True when `attempt` is `run`'s launched, unfinished worker with a recorded process identity. */
export function liveWorkerAttempt(run: Run | undefined, attempt: Attempt | undefined): attempt is Attempt & { pid: number; pid_start: number } {
  return run !== undefined && workerRunLive(run.status) && attempt !== undefined && attempt.exit_code === undefined &&
    attempt.pid !== undefined && attempt.pid_start !== undefined;
}

/**
 * True while run `id` has not concluded and its last attempt has not ended. A row can read
 * `running` with no conclusion after its waiter died (a host restart), though its worker exited
 * long ago: `status` reports the attempt's outcome, and so must every check that waits on it (#408).
 */
export function runInFlight(store: Pick<Store, "getRun" | "attempts">, id: string | null | undefined): boolean {
  const run = id ? store.getRun(id) : undefined;
  if (!run || run.concluded_at !== undefined) return false;
  const last = store.attempts(run.id).at(-1);
  return !last || (last.exit_code === undefined && last.stop_reason !== NEVER_STARTED);
}

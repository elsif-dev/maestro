import type { Attempt, Run, RunStatus } from "../store/store.ts";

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

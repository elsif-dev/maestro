import assert from "node:assert/strict";
import { test } from "node:test";
import { liveWorkerAttempt, runInFlight, workerRunLive } from "../../src/dispatch/live.ts";
import type { Attempt, Run, RunStatus } from "../../src/store/store.ts";

const run = (status: RunStatus) => ({ id: "r", status }) as Run;
const attempt = (o: Partial<Attempt> = {}) => ({ run_id: "r", n: 1, pid: 7, pid_start: 70, ...o }) as Attempt;

test("#330 a launched worker counts as live before the controller's first wait flips pending to running", () => {
  for (const status of ["pending", "running", "input_required"] as const) {
    assert.equal(workerRunLive(status), true, status);
    assert.equal(liveWorkerAttempt(run(status), attempt()), true, status);
  }
});

test("#330 host lease waits, concluded runs and unfinished identities are not live workers", () => {
  for (const status of ["waiting_lease", "done", "error", "stopped", "timeout", "never_started"] as const) {
    assert.equal(workerRunLive(status), false, status);
    assert.equal(liveWorkerAttempt(run(status), attempt()), false, status);
  }
  assert.equal(liveWorkerAttempt(undefined, attempt()), false);
  assert.equal(liveWorkerAttempt(run("pending"), undefined), false);
  assert.equal(liveWorkerAttempt(run("pending"), attempt({ exit_code: 0 })), false);
  assert.equal(liveWorkerAttempt(run("pending"), attempt({ pid: undefined })), false);
  assert.equal(liveWorkerAttempt(run("pending"), attempt({ pid_start: undefined })), false);
});

test("#408 a run whose last attempt ended is not in flight, even while its row still reads running", () => {
  const store = (r: Partial<Run> | undefined, attempts: Partial<Attempt>[]) => ({
    getRun: () => (r ? ({ id: "r", status: "running", ...r }) as Run : undefined),
    attempts: () => attempts.map(a => attempt(a)),
  });
  assert.equal(runInFlight(store({}, [{}]), "r"), true);
  assert.equal(runInFlight(store({ status: "waiting_lease" }, [{ pid: undefined }]), "r"), true, "a queued run has not ended");
  assert.equal(runInFlight(store({}, []), "r"), true, "a run with no attempt yet is still launching");
  assert.equal(runInFlight(store({}, [{ exit_code: 0 }]), "r"), false, "ended attempt, unconcluded row");
  assert.equal(runInFlight(store({}, [{ exit_code: 1 }, { exit_code: 143 }]), "r"), false);
  assert.equal(runInFlight(store({}, [{ exit_code: 1 }, {}]), "r"), true, "only the last attempt counts");
  assert.equal(runInFlight(store({}, [{ stop_reason: "never started" }]), "r"), false);
  assert.equal(runInFlight(store({ concluded_at: 1 }, [{}]), "r"), false);
  assert.equal(runInFlight(store(undefined, []), "r"), false);
  assert.equal(runInFlight(store({}, [{}]), undefined), false);
});

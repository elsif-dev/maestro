import assert from "node:assert/strict";
import { test } from "node:test";
import { liveWorkerAttempt, workerRunLive } from "../../src/dispatch/live.ts";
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

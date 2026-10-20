import assert from "node:assert/strict";
import test from "node:test";
import { fromCheckRun, fromStatus, judge, latest, withRerunWindow } from "../../src/pr/checks.ts";

test("fromCheckRun buckets conclusions", () => {
  for (const conclusion of ["success", "neutral", "skipped"]) {
    assert.equal(fromCheckRun({ name: "ci", status: "completed", conclusion, details_url: null, html_url: "url" }).state, "pass");
  }
  for (const conclusion of ["failure", "timed_out", "cancelled", "action_required", "startup_failure"]) {
    assert.equal(fromCheckRun({ name: "ci", status: "completed", conclusion, details_url: null, html_url: "url" }).state, "fail");
  }
  assert.equal(fromCheckRun({ name: "ci", status: "in_progress", conclusion: null, details_url: null, html_url: "url" }).state, "pending");
});

test("fromCheckRun parses actions ids", () => {
  const check = fromCheckRun({ name: "ci", status: "completed", conclusion: "success", details_url: "https://github.com/o/r/actions/runs/456/job/789", html_url: "url" });
  assert.equal(check.workflow_run, 456);
  assert.equal(check.job_id, 789);
  const other = fromCheckRun({ name: "ci", status: "completed", conclusion: "success", details_url: "https://example.com", html_url: "url" });
  assert.equal(other.workflow_run, undefined);
  assert.equal(other.job_id, undefined);
});

test("fromStatus buckets states", () => {
  assert.equal(fromStatus({ context: "ci", state: "success", target_url: null }).state, "pass");
  assert.equal(fromStatus({ context: "ci", state: "error", target_url: null }).state, "fail");
  assert.equal(fromStatus({ context: "ci", state: "failure", target_url: null }).state, "fail");
  assert.equal(fromStatus({ context: "ci", state: "pending", target_url: null }).state, "pending");
});

test("latest run per name wins", () => {
  const older = { name: "test", state: "fail", conclusion: "failure", url: "old", started_at: "2026-01-01" } as const;
  const newer = { name: "test", state: "pass", conclusion: "success", url: "new", started_at: "2026-01-02" } as const;
  assert.deepEqual(latest([older, newer]), [newer]);
});

test("latest treats a missing started_at as the newest, a queued rerun", () => {
  const old = { name: "test", state: "fail", conclusion: "failure", url: "old", started_at: "2026-01-01" } as const;
  const queued = { name: "test", state: "pending", conclusion: "", url: "new" } as const;
  assert.deepEqual(latest([old, queued]), [queued]);
  assert.deepEqual(latest([queued, old]), [queued]);
});

test("withRerunWindow downgrades a stale failed check to pending", () => {
  const checks = [{ name: "build", state: "fail", conclusion: "failure", url: "u", started_at: "2026-01-01T00:00:00Z" }] as const;
  const downgraded = withRerunWindow([...checks], { build: Date.parse("2026-01-01T00:05:00Z") });
  assert.equal(downgraded[0]?.state, "pending");
  const stillFailed = withRerunWindow([...checks], { build: Date.parse("2025-12-31T00:00:00Z") });
  assert.equal(stillFailed[0]?.state, "fail");
  assert.deepEqual(withRerunWindow([...checks], undefined), checks);
});

test("judge fails early", () => {
  assert.equal(judge([
    { name: "bad", state: "fail", conclusion: "failure", url: "" },
    { name: "waiting", state: "pending", conclusion: "", url: "" },
  ], { elapsedMs: 0, appearMs: 100 }), "red");
});

test("judge green needs at least one check", () => {
  assert.equal(judge([], { elapsedMs: 99, appearMs: 100 }), "pending");
  assert.equal(judge([], { elapsedMs: 100, appearMs: 100 }), "no_checks");
  assert.equal(judge([{ name: "ok", state: "pass", conclusion: "success", url: "" }], { elapsedMs: 0, appearMs: 100 }), "green");
});

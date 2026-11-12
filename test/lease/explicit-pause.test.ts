import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { fakeClock, makeProject } from "../helpers/project.ts";

test("F7 S2 overlapping explicit rows account their union once across stale snapshots", async () => {
  const pause = await import("../../src/lease/pause.ts");
  const clock = fakeClock(1_800_000_000_000);
  const p = makeProject();
  const id = "f7-s2-pause";
  const now = clock.now();
  const brief_path = join(p.runsDir, `${id}.brief.md`);
  p.store.insertRun({ id, role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path,
    checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: now + 60_000, created_at: now - 5_000, status: "running",
    lease_wait_ms: 0, lease_wait_started_at: null, lease_pause_attempt_n: null, lease_pause_accounted_until: null } as never);
  p.store.insertAttempt({ run_id: id, n: 1, tier: "free-cloud", runtime: "opencode", model: "m", argv: [], env: {},
    mux: "none", launched_at: now - 4_000, log_path: join(p.runsDir, `${id}.1.jsonl`) });
  const summary = { holders: [], queue: [
    { run_id: id, attempt_n: 1, checkout: p.root, commands: [], width: 1, rss_bytes: 0, state: "queued" as const,
      priority: 10, kind: "explicit", enqueued_at: now - 500, granted_at: null, holder_pid: 10, position: 1 },
    { run_id: id, attempt_n: 1, checkout: p.root, commands: [], width: 1, rss_bytes: 0, state: "queued" as const,
      priority: 5, kind: "explicit", enqueued_at: now - 1_000, granted_at: null, holder_pid: 11, position: 2 },
  ] };
  const view = pause.explicitPauseView(summary, id, 1);
  assert.equal(view.head?.position, 1, "the position comes from the F4 ordered head");
  assert.equal(view.earliestEnqueuedAt, now - 1_000, "elapsed time uses the earliest matching enqueue");
  pause.accountExplicitPause(p.store, id, 1, view, now);
  clock.advance(500);
  const casRun = p.store.casRun.bind(p.store);
  let loseOnce = true;
  p.store.casRun = ((runId: string, where: object, set: object) => {
    if (loseOnce) { loseOnce = false; return false; }
    return casRun(runId, where as never, set as never);
  }) as typeof p.store.casRun;
  pause.accountExplicitPause(p.store, id, 1, view, clock.now());
  assert.equal(p.store.getRun(id)?.lease_wait_ms, 1_500, "wait and runner accounts add the union only once");
  pause.accountExplicitPause(p.store, id, 1, { rows: [] }, clock.now() + 500);
  const afterClose = p.store.getRun(id)?.lease_wait_ms;
  pause.accountExplicitPause(p.store, id, 1, view, clock.now() + 1_000);
  assert.equal(p.store.getRun(id)?.lease_wait_ms, afterClose! + 500,
    "a stale non-empty snapshot contributes only time after the committed high-water mark");
  p.store.close();
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { dispatch } from "../../src/dispatch/launch.ts";
import { resume } from "../../src/dispatch/resume.ts";
import { askQuestion, InboxError } from "../../src/inbox/inbox.ts";
import { bootId, procStart } from "../../src/runner/procs.ts";
import { fakeClock, makeProject } from "../helpers/project.ts";

const runIdOf = (value: unknown): string => (value as { run_id: string }).run_id;
const boot = () => "test-boot-id";
const mounts = () => "rootfs / ext4 rw 0 0\n/dev/sda1 /tmp ext4 rw 0 0\n";

function leaseDeps(env: Record<string, string>, now: () => number, extra: Record<string, unknown> = {}) {
  return {
    env, homedir: () => env.HOME!, now, procStart, bootId: () => bootId() ?? boot(), readMounts: mounts,
    fits: (live: { width: number }[], request: { width: number }, cap: number | undefined) =>
      cap === undefined || live.reduce((sum, row) => sum + row.width, 0) + request.width <= cap,
    ...extra,
  };
}

test("F1 S6 admission before host and queued run remains unlaunched", async () => {
  const { leaseDbPath } = await import("../../src/config/home.ts");
  const { openLease, readPrefixRow } = await import("../../src/lease/db.ts");
  const { stop } = await import("../../src/dispatch/stop.ts");
  const p = makeProject();
  const clock = fakeClock();
  const ctx = p.ctx({ now: clock.now });
  ctx.env.MAESTRO_LEASE_CAPACITY = "1";
  Object.assign(ctx.cfg, { leaseCapacity: 1 });
  ctx.cfg.roles["ts-writer"]!.prepare = ["sleep 120"];
  const deps = leaseDeps(ctx.env, clock.now);
  Object.assign(ctx, { leaseDeps: deps });
  const dbPath = leaseDbPath(ctx.env, () => ctx.env.HOME!);
  openLease(dbPath, deps as never);

  let waiterEnv: Record<string, string> | undefined;
  const spawnWaiter = async (...args: unknown[]) => {
    const options = args[0] as { env?: Record<string, string> } | undefined;
    waiterEnv = options?.env;
    // The test process stands in for the detached waiter; it is live and has a real procStart.
    return { pid: process.pid };
  };
  const dispatchCtx = { ...ctx, spawnWaiter } as typeof ctx;
  let firstId: string | undefined;
  let queuedId: string | undefined;
  try {
    const first = await dispatch(dispatchCtx, { role: "ts-writer", brief: "first", cwd: p.root, detach: true });
    firstId = runIdOf(first);
    const firstRow = readPrefixRow(dbPath, deps as never, firstId, 1);
    assert.equal(firstRow?.state, "granted");
    assert.ok(p.store.getAttempt(firstId, 1)?.launched_at);

    const queued = await dispatch(dispatchCtx, { role: "ts-writer", brief: "queued", cwd: p.root, detach: true });
    queuedId = runIdOf(queued);
    const run = p.store.getRun(queuedId)!;
    const attempt = p.store.getAttempt(queuedId, 1)!;
    const queuedRow = readPrefixRow(dbPath, deps as never, queuedId, 1);

    assert.equal((queued as { status?: string }).status, "waiting_lease");
    assert.equal(run.status, "waiting_lease");
    assert.equal(run.deadline_at, undefined);
    assert.equal(attempt.launched_at, undefined);
    assert.equal(queuedRow?.state, "queued");
    assert.ok(waiterEnv);
    assert.equal("MAESTRO_LEASE_ID" in waiterEnv!, false);
    assert.equal("MAESTRO_LEASE_PROOF" in waiterEnv!, false);
  } finally {
    await stop(dispatchCtx, [queuedId, firstId].filter((id): id is string => id !== undefined));
  }
});

test("F1 S10 busy admission", async () => {
  const { leaseDbPath } = await import("../../src/config/home.ts");
  const { openLease } = await import("../../src/lease/db.ts");
  const p = makeProject();
  const clock = fakeClock();
  const ctx = p.ctx({ now: () => { clock.advance(250); return clock.now(); } });
  ctx.env.MAESTRO_LEASE_CAPACITY = "1";
  Object.assign(ctx.cfg, { leaseCapacity: 1 });
  ctx.cfg.roles["ts-writer"]!.prepare = ["sleep 120"];
  const deps = leaseDeps(ctx.env, ctx.now);
  Object.assign(ctx, { leaseDeps: deps });
  const dbPath = leaseDbPath(ctx.env, () => ctx.env.HOME!);
  openLease(dbPath, deps as never);
  const blocker = new DatabaseSync(dbPath, { timeout: 0 });
  blocker.exec("BEGIN IMMEDIATE");

  try {
    const result = await dispatch(ctx, { role: "ts-writer", brief: "busy", cwd: p.root, detach: true });
    const id = runIdOf(result);
    const run = p.store.getRun(id)!;
    const attempt = p.store.getAttempt(id, 1)!;
    assert.equal(run.status, "error");
    assert.equal((result as { status?: string }).status, "error");
    assert.equal((result as { result?: string }).result, "lease busy");
    assert.equal(attempt.stop_reason, "lease busy");
    assert.equal(attempt.launched_at, undefined);
  } finally {
    blocker.exec("ROLLBACK");
    blocker.close();
  }
});

test("F4 S2 caller tag does not elevate admission", async () => {
  const { leaseDbPath } = await import("../../src/config/home.ts");
  const { openLease, readPrefixRow } = await import("../../src/lease/db.ts");
  const { stop } = await import("../../src/dispatch/stop.ts");
  const p = makeProject();
  const clock = fakeClock();
  const ctx = p.ctx({ now: clock.now });
  ctx.env.MAESTRO_LEASE_CAPACITY = "1";
  Object.assign(ctx.cfg, { leaseCapacity: 1 });
  ctx.cfg.roles["ts-writer"]!.prepare = ["sleep 120"];
  const deps = leaseDeps(ctx.env, clock.now);
  Object.assign(ctx, { leaseDeps: deps });
  const dbPath = leaseDbPath(ctx.env, () => ctx.env.HOME!);
  openLease(dbPath, deps as never);
  const live = { pid: process.pid };
  const dispatchCtx = { ...ctx, spawnWaiter: async () => live } as typeof ctx;
  const ids: string[] = [];
  try {
    const holder = await dispatch(dispatchCtx, { role: "ts-writer", brief: "holder", cwd: p.root, detach: true });
    const holderId = runIdOf(holder); ids.push(holderId);
    const waiter = await dispatch(dispatchCtx, { role: "ts-writer", brief: "older", cwd: p.root, detach: true });
    const waiterId = runIdOf(waiter); ids.push(waiterId);
    const tagged = await dispatch(dispatchCtx, { role: "ts-writer", brief: "tagged", cwd: p.root, detach: true, tags: { queue_child_of: "queue-run" } });
    const taggedId = runIdOf(tagged); ids.push(taggedId);
    assert.equal(p.store.getRun(taggedId)?.lease_priority ?? 0, 0);
    const db = new DatabaseSync(dbPath);
    try { assert.equal((db.prepare("SELECT priority FROM lease WHERE run_id = ? AND attempt_n = 1").get(taggedId) as { priority: number } | undefined)?.priority, 0); }
    finally { db.close(); }
    assert.equal(readPrefixRow(dbPath, deps as never, waiterId, 1)?.state, "queued");
    assert.equal(readPrefixRow(dbPath, deps as never, taggedId, 1)?.state, "queued");
    await assert.rejects(dispatch(dispatchCtx, { role: "ts-writer", brief: "invalid", cwd: p.root, detach: true, leasePriority: 2 } as never), /lease priority must be 0 or 1/);
  } finally { await stop(dispatchCtx, ids); }
});

test("F1 S21 ask", () => {
  const p = makeProject();
  const now = Date.now();
  p.store.insertRun({
    id: "lease-ask", role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path: "brief",
    checkout: p.root, cwd: p.root, timeout_s: 60, created_at: now, status: "waiting_lease", deadline_at: undefined,
    lease_wait_ms: 0, lease_deadline_remaining_ms: 60_000, lease_wait_started_at: now, lease_wait_until: null,
  } as never);
  assert.throws(() => askQuestion(p.store, { kind: "worker", runId: "lease-ask" }, "question", 60, now, p.runsDir), InboxError);
  assert.equal(p.store.getRun("lease-ask")?.status, "waiting_lease");
  assert.equal(p.store.deliveries({ kind: "question" }).length, 0);
});

test("F1 S21 resume", async () => {
  const p = makeProject();
  const now = Date.now();
  p.store.insertRun({ id: "lease-resume", role: "explorer", requested_tier: "free-cloud", label: "", tags: {},
    brief_path: "brief", checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: undefined,
    lease_wait_ms: 0, lease_deadline_remaining_ms: 60_000, lease_wait_started_at: now, lease_wait_until: now + 60_000,
    created_at: now, status: "waiting_lease" } as never);
  p.store.insertAttempt({ run_id: "lease-resume", n: 1, tier: "free-cloud", runtime: "opencode", model: "m",
    argv: [], env: {}, mux: "none", log_path: `${p.runsDir}/lease-resume.1.jsonl` });
  await assert.rejects(resume(p.ctx(), { runId: "lease-resume", brief: "continue", detach: true }),
    /run lease-resume is still waiting for a lease/);
  assert.equal(p.store.getRun("lease-resume")?.status, "waiting_lease");
});

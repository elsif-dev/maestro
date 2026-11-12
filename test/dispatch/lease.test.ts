import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { dispatch } from "../../src/dispatch/launch.ts";
import { resume } from "../../src/dispatch/resume.ts";
import { askQuestion, InboxError } from "../../src/inbox/inbox.ts";
import { bootId, procStart } from "../../src/runner/procs.ts";
import { fakeClock, makeProject, seedFullCohort } from "../helpers/project.ts";

const runIdOf = (value: unknown): string => (value as { run_id: string }).run_id;
const boot = () => "test-boot-id";
const mounts = () => "rootfs / ext4 rw 0 0\n/dev/sda1 /tmp ext4 rw 0 0\n";

function leaseDeps(env: Record<string, string>, now: () => number, extra: Record<string, unknown> = {}) {
  return {
    env, homedir: () => env.HOME!, now, procStart, bootId: () => bootId() ?? boot(), readMounts: mounts,
    fits: (live: { width: number }[], request: { width: number }, cap: number | undefined) =>
      cap === undefined || live.reduce((sum, row) => sum + row.width, 0) + request.width <= cap,
    hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 },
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
  seedFullCohort(p, "prepare", "sleep 120");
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
  seedFullCohort(p, "prepare", "sleep 120");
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
  seedFullCohort(p, "prepare", "sleep 120");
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

test("F2 S8 dispatch rejects a width wider than the automatic threshold", async () => {
  const { leaseDbPath } = await import("../../src/config/home.ts");
  const { openLease, readPrefixRow } = await import("../../src/lease/db.ts");
  const p = makeProject();
  const clock = fakeClock();
  const ctx = p.ctx({ now: clock.now });
  ctx.cfg.roles["ts-writer"]!.prepare = ["sleep 120"];
  seedFullCohort(p, "prepare", "sleep 120");
  const deps = leaseDeps(ctx.env, clock.now, { hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 1 } });
  Object.assign(ctx, { leaseDeps: deps });
  const dbPath = leaseDbPath(ctx.env, () => ctx.env.HOME!);
  openLease(dbPath, deps as never);
  let waiterCalls = 0;
  const dispatchCtx = { ...ctx, spawnWaiter: async () => { waiterCalls++; return { pid: process.pid }; } } as typeof ctx;

  const result = await dispatch(dispatchCtx, { role: "ts-writer", brief: "too wide", cwd: p.root, detach: true });
  const id = runIdOf(result);

  assert.equal(p.store.getRun(id)?.status, "error");
  assert.equal((result as { result?: string }).result, "lease wider than capacity");
  assert.equal(readPrefixRow(dbPath, deps as never, id, 1), undefined);
  assert.equal(p.store.getAttempt(id, 1)?.launched_at, undefined);
  assert.equal(waiterCalls, 0);
});

test("F2 S13 probe failures keep dispatch alive and unknown cores queue", async () => {
  const { leaseDbPath } = await import("../../src/config/home.ts");
  const { openLease, readPrefixRow } = await import("../../src/lease/db.ts");
  const p = makeProject();
  const clock = fakeClock();
  const ctx = p.ctx({ now: clock.now });
  ctx.env.MAESTRO_LEASE_CAPACITY = "";
  ctx.cfg.roles["ts-writer"]!.prepare = ["sleep 120"];
  seedFullCohort(p, "prepare", "sleep 120");
  const deps = leaseDeps(ctx.env, clock.now, {
    hostProbe: {
      load1: () => { throw new Error("load unavailable"); },
      freeMemBytes: () => { throw new Error("memory unavailable"); },
      cores: () => { throw new Error("cores unavailable"); },
    },
  });
  Object.assign(ctx, { leaseDeps: deps });
  const dbPath = leaseDbPath(ctx.env, () => ctx.env.HOME!);
  openLease(dbPath, deps as never);
  const spawnWaiter = async () => ({ pid: process.pid });

  const thrown = await dispatch({ ...ctx, spawnWaiter } as typeof ctx, { role: "ts-writer", brief: "unknown probe", cwd: p.root, detach: true });
  const thrownId = runIdOf(thrown);
  assert.equal((thrown as { status?: string }).status, "waiting_lease");
  assert.equal(p.store.getRun(thrownId)?.status, "waiting_lease");
  assert.equal(readPrefixRow(dbPath, deps as never, thrownId, 1)?.state, "queued");
  assert.equal("probe_error" in thrown, false);

  const nanDeps = leaseDeps(ctx.env, clock.now, { hostProbe: { load1: () => Number.NaN, freeMemBytes: () => Number.NaN, cores: () => Number.NaN } });
  Object.assign(ctx, { leaseDeps: nanDeps });
  const nan = await dispatch({ ...ctx, spawnWaiter } as typeof ctx, { role: "ts-writer", brief: "nan probe", cwd: p.root, detach: true });
  const nanId = runIdOf(nan);
  assert.deepEqual(nan, { run_id: nanId, status: "waiting_lease", lease_position: 2, cohort: "brokered", cohort_identity: null });
  assert.equal((nan as { status?: string }).status, "waiting_lease");
  assert.notEqual((nan as { result?: string }).result, "lease wider than capacity");
  assert.equal(readPrefixRow(dbPath, nanDeps as never, nanId, 1)?.state, "queued");
});

test("F2 S22 low override preserves the F1 queued dispatch response", async () => {
  const { leaseDbPath } = await import("../../src/config/home.ts");
  const { openLease, readPrefixRow } = await import("../../src/lease/db.ts");
  const p = makeProject();
  const clock = fakeClock();
  const ctx = p.ctx({ now: clock.now });
  ctx.env.MAESTRO_LEASE_CAPACITY = "1";
  Object.assign(ctx.cfg, { leaseCapacity: 1 });
  ctx.cfg.roles["ts-writer"]!.prepare = ["sleep 120"];
  seedFullCohort(p, "prepare", "sleep 120");
  const deps = leaseDeps(ctx.env, clock.now);
  Object.assign(ctx, { leaseDeps: deps });
  const dbPath = leaseDbPath(ctx.env, () => ctx.env.HOME!);
  openLease(dbPath, deps as never);
  const spawnWaiter = async () => ({ pid: process.pid });
  const dispatchCtx = { ...ctx, spawnWaiter } as typeof ctx;

  const first = await dispatch(dispatchCtx, { role: "ts-writer", brief: "first", cwd: p.root, detach: true });
  const firstId = runIdOf(first);
  assert.equal(readPrefixRow(dbPath, deps as never, firstId, 1)?.state, "granted");
  const second = await dispatch(dispatchCtx, { role: "ts-writer", brief: "second", cwd: p.root, detach: true });
  const secondId = runIdOf(second);

  assert.deepEqual(second, { run_id: secondId, status: "waiting_lease", lease_position: 1, cohort: "brokered", cohort_identity: null });
  assert.equal(readPrefixRow(dbPath, deps as never, secondId, 1)?.state, "queued");
});

test("F2 S24 override still respects load and reserved width", async () => {
  const { leaseDbPath } = await import("../../src/config/home.ts");
  const { openLease, readPrefixRow } = await import("../../src/lease/db.ts");
  const p = makeProject();
  const clock = fakeClock();
  const ctx = p.ctx({ now: clock.now });
  ctx.env.MAESTRO_LEASE_CAPACITY = "1";
  Object.assign(ctx.cfg, { leaseCapacity: 1 });
  ctx.cfg.roles["ts-writer"]!.prepare = ["sleep 120"];
  seedFullCohort(p, "prepare", "sleep 120");
  const deps = leaseDeps(ctx.env, clock.now);
  Object.assign(ctx, { leaseDeps: deps });
  const dbPath = leaseDbPath(ctx.env, () => ctx.env.HOME!);
  openLease(dbPath, deps as never);
  const spawnWaiter = async () => ({ pid: process.pid });
  const dispatchCtx = { ...ctx, spawnWaiter } as typeof ctx;

  const first = await dispatch(dispatchCtx, { role: "ts-writer", brief: "first", cwd: p.root, detach: true });
  const firstId = runIdOf(first);
  assert.equal(readPrefixRow(dbPath, deps as never, firstId, 1)?.state, "granted");
  const second = await dispatch(dispatchCtx, { role: "ts-writer", brief: "second", cwd: p.root, detach: true });
  const secondId = runIdOf(second);
  assert.equal((second as { status?: string }).status, "waiting_lease");
  assert.equal(readPrefixRow(dbPath, deps as never, secondId, 1)?.state, "queued");

  const loadedProject = makeProject();
  const loadedCtx = loadedProject.ctx({ now: clock.now });
  loadedCtx.env.MAESTRO_LEASE_CAPACITY = "1";
  Object.assign(loadedCtx.cfg, { leaseCapacity: 1 });
  loadedCtx.cfg.roles["ts-writer"]!.prepare = ["sleep 120"];
  seedFullCohort(loadedProject, "prepare", "sleep 120");
  const loadDeps = leaseDeps(loadedCtx.env, clock.now, { hostProbe: { load1: () => 1, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 } });
  Object.assign(loadedCtx, { leaseDeps: loadDeps });
  const loadedDbPath = leaseDbPath(loadedCtx.env, () => loadedCtx.env.HOME!);
  openLease(loadedDbPath, loadDeps as never);
  const loaded = await dispatch({ ...loadedCtx, spawnWaiter } as typeof loadedCtx, { role: "ts-writer", brief: "loaded", cwd: loadedProject.root, detach: true });
  const loadedId = runIdOf(loaded);
  assert.equal((loaded as { status?: string }).status, "waiting_lease");
  assert.equal(readPrefixRow(loadedDbPath, loadDeps as never, loadedId, 1)?.state, "queued");
});

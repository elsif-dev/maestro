import { test } from "node:test";
import assert from "node:assert/strict";
import { makeProject } from "../helpers/project.ts";
import { createFakeQueue } from "../helpers/fake-queue.ts";
import { ensureQueueDriver, runQueueDriver } from "../../src/queue/driver.ts";
import type { Ctx } from "../../src/dispatch/launch.ts";
import type { Report } from "../../src/dispatch/report.ts";

// Driver tests inject spawnDriver/processAlive/dispatch/wait/out; createFakeQueue supplies only the store, clock, probe and mux.

function context(project: ReturnType<typeof makeProject>, queue: ReturnType<typeof createFakeQueue>): Ctx {
  return { ...project.ctx({ mux: queue.mux, now: queue.clock.now }), store: queue.store, cfg: queue.cfg, probe: queue.probe };
}

function deps(overrides: Record<string, unknown> = {}) {
  const launches: unknown[] = [];
  const dispatched: unknown[] = [];
  const waiting: Array<{ ids: string[]; forSeconds: number }> = [];
  return {
    launches, dispatched, waiting,
    spawnDriver: async (o: unknown) => { launches.push(o); return { pid: 41, start: "start-41" }; },
    processAlive: async () => false,
    dispatch: async (_ctx: Ctx, o: unknown) => { dispatched.push(o); return { run_id: "run_from_token" }; },
    wait: async (_ctx: Ctx, ids: string[], forSeconds: number) => {
      waiting.push({ ids, forSeconds });
      return { reports: [] as Report[], pending: ids };
    },
    out: () => {},
    ...overrides,
  };
}

test("S9: simultaneous driver requests make one launch claim", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  const fake = deps();
  const [a, b] = await Promise.all([ensureQueueDriver(ctx, fake), ensureQueueDriver(ctx, fake)]);
  assert.equal([a, b].filter(result => result.status === "started").length, 1);
  assert.equal(fake.launches.length, 1);
});

test("S10: a launch barrier prevents a second driver while spawn is pending", async t => {
  const project = makeProject();
  let release!: () => void;
  let entered!: () => void;
  const atSpawn = new Promise<void>(resolve => { entered = resolve; });
  const spawnGate = new Promise<void>(resolve => { release = resolve; });
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  let spawnCalls = 0;
  const fake = deps({ spawnDriver: async () => { spawnCalls++; entered(); await spawnGate; return { pid: 41, start: "start-41" }; } });
  const first = ensureQueueDriver(ctx, fake);
  await atSpawn;
  const second = await ensureQueueDriver(ctx, fake);
  assert.equal(second.status, "pending");
  release();
  assert.equal((await first).status, "started");
  assert.equal(spawnCalls, 1);
});

test("S11: unknown process liveness preserves the singleton claim", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  queue.probe.setProcess(41, 41, "unknown");
  const fake = deps({ processAlive: async () => queue.probe.process(41, 41) });
  await ensureQueueDriver(ctx, fake);
  const second = await ensureQueueDriver(ctx, fake);
  assert.equal(second.status, "running");
  assert.equal(fake.launches.length, 1);
});

test("S12: dispatched queue calls use the worker token's run identity", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  queue.store.mergeQueue.setLock({ driver_id: "driver-a", generation: 1, state: "running", heartbeat_at: queue.clock.now() } as any);
  const fake = deps({ wait: async (_ctx: Ctx, ids: string[]) => { assert.deepEqual(ids, ["run_from_token"]); return { reports: [] as Report[], pending: [] }; } });
  await runQueueDriver(ctx, { driverId: "driver-a" }, fake);
  assert.equal((queue.store.mergeQueue.lock() as unknown as { run_id?: string } | undefined)?.run_id, "run_from_token");
});

test("S15: a dead driver is recovered immediately without the stale heartbeat grace", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  queue.store.mergeQueue.insert({ pr: 43, branch: "feature", worktree: `${queue.cfg.mainCheckout}/.maestro/worktrees/feature`, report_to: "owner", enqueued_at: queue.clock.now(), state: "reviewing", updated_at: queue.clock.now() });
  queue.store.mergeQueue.setLock({ driver_id: "driver-old", generation: 2, state: "running", run_id: "run-old", heartbeat_at: queue.clock.now() } as any);
  queue.probe.setProcess(41, 41, "dead");
  const fake = deps({ processAlive: async () => false });
  const result = await ensureQueueDriver(ctx, fake);
  assert.equal(result.status, "started");
  assert.equal(fake.launches.length, 1);
  assert.equal(queue.store.mergeQueue.list({})[0]?.state, "queued");
});

test("S18: deadline conclusion requeues active work and starts one continuation", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  Object.assign(queue.mux, { name: "herdr", capabilities: new Set(["tabs"]) });
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  queue.store.mergeQueue.setLock({ driver_id: "driver-a", generation: 5, state: "running", heartbeat_at: queue.clock.now() } as any);
  queue.store.mergeQueue.insert({ pr: 44, branch: "feature", worktree: `${queue.cfg.mainCheckout}/.maestro/worktrees/feature`, report_to: "owner", enqueued_at: queue.clock.now(), state: "testing", updated_at: queue.clock.now() });
  const fake = deps({ wait: async () => ({ reports: [{ run_id: "run_from_token", status: "timeout" } as Report], pending: [] }) });
  await runQueueDriver(ctx, { driverId: "driver-a" }, fake);
  assert.equal(queue.store.mergeQueue.list({})[0]?.state, "queued");
  assert.equal(fake.dispatched.length, 1);
  assert.equal((fake.dispatched[0] as { timeoutMin?: number }).timeoutMin, 120);
});

test("S19: null from a frozen allowlist refreshes and continues for newly queued work", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  Object.assign(queue.mux, { name: "herdr", capabilities: new Set(["host"]) });
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  queue.store.mergeQueue.setLock({ driver_id: "driver-a", generation: 2, state: "running", heartbeat_at: queue.clock.now() } as any);
  queue.store.mergeQueue.insert({ pr: 45, branch: "late", worktree: `${queue.cfg.mainCheckout}/.maestro/worktrees/late`, report_to: "owner", enqueued_at: queue.clock.now(), state: "queued", updated_at: queue.clock.now() });
  const fake = deps({ wait: async () => ({ reports: [{ run_id: "run_from_token", status: "done" } as Report], pending: [] }) });
  await runQueueDriver(ctx, { driverId: "driver-a" }, fake);
  assert.equal(fake.dispatched.length, 2);
  assert.equal((fake.dispatched[1] as { tags?: Record<string, string> }).tags?.continuation, "true");
});

test("S23: no matching workspace starts detached and returns the durable log path", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  Object.assign(queue.mux, { name: "herdr", capabilities: new Set() });
  t.after(() => { project.store.close(); queue.close(); });
  const fake = deps();
  const result = await ensureQueueDriver(context(project, queue), fake);
  assert.equal(result.status, "headless");
  assert.ok("log_path" in result && result.log_path.length > 0);
  assert.equal(fake.launches.length, 1);
});

test("S28: unsupported tab primitives use the same headless fallback", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  Object.assign(queue.mux, { name: "herdr", capabilities: new Set() });
  t.after(() => { project.store.close(); queue.close(); });
  const fake = deps();
  const result = await ensureQueueDriver(context(project, queue), fake);
  assert.equal(result.status, "headless");
  assert.ok("reason" in result && /tab|workspace/i.test(result.reason));
  assert.equal(fake.launches.length, 1);
});

test("S45: uncertain launch identity stays pending until lease expiry and proven absence", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  queue.store.mergeQueue.setLock({ driver_id: "launching-driver", generation: 1, state: "launching", launch_at: queue.clock.now(), heartbeat_at: queue.clock.now() } as any);
  let liveness: boolean | "unknown" = "unknown";
  const fake = deps({ processAlive: async () => liveness });
  assert.equal((await ensureQueueDriver(ctx, fake)).status, "pending");
  queue.clock.advance(30_001);
  assert.equal((await ensureQueueDriver(ctx, fake)).status, "pending");
  liveness = false;
  assert.equal((await ensureQueueDriver(ctx, fake)).status, "started");
  assert.equal(fake.launches.length, 1);
});

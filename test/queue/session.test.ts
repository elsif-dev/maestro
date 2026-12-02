import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { makeProject } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";
import { createFakeQueue } from "../helpers/fake-queue.ts";
import { claimNext, enqueueEntry, transition } from "../../src/queue/queue.ts";
import { DRIVER_STALE_HEARTBEAT_MS, driverSelf, ensureQueueDriver, queueDriverHealth, recordCheckWait, runQueueDriver } from "../../src/queue/driver.ts";
import { herdrMux } from "../../src/mux/herdr.ts";
import { fakeHerdr } from "../helpers/fake-herdr.ts";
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
  mkdirSync(`${queue.cfg.mainCheckout}/.maestro/worktrees`, { recursive: true });
  queue.store.mergeQueue.setLock({ driver_id: "driver-a", generation: 1, state: "running", heartbeat_at: queue.clock.now(), pane_ref: { pane: "owned" } } as any);
  const fake = deps({ wait: async (_ctx: Ctx, ids: string[]) => {
    assert.deepEqual(ids, ["run_from_token"]);
    assert.equal(queue.store.mergeQueue.lock()?.run_id, "run_from_token");
    return { reports: [{ run_id: "run_from_token", status: "done" } as Report], pending: [] };
  } });
  await runQueueDriver(ctx, { driverId: "driver-a" }, fake);
  assert.equal(queue.store.mergeQueue.lock()?.state, "legacy");
  assert.equal(queue.store.mergeQueue.lock()?.driver_id, undefined);
  assert.deepEqual(queue.store.mergeQueue.lock()?.pane_ref, { pane: "owned" });
});

test("queue driver includes the packaged procedure in its worker brief", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  const worktree = `${queue.cfg.mainCheckout}/.maestro/worktrees/procedure`;
  mkdirSync(worktree, { recursive: true });
  queue.store.mergeQueue.insert({ pr: 91, branch: "procedure", worktree, report_to: "owner",
    enqueued_at: queue.clock.now(), state: "queued", updated_at: queue.clock.now() });
  queue.store.mergeQueue.setLock({ driver_id: "driver-procedure", generation: 1, state: "running", heartbeat_at: queue.clock.now() });
  const fake = deps({ wait: async () => ({ reports: [{ run_id: "run_from_token", status: "done" } as Report], pending: [] }) });
  await runQueueDriver(ctx, { driverId: "driver-procedure" }, fake);
  const brief = (fake.dispatched[0] as { brief: string }).brief;
  assert.match(brief, /Trivial conflicts are/);
  assert.doesNotMatch(brief, /Load the `maestro:merge-queue` skill/);
});

test("stale build relaunches once when a concluded run leaves queued work", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  const worktree = `${queue.cfg.mainCheckout}/.maestro/worktrees/feature`;
  mkdirSync(worktree, { recursive: true });
  queue.store.mergeQueue.insert({ pr: 42, branch: "feature", worktree, report_to: "owner",
    enqueued_at: queue.clock.now(), state: "queued", updated_at: queue.clock.now() });
  queue.store.mergeQueue.setLock({ driver_id: "driver-a", generation: 1, state: "running", heartbeat_at: queue.clock.now() });
  const output: string[] = [];
  const fake = deps({ out: line => output.push(line), staleCheck: () => "build changed",
    wait: async () => ({ reports: [{ run_id: "run_from_token", status: "done" } as Report], pending: [] }) });
  await runQueueDriver(ctx, { driverId: "driver-a" }, fake);
  assert.equal(fake.dispatched.length, 1);
  assert.equal(fake.launches.length, 1);
  assert.notEqual(queue.store.mergeQueue.lock()?.driver_id, "driver-a");
  assert.equal(queue.store.mergeQueue.list({})[0]?.state, "queued");
  assert.ok(output.includes("[STALE BUILD] build changed; relaunching driver"));
});

test("repeated drains without progress stall durably and waiters cannot relaunch", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  const worktree = `${queue.cfg.mainCheckout}/.maestro/worktrees/stuck`;
  mkdirSync(worktree, { recursive: true });
  queue.store.mergeQueue.insert({ pr: 134, branch: "stuck", worktree, report_to: "owner", enqueued_at: queue.clock.now(), state: "queued", updated_at: queue.clock.now() });
  queue.store.mergeQueue.setLock({ driver_id: "driver-stuck", generation: 1, state: "running", heartbeat_at: queue.clock.now() });
  const fake = deps({ wait: async () => ({ reports: [{ run_id: "run_from_token", status: "done" } as Report], pending: [] }) });
  await runQueueDriver(ctx, { driverId: "driver-stuck" }, fake);
  assert.equal(queue.store.mergeQueue.lock()?.state, "legacy");
  assert.equal(queue.store.mergeQueue.lock()?.stalled_reason, "repeated drain without progress");
  assert.equal(queue.store.mergeQueue.lock()?.stalled_at, queue.clock.now());
  assert.equal((await ensureQueueDriver(ctx, fake)).status, "stalled");
  assert.equal(fake.launches.length, 0);
  assert.equal((await queueDriverHealth(ctx, fake)).state, "stalled");
  assert.equal((await ensureQueueDriver(ctx, fake, { restartStalled: true })).status, "started");
  assert.equal(queue.store.mergeQueue.lock()?.stalled_reason, undefined);
});

test("#413: a check-poll wait refreshes the heartbeat and busy health names the PR it waits on", async t => {
  const project = makeProject(); const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  queue.store.mergeQueue.insert({ pr: 44, branch: "feature", worktree: `${queue.cfg.mainCheckout}/.maestro/worktrees/feature`, report_to: "owner", enqueued_at: queue.clock.now(), state: "integrating", updated_at: queue.clock.now() });
  queue.store.mergeQueue.setLock({ driver_id: "drv", generation: 3, state: "running", heartbeat_at: queue.clock.now(), driver_pid: 41, driver_start: "start" });
  const since = queue.clock.now();
  queue.clock.advance(DRIVER_STALE_HEARTBEAT_MS - 1);
  const onWait = recordCheckWait(ctx, "drv", 3);
  onWait({ pr: 44, since });
  assert.equal(queue.store.mergeQueue.lock()?.heartbeat_at, queue.clock.now(), "each poll refreshes the heartbeat");
  assert.equal((await queueDriverHealth(ctx, deps({ processAlive: async () => true }))).state, "running");
  // A checks read that hangs leaves the heartbeat stale; health names the wait, not "no live queue run".
  queue.clock.advance(DRIVER_STALE_HEARTBEAT_MS + 1);
  const busy = await queueDriverHealth(ctx, deps({ processAlive: async () => true }));
  assert.equal(busy.state, "busy");
  assert.match(busy.reason ?? "", /waiting on checks for PR #44 \(20m\)/);
  assert.doesNotMatch(busy.reason ?? "", /no live queue run/);
  onWait(undefined);
  const cleared = queue.store.mergeQueue.lock();
  assert.equal(cleared?.waiting_on, undefined);
  assert.equal(cleared?.waiting_since, undefined);
  // Another generation's poll never writes this lock.
  recordCheckWait(ctx, "drv", 2)({ pr: 45, since });
  assert.equal(queue.store.mergeQueue.lock()?.waiting_on, undefined);
});

test("pane check error preserves proven process death", async t => {
  const project = makeProject(); const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  queue.store.mergeQueue.setLock({ driver_id: "old", generation: 1, state: "running", heartbeat_at: queue.clock.now(), driver_pid: 41, driver_start: "start", pane_ref: { pane: "old" } });
  queue.mux.alive = async () => { throw new Error("pane query failed"); };
  const fake = deps();
  assert.equal((await ensureQueueDriver(ctx, fake)).status, "started");
  assert.equal(fake.launches.length, 1);
});

test("stale heartbeat recovers unknown liveness but reports a live process as hung", async t => {
  const project = makeProject(); const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  queue.store.mergeQueue.setLock({ driver_id: "old", generation: 1, state: "running", heartbeat_at: queue.clock.now(), driver_pid: 41, driver_start: "start" });
  queue.clock.advance(DRIVER_STALE_HEARTBEAT_MS + 1);
  const live = deps({ processAlive: async () => true });
  const hung = await ensureQueueDriver(ctx, live);
  assert.equal(hung.status, "running");
  assert.match("diagnostic" in hung ? hung.diagnostic : "", /driver busy.*heartbeat.*41/i);
  assert.equal(live.launches.length, 0);
  const unknown = deps({ processAlive: async () => "unknown" });
  assert.equal((await ensureQueueDriver(ctx, unknown)).status, "started");
  assert.equal(unknown.launches.length, 1);
});

test("S42: driver emits each observed queue transition before its activity tail", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  const worktree = `${queue.cfg.mainCheckout}/.maestro/worktrees/feature`;
  mkdirSync(worktree, { recursive: true });
  queue.store.mergeQueue.setLock({ driver_id: "driver-a", generation: 1, state: "running", heartbeat_at: queue.clock.now() });
  const entry = queue.store.mergeQueue.insert({ pr: 42, branch: "feature", worktree, report_to: "owner",
    enqueued_at: queue.clock.now(), state: "queued", updated_at: queue.clock.now() });
  const logPath = join(project.root, "queue-events.jsonl");
  queue.store.insertRun({ id: "run_from_token", role: "merge-queue", requested_tier: "fixture", label: "queue",
    tags: {}, brief_path: "b", checkout: queue.cfg.mainCheckout, cwd: queue.cfg.mainCheckout, timeout_s: 60,
    deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running" });
  queue.store.insertAttempt({ run_id: "run_from_token", n: 1, tier: "fixture", runtime: "claude", model: "fixture",
    argv: [], env: {}, mux: "none", log_path: logPath });
  const output: string[] = [];
  const transitions = ["integrating", "testing", "reviewing", "merging", "merged"] as const;
  const activities = [
    [{ name: "Bash", input: { command: `git -C ${worktree} fetch origin` }, result: "Already up to date." }],
    [{ name: "mcp__maestro__dispatch", input: { role: "qa" }, result: '{"run_id":"run_qa_1","tier":"fixture"}' },
      { name: "mcp__maestro__wait", input: { run_id: "run_qa_1" }, result: "passed, 2/2" }],
    [{ name: "mcp__maestro__dispatch", input: { role: "reviewer" }, result: '{"run_id":"run_reviewer_1","tier":"fixture"}' },
      { name: "mcp__maestro__wait", input: { run_id: "run_reviewer_1" }, result: "approved" },
      { name: "mcp__maestro__pr_watch", input: {}, result: "green" }],
    [{ name: "mcp__maestro__pr_merge", input: {}, result: "merged at fixture-sha-42" }],
    [],
  ];
  let tick = 0;
  const fake = deps({ out: line => output.push(line), wait: async () => {
    const state = transitions[tick]!;
    assert.equal(queue.store.mergeQueue.cas(entry.id, { state: tick === 0 ? "queued" : transitions[tick - 1] },
      { state, updated_at: queue.clock.now() + tick + 1,
        ...(state === "merged" ? { merge_sha: "fixture-sha-42" } : {}) }), true);
    for (const [index, activity] of activities[tick]!.entries()) {
      const id = `call_${tick}_${index}`;
      appendFileSync(logPath, JSON.stringify({ type: "assistant", message: { content: [
        { type: "tool_use", id, name: activity.name, input: activity.input },
      ] } }) + "\n");
      appendFileSync(logPath, JSON.stringify({ type: "user", message: { content: [
        { type: "tool_result", tool_use_id: id, content: activity.result },
      ] } }) + "\n");
    }
    tick++;
    return tick === transitions.length
      ? { reports: [{ run_id: "run_from_token", status: "done" } as Report], pending: [] }
      : { reports: [], pending: ["run_from_token"] };
  } });
  await runQueueDriver(ctx, { driverId: "driver-a" }, fake);
  const lines = output.flatMap(line => line.split("\n"));
  const expected = [
    "#42  feature  [QUEUED]",
    "#42  feature  [INTEGRATING]",
    "  · git -C ",
    "#42  feature  [TESTING]",
    "  · dispatched qa run_qa_1 (fixture) → passed, 2/2",
    "#42  feature  [REVIEWING]",
    "  · dispatched reviewer run_reviewer_1 (fixture) → approved",
    "  · pr_watch checks → green",
    "#42  feature  [MERGING]",
    "  · pr_merge → merged at fixture-sha-42",
    "#42  feature  [MERGED]  sha=fixture-sha-42",
    "[QUEUE EMPTY]  driver exiting",
  ];
  let position = -1;
  for (const fragment of expected) {
    const next = lines.findIndex((line, index) => index > position && line.includes(fragment));
    assert.ok(next > position, `missing or out-of-order ${fragment}:\n${lines.join("\n")}`);
    position = next;
  }
});

test("new drain omits historical bounced rows but emits their later transitions", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  const worktree = `${queue.cfg.mainCheckout}/.maestro/worktrees/feature`;
  mkdirSync(worktree, { recursive: true });
  queue.store.mergeQueue.setLock({ driver_id: "driver-a", generation: 5, state: "running", heartbeat_at: queue.clock.now() });
  const old = queue.store.mergeQueue.insert({ pr: 43, branch: "old", worktree, report_to: "owner",
    enqueued_at: queue.clock.now(), state: "bounced", reason: "prior review", updated_at: queue.clock.now() });
  const current = queue.store.mergeQueue.insert({ pr: 42, branch: "feature", worktree, report_to: "owner",
    enqueued_at: queue.clock.now(), state: "queued", updated_at: queue.clock.now() });
  const output: string[] = [];
  let waits = 0;
  const fake = deps({ out: line => output.push(line), wait: async () => {
    if (waits++ === 0) {
      assert.equal(queue.store.mergeQueue.cas(old.id, { state: "bounced" },
        { state: "queued", updated_at: queue.clock.now() + 1 }), true);
      return { reports: [], pending: ["run_from_token"] };
    }
    queue.store.mergeQueue.cas(old.id, { state: "queued" }, { state: "merged", merge_sha: "old-sha", updated_at: queue.clock.now() + 2 });
    queue.store.mergeQueue.cas(current.id, { state: "queued" }, { state: "merged", merge_sha: "new-sha", updated_at: queue.clock.now() + 2 });
    return { reports: [{ run_id: "run_from_token", status: "done" } as Report], pending: [] };
  } });
  await runQueueDriver(ctx, { driverId: "driver-a" }, fake);
  const lines = output.flatMap(line => line.split("\n"));
  assert.equal(lines.some(line => line.includes("#43") && line.includes("[BOUNCED]")), false, lines.join("\n"));
  assert.equal(lines.filter(line => line.includes("#43") && line.includes("[QUEUED]")).length, 1, lines.join("\n"));
});

test("merge queue workspace never gets a serve tab and leaves the original pane untouched", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  const fake = fakeHerdr(join(project.root, "herdr-bin"));
  const env = { PATH: [dirname(fake.bin), dirname(process.execPath), "/usr/bin", "/bin"].join(":"), HOME: project.root };
  const mux = herdrMux({ env, store: queue.store, runsDir: project.root, bin: fake.bin });
  queue.mux = mux;
  assert.equal(spawnSync(fake.bin, ["workspace", "create", "--label", "main", "--cwd", queue.cfg.mainCheckout, "--no-focus"], { env, encoding: "utf8" }).status, 0);
  fake.reuseWorkspaceFor(queue.cfg.mainCheckout);
  const original = fake.state().panes[0]!;
  t.after(() => { project.store.close(); queue.close(); });
  await ensureQueueDriver(context(project, queue));
  assert.equal(fake.state().tabs.some(tab => tab.label === "serve"), false);
  assert.equal(fake.state().panes.find(pane => pane.id === original.id)?.typed.length, 0);
});

test("failed queue start does not close an existing main checkout workspace", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  const fake = fakeHerdr(join(project.root, "herdr-bin"));
  const env = { PATH: [dirname(fake.bin), dirname(process.execPath), "/usr/bin", "/bin"].join(":"), HOME: project.root };
  const mux = herdrMux({ env, store: queue.store, runsDir: project.root, bin: fake.bin });
  queue.mux = mux;
  assert.equal(spawnSync(fake.bin, ["workspace", "create", "--label", "main", "--cwd", queue.cfg.mainCheckout, "--no-focus"], { env, encoding: "utf8" }).status, 0);
  fake.reuseWorkspaceFor(queue.cfg.mainCheckout);
  const original = fake.state().panes[0]!;
  fake.failRunOnce();
  t.after(() => { project.store.close(); queue.close(); });
  await ensureQueueDriver(context(project, queue));
  assert.equal(fake.state().workspaces.length, 1);
  assert.equal(fake.state().panes.find(pane => pane.id === original.id)?.typed.length, 0);
  assert.equal(fake.state().tabs.some(tab => tab.label === "serve"), false);
  assert.equal(fake.state().workspaces[0]?.label, "main");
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
  assert.equal("recovered" in result ? result.recovered : undefined, 1);
  assert.equal("recoveryReason" in result ? result.recoveryReason : undefined, "process gone");
  assert.equal(fake.launches.length, 1);
  assert.deepEqual(JSON.parse((fake.launches[0] as { env: Record<string, string> }).env.MAESTRO_QUEUE_RECOVERY!), { count: 1, reason: "process gone" });
  assert.equal(queue.store.mergeQueue.list({})[0]?.state, "queued");
});

test("S18: deadline conclusion requeues active work and starts one continuation", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  Object.assign(queue.mux, { name: "herdr", capabilities: new Set(["tabs"]) });
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  mkdirSync(`${queue.cfg.mainCheckout}/.maestro/worktrees/feature`, { recursive: true });
  queue.store.mergeQueue.setLock({ driver_id: "driver-a", generation: 5, state: "running", heartbeat_at: queue.clock.now() } as any);
  queue.store.mergeQueue.insert({ pr: 44, branch: "feature", worktree: `${queue.cfg.mainCheckout}/.maestro/worktrees/feature`, report_to: "owner", enqueued_at: queue.clock.now(), state: "queued", updated_at: queue.clock.now() });
  const output: string[] = [];
  // The worker claims #44 and reaches testing, then the run hits its deadline.
  const fake = deps({ out: line => output.push(line), wait: async () => {
    if (claimNext(queue.store, queue.clock.now(), queue.store.mergeQueue.lock()?.run_allowlist ?? [])) transition(queue.store, queue.clock.now(), 44, "testing");
    return { reports: [{ run_id: "run_from_token", status: "timeout" } as Report], pending: [] };
  } });
  await runQueueDriver(ctx, { driverId: "driver-a" }, fake);
  assert.equal(queue.store.mergeQueue.list({})[0]?.state, "queued");
  assert.equal(fake.dispatched.length, 2);
  assert.equal((fake.dispatched[0] as { timeoutMin?: number }).timeoutMin, 120);
  const deadline = output.findIndex(line => line.startsWith("[DEADLINE]"));
  const nextHeader = output.findIndex(line => line.includes("run=run_from_token") && line.includes("continuation of run_from_token"));
  assert.ok(deadline >= 0 && nextHeader > deadline, `expected deadline before continuation header; got ${output.join("\n")}`);
});

test("driver emits recovery immediately after its header and continuation after the next header", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  mkdirSync(`${queue.cfg.mainCheckout}/.maestro/worktrees/late`, { recursive: true });
  queue.store.mergeQueue.setLock({ driver_id: "driver-a", generation: 1, state: "running", heartbeat_at: queue.clock.now() } as any);
  const output: string[] = [];
  let dispatches = 0;
  const fake = deps({
    out: line => output.push(line),
    dispatch: async () => ({ run_id: `run_${++dispatches}` }),
    wait: async () => {
      if (dispatches === 1) {
        queue.store.tx(() => {
          queue.store.mergeQueue.setLock({ ...queue.store.mergeQueue.lock()!, empty_seen_at: queue.clock.now() });
          queue.store.mergeQueue.insert({ pr: 46, branch: "late", worktree: `${queue.cfg.mainCheckout}/.maestro/worktrees/late`, report_to: "owner", enqueued_at: queue.clock.now(), state: "queued", updated_at: queue.clock.now() });
        });
        return { reports: [{ run_id: "run_1", status: "done" } as Report], pending: [] };
      }
      const entry = queue.store.mergeQueue.latest(46)!;
      queue.store.mergeQueue.cas(entry.id, { state: "queued" }, { state: "merged", merge_sha: "sha46", updated_at: queue.clock.now() });
      return { reports: [{ run_id: "run_2", status: "done" } as Report], pending: [] };
    },
  });
  await runQueueDriver(ctx, { driverId: "driver-a", recovery: { count: 2, reason: "pane gone" } }, fake);
  const header = output.findIndex(line => line.startsWith("[MAESTRO QUEUE]"));
  const recovery = output.findIndex(line => line === "[RECOVERY] pane gone; requeued 2 in-flight entries");
  const nextHeader = output.findIndex(line => line.includes("run=run_2"));
  const continuation = output.findIndex(line => line === "[CONTINUATION] run_2 picked up #46 after the exit race");
  assert.ok(header >= 0 && recovery > header, `expected recovery after header; got ${output.join("\n")}`);
  assert.ok(nextHeader > recovery && continuation > nextHeader, `expected continuation after next header; got ${output.join("\n")}`);
});

test("S19: null from a frozen allowlist refreshes and continues for newly queued work", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  Object.assign(queue.mux, { name: "herdr", capabilities: new Set(["host"]) });
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  mkdirSync(`${queue.cfg.mainCheckout}/.maestro/worktrees/late`, { recursive: true });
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

for (const alive of [true, false, "unknown"] as const) {
  test(`S22: prior driver liveness ${alive} ${alive === false ? "releases" : "keeps"} its pane`, async t => {
    const project = makeProject();
    const queue = createFakeQueue();
    t.after(() => { project.store.close(); queue.close(); });
    const ctx = context(project, queue);
    queue.store.mergeQueue.setLock({ state: "legacy", generation: 1, heartbeat_at: queue.clock.now(),
      pane_ref: { pane: "old" }, driver_pid: 41, driver_start: "start-41" });
    queue.mux.name = "herdr";
    queue.mux.findWorkspaceForCwd = async () => ({ session: null, workspace: "main" });
    queue.mux.host = async opts => {
      const gone = await opts.priorGone!({ runId: "old", n: 1, pid: 41 });
      return gone === true ? { pane: "old" } : { pane: "new" };
    };
    const { spawnDriver: _spawnDriver, ...hostDeps } = deps({ processAlive: async () => alive });
    const result = await ensureQueueDriver(ctx, hostDeps);
    assert.equal(result.status, "started");
    assert.deepEqual("pane_ref" in result ? result.pane_ref : undefined, { pane: alive === false ? "old" : "new" });
  });
}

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

test("a project override without the queue grant reports configuration error before claiming", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  const role = ctx.cfg.roles["merge-queue"]!;
  ctx.cfg.roles["merge-queue"] = { ...role, grants: { ...role.grants, queue: false } };
  const result = await ensureQueueDriver(ctx, deps());
  assert.equal(result.status, "configuration_error");
  assert.match(result.diagnostic, /queue grant/);
  assert.equal(queue.store.mergeQueue.lock(), undefined);
});

test("queue driver launch removes inherited Maestro tokens from detached and hosted environments", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  ctx.env = { ...ctx.env, MAESTRO_RUN_TOKEN: "foreign-token", MAESTRO_API_TOKEN: "other-token", MAESTRO_AGENT_EVENT: "event" };
  const detached = deps();
  await ensureQueueDriver(ctx, detached);
  const detachedEnv = (detached.launches[0] as { env: Record<string, string> }).env;
  assert.equal(detachedEnv.MAESTRO_RUN_TOKEN, undefined);
  assert.equal(detachedEnv.MAESTRO_API_TOKEN, undefined);
  assert.equal(detachedEnv.MAESTRO_AGENT_EVENT, "event");

  const hosted = createFakeQueue();
  t.after(() => hosted.close());
  const hostCtx = context(project, hosted);
  hostCtx.env = ctx.env;
  hosted.mux.name = "herdr";
  hosted.mux.findWorkspaceForCwd = async () => ({ session: "s1", workspace: "w1" });
  let hostEnv: Record<string, string> | undefined;
  hosted.mux.host = async o => { hostEnv = o.env; return { pane: "queue" }; };
  await ensureQueueDriver(hostCtx);
  assert.equal(hostEnv?.MAESTRO_RUN_TOKEN, undefined);
  assert.equal(hostEnv?.MAESTRO_API_TOKEN, undefined);
  assert.equal(hostEnv?.MAESTRO_AGENT_EVENT, "event");
});

test("repeated dispatch failures back off on the fake clock and release the claim", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  const worktree = `${queue.cfg.mainCheckout}/.maestro/worktrees/failing`;
  mkdirSync(worktree, { recursive: true });
  queue.store.mergeQueue.insert({ pr: 134, branch: "failing", worktree, report_to: "owner", enqueued_at: queue.clock.now(), state: "queued", updated_at: queue.clock.now() });
  queue.store.mergeQueue.setLock({ driver_id: "driver-fail", generation: 4, state: "running", heartbeat_at: queue.clock.now() });
  const delays: number[] = [];
  let calls = 0;
  const fake = deps({
    dispatch: async () => { calls++; throw new Error("routing unavailable"); },
    sleep: async (ms: number) => { delays.push(ms); queue.clock.advance(ms); },
  });
  await runQueueDriver(ctx, { driverId: "driver-fail" }, fake);
  assert.equal(calls, 3);
  assert.deepEqual(delays, [2_000, 4_000]);
  assert.equal(queue.store.mergeQueue.lock()?.driver_id, undefined);
  assert.equal(queue.store.mergeQueue.lock()?.state, "legacy");
  assert.match(queue.store.mergeQueue.lock()?.stalled_reason ?? "", /dispatch failed 3 times/);
  assert.equal(queue.store.mergeQueue.list({})[0]?.state, "queued");
});

test("an invalid queue worktree stalls the driver and leaves work queued", async t => {
  const project = makeProject(); const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  queue.store.mergeQueue.insert({ pr: 134, branch: "invalid", worktree: project.root, report_to: "owner", enqueued_at: queue.clock.now(), state: "queued", updated_at: queue.clock.now() });
  queue.store.mergeQueue.setLock({ driver_id: "driver-invalid", generation: 1, state: "running", heartbeat_at: queue.clock.now() });
  await runQueueDriver(ctx, { driverId: "driver-invalid" }, deps());
  assert.equal(queue.store.mergeQueue.lock()?.state, "legacy");
  assert.match(queue.store.mergeQueue.lock()?.stalled_reason ?? "", /queue allowlist error/);
  assert.equal(queue.store.mergeQueue.list({})[0]?.state, "queued");
});

test("spawn failure retains the prior driver's pane and process identity for reuse", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  queue.store.mergeQueue.setLock({ driver_id: "old", generation: 2, state: "running", heartbeat_at: queue.clock.now(),
    pane_ref: { pane: "owned" }, driver_pid: 41, driver_start: "start-41" });
  const result = await ensureQueueDriver(ctx, deps({ spawnDriver: async () => { throw new Error("spawn failed"); } }));
  assert.equal(result.status, "manual");
  assert.equal(queue.store.mergeQueue.lock()?.state, "legacy");
  assert.deepEqual(queue.store.mergeQueue.lock()?.pane_ref, { pane: "owned" });
  assert.equal(queue.store.mergeQueue.lock()?.driver_pid, 41);
  assert.equal(queue.store.mergeQueue.lock()?.driver_start, "start-41");
});

test("driver health reports a gone queue pane as dead even when the process is alive", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const base = context(project, queue);
  const ctx = { ...base, mux: { ...base.mux, alive: async () => false } } as Ctx;
  queue.store.mergeQueue.insert({ pr: 44, branch: "feature", worktree: `${queue.cfg.mainCheckout}/.maestro/worktrees/feature`, report_to: "owner", enqueued_at: queue.clock.now(), state: "testing", updated_at: queue.clock.now() });
  queue.store.mergeQueue.setLock({ driver_id: "driver-old", generation: 2, state: "running", run_id: "run-old", heartbeat_at: queue.clock.now(),
    driver_pid: 41, driver_start: "41", pane_ref: { pane: "p1" } } as any);
  const health = await queueDriverHealth(ctx, deps({ processAlive: async () => true }));
  assert.equal(health.state, "dead");
  assert.equal(health.reason, "pane gone");
});

// #133: a driver launched from a feature worktree's CLI must not run (or dispatch) from that worktree.
function worktreeEntry(main: string): string {
  const entry = `${main}/.maestro/worktrees/fix-125-gone/src/cli/main.ts`;
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, "");
  return entry;
}

test("#133: a driver started from a worktree's CLI runs from the main checkout's entry", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const main = queue.cfg.mainCheckout;
  const stable = `${main}/src/cli/main.ts`;
  mkdirSync(dirname(stable), { recursive: true });
  writeFileSync(stable, "");
  const ctx = { ...context(project, queue), self: [process.execPath, worktreeEntry(main)] };
  const fake = deps();
  const result = await ensureQueueDriver(ctx, fake);
  assert.equal(result.status, "started");
  const argv = (fake.launches[0] as { argv: string[] }).argv;
  assert.deepEqual(argv.slice(0, 3), [process.execPath, realpathSync(stable), "_queue-drive"]);
});

test("#133: a worktree CLI with no main-checkout entry refuses to start the driver", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = { ...context(project, queue), self: [process.execPath, worktreeEntry(queue.cfg.mainCheckout)] };
  const fake = deps();
  const result = await ensureQueueDriver(ctx, fake);
  assert.equal(result.status, "manual");
  assert.match(String((result as { diagnostic?: string }).diagnostic), /worktree/);
  assert.equal(fake.launches.length, 0);
  assert.equal(queue.store.mergeQueue.lock(), undefined);
});

test("#133: a foreground driver from a worktree CLI dispatches its workers from the main checkout's entry", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const main = queue.cfg.mainCheckout;
  const stable = `${main}/src/cli/main.ts`;
  mkdirSync(dirname(stable), { recursive: true });
  writeFileSync(stable, "");
  const ctx = { ...context(project, queue), self: [process.execPath, worktreeEntry(main)] };
  const worktree = `${main}/.maestro/worktrees/feature`;
  mkdirSync(worktree, { recursive: true });
  queue.store.mergeQueue.insert({ pr: 92, branch: "feature", worktree, report_to: "owner",
    enqueued_at: queue.clock.now(), state: "queued", updated_at: queue.clock.now() });
  queue.store.mergeQueue.setLock({ driver_id: "driver-133", generation: 1, state: "running", heartbeat_at: queue.clock.now() });
  const selves: string[][] = [];
  const fake = deps({
    dispatch: async (c: Ctx) => { selves.push(c.self); return { run_id: "run_from_token" }; },
    wait: async () => ({ reports: [{ run_id: "run_from_token", status: "done" } as Report], pending: [] }),
  });
  await runQueueDriver(ctx, { driverId: "driver-133" }, fake);
  assert.deepEqual(selves[0], [process.execPath, realpathSync(stable)]);
});

test("#133: a worktree entry reached through a symlink still maps to the main checkout", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const main = queue.cfg.mainCheckout;
  const stable = `${main}/src/cli/main.ts`;
  mkdirSync(dirname(stable), { recursive: true });
  writeFileSync(stable, "");
  const elsewhere = tempDir("maestro-133-");
  mkdirSync(`${elsewhere}/src/cli`, { recursive: true });
  writeFileSync(`${elsewhere}/src/cli/main.ts`, "");
  mkdirSync(`${main}/.maestro/worktrees`, { recursive: true });
  symlinkSync(elsewhere, `${main}/.maestro/worktrees/linked`);
  const ctx = { ...context(project, queue), self: [process.execPath, `${main}/.maestro/worktrees/linked/src/cli/main.ts`] };
  assert.deepEqual(driverSelf(ctx), [process.execPath, realpathSync(stable)]);
});

test("#133: a mapped main-checkout entry that resolves back into a worktree is not stable", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const main = queue.cfg.mainCheckout;
  const entry = worktreeEntry(main);
  symlinkSync(dirname(dirname(entry)), `${main}/src`);
  const ctx = { ...context(project, queue), self: [process.execPath, entry] };
  assert.equal(driverSelf(ctx), undefined);
});

test("#133: a foreground driver from a worktree CLI is refused, since its loaded modules live in the worktree", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const main = queue.cfg.mainCheckout;
  mkdirSync(`${main}/src/cli`, { recursive: true });
  writeFileSync(`${main}/src/cli/main.ts`, "");
  const ctx = { ...context(project, queue), self: [process.execPath, worktreeEntry(main)] };
  const result = await ensureQueueDriver(ctx, deps(), { foreground: true });
  assert.equal(result.status, "manual");
  assert.match(String((result as { diagnostic?: string }).diagnostic), /foreground/);
  assert.equal(queue.store.mergeQueue.lock(), undefined);
});

test("a headless launch drops the prior pane so its later closure cannot condemn the new driver", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const base = context(project, queue);
  queue.store.mergeQueue.insert({ pr: 46, branch: "feature", worktree: `${queue.cfg.mainCheckout}/.maestro/worktrees/feature`, report_to: "owner", enqueued_at: queue.clock.now(), state: "queued", updated_at: queue.clock.now() });
  queue.store.mergeQueue.setLock({ state: "legacy", generation: 3, heartbeat_at: queue.clock.now(),
    pane_ref: { pane: "old" }, driver_pid: 40, driver_start: "start-40" });
  const fake = deps();
  assert.equal((await ensureQueueDriver(base, fake)).status, "started");
  assert.equal(queue.store.mergeQueue.lock()?.pane_ref, undefined);
  const ctx = { ...base, mux: { ...base.mux, alive: async () => false } } as Ctx;
  assert.equal((await queueDriverHealth(ctx, deps({ processAlive: async () => true }))).state, "running");
  assert.equal((await ensureQueueDriver(ctx, deps({ processAlive: async () => true }))).status, "running");
});

test("stale build relaunch hosts the new driver in a fresh queue pane", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  const worktree = `${queue.cfg.mainCheckout}/.maestro/worktrees/feature`;
  mkdirSync(worktree, { recursive: true });
  queue.store.mergeQueue.insert({ pr: 47, branch: "feature", worktree, report_to: "owner",
    enqueued_at: queue.clock.now(), state: "queued", updated_at: queue.clock.now() });
  queue.store.mergeQueue.setLock({ driver_id: "driver-a", generation: 1, state: "running", heartbeat_at: queue.clock.now(), pane_ref: { pane: "old" } });
  queue.mux.name = "herdr";
  queue.mux.findWorkspaceForCwd = async () => ({ session: null, workspace: "main" });
  const hosted: unknown[] = [];
  queue.mux.host = async opts => { hosted.push(opts.argv); return { pane: "new" }; };
  const { spawnDriver: _spawn, ...hostDeps } = deps({ staleCheck: () => "build changed", processAlive: async () => true,
    wait: async () => ({ reports: [{ run_id: "run_from_token", status: "done" } as Report], pending: [] }) });
  await runQueueDriver(ctx, { driverId: "driver-a" }, hostDeps);
  assert.equal(hosted.length, 1);
  assert.notEqual(queue.store.mergeQueue.lock()?.driver_id, "driver-a");
  assert.deepEqual(queue.store.mergeQueue.lock()?.pane_ref, { pane: "new" });
});

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.logAllRefUpdates=true", ...args], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
}

function gitWorktree(mainCheckout: string, name: string): string {
  // The project fixture is already a repository; the queue path checks need reflogs and a commit.
  if (spawnSync("git", ["-C", mainCheckout, "rev-parse", "--git-dir"]).status !== 0) git(mainCheckout, "init", "-q", "-b", "main");
  git(mainCheckout, "commit", "-q", "--allow-empty", "-m", name);
  const path = join(mainCheckout, ".maestro", "worktrees", name);
  git(mainCheckout, "worktree", "add", "-q", "-b", name, path);
  return realpathSync(path);
}

test("#173: a bounced entry's worktree is on the run allowlist so its re-enqueue is claimable", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  const ahead = gitWorktree(queue.cfg.mainCheckout, "fix-167");
  const bounced = gitWorktree(queue.cfg.mainCheckout, "fix-165");
  const now = queue.clock.now();
  const b = queue.store.mergeQueue.insert({ pr: 169, branch: "fix-165", worktree: bounced, report_to: "owner", enqueued_at: now, state: "queued", updated_at: now });
  queue.store.mergeQueue.cas(b.id, { state: "queued" }, { state: "bounced", reason: "QA red", updated_at: now });
  queue.store.mergeQueue.insert({ pr: 171, branch: "fix-167", worktree: ahead, report_to: "owner", enqueued_at: now + 1, state: "queued", updated_at: now });
  queue.store.mergeQueue.setLock({ driver_id: "driver-173", generation: 1, state: "running", heartbeat_at: now });
  const merge = (pr: number) => {
    for (const s of ["testing", "reviewing", "merging"] as const) transition(queue.store, queue.clock.now(), pr, s);
    transition(queue.store, queue.clock.now(), pr, "merged", { merge_sha: "sha" });
  };
  const claimed: Array<number | undefined> = [];
  const fake = deps({ wait: async () => {
    // The owner re-enqueues #169 while the first generation runs; it keeps its place at the head.
    if (!claimed.length) enqueueEntry(queue.store, queue.clock.now(), { pr: 169, branch: "fix-165", worktree: bounced, report_to: "owner" });
    const entry = claimNext(queue.store, queue.clock.now(), queue.store.mergeQueue.lock()?.run_allowlist ?? []);
    claimed.push(entry?.pr);
    if (entry) merge(entry.pr);
    return { reports: [{ run_id: "run_from_token", status: "done" } as Report], pending: [] };
  } });
  await runQueueDriver(ctx, { driverId: "driver-173" }, fake);
  assert.deepEqual((fake.dispatched[0] as { queueWorktrees: string[] }).queueWorktrees.sort(), [ahead, bounced].sort());
  assert.deepEqual(claimed, [169, 171]);
  assert.equal(queue.store.mergeQueue.latest(169)?.state, "merged");
  assert.equal(queue.store.mergeQueue.latest(171)?.state, "merged");
  assert.equal(queue.store.mergeQueue.lock()?.stalled_reason, undefined);
});

test("#173: a bounced entry whose worktree is gone or invalid stays off the allowlist without stalling", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  const live = `${queue.cfg.mainCheckout}/.maestro/worktrees/live`;
  mkdirSync(live, { recursive: true });
  const now = queue.clock.now();
  const gone = queue.store.mergeQueue.insert({ pr: 1, branch: "gone", worktree: `${queue.cfg.mainCheckout}/.maestro/worktrees/gone`, report_to: "owner", enqueued_at: now, state: "queued", updated_at: now });
  queue.store.mergeQueue.cas(gone.id, { state: "queued" }, { state: "bounced", reason: "abandoned", updated_at: now });
  queue.store.mergeQueue.insert({ pr: 2, branch: "live", worktree: live, report_to: "owner", enqueued_at: now + 1, state: "queued", updated_at: now });
  queue.store.mergeQueue.setLock({ driver_id: "driver-gone", generation: 1, state: "running", heartbeat_at: now });
  const fake = deps({ wait: async () => {
    queue.store.mergeQueue.cas(queue.store.mergeQueue.latest(2)!.id, { state: "queued" }, { state: "dequeued", updated_at: queue.clock.now() });
    return { reports: [{ run_id: "run_from_token", status: "done" } as Report], pending: [] };
  } });
  await runQueueDriver(ctx, { driverId: "driver-gone" }, fake);
  assert.deepEqual((fake.dispatched[0] as { queueWorktrees: string[] }).queueWorktrees, [realpathSync(live)]);
  assert.equal(queue.store.mergeQueue.lock()?.stalled_reason, undefined);
});

test("#173: drains that bounce or merge entries count as progress, so later queued work is not stalled", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  const now = queue.clock.now();
  for (const [i, name] of ["a", "b", "c"].entries()) {
    const wt = `${queue.cfg.mainCheckout}/.maestro/worktrees/${name}`;
    mkdirSync(wt, { recursive: true });
    queue.store.mergeQueue.insert({ pr: 10 + i, branch: name, worktree: wt, report_to: "owner", enqueued_at: now + i, state: "queued", updated_at: now });
  }
  // Each worker run handles one entry, then exits with work still queued: bounce, merge, merge.
  const outcomes = ["bounced", "merged", "merged"];
  const fake = deps({ wait: async () => {
    const entry = claimNext(queue.store, queue.clock.now(), queue.store.mergeQueue.lock()?.run_allowlist ?? [])!;
    if (outcomes.shift() === "bounced") transition(queue.store, queue.clock.now(), entry.pr, "bounced", { reason: "red" });
    else {
      for (const s of ["testing", "reviewing", "merging"] as const) transition(queue.store, queue.clock.now(), entry.pr, s);
      transition(queue.store, queue.clock.now(), entry.pr, "merged", { merge_sha: "sha" });
    }
    return { reports: [{ run_id: "run_from_token", status: "done" } as Report], pending: [] };
  } });
  queue.store.mergeQueue.setLock({ driver_id: "driver-progress", generation: 1, state: "running", heartbeat_at: now });
  await runQueueDriver(ctx, { driverId: "driver-progress" }, fake);
  assert.equal(fake.dispatched.length, 3);
  assert.deepEqual([10, 11, 12].map(pr => queue.store.mergeQueue.latest(pr)?.state), ["bounced", "merged", "merged"]);
  assert.equal(queue.store.mergeQueue.lock()?.stalled_reason, undefined);
});

test("#173: unrelated enqueues behind a stuck head do not mask a drain without progress", async t => {
  const project = makeProject();
  const queue = createFakeQueue();
  t.after(() => { project.store.close(); queue.close(); });
  const ctx = context(project, queue);
  const root = `${queue.cfg.mainCheckout}/.maestro/worktrees`;
  mkdirSync(`${root}/stuck`, { recursive: true });
  queue.store.mergeQueue.insert({ pr: 1, branch: "stuck", worktree: `${root}/stuck`, report_to: "owner", enqueued_at: queue.clock.now(), state: "queued", updated_at: queue.clock.now() });
  queue.store.mergeQueue.setLock({ driver_id: "driver-stuck-head", generation: 1, state: "running", heartbeat_at: queue.clock.now() });
  let pr = 100;
  // Every run claims the head, times out on it, and a new unrelated PR arrives meanwhile.
  const fake = deps({ wait: async () => {
    claimNext(queue.store, queue.clock.now(), queue.store.mergeQueue.lock()?.run_allowlist ?? []);
    mkdirSync(`${root}/new-${pr}`, { recursive: true });
    enqueueEntry(queue.store, queue.clock.now() + pr, { pr, branch: `new-${pr}`, worktree: `${root}/new-${pr}`, report_to: "owner" });
    pr++;
    return { reports: [{ run_id: "run_from_token", status: "timeout" } as Report], pending: [] };
  } });
  await runQueueDriver(ctx, { driverId: "driver-stuck-head" }, fake);
  assert.equal(fake.dispatched.length, 2);
  assert.equal(queue.store.mergeQueue.lock()?.stalled_reason, "repeated drain without progress");
});

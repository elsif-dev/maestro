import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fakeClock, makeProject, until, inertMux } from "../helpers/project.ts";
import { procStart } from "../../src/runner/procs.ts";
import type { Run } from "../../src/store/store.ts";

const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
const mounts = "rootfs / ext4 rw 0 0\n/dev/sda1 /tmp ext4 rw 0 0\n";

function deps(env: Record<string, string>, now: () => number, extra: Record<string, unknown> = {}) {
  return {
    env, homedir: () => env.HOME!, now, procStart, bootId: () => bootId, readMounts: () => mounts,
    fits: (live: { width: number }[], request: { width: number }, cap: number | undefined) =>
      cap === undefined || live.reduce((sum, row) => sum + row.width, 0) + request.width <= cap,
    hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 },
    ...extra,
  };
}

async function fixture(id: string, clock: ReturnType<typeof fakeClock>, mux?: ReturnType<typeof inertMux>, waitMs = 0) {
  const { leaseDbPath } = await import("../../src/config/home.ts");
  const lease = await import("../../src/lease/db.ts");
  const p = makeProject();
  p.bin("worker", { stdout: "" });
  const ctx = p.ctx({ now: clock.now, ...(mux === undefined ? {} : { mux }) });
  ctx.env.MAESTRO_LEASE_CAPACITY = "1";
  Object.assign(ctx.cfg, { leaseCapacity: 1 });
  const t0 = clock.now() - waitMs;
  const deadline = t0 + 60_000;
  const dbPath = leaseDbPath(ctx.env, () => ctx.env.HOME!);
  const d = deps(ctx.env, clock.now);
  Object.assign(ctx, { leaseDeps: d });
  lease.openLease(dbPath, d as never);
  writeFileSync(join(p.runsDir, `${id}.brief.md`), "brief");
  p.store.insertRun({ id, role: "explorer", requested_tier: "free-cloud", label: "", tags: {},
    brief_path: join(p.runsDir, `${id}.brief.md`), checkout: p.root, cwd: p.root, timeout_s: 60,
    deadline_at: undefined, created_at: t0, status: "waiting_lease", lease_wait_ms: 0,
    lease_deadline_remaining_ms: 60_000, lease_wait_started_at: t0, lease_wait_until: deadline,
  } as never);
  p.store.insertAttempt({ run_id: id, n: 1, tier: "free-cloud", runtime: "opencode", model: "m",
    argv: [join(p.binDir, "worker")], env: { ...ctx.env }, mux: "none", log_path: join(p.runsDir, `${id}.1.jsonl`) });
  return { p, ctx, clock, dbPath, deps: d, lease };
}

function request(runId: string, holderPid: number, proof: string, waitUntil: number | null = null) {
  return {
    runId, attemptN: 1, checkout: "/tmp/checkout", commands: [{ kind: "setup" as const, command: "sleep 120" }],
    width: 1, rssBytes: 0, priority: 0,
    holder: { pid: holderPid, start: procStart(holderPid)!, bootId }, proof, waitUntil,
  };
}

async function occupyAndQueue(f: Awaited<ReturnType<typeof fixture>>, id: string, holderPid: number, waitUntil: number) {
  const blockerId = `${id}-blocker`;
  const blockerProof = `${id}-blocker-proof`;
  const blocker = f.lease.admit(f.dbPath, f.deps as never, request(blockerId, process.pid, blockerProof), 1);
  assert.equal(blocker.ok, "granted");
  const proof = `${id}-proof`;
  const queued = f.lease.admit(f.dbPath, f.deps as never, request(id, holderPid, proof, waitUntil), 1);
  assert.equal(queued.ok, "queued");
  return { blockerId, blockerProof, proof, id: queued.id };
}

// The child runner adopts the grant, runs the instant fake worker and releases the prefix
// row within a few ms, so a "granted to the child" snapshot is easy to miss under load
// (#226). Adoption is proven either by that snapshot or, once the row is gone, by the
// runner having spawned the worker, which it only does after a successful adopt.
async function waitForChildAdoption(f: Awaited<ReturnType<typeof fixture>>, id: string) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const row = f.lease.readPrefixRow(f.dbPath, f.deps as never, id, 1);
    if (row?.state === "granted" && row.holderPid !== process.pid) return;
    if (!row) {
      const attempt = f.p.store.getAttempt(id, 1);
      assert.notEqual(attempt?.stop_reason, "lease lost", "the runner failed to adopt the lease");
      if (attempt?.pid !== undefined) return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("worker did not adopt the lease within five real seconds");
}

async function advanceAfterAdoption(f: Awaited<ReturnType<typeof fixture>>, id: string, clock: ReturnType<typeof fakeClock>, ms: number) {
  const row = f.lease.readPrefixRow(f.dbPath, f.deps as never, id, 1);
  if (row?.state === "granted" && row.holderPid === process.pid) await waitForChildAdoption(f, id);
  clock.advance(ms);
}

test("F1 S7 deadline begins at grant and wait is excluded from duration", async () => {
  const clock = fakeClock();
  const id = "lease-s7";
  const f = await fixture(id, clock, undefined, 2_000);
  const t0 = f.p.store.getRun(id)!.lease_wait_started_at!;
  const rows = await occupyAndQueue(f, id, process.pid, f.p.store.getRun(id)!.lease_wait_until!);
  let grantAt: number | undefined;
  const { leaseWait } = await import("../../src/lease/wait.ts");

  await leaseWait(f.ctx, id, { sleep: async (ms) => {
    await advanceAfterAdoption(f, id, clock, ms);
    f.lease.release(f.dbPath, f.deps as never, rows.blockerProof);
    grantAt ??= clock.now();
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  } });
  const run = f.p.store.getRun(id)! as Run & {
    lease_wait_ms: number; lease_wait_until: number | null; lease_wait_started_at: number | null;
  };
  const attempt = f.p.store.getAttempt(id, 1)!;
  const waitMs = grantAt! - t0;

  assert.equal(run.deadline_at, grantAt! + run.timeout_s * 1000);
  assert.equal(run.lease_wait_ms, waitMs);
  assert.equal(run.lease_wait_started_at ?? null, null);
  assert.equal(run.lease_wait_until ?? null, null);
  assert.equal(attempt.launched_at !== undefined, true);
  assert.equal(run.status, "pending");
});

test("F2 S22 status and wait keep the F1 waiting shape", async () => {
  const { status } = await import("../../src/dispatch/status.ts");
  const { wait } = await import("../../src/dispatch/wait.ts");
  const clock = fakeClock();
  const f = await fixture("f2-s22-wait", clock);
  const rows = await occupyAndQueue(f, "f2-s22-wait", process.pid, f.p.store.getRun("f2-s22-wait")!.lease_wait_until!);

  const [row] = await status(f.ctx, { ids: ["f2-s22-wait"] });
  assert.equal(row?.status, "waiting_lease");
  assert.equal(row?.lease_position, 1);
  assert.equal(typeof row?.lease_wait_s, "number");
  assert.equal("load1" in (row ?? {}), false);
  assert.equal("freeMemBytes" in (row ?? {}), false);
  assert.equal("cpu" in (row ?? {}), false);
  assert.equal("memory" in (row ?? {}), false);
  assert.equal("threshold" in (row ?? {}), false);
  assert.equal("probe_error" in (row ?? {}), false);

  const waiting = wait(f.ctx, ["f2-s22-wait"], 2, { tasks: false });
  clock.advance(2_000);
  const result = await waiting;
  assert.deepEqual(result, { reports: [], pending: ["f2-s22-wait"], questions: [], tasks: [] });
  f.lease.release(f.dbPath, f.deps as never, rows.proof);
  f.lease.release(f.dbPath, f.deps as never, rows.blockerProof);
});

test("F1 S11 transient busy poll keeps waiting", async () => {
  const clock = fakeClock();
  const id = "lease-s11-busy";
  const f = await fixture(id, clock);
  const rows = await occupyAndQueue(f, id, process.pid, f.p.store.getRun(id)!.lease_wait_until!);
  const blocker = new DatabaseSync(f.dbPath, { timeout: 0 });
  blocker.exec("BEGIN IMMEDIATE");
  let retryTicks = 0;
  f.deps.now = () => {
    clock.advance(50);
    retryTicks++;
    if (retryTicks === 3) { blocker.exec("ROLLBACK"); blocker.close(); }
    return clock.now();
  };
  let freedCapacity = false;
  const { leaseWait } = await import("../../src/lease/wait.ts");
  try {
    await leaseWait(f.ctx, id, { sleep: async (ms) => {
      await advanceAfterAdoption(f, id, clock, ms);
      if (!freedCapacity) {
        freedCapacity = true;
        f.lease.release(f.dbPath, f.deps as never, rows.blockerProof);
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    } });
  } finally {
    try { blocker.exec("ROLLBACK"); } catch { /* already released by the retry clock */ }
    try { blocker.close(); } catch { /* already closed by the retry clock */ }
  }
  const run = f.p.store.getRun(id)!;
  const attempt = f.p.store.getAttempt(id, 1)!;
  assert.ok(retryTicks >= 3, "the lease DB retried the real busy transaction");
  assert.equal(run.status, "pending");
  assert.ok(attempt.launched_at !== undefined);
  assert.equal(attempt.stop_reason, undefined);
  const row = f.lease.readPrefixRow(f.dbPath, f.deps as never, id, 1);
  assert.ok(!row || row.state === "granted", "the adopted runner owns the grant until its prefix releases it");
});

test("F1 S11 startup barrier requires the child's holder identity", async () => {
  const { spawn } = await import("node:child_process");
  const clock = fakeClock();
  const mux = inertMux();
  const id = "lease-s11-barrier";
  const f = await fixture(id, clock, mux);
  const holder = spawn("sleep", ["30"]);
  try {
    await new Promise<void>((resolve) => holder.once("spawn", resolve));
    const rows = await occupyAndQueue(f, id, holder.pid!, f.p.store.getRun(id)!.lease_wait_until!);
    f.lease.release(f.dbPath, f.deps as never, rows.blockerProof);
    const original = f.lease.readPrefixRow(f.dbPath, f.deps as never, id, 1)!;
    const startedAt = clock.now();
    const originalWaitUntil = f.p.store.getRun(id)!.lease_wait_until;
    const { leaseWait } = await import("../../src/lease/wait.ts");
    await leaseWait(f.ctx, id, { sleep: async (ms) => { clock.advance(ms); } });

    const run = f.p.store.getRun(id)!;
    const attempt = f.p.store.getAttempt(id, 1)!;
    const row = f.lease.readPrefixRow(f.dbPath, f.deps as never, id, 1);
    assert.ok(clock.now() - startedAt >= 5_000);
    assert.equal(run.status, "waiting_lease");
    assert.equal(run.deadline_at, undefined);
    assert.equal(run.lease_wait_ms, 0);
    assert.equal(run.lease_wait_until, originalWaitUntil);
    assert.equal(attempt.launched_at, undefined);
    assert.equal(attempt.exit_code, undefined);
    assert.notEqual(run.lease_wait_started_at ?? null, null);
    assert.deepEqual(row, original, "startup timeout leaves the queue row unchanged");
    assert.equal(mux.hosts.length, 0);
  } finally {
    holder.kill("SIGKILL");
  }
});

test("F1 S11 attempt credentials come from the prefix row and waiter env stays clean", async () => {
  const clock = fakeClock();
  const id = "lease-s11-env";
  const f = await fixture(id, clock);
  const cap = f.lease.admit(f.dbPath, f.deps as never, request(id, process.pid, "row-proof"), 1);
  assert.equal(cap.ok, "granted");
  const row = f.lease.readPrefixRow(f.dbPath, f.deps as never, id, 1)!;
  const { leaseWait } = await import("../../src/lease/wait.ts");

  await leaseWait(f.ctx, id, { sleep: async (ms) => {
    clock.advance(ms);
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  } });
  const attempt = f.p.store.getAttempt(id, 1)!;

  assert.equal(attempt.env.MAESTRO_LEASE_ID, String(row.id));
  assert.equal(attempt.env.MAESTRO_LEASE_PROOF, row.proof);
  assert.equal("MAESTRO_LEASE_ID" in f.ctx.env, false);
  assert.equal("MAESTRO_LEASE_PROOF" in f.ctx.env, false);
});

test("F1 S11 host failure releases the grant and concludes without hanging", async () => {
  const clock = fakeClock();
  const mux = inertMux();
  mux.host = async () => { throw new Error("host refused"); };
  const id = "lease-host-failure";
  const f = await fixture(id, clock, mux);
  const granted = f.lease.admit(f.dbPath, f.deps as never, request(id, process.pid, "host-failure-proof"), 1);
  assert.equal(granted.ok, "granted");
  const { leaseWait } = await import("../../src/lease/wait.ts");

  await leaseWait(f.ctx, id, { sleep: async (ms) => { clock.advance(ms); } });

  const run = f.p.store.getRun(id)!;
  assert.equal(run.status, "error");
  assert.ok(run.concluded_at !== undefined);
  assert.equal(f.lease.readPrefixRow(f.dbPath, f.deps as never, id, 1), undefined);
});

test("F1 S11 an already-granted row is hosted after its wait bound", async () => {
  const clock = fakeClock();
  const mux = inertMux();
  const id = "lease-granted-after-bound";
  const f = await fixture(id, clock, mux);
  const waitUntil = clock.now() - 1;
  f.p.store.casRun(id, {}, { lease_wait_until: waitUntil });
  const granted = f.lease.admit(f.dbPath, f.deps as never, request(id, process.pid, "late-grant-proof", waitUntil), 1);
  assert.equal(granted.ok, "granted");
  const { leaseWait } = await import("../../src/lease/wait.ts");

  await leaseWait(f.ctx, id, { sleep: async (ms) => { clock.advance(ms); } });

  assert.equal(mux.hosts.length, 1);
  assert.ok(f.p.store.getAttempt(id, 1)!.launched_at !== undefined);
});

for (const [label, stopRead] of [["after grant", 1], ["just before host", 2]] as const) {
  test(`F1 S11 stop recheck ${label} releases the row and skips hosting`, async () => {
    const clock = fakeClock();
    const mux = inertMux();
    const id = `lease-s11-stop-${stopRead}`;
    const f = await fixture(id, clock, mux);
    const rows = await occupyAndQueue(f, id, process.pid, f.p.store.getRun(id)!.lease_wait_until!);
    let afterGrantReads = 0;
    const originalGetAttempt = f.p.store.getAttempt.bind(f.p.store);
    const store = Object.create(f.p.store) as typeof f.p.store;
    store.getAttempt = ((runId: string, n: number) => {
      const granted = f.lease.readPrefixRow(f.dbPath, f.deps as never, id, 1)?.state === "granted";
      if (runId === id && granted) {
        afterGrantReads++;
        if (afterGrantReads === stopRead) {
          f.p.store.casAttempt(id, n, { stop_requested_at: undefined }, { stop_requested_at: clock.now(), stop_reason: "stop" });
        }
      }
      return originalGetAttempt(runId, n);
    }) as typeof store.getAttempt;
    const ctx = { ...f.ctx, store };
    const { leaseWait } = await import("../../src/lease/wait.ts");
    await leaseWait(ctx as never, id, { sleep: async (ms) => {
      clock.advance(ms);
      f.lease.release(f.dbPath, f.deps as never, rows.blockerProof);
    } });

    const run = f.p.store.getRun(id)!;
    const attempt = f.p.store.getAttempt(id, 1)!;
    assert.ok(afterGrantReads >= stopRead);
    assert.notEqual(attempt.stop_requested_at, undefined);
    assert.equal(attempt.launched_at, undefined);
    assert.equal(attempt.exit_code, undefined);
    assert.equal(run.status, "waiting_lease");
    assert.equal(run.lease_wait_until ?? null, null);
    assert.equal(run.lease_wait_started_at ?? null, null);
    assert.equal(f.lease.readPrefixRow(f.dbPath, f.deps as never, id, 1), undefined);
    assert.equal(mux.hosts.length, 0);
  });
}

test("F7 S3 explicit lease wait stays pending after timeout and never-started thresholds", async () => {
  const clock = fakeClock();
  const f = await fixture("f7-s3-wait", clock);
  const run = f.p.store.getRun("f7-s3-wait")!;
  f.p.store.casRun(run.id, { status: "waiting_lease" }, { status: "running", deadline_at: clock.now() - 61_000 });
  f.p.store.casAttempt(run.id, 1, {}, { launched_at: clock.now() - 70_000, pid: process.pid });
  const blocker = f.lease.admit(f.dbPath, f.deps as never, request("f7-blocker", process.pid, "f7-blocker"), 1);
  assert.equal(blocker.ok, "granted");
  const { admitExplicit } = f.lease;
  const queued = admitExplicit(f.dbPath, f.deps as never, {
    ownerKey: "f7-s3-owner", checkout: f.p.root, command: "heavy command", commands: [{ kind: "explicit", command: "heavy command" }],
    width: 1, rssBytes: 0, priority: 0, runId: run.id, attemptN: 1,
    holder: { pid: process.pid, start: procStart(process.pid)!, bootId }, proof: "f7-s3-proof", waitUntil: null,
  }, 1);
  assert.equal(queued.ok, "queued");
  const result = await (await import("../../src/dispatch/wait.ts")).wait({ ...f.ctx, now: () => clock.now() } as never,
    [run.id], 0, { tasks: false });
  assert.deepEqual(result.pending, [run.id]);
  assert.deepEqual(result.reports, []);
  assert.equal("remaining_s" in result, false);
  assert.equal(f.p.store.getAttempt(run.id, 1)?.stop_requested_at, undefined,
    "a live explicit lease must keep wait from requesting a timeout stop");
});

test("F7 S4 prefix waiting_lease stays on the F1 path", async () => {
  const clock = fakeClock();
  const f = await fixture("f7-s4-prefix-wait", clock);
  const row = f.p.store.getRun("f7-s4-prefix-wait")!;
  const existing = f.lease.admit(f.dbPath, f.deps as never, request("f7-prefix-blocker", process.pid, "f7-prefix-blocker"), 1);
  assert.equal(existing.ok, "granted");
  const explicit = f.lease.admitExplicit(f.dbPath, f.deps as never, {
    ownerKey: "f7-s4-owner", checkout: f.p.root, command: "explicit", commands: [{ kind: "explicit", command: "explicit" }],
    width: 1, rssBytes: 0, priority: 0, runId: row.id, attemptN: 1,
    holder: { pid: process.pid, start: procStart(process.pid)!, bootId }, proof: "f7-s4-proof", waitUntil: null,
  }, 1);
  assert.equal(explicit.ok, "queued");
  const result = await (await import("../../src/dispatch/wait.ts")).wait(f.ctx as never, [row.id], 0, { tasks: false });
  assert.deepEqual(result.pending, [row.id]);
  assert.equal(f.p.store.getRun(row.id)?.status, "waiting_lease");
  assert.equal(f.p.store.getAttempt(row.id, 1)?.launched_at, undefined);
  assert.ok(f.lease.readPrefixRow(f.dbPath, f.deps as never, row.id, 1), "the prefix branch still calls ensureWaiter");

  const hostedId = "f7-s4-hosted-wait";
  const briefPath = join(f.p.runsDir, `${hostedId}.brief.md`);
  writeFileSync(briefPath, "brief");
  f.p.store.insertRun({ id: hostedId, role: "explorer", requested_tier: "free-cloud", label: "", tags: {},
    brief_path: briefPath, checkout: f.p.root, cwd: f.p.root, timeout_s: 60, deadline_at: clock.now() - 1,
    created_at: clock.now() - 5_000, status: "running" });
  f.p.store.insertAttempt({ run_id: hostedId, n: 1, tier: "free-cloud", runtime: "opencode", model: "m", argv: [], env: {},
    mux: "none", launched_at: clock.now() - 4_000, pid: process.pid, log_path: join(f.p.runsDir, `${hostedId}.1.jsonl`) } as never);
  const hostedLease = f.lease.admitExplicit(f.dbPath, f.deps as never, {
    ownerKey: "f7-s4-hosted-owner", checkout: f.p.root, command: "hosted", commands: [{ kind: "explicit", command: "hosted" }],
    width: 1, rssBytes: 0, priority: 0, runId: hostedId, attemptN: 1,
    holder: { pid: process.pid, start: procStart(process.pid)!, bootId }, proof: "f7-s4-hosted-proof", waitUntil: null,
  }, 1);
  assert.equal(hostedLease.ok, "queued");
  const hostedResult = await (await import("../../src/dispatch/wait.ts")).wait(f.ctx as never, [hostedId], 0, { tasks: false });
  assert.deepEqual(hostedResult.pending, [hostedId]);
  assert.deepEqual(hostedResult.reports, []);
  assert.equal(f.p.store.getAttempt(hostedId, 1)?.stop_requested_at, undefined,
    "the live hosted explicit row keeps wait pending past its stored deadline");
  assert.equal(f.lease.readPrefixRow(f.dbPath, f.deps as never, hostedId, 1), undefined,
    "the hosted explicit path must not call ensureWaiter");
});

test("F7 S8 a lease snapshot failure does not pause the hosted deadline", async () => {
  const clock = fakeClock();
  const f = await fixture("f7-s8-wait", clock);
  const run = f.p.store.getRun("f7-s8-wait")!;
  f.p.store.casRun(run.id, { status: "waiting_lease" }, { status: "running", deadline_at: clock.now() - 1 });
  f.p.store.casAttempt(run.id, 1, {}, { launched_at: clock.now() - 1_000, pid: process.pid });
  writeFileSync(f.dbPath, "corrupt lease database");
  const result = await (await import("../../src/dispatch/wait.ts")).wait({ ...f.ctx, now: () => clock.now() } as never,
    [run.id], 0, { tasks: false });
  assert.deepEqual(result.reports, []);
  assert.notEqual(f.p.store.getAttempt(run.id, 1)?.stop_requested_at, undefined,
    "the stored deadline still applies when lease visibility is unavailable");
});

test("F7 S6 controller and dead holder leave the hosted run alone", async () => {
  const clock = fakeClock();
  const f = await fixture("f7-s6-dead-wait", clock);
  const run = f.p.store.getRun("f7-s6-dead-wait")!;
  f.p.store.casRun(run.id, { status: "waiting_lease" }, { status: "running", deadline_at: clock.now() - 1 });
  f.p.store.casAttempt(run.id, 1, {}, { launched_at: clock.now() - 1_000, pid: process.pid });
  const liveBlocker = f.lease.admitExplicit(f.dbPath, f.deps as never, {
    ownerKey: "f7-s6-controller", checkout: f.p.root, command: "block", commands: [{ kind: "explicit", command: "block" }],
    width: 1, rssBytes: 0, priority: 0, runId: null, attemptN: null,
    holder: { pid: process.pid, start: procStart(process.pid)!, bootId }, proof: "f7-s6-controller-proof", waitUntil: null,
  }, 1);
  assert.equal(liveBlocker.ok, "granted");
  const deadDeps = deps(f.ctx.env, clock.now, { procStart: () => null });
  f.lease.admitExplicit(f.dbPath, f.deps as never, {
    ownerKey: "f7-s6-dead-owner", checkout: f.p.root, command: "explicit", commands: [{ kind: "explicit", command: "explicit" }],
    width: 1, rssBytes: 0, priority: 0, runId: run.id, attemptN: 1,
    holder: { pid: 424242, start: "dead", bootId }, proof: "f7-s6-dead-proof", waitUntil: null,
  }, 1);
  const result = await (await import("../../src/dispatch/wait.ts")).wait({ ...f.ctx, now: () => clock.now(), leaseDeps: deadDeps } as never,
    [run.id], 0, { tasks: false });
  assert.deepEqual(result.pending, [run.id]);
  assert.notEqual(f.p.store.getAttempt(run.id, 1)?.stop_requested_at, undefined,
    "a dead explicit holder does not pause the stored deadline");
  assert.equal(f.lease.readPrefixRow(f.dbPath, f.deps as never, run.id, 1), undefined,
    "a hosted dead-holder poll does not call ensureWaiter");

  const hostedId = "f7-s6-live-wait";
  const briefPath = join(f.p.runsDir, `${hostedId}.brief.md`);
  writeFileSync(briefPath, "brief");
  f.p.store.insertRun({ id: hostedId, role: "explorer", requested_tier: "free-cloud", label: "", tags: {},
    brief_path: briefPath, checkout: f.p.root, cwd: f.p.root, timeout_s: 60, deadline_at: clock.now() - 1,
    created_at: clock.now() - 5_000, status: "running" });
  f.p.store.insertAttempt({ run_id: hostedId, n: 1, tier: "free-cloud", runtime: "opencode", model: "m", argv: [], env: {},
    mux: "none", launched_at: clock.now() - 4_000, pid: process.pid, log_path: join(f.p.runsDir, `${hostedId}.1.jsonl`) } as never);
  const live = f.lease.admitExplicit(f.dbPath, f.deps as never, {
    ownerKey: "f7-s6-live-owner", checkout: f.p.root, command: "live", commands: [{ kind: "explicit", command: "live" }],
    width: 1, rssBytes: 0, priority: 0, runId: hostedId, attemptN: 1,
    holder: { pid: process.pid, start: procStart(process.pid)!, bootId }, proof: "f7-s6-live-proof", waitUntil: null,
  }, 1);
  assert.equal(live.ok, "queued");
  const liveResult = await (await import("../../src/dispatch/wait.ts")).wait(f.ctx as never, [hostedId], 0, { tasks: false });
  assert.deepEqual(liveResult.pending, [hostedId]);
  assert.deepEqual(liveResult.reports, []);
  assert.equal(f.p.store.getAttempt(hostedId, 1)?.stop_requested_at, undefined,
    "the live hosted explicit row keeps wait pending past its stored deadline");
  assert.equal(f.lease.readPrefixRow(f.dbPath, f.deps as never, hostedId, 1), undefined,
    "the hosted explicit path must not call ensureWaiter");
});

test("F7 S5 terminal explicit lease states leave wait pending without receipts", async () => {
  for (const action of ["grant", "release", "cancel", "expiry", "reclaim"] as const) {
    const clock = fakeClock();
    const f = await fixture(`f7-s5-${action}-wait`, clock);
    const id = `f7-s5-${action}-wait`;
    f.p.store.casRun(id, { status: "waiting_lease" }, { status: "running", deadline_at: clock.now() + 60_000 });
    f.p.store.casAttempt(id, 1, {}, { launched_at: clock.now() - 1_000, pid: process.pid });
    const blocker = f.lease.admitExplicit(f.dbPath, f.deps as never, {
      ownerKey: `${id}-blocker`, checkout: f.p.root, command: "block", commands: [{ kind: "explicit", command: "block" }],
      width: 1, rssBytes: 0, priority: 0, runId: null, attemptN: null,
      holder: { pid: process.pid, start: procStart(process.pid)!, bootId }, proof: `${id}-blocker-proof`, waitUntil: null,
    }, 1);
    assert.equal(blocker.ok, "granted");
    const queued = f.lease.admitExplicit(f.dbPath, f.deps as never, {
      ownerKey: `${id}-owner`, checkout: f.p.root, command: "work", commands: [{ kind: "explicit", command: "work" }],
      width: 1, rssBytes: 0, priority: 0, runId: id, attemptN: 1,
      holder: { pid: process.pid, start: procStart(process.pid)!, bootId }, proof: `${id}-proof`,
      waitUntil: action === "expiry" ? clock.now() + 1 : null,
    }, 1);
    assert.equal(queued.ok, "queued");
    if (action === "grant" || action === "release") {
      f.lease.releaseExplicit(f.dbPath, f.deps as never, blocker.id, `${id}-blocker`, 1);
      assert.equal(f.lease.pollExplicit(f.dbPath, f.deps as never, queued.id, `${id}-owner`, 1).ok, "granted");
      if (action === "release") f.lease.releaseExplicit(f.dbPath, f.deps as never, queued.id, `${id}-owner`, 1);
    } else if (action === "cancel") {
      f.lease.cancelExplicit(f.dbPath, f.deps as never, queued.id, `${id}-owner`, 1);
    } else if (action === "expiry") {
      clock.advance(2);
      assert.equal(f.lease.pollExplicit(f.dbPath, f.deps as never, queued.id, `${id}-owner`, 1).ok, "receipt");
    } else {
      const dead = deps(f.ctx.env, clock.now, { procStart: () => null });
      assert.equal(f.lease.pollExplicit(f.dbPath, dead as never, queued.id, `${id}-owner`, 1).ok, "receipt");
    }
    const result = await (await import("../../src/dispatch/wait.ts")).wait(f.ctx as never, [id], 0, { tasks: false });
    assert.deepEqual(result.pending, [id]);
    assert.deepEqual(result.reports, []);
    assert.equal("lease_receipt" in result, false);
    f.p.store.close();
  }
});

test("F7 S10 conclude flushes the open pause before building the report and finish never reopens", async () => {
  const pause = await import("../../src/lease/pause.ts");
  const clock = fakeClock();
  const f = await fixture("f7-s10-conclude", clock);
  const id = "f7-s10-conclude";
  const createdAt = clock.now() - 5_000;
  f.p.store.casRun(id, { status: "waiting_lease" }, {
    status: "running", created_at: createdAt, deadline_at: clock.now() + 60_000,
    lease_wait_ms: 0, lease_wait_started_at: clock.now() - 1_000,
    lease_pause_attempt_n: 1, lease_pause_accounted_until: null,
  } as never);
  f.p.store.casAttempt(id, 1, {}, { launched_at: createdAt, started_at: createdAt, ended_at: clock.now(), exit_code: 0 });
  const result = await (await import("../../src/dispatch/wait.ts")).wait(f.ctx as never, [id], 0, { tasks: false });
  assert.equal(result.reports[0]?.duration_s, 4);
  assert.equal(f.p.store.getRun(id)?.lease_wait_ms, 1_000);
  assert.equal(f.p.store.getRun(id)?.lease_wait_started_at ?? null, null);

  const row = { run_id: id, attempt_n: 1, checkout: f.p.root, commands: [], width: 1, rss_bytes: 0,
    state: "queued", priority: 0, kind: "explicit", enqueued_at: clock.now() - 2_000,
    granted_at: null, holder_pid: process.pid, position: 1 };
  const closed = f.p.store.getRun(id)!;
  pause.accountExplicitPause(f.p.store, id, 1, { rows: [row], head: row, earliestEnqueuedAt: row.enqueued_at }, clock.now(), { finish: true });
  assert.equal(f.p.store.getRun(id)?.lease_wait_started_at ?? null, closed.lease_wait_started_at ?? null);
  assert.equal(f.p.store.getRun(id)?.lease_wait_ms, closed.lease_wait_ms,
    "finish with a queued snapshot must not open a new pause after the close");
});

test("F1 S15 max wait from enqueue and terminal report", async () => {
  const clock = fakeClock();
  const id = "lease-s15";
  const f = await fixture(id, clock);
  const currentBound = f.p.store.getRun(id)!.lease_wait_until!;
  const originalBound = f.p.store.getRun(id)!.lease_wait_started_at! + 1_000;
  f.p.store.casRun(id, { lease_wait_until: currentBound }, { lease_wait_until: originalBound } as never);
  await occupyAndQueue(f, id, process.pid, originalBound);
  Object.assign(f.ctx.cfg, { lease_max_wait_s: 100 }); // a later config change must not move the stored bound
  const { leaseWait } = await import("../../src/lease/wait.ts");

  await leaseWait(f.ctx, id, { sleep: async (ms) => { clock.advance(ms); } });

  const run = f.p.store.getRun(id)! as Run & { lease_wait_ms: number; lease_wait_until: number | null };
  const attempt = f.p.store.getAttempt(id, 1)!;
  const report = run.report as { status: string; result: string; duration_s: number; lease_wait_s: number };
  assert.equal(run.status, "error");
  assert.equal(run.lease_wait_until ?? null, null);
  assert.ok(run.lease_wait_ms >= 1_000 && run.lease_wait_ms < 1_200);
  assert.equal(attempt.stop_reason, "lease wait exceeded");
  assert.equal(report.status, "error");
  assert.equal(report.result, "lease wait exceeded");
  assert.equal(report.lease_wait_s, Math.round(run.lease_wait_ms / 100) / 10);
  assert.equal(report.duration_s,
    Math.max(0, Math.round(((attempt.ended_at ?? clock.now()) - run.created_at - run.lease_wait_ms) / 100) / 10));
  assert.equal(f.lease.readPrefixRow(f.dbPath, f.deps as never, id, 1), undefined);
});

test("#204 recovery of a pending, unlaunched lease run re-arms its bookkeeping so a queued re-admission can be granted", async () => {
  const clock = fakeClock();
  const id = "lease-204";
  const f = await fixture(id, clock);
  f.ctx.cfg.roles.explorer!.prepare = ["sleep 120"];
  // The state a dispatcher leaves when it dies between the immediate grant and hostAttempt.
  const staleDeadline = clock.now() + 60_000;
  assert.equal(f.p.store.casRun(id, {}, { status: "pending", deadline_at: staleDeadline, lease_wait_ms: 1_234,
    lease_wait_started_at: null, lease_wait_until: null, lease_deadline_remaining_ms: null }), true);
  const blocker = f.lease.admit(f.dbPath, f.deps as never, request(`${id}-blocker`, process.pid, `${id}-blocker-proof`), 1);
  assert.equal(blocker.ok, "granted");
  clock.advance(5_000);

  const { leaseThenHost } = await import("../../src/lease/gate.ts");
  const ctx = { ...f.ctx, spawnWaiter: async () => ({ pid: process.pid }) } as typeof f.ctx;
  const admission = await leaseThenHost(ctx, f.p.store.getRun(id)!, f.p.store.getAttempt(id, 1)!);
  assert.equal(admission.queued, true);
  const rearmed = f.p.store.getRun(id)!;
  assert.equal(rearmed.status, "waiting_lease");
  assert.equal(rearmed.deadline_at, undefined);
  assert.equal(rearmed.lease_wait_ms, 1_234);
  assert.equal(rearmed.lease_wait_started_at, clock.now());

  let grantAt: number | undefined;
  let ticks = 0;
  const { leaseWait } = await import("../../src/lease/wait.ts");
  await leaseWait(f.ctx, id, { sleep: async (ms) => {
    if (++ticks > 200) throw new Error("lease waiter never transitioned after grant");
    await advanceAfterAdoption(f, id, clock, ms);
    f.lease.release(f.dbPath, f.deps as never, `${id}-blocker-proof`);
    grantAt ??= clock.now();
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  } });
  const run = f.p.store.getRun(id)!;
  assert.equal(run.status, "pending");
  assert.equal(run.deadline_at, grantAt! + run.timeout_s * 1000);
  assert.ok(f.p.store.getAttempt(id, 1)!.launched_at !== undefined);
});

test("F4 S8 ensureWaiter recovery preserves priority and wait bound", async () => {
  const clock = fakeClock();
  const id = "lease-f4-recovery";
  const f = await fixture(id, clock);
  f.ctx.cfg.roles.explorer!.prepare = ["true"];
  const bound = clock.now() + 12_345;
  f.p.store.casRun(id, { status: "waiting_lease" }, { lease_priority: 1, lease_wait_until: bound });
  Object.assign(f.ctx, { spawnWaiter: async () => ({ pid: process.pid }) });
  const { ensureWaiter } = await import("../../src/lease/gate.ts");
  await ensureWaiter(f.ctx, id);
  const db = new DatabaseSync(f.dbPath, { readOnly: true });
  try {
    const row = db.prepare("SELECT priority, wait_until FROM lease WHERE run_id = ?").get(id) as { priority: number; wait_until: number };
    assert.equal(row.priority, 1);
    assert.equal(row.wait_until, bound);
  } finally { db.close(); }
});

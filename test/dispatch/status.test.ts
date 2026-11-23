import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { status } from "../../src/dispatch/status.ts";
import type { Ctx } from "../../src/dispatch/launch.ts";
import {
  type FeatureAudit, RUN_ORDER, RUNS, auditWorld, expectedBeta, expectedComplete, seedBeta, seedComplete, seedCorrupt, seedRuns,
} from "../helpers/audit-fixture.ts";
import { recordPath } from "../../src/serve/lifecycle.ts";
import { procStart } from "../../src/runner/procs.ts";
import { fakeClock, makeProject, type Project } from "../helpers/project.ts";
import { leaseDbPath } from "../../src/config/home.ts";
import { askQuestion } from "../../src/inbox/inbox.ts";

// The lease helpers are injectable so status tests never read the real host state.
type LeaseDeps = {
  env: Record<string, string>; homedir: () => string; now: () => number;
  procStart: (pid: number) => string | null; bootId: () => string | null; readMounts: () => string | null;
  hostProbe: { load1: () => number | null; freeMemBytes: () => number | null; cores: () => number };
};

function deps(env: Record<string, string>, over: Partial<LeaseDeps> = {}): LeaseDeps {
  return {
    env,
    homedir: () => env.HOME!,
    now: () => Date.now(),
    procStart,
    bootId: () => "F1-boot-id",
    readMounts: () => "rootfs / ext4 rw 0 0\n",
    hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 },
    ...over,
  };
}

const DEAD_PID = 999_999_929;
const DEAD_START = "0";

function queuedRun(p: Project, id: string, now: number, waitStartedAt: number): void {
  const brief_path = join(p.runsDir, `${id}.brief.md`);
  writeFileSync(brief_path, "brief");
  p.store.insertRun({
    id, role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path,
    checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: undefined,
    created_at: now, status: "waiting_lease",
    lease_wait_started_at: waitStartedAt, lease_wait_until: now + 60_000,
  } as unknown as Parameters<typeof p.store.insertRun>[0]);
  p.store.insertAttempt({
    run_id: id, n: 1, tier: "free-cloud", runtime: "opencode", model: "opencode/big-pickle",
    argv: [], env: {}, mux: "none", log_path: join(p.runsDir, `${id}.1.jsonl`),
  });
}

test("status adds the docs URL from the matching worktree serve record", async () => {
  const p = makeProject();
  const path = join(p.root, ".maestro/worktrees/feat-docs");
  const branch = "feat/docs";
  p.store.insertRun({ id: "r", role: "explorer", requested_tier: "free-cloud", label: "", tags: {},
    brief_path: "b", checkout: p.root, cwd: path, timeout_s: 60, deadline_at: 1, created_at: 1, status: "running",
    worktree: { path, branch, base: "main", links: [], mux: "none", ref: null } });
  p.store.insertAttempt({ run_id: "r", n: 1, tier: "free-cloud", runtime: "opencode", model: "local/qwen", argv: [], env: {}, mux: "none", log_path: "missing" });
  const record = recordPath(p.root, branch);
  mkdirSync(join(p.root, ".maestro/runs/serve"), { recursive: true });
  writeFileSync(record, JSON.stringify({ port: 3456, pid: 123, root: path }));
  try {
    assert.equal((await status(p.ctx(), { ids: ["r"] }))[0]?.docs_url, "http://127.0.0.1:3456/docs/");
    writeFileSync(record, JSON.stringify({ port: 3456, pid: 123, root: join(p.root, "other") }));
    assert.equal((await status(p.ctx(), { ids: ["r"] }))[0]?.docs_url, undefined);
  } finally { p.store.close(); }
});

test("F1 S18 waiting status JSON live, dead, and DB error shapes", async () => {
  const { leaseDbPath } = await import("../../src/config/home.ts");
  const { admit } = await import("../../src/lease/db.ts");
  const p = makeProject();
  const base = p.ctx();
  const fixedNow = Date.now();
  const now = () => fixedNow;
  const ctx = { ...base, now, leaseDeps: deps(base.env, { now }) } as Ctx;
  const dbPath = leaseDbPath(ctx.env, () => ctx.env.HOME!);
  const d = deps(ctx.env, { now });
  const fixtureNow = now();

  const occupierAdmit = admit(dbPath, d, {
    runId: "occupier-run", attemptN: 1, checkout: p.root,
    commands: [{ kind: "setup", command: "sleep 120" }],
    width: 1, rssBytes: 0, priority: 0,
    holder: { pid: process.pid, start: procStart(process.pid)!, bootId: "F1-boot-id" },
    proof: "occupier-proof", waitUntil: null,
  }, 1);
  assert.equal(occupierAdmit.ok, "granted");

  // Live: a real holder (this process) is the queue head.
  queuedRun(p, "live-run", fixtureNow, fixtureNow - 12_400);
  const liveAdmit = admit(dbPath, d, {
    runId: "live-run", attemptN: 1, checkout: p.root,
    commands: [{ kind: "setup", command: "sleep 120" }],
    width: 1, rssBytes: 0, priority: 0,
    holder: { pid: process.pid, start: procStart(process.pid)!, bootId: "F1-boot-id" },
    proof: "live-proof", waitUntil: null,
  }, 1);
  assert.equal(liveAdmit.ok, "queued");
  const live = (await status(ctx, { ids: ["live-run"] }))[0] as unknown as {
    status: string; lease_wait_s?: number; lease_position?: number; lease_waiter?: string; lease_error?: string;
  };
  assert.equal(live.status, "waiting_lease");
  assert.equal(live.lease_wait_s, 12.4);
  assert.equal(live.lease_position, 1);
  assert.equal(live.lease_waiter, "live");
  assert.equal("lease_error" in live, false);

  // Dead: the stored holder is not alive.
  queuedRun(p, "dead-run", fixtureNow, fixtureNow - 3_000);
  const deadAdmit = admit(dbPath, d, {
    runId: "dead-run", attemptN: 1, checkout: p.root,
    commands: [{ kind: "setup", command: "sleep 120" }],
    width: 1, rssBytes: 0, priority: 0,
    holder: { pid: DEAD_PID, start: DEAD_START, bootId: "F1-boot-id" },
    proof: "dead-proof", waitUntil: null,
  }, 2);
  assert.equal(deadAdmit.ok, "queued");
  const dead = (await status(ctx, { ids: ["dead-run"] }))[0] as unknown as {
    status: string; lease_wait_s?: number; lease_position?: number; lease_waiter?: string; lease_error?: string;
  };
  assert.equal(dead.status, "waiting_lease");
  assert.equal(dead.lease_wait_s, 3.0);
  assert.equal(dead.lease_waiter, "dead");
  assert.equal("lease_position" in dead, false);
  assert.equal("lease_error" in dead, false);

  // DB error: a corrupt lease file fails every read closed.
  queuedRun(p, "error-run", fixtureNow, fixtureNow - 7_000);
  writeFileSync(dbPath, "not a sqlite database");
  const errored = (await status(ctx, { ids: ["error-run"] }))[0] as unknown as {
    status: string; lease_wait_s?: number; lease_position?: number; lease_waiter?: string; lease_error?: string;
  };
  assert.equal(errored.status, "waiting_lease");
  assert.equal(errored.lease_wait_s, 7.0);
  assert.equal("lease_position" in errored, false);
  assert.equal("lease_waiter" in errored, false);
  assert.equal(typeof errored.lease_error, "string");
  assert.ok(errored.lease_error!.includes(dbPath));
});

type F6Summary = {
  runs: unknown[];
  machine: {
    holders: Record<string, unknown>[];
    queue: Record<string, unknown>[];
    load: { load1: number | null; freeMemBytes: number | null; cores: number | null; threshold: number | null; thresholdSource: string };
    error?: string;
  };
};

function f6Summary(value: unknown): F6Summary {
  assert.deepEqual(Object.keys(value as object).sort(), ["machine", "runs", "throughput"], "unfiltered status must return the machine envelope");
  return value as F6Summary;
}

function f6Ctx(p: Project, options: { probe?: LeaseDeps["hostProbe"]; procStart?: LeaseDeps["procStart"]; bootId?: LeaseDeps["bootId"]; now?: () => number } = {}) {
  const clock = fakeClock(1_800_000_000_000);
  const env = { ...p.ctx().env, MAESTRO_HOME: join(p.root, "machine-home") };
  const leaseDeps = deps(env, {
    now: options.now ?? clock.now,
    procStart: options.procStart ?? (() => "start-live"),
    bootId: options.bootId ?? (() => "boot-live"),
    hostProbe: options.probe ?? { load1: () => 2, freeMemBytes: () => 4_000_000_000, cores: () => 8 },
  });
  return { ctx: { ...p.ctx(), env, now: clock.now, leaseDeps } as Ctx, env, clock };
}

function f6LeaseDb(path: string, rows: Array<Record<string, unknown>> = []): void {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE lease (
    id INTEGER PRIMARY KEY, run_id TEXT, attempt_n INTEGER, checkout TEXT NOT NULL, commands TEXT NOT NULL,
    width INTEGER NOT NULL, rss_bytes INTEGER NOT NULL, state TEXT NOT NULL, priority INTEGER NOT NULL,
    kind TEXT NOT NULL, enqueued_at INTEGER NOT NULL, granted_at INTEGER, holder_pid INTEGER NOT NULL,
    holder_start TEXT NOT NULL, boot_id TEXT NOT NULL, proof TEXT NOT NULL, wait_until INTEGER, command_key TEXT,
    owner_key TEXT
  ) STRICT; PRAGMA user_version = 1`);
  const insert = db.prepare(`INSERT INTO lease VALUES
    ($id,$run_id,$attempt_n,$checkout,$commands,$width,$rss_bytes,$state,$priority,$kind,$enqueued_at,$granted_at,$holder_pid,$holder_start,$boot_id,$proof,$wait_until,$command_key,$owner_key)`);
  for (const row of rows) insert.run(row);
  db.close();
}

function f6DbPath(ctx: Ctx): string { return leaseDbPath(ctx.env, () => ctx.env.HOME!); }

function f6Lease(id: number, state: string, options: Record<string, unknown> = {}) {
  return {
    $id: id, $run_id: `run-${id}`, $attempt_n: 1, $checkout: `/checkout/${id}`, $commands: "[]", $width: 1,
    $rss_bytes: 0, $state: state, $priority: 0, $kind: "prefix", $enqueued_at: id, $granted_at: null,
    $holder_pid: 101, $holder_start: "start-live", $boot_id: "boot-live", $proof: `proof-${id}`,
    $wait_until: null, $command_key: null, $owner_key: `owner-${id}`,
    ...Object.fromEntries(Object.entries(options).map(([key, value]) => [`$${key}`, value])),
  };
}

/** Adds the T296 estimate/held-back columns to an otherwise ordinary F6 lease fixture. */
function f6LeaseDbWithEstimates(path: string, rows: Array<Record<string, unknown>>, extras: Map<number, { estDurationMs: number | null; reason: string | null }>): void {
  f6LeaseDb(path, rows);
  const db = new DatabaseSync(path);
  try {
    db.exec("ALTER TABLE lease ADD COLUMN est_duration_ms INTEGER; ALTER TABLE lease ADD COLUMN held_back_reason TEXT");
    for (const [id, extra] of extras) {
      db.prepare("UPDATE lease SET est_duration_ms = ?, held_back_reason = ? WHERE id = ?").run(extra.estDurationMs, extra.reason, id);
    }
  } finally { db.close(); }
}

function f7HostedRun(p: Project, id: string, statusValue: "running" | "pending" | "input_required" = "running") {
  const brief_path = join(p.runsDir, `${id}.brief.md`);
  writeFileSync(brief_path, "brief");
  p.store.insertRun({ id, role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path,
    checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: 1_800_000_060_000,
    created_at: 1_800_000_000_000, status: statusValue } as never);
  p.store.insertAttempt({ run_id: id, n: 1, tier: "free-cloud", runtime: "opencode", model: "m", argv: [], env: {},
    mux: "none", launched_at: 1_799_999_990_000, pid: 101, log_path: join(p.runsDir, `${id}.1.jsonl`) } as never);
}

function f7ExplicitRow(id: number, runId: string | null, enqueuedAt: number, opts: Record<string, unknown> = {}) {
  return f6Lease(id, "queued", { kind: "explicit", run_id: runId, attempt_n: runId === null ? null : 1,
    enqueued_at: enqueuedAt, ...opts });
}

test("F7 S1 explicit queued row overlays a hosted run without changing persisted status", async () => {
  const p = makeProject();
  const { ctx, clock } = f6Ctx(p);
  try {
    f7HostedRun(p, "f7-s1");
    f6LeaseDb(f6DbPath(ctx), [f7ExplicitRow(1, "f7-s1", clock.now() - 12_400)]);
    const [row] = await status(ctx, { ids: ["f7-s1"] });
    assert.equal(row?.status, "waiting_lease");
    assert.equal(row?.lease_waiter, "live");
    assert.equal(row?.lease_position, 1);
    assert.equal(row?.lease_wait_s, 12.4);
    assert.equal(p.store.getRun("f7-s1")?.status, "running");
  } finally { p.store.close(); }
});

test("F7 S4 prefix waiting_lease stays on the F1 path", async () => {
  const p = makeProject();
  const { ctx, clock } = f6Ctx(p);
  try {
    queuedRun(p, "f7-s4-prefix", clock.now(), clock.now() - 1_000);
    f7HostedRun(p, "f7-s4-hosted");
    f6LeaseDb(f6DbPath(ctx), [
      f6Lease(1, "queued", { run_id: "f7-s4-prefix", kind: "prefix", enqueued_at: clock.now() - 2_000 }),
      f7ExplicitRow(2, "f7-s4-prefix", clock.now() - 1_500),
      f7ExplicitRow(3, "f7-s4-hosted", clock.now() - 3_000),
    ]);
    const [prefix] = await status(ctx, { ids: ["f7-s4-prefix"] });
    assert.equal(prefix?.status, "waiting_lease");
    assert.equal(prefix?.lease_wait_s, 1);
    const [hosted] = await status(ctx, { ids: ["f7-s4-hosted"] });
    assert.equal(hosted?.status, "waiting_lease", "hosted explicit-row positive control");
  } finally { p.store.close(); }
});

test("F7 S6 controller and dead holder leave the hosted run alone", async () => {
  const p = makeProject();
  const { ctx, clock } = f6Ctx(p, { procStart: (pid) => pid === 101 ? "start-live" : null });
  try {
    f7HostedRun(p, "f7-s6-hosted");
    f6LeaseDb(f6DbPath(ctx), [
      f7ExplicitRow(1, null, clock.now() - 2_000),
      f7ExplicitRow(2, "f7-s6-dead", clock.now() - 3_000, { holder_pid: 202 }),
      f7ExplicitRow(3, "f7-s6-hosted", clock.now() - 4_000),
    ]);
    const summary = await status(ctx, {}) as unknown as F6Summary;
    assert.equal(summary.runs[0] && (summary.runs[0] as { status: string }).status, "waiting_lease");
    assert.ok(summary.machine.queue.some((row) => (row as { run_id?: string | null }).run_id === null));
    f7HostedRun(p, "f7-s6-dead");
    const [dead] = await status(ctx, { ids: ["f7-s6-dead"] });
    assert.equal(dead?.status, "running");
    assert.equal(dead?.lease_position, undefined);
    const [hosted] = await status(ctx, { ids: ["f7-s6-hosted"] });
    assert.equal(hosted?.status, "waiting_lease", "hosted explicit-row positive control");
  } finally { p.store.close(); }
});

test("F7 S7 input_required keeps questions and gains explicit lease fields", async () => {
  const p = makeProject();
  const { ctx, clock } = f6Ctx(p);
  try {
    f7HostedRun(p, "f7-s7", "input_required");
    askQuestion(p.store, { kind: "worker", runId: "f7-s7" }, "please clarify", undefined, clock.now(), p.runsDir);
    f6LeaseDb(f6DbPath(ctx), [f7ExplicitRow(1, "f7-s7", clock.now() - 2_300)]);
    const [row] = await status(ctx, { ids: ["f7-s7"] });
    assert.equal(row?.status, "input_required");
    assert.equal(row?.open_questions, 1);
    assert.equal(row?.lease_waiter, "live");
    assert.equal(row?.lease_wait_s, 2.3);
  } finally { p.store.close(); }
});

test("F7 S8 lease snapshot error preserves hosted status and reports lease_error", async () => {
  const p = makeProject();
  const { ctx } = f6Ctx(p);
  try {
    f7HostedRun(p, "f7-s8");
    const dbPath = f6DbPath(ctx);
    mkdirSync(dirname(dbPath), { recursive: true });
    writeFileSync(dbPath, "corrupt lease database");
    const [row] = await status(ctx, { ids: ["f7-s8"] });
    assert.equal(row?.status, "running");
    assert.equal(typeof row?.lease_error, "string");
    assert.equal(row?.lease_waiter, undefined);
  } finally { p.store.close(); }
});

test("F7 S5 another queued explicit row keeps the overlay after grant", async () => {
  const p = makeProject();
  const { ctx, clock } = f6Ctx(p);
  try {
    f7HostedRun(p, "f7-s5");
    f6LeaseDb(f6DbPath(ctx), [
      f7ExplicitRow(1, "f7-s5", clock.now() - 4_000, { state: "granted", granted_at: clock.now() - 1_000 }),
      f7ExplicitRow(2, "f7-s5", clock.now() - 2_000),
    ]);
    const [row] = await status(ctx, { ids: ["f7-s5"] });
    assert.equal(row?.status, "waiting_lease");
    assert.equal(row?.lease_wait_s, 2);
    assert.equal("explicit_receipt" in (row ?? {}), false);
  } finally { p.store.close(); }
});

test("F7 S5 grant, release, cancel, expiry, and reclaim remove explicit status overlays", async () => {
  const lease = await import("../../src/lease/db.ts");
  for (const action of ["grant", "release", "cancel", "expiry", "reclaim"] as const) {
    const p = makeProject();
    const { ctx, clock } = f6Ctx(p, { probe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 } });
    const env = ctx.env;
    const d = (ctx as Ctx & { leaseDeps: LeaseDeps }).leaseDeps;
    const path = f6DbPath(ctx);
    const id = `f7-s5-${action}`;
    f7HostedRun(p, id);
    lease.openLease(path, d);
    const blocker = lease.admitExplicit(path, d, {
      ownerKey: `${id}-blocker`, checkout: p.root, command: "block", commands: [{ kind: "explicit", command: "block" }],
      width: 1, rssBytes: 0, priority: 0, runId: null, attemptN: null,
      holder: { pid: 101, start: "start-live", bootId: "boot-live" }, proof: `${id}-blocker-proof`, waitUntil: null,
    }, 1);
    assert.equal(blocker.ok, "granted");
    const queued = lease.admitExplicit(path, d, {
      ownerKey: `${id}-owner`, checkout: p.root, command: "work", commands: [{ kind: "explicit", command: "work" }],
      width: 1, rssBytes: 0, priority: 0, runId: id, attemptN: 1,
      holder: { pid: 101, start: "start-live", bootId: "boot-live" }, proof: `${id}-proof`,
      waitUntil: action === "expiry" ? clock.now() + 1 : null,
    }, 1);
    assert.equal(queued.ok, "queued");

    const [initial] = await status(ctx, { ids: [id] });
    assert.equal(initial?.status, "waiting_lease", "queued explicit rows overlay before their terminal transition");

    if (action === "grant" || action === "release") {
      lease.releaseExplicit(path, d, blocker.id, `${id}-blocker`, 1);
      assert.equal(lease.pollExplicit(path, d, queued.id, `${id}-owner`, 1).ok, "granted");
      if (action === "release") lease.releaseExplicit(path, d, queued.id, `${id}-owner`, 1);
    } else if (action === "cancel") {
      lease.cancelExplicit(path, d, queued.id, `${id}-owner`, 1);
    } else if (action === "expiry") {
      clock.advance(2);
      assert.deepEqual(lease.pollExplicit(path, d, queued.id, `${id}-owner`, 1), { ok: "receipt", id: queued.id, state: "expired" });
    } else {
      const dead = { ...d, procStart: () => null };
      assert.deepEqual(lease.pollExplicit(path, dead, queued.id, `${id}-owner`, 1), { ok: "receipt", id: queued.id, state: "reclaimed" });
    }

    const [row] = await status(ctx, { ids: [id] });
    assert.equal(row?.status, "running");
    assert.equal(row?.lease_position, undefined);
    assert.equal(row?.lease_waiter, undefined);
    assert.equal("explicit_receipt" in (row ?? {}), false);
    if (action === "grant") {
      const summary = lease.readLeaseSummary(path, d);
      assert.ok(summary.holders.some((holder) => holder.kind === "explicit" && holder.run_id === id), "grant keeps the explicit row in holders");
    }
    p.store.close();
  }
});

test("F6 S1 unfiltered and empty ids status return the machine summary envelope", async () => {
  const p = makeProject();
  const { ctx } = f6Ctx(p);
  try {
    const path = f6DbPath(ctx);
    f6LeaseDb(path);
    for (const result of [await status(ctx, {}), await status(ctx, { ids: [], active: false })]) {
      const summary = result as unknown as F6Summary;
      assert.deepEqual(Object.keys(summary).sort(), ["machine", "runs", "throughput"]);
      assert.deepEqual(summary.runs, []);
      assert.deepEqual(summary.machine.holders, []);
      assert.deepEqual(summary.machine.queue, []);
      assert.equal(typeof summary.machine.load.load1, "number");
      assert.equal(typeof summary.machine.load.freeMemBytes, "number");
      assert.equal(summary.machine.load.thresholdSource, "auto");
    }
  } finally { p.store.close(); }
});

test("F6 S2 id and active filters keep arrays and unknown-id behavior", async () => {
  const p = makeProject();
  let probeCalls = 0;
  const { ctx } = f6Ctx(p, { probe: {
    load1: () => { probeCalls++; return 1; },
    freeMemBytes: () => { probeCalls++; return 1; },
    cores: () => { probeCalls++; return 1; },
  } });
  try {
    const now = ctx.now();
    queuedRun(p, "filtered-one", now, now - 1_000);
    queuedRun(p, "filtered-two", now, now - 2_000);
    assert.equal((await status(ctx, { ids: ["filtered-one"] })).length, 1);
    assert.equal((await status(ctx, { ids: ["filtered-one", "filtered-two"] })).length, 2);
    assert.equal((await status(ctx, { active: true })).length, 2);
    await assert.rejects(status(ctx, { ids: ["missing"] }), /unknown run missing/);
    assert.ok(Array.isArray(await status(ctx, { active: true })));
    assert.equal(probeCalls, 0, "filtered status must not sample machine load");
  } finally { p.store.close(); }
});

test("F6 S3 machine summary orders F4 queue and redacts explicit lease internals", async () => {
  const p = makeProject();
  const { ctx } = f6Ctx(p);
  try {
    const path = f6DbPath(ctx);
    f6LeaseDb(path, [
      f6Lease(1, "granted", { run_id: "holder", granted_at: 1 }),
      f6Lease(2, "queued", { run_id: "routine", enqueued_at: 4 }),
      f6Lease(3, "queued", { run_id: "priority", priority: 1, enqueued_at: 3 }),
      f6Lease(4, "queued", { run_id: "tie-a", priority: 1, enqueued_at: 5 }),
      f6Lease(5, "queued", { run_id: "tie-b", priority: 1, enqueued_at: 5 }),
      f6Lease(6, "queued", { run_id: null, attempt_n: null, kind: "explicit", priority: 1, command_key: "workflow.test_command", enqueued_at: 6, owner_key: "private-controller-owner" }),
    ]);
    const summary = f6Summary(await status(ctx, {}));
    assert.deepEqual(summary.machine.holders.map(row => row.run_id), ["holder"]);
    assert.deepEqual(summary.machine.queue.map(row => row.run_id), ["priority", "tie-a", "tie-b", null, "routine"]);
    assert.deepEqual(summary.machine.queue.map(row => row.position), [1, 2, 3, 4, 5]);
    const explicit = summary.machine.queue[3]!;
    assert.equal(explicit.kind, "explicit");
    assert.equal(explicit.command_key, "workflow.test_command");
    assert.equal(explicit.run_id, null);
    assert.equal(explicit.attempt_n, null);
    const serialized = JSON.stringify(summary.machine);
    for (const field of ["owner_key", "proof", "holder_start", "boot_id", "wait_until"]) assert.equal(serialized.includes(field), false);
    assert.equal(serialized.includes('"id"'), false);
  } finally { p.store.close(); }
});

test("F6 S4 dead leases are released in place without changing lease rows or the main file", async () => {
  const p = makeProject();
  const { ctx } = f6Ctx(p, { procStart: pid => pid === 101 ? "start-live" : null });
  try {
    const path = f6DbPath(ctx);
    f6LeaseDb(path, [
      f6Lease(1, "granted"),
      f6Lease(2, "queued", { holder_pid: 999_999_900 }),
      f6Lease(3, "queued", { enqueued_at: 3 }),
      f6Lease(4, "granted", { run_id: "dead-holder", holder_pid: 999_999_901 }),
    ]);
    const beforeBytes = readFileSync(path);
    const beforeMtime = statSync(path).mtimeMs;
    const beforeDb = new DatabaseSync(path, { readOnly: true });
    const beforeRows = beforeDb.prepare("SELECT * FROM lease ORDER BY id").all();
    beforeDb.close();
    const summary = f6Summary(await status(ctx, {}));
    const liveHolder = summary.machine.holders.find(row => row.run_id === "run-1")!;
    const deadHolder = summary.machine.holders.find(row => row.run_id === "dead-holder")!;
    assert.equal(liveHolder.state, "granted");
    assert.equal(deadHolder.state, "released");
    assert.equal("position" in deadHolder, false);
    assert.deepEqual(summary.machine.queue.map(row => row.state), ["released", "queued"]);
    assert.equal("position" in summary.machine.queue[0]!, false);
    assert.equal(summary.machine.queue[1]!.position, 1);
    const afterDb = new DatabaseSync(path, { readOnly: true });
    assert.deepEqual(afterDb.prepare("SELECT * FROM lease ORDER BY id").all(), beforeRows);
    afterDb.close();
    assert.deepEqual(readFileSync(path), beforeBytes);
    assert.equal(statSync(path).mtimeMs, beforeMtime);
  } finally { p.store.close(); }
});

test("F6 S5 missing lease database returns empty groups without creating its home", async () => {
  const p = makeProject();
  const { ctx } = f6Ctx(p);
  try {
    const path = f6DbPath(ctx);
    const home = dirname(path);
    const summary = f6Summary(await status(ctx, {}));
    assert.deepEqual(summary.machine.holders, []);
    assert.deepEqual(summary.machine.queue, []);
    assert.equal(summary.machine.error, undefined);
    assert.equal(existsSync(ctx.env.MAESTRO_HOME!), false);
    assert.equal(existsSync(home), false);
    assert.equal(existsSync(join(home, "leases.db")), false);
    for (const suffix of ["-wal", "-shm"]) assert.equal(existsSync(join(home, `leases.db${suffix}`)), false);
  } finally { p.store.close(); }
});

test("F6 S6 null probe readings and threshold provenance stay explicit", async () => {
  const p = makeProject();
  const cases = [
    { probe: { load1: () => null, freeMemBytes: () => { throw new Error("unavailable"); }, cores: () => 0 }, env: {}, expected: { load1: null, freeMemBytes: null, cores: null, threshold: null, thresholdSource: "unavailable" } },
    { probe: { load1: () => 0, freeMemBytes: () => 0, cores: () => 8 }, env: {}, expected: { load1: 0, freeMemBytes: 0, cores: 8, threshold: 7.2, thresholdSource: "auto" } },
    { probe: { load1: () => 45.6, freeMemBytes: () => 0, cores: () => 24, cpuBusy: () => 4.56 }, env: {}, expected: { load1: 45.6, freeMemBytes: 0, cores: 24, cpuBusy: 4.56, threshold: 21.6, thresholdSource: "auto" } },
    { probe: { load1: () => null, freeMemBytes: () => null, cores: () => 0 }, env: { MAESTRO_LEASE_CAPACITY: "3" }, expected: { load1: null, freeMemBytes: null, cores: null, threshold: 3, thresholdSource: "override" } },
  ];
  try {
    for (const entry of cases) {
      const { ctx: base } = f6Ctx(p, { probe: entry.probe });
      const ctx = entry.env.MAESTRO_LEASE_CAPACITY
        ? { ...base, cfg: { ...base.cfg, leaseCapacity: 3 } }
        : base;
      const summary = f6Summary(await status(ctx, {}));
      assert.deepEqual(summary.machine.load, entry.expected);
    }
  } finally { p.store.close(); }
});

// T296 S12/S13: the status read model carries the same estimate and held-back fields as the MCP
// status tool, while `machine.load` retains its established fields unless optional probe data exists.
test("S12 S13 machine lease rows carry estimate and held-back fields", async () => {
  const p = makeProject();
  const { ctx } = f6Ctx(p);
  try {
    const path = f6DbPath(ctx);
    f6LeaseDbWithEstimates(path, [
      f6Lease(1, "granted", { width: 2, rss_bytes: 512 }),
      f6Lease(2, "queued", { width: 4, rss_bytes: 1024 }),
    ], new Map([
      [1, { estDurationMs: 1_500, reason: null }],
      [2, { estDurationMs: 2_500, reason: "insufficient cpu headroom" }],
    ]));
    const summary = f6Summary(await status(ctx, {}));
    const holder = summary.machine.holders.find(row => row.run_id === "run-1");
    assert.ok(holder);
    assert.equal(holder.est_cores, 2);
    assert.equal(holder.est_rss, 512);
    assert.equal(holder.est_duration, 1_500);
    const queued = summary.machine.queue.find(row => row.run_id === "run-2");
    assert.ok(queued);
    assert.equal(queued.est_cores, 4);
    assert.equal(queued.est_rss, 1024);
    assert.equal(queued.est_duration, 2_500);
    assert.equal(queued.held_back_reason, "insufficient cpu headroom");
    assert.deepEqual(Object.keys(summary.machine.load).sort(), ["cores", "freeMemBytes", "load1", "threshold", "thresholdSource"]);
  } finally { p.store.close(); }
});

test("F6 S7 unreadable and newer lease databases preserve runs and load", async () => {
  const p = makeProject();
  const { ctx } = f6Ctx(p);
  try {
    queuedRun(p, "survives-db-error", ctx.now(), ctx.now() - 1_000);
    const path = f6DbPath(ctx);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "corrupt database");
    const corrupt = f6Summary(await status(ctx, {}));
    assert.match(corrupt.machine.error ?? "", new RegExp(path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.deepEqual(corrupt.machine.holders, []);
    assert.equal(corrupt.runs.length, 1);
    assert.ok(corrupt.machine.load);
    unlinkSync(path);
    f6LeaseDb(path);
    const newer = new DatabaseSync(path);
    newer.exec("PRAGMA user_version = 99");
    newer.close();
    const unsupported = f6Summary(await status(ctx, {}));
    assert.match(unsupported.machine.error ?? "", /version 99/);
    assert.ok(unsupported.machine.load);
    assert.equal(unsupported.runs.length, 1);
  } finally { p.store.close(); }
});

type AuditRow = { run_id: string; audit?: FeatureAudit };
type Unfiltered = { runs: AuditRow[]; machine: { holders?: unknown; load?: unknown }; throughput: { unit?: string; error?: string }; audits?: FeatureAudit[] };

async function callStatus(ctx: Ctx, query: { ids?: string[]; active?: boolean }): Promise<unknown> {
  return await Promise.resolve(status(ctx, query));
}

function asUnfiltered(value: unknown): Unfiltered {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), "unfiltered status must return the runs, machine, and throughput object");
  return value as Unfiltered;
}

function asRows(value: unknown): AuditRow[] {
  assert.ok(Array.isArray(value), "filtered status must keep the array response");
  return value as AuditRow[];
}

function withoutLiveLoad(value: Unfiltered): Unfiltered {
  assert.ok(value.machine.load);
  const machine = { ...value.machine };
  delete machine.load;
  return { ...value, machine };
}

test("F6 audit S1 S4 unfiltered status emits one audit per feature in first-seen order and omits plain and non-canonical cwds", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    seedBeta(world.store, world.beta);
    seedRuns(world);
    const expected = [expectedComplete(world.alpha), expectedBeta(world.beta)];
    for (const query of [{}, { ids: [] as string[] }]) {
      const result = asUnfiltered(await callStatus(world.ctx(), query));
      assert.deepEqual(result.runs.map((row) => row.run_id), [...RUN_ORDER]);
      assert.equal(result.runs.every((row) => !Object.hasOwn(row, "audit") && !Object.hasOwn(row, "cwd")), true);
      assert.ok(result.machine);
      assert.ok(result.throughput);
      assert.deepEqual(result.audits, expected, "unfiltered status must append one audit per feature in first-seen run order");
      assert.deepEqual(Object.keys(result).at(-1), "audits");
    }
  } finally { world.close(); }
});

test("F6 audit S5 filtered ids keep an array and attach audit only to the first returned row of each feature", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    seedBeta(world.store, world.beta);
    seedRuns(world);
    const ids = [RUNS.alpha2, RUNS.plain, RUNS.beta1, RUNS.alpha1, RUNS.numbered];
    const rows = asRows(await callStatus(world.ctx(), { ids }));
    assert.deepEqual(rows.map((row) => row.run_id), ids);
    assert.deepEqual(rows[0]?.audit, expectedComplete(world.alpha));
    assert.equal(Object.hasOwn(rows[1] ?? {}, "audit"), false);
    assert.deepEqual(rows[2]?.audit, expectedBeta(world.beta));
    assert.equal(Object.hasOwn(rows[3] ?? {}, "audit"), false);
    assert.equal(Object.hasOwn(rows[4] ?? {}, "audit"), false);
    assert.equal(rows.every((row) => !Object.hasOwn(row, "cwd") && !("throughput" in row)), true);
  } finally { world.close(); }
});

test("F6 audit S5 active status keeps an array and attaches audit only to the first row of each feature", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    seedBeta(world.store, world.beta);
    seedRuns(world);
    const rows = asRows(await callStatus(world.ctx(), { active: true }));
    assert.deepEqual(rows.map((row) => row.run_id), [...RUN_ORDER]);
    assert.deepEqual(rows[0]?.audit, expectedComplete(world.alpha));
    assert.deepEqual(rows[1]?.audit, expectedBeta(world.beta));
    assert.equal(Object.hasOwn(rows[2] ?? {}, "audit"), false, "a later sibling row must not repeat the feature audit");
    assert.equal(Object.hasOwn(rows[3] ?? {}, "audit"), false);
    assert.equal(Object.hasOwn(rows[4] ?? {}, "audit"), false);
  } finally { world.close(); }
});

test("F6 audit S6 no-record status serialization keeps runs, machine, and throughput with no audit keys", async () => {
  const world = auditWorld();
  try {
    seedRuns(world);
    const unfiltered = asUnfiltered(await callStatus(world.ctx(), {}));
    const serialized = JSON.stringify(unfiltered);
    assert.deepEqual(Object.keys(unfiltered).sort(), ["machine", "runs", "throughput"]);
    assert.deepEqual(unfiltered.runs.map((row) => row.run_id), [...RUN_ORDER]);
    assert.equal(serialized.includes('"audit"'), false);
    assert.ok(unfiltered.machine.holders);
    assert.ok(unfiltered.machine.load);
    assert.ok(unfiltered.throughput.unit || unfiltered.throughput.error);
    const emptyIds = asUnfiltered(await callStatus(world.ctx(), { ids: [] }));
    assert.deepEqual(withoutLiveLoad(emptyIds), withoutLiveLoad(unfiltered));
    const filtered = asRows(await callStatus(world.ctx(), { ids: [RUNS.alpha1, RUNS.plain] }));
    assert.equal(JSON.stringify(filtered).includes('"audit"'), false);
    assert.deepEqual(filtered.map((row) => row.run_id), [RUNS.alpha1, RUNS.plain]);
    const active = asRows(await callStatus(world.ctx(), { active: true }));
    assert.equal(JSON.stringify(active).includes('"audit"'), false);
    assert.deepEqual(active.map((row) => row.run_id), [...RUN_ORDER]);
  } finally { world.close(); }
});

test("F6 audit S8 status returns a promise that rejects an unknown run id", async () => {
  const world = auditWorld();
  try {
    seedRuns(world);
    const ctx = world.ctx();
    let value: unknown;
    try {
      value = status(ctx, { ids: ["missing-audit-run"] });
    } catch (error) {
      assert.fail(`status threw synchronously (${error instanceof Error ? error.message : error}); S8 requires a rejecting promise`);
    }
    assert.ok(value instanceof Promise, "status must return a promise");
    await assert.rejects(value, /unknown run missing-audit-run/);
  } finally { world.close(); }
});

test("F6 audit store failure: status keeps the base row and omits a partial audit when events are unreadable", async () => {
  const world = auditWorld();
  try {
    seedCorrupt(world);
    seedRuns(world);
    const unfiltered = asUnfiltered(await callStatus(world.ctx(), {}));
    assert.deepEqual(unfiltered.runs.map((row) => row.run_id), [...RUN_ORDER]);
    assert.equal(Object.hasOwn(unfiltered, "audits"), false);
    assert.equal(JSON.stringify(unfiltered).includes('"audit"'), false);
    assert.ok(unfiltered.machine);
    assert.ok(unfiltered.throughput);
    const filtered = asRows(await callStatus(world.ctx(), { ids: [RUNS.alpha1, RUNS.alpha2] }));
    assert.deepEqual(filtered.map((row) => row.run_id), [RUNS.alpha1, RUNS.alpha2]);
    assert.equal(filtered.every((row) => !Object.hasOwn(row, "audit")), true);
  } finally { world.close(); }
});

test("F6 audit invalid round outcome: status keeps base rows and omits the audit", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    world.store.gateEvents.appendOnce({ key: world.alpha.ref.key, stage: "plan", path: world.alpha.plan,
      version: 1, type: "round", unique_key: "missing-outcome", at: 100, data: {} });
    seedRuns(world);
    const unfiltered = asUnfiltered(await callStatus(world.ctx(), {}));
    assert.deepEqual(unfiltered.runs.map((row) => row.run_id), [...RUN_ORDER]);
    assert.equal(Object.hasOwn(unfiltered, "audits"), false);
    const filtered = asRows(await callStatus(world.ctx(), { ids: [RUNS.alpha1, RUNS.alpha2] }));
    assert.deepEqual(filtered.map((row) => row.run_id), [RUNS.alpha1, RUNS.alpha2]);
    assert.equal(filtered.every((row) => !Object.hasOwn(row, "audit")), true);
  } finally { world.close(); }
});

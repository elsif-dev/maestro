import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { stop } from "../../src/dispatch/stop.ts";
import { leaseDbPath } from "../../src/config/home.ts";
import { admit, readPrefixRow, type LeaseDeps } from "../../src/lease/db.ts";
import { procStart } from "../../src/runner/procs.ts";
import { makeProject, until, type Project } from "../helpers/project.ts";

function deps(env: Record<string, string>, over: Partial<LeaseDeps> = {}): LeaseDeps {
  return {
    env,
    homedir: () => env.HOME!,
    now: () => Date.now(),
    procStart,
    bootId: () => "F1-boot-id",
    readMounts: () => "rootfs / ext4 rw 0 0\n",
    fits: (live, request, cap) => cap === undefined || live.reduce((sum, l) => sum + l.width, 0) + request.width <= cap,
    hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 },
    ...over,
  };
}

/** A run queued for a lease: `waiting_lease`, an unlaunched latest attempt, no deadline yet. */
function queuedRun(p: Project, id: string, waitStartedAt: number): void {
  const brief_path = join(p.runsDir, `${id}.brief.md`);
  writeFileSync(brief_path, "brief");
  p.store.insertRun({
    id, role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path,
    checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: undefined,
    created_at: waitStartedAt, status: "waiting_lease",
    lease_wait_started_at: waitStartedAt, lease_wait_until: waitStartedAt + 60_000,
  } as unknown as Parameters<typeof p.store.insertRun>[0]);
  p.store.insertAttempt({
    run_id: id, n: 1, tier: "free-cloud", runtime: "opencode", model: "opencode/big-pickle",
    argv: [], env: {}, mux: "none", log_path: join(p.runsDir, `${id}.1.jsonl`),
  });
}

test("F1 S14 stop waiting_lease run", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  const dbPath = leaseDbPath(ctx.env, () => ctx.env.HOME!);
  const d = deps(ctx.env);

  // The run's own waiter: a real detached process this test can observe dying.
  const waiter = spawn("sleep", ["30"], { detached: true });
  try {
    await new Promise<void>((resolve) => waiter.once("spawn", resolve));
    const waiterStart = procStart(waiter.pid!)!;

    // A second holder (another run's granted lease) that must stay untouched.
    const holderAdmit = admit(dbPath, d, {
      runId: "other-run", attemptN: 1, checkout: p.root,
      commands: [{ kind: "setup", command: "sleep 120" }],
      width: 1, rssBytes: 0, priority: 0,
      holder: { pid: process.pid, start: procStart(process.pid)!, bootId: "F1-boot-id" },
      proof: "other-proof", waitUntil: null,
    }, 2);
    assert.equal(holderAdmit.ok, "granted");

    const t0 = ctx.now();
    queuedRun(p, "queued-run", t0 - 12_000);
    const queuedAdmit = admit(dbPath, d, {
      runId: "queued-run", attemptN: 1, checkout: p.root,
      commands: [{ kind: "setup", command: "sleep 120" }],
      width: 1, rssBytes: 0, priority: 0,
      holder: { pid: waiter.pid!, start: waiterStart, bootId: "F1-boot-id" },
      proof: "queued-proof", waitUntil: t0 + 60_000,
    }, 1);
    assert.equal(queuedAdmit.ok, "queued");

    const out = await stop(ctx, ["queued-run"]);
    assert.deepEqual(out, { stopped: ["queued-run"], unknown: [], already_ended: [] });

    const attempt = p.store.getAttempt("queued-run", 1)!;
    assert.notEqual(attempt.stop_requested_at, undefined);
    assert.equal(attempt.exit_code, 137);
    assert.ok(attempt.stop_reason === "stop" || attempt.stop_reason?.startsWith("stop:"));

    // The queue row is gone...
    assert.equal(readPrefixRow(dbPath, d, "queued-run", 1), undefined);
    // ...the waiter it signalled is dead...
    await until(() => procStart(waiter.pid!) === null);
    // ...and the other run's own holder is untouched.
    const other = readPrefixRow(dbPath, d, "other-run", 1);
    assert.ok(other);
    assert.equal(other!.holderPid, process.pid);

    const run = p.store.getRun("queued-run")!;
    assert.equal(run.status, "stopped");
    assert.notEqual(run.concluded_at, undefined);
    assert.equal((run as unknown as { lease_wait_until?: number }).lease_wait_until, undefined);
  } finally {
    waiter.kill("SIGKILL");
  }
});

test("F2 S22 stopping queued B leaves granted A untouched", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  const dbPath = leaseDbPath(ctx.env, () => ctx.env.HOME!);
  const d = deps(ctx.env);
  const waiter = spawn("sleep", ["30"]);
  try {
    await new Promise<void>((resolve) => waiter.once("spawn", resolve));
    const holder = admit(dbPath, d, {
      runId: "f2-s22-A", attemptN: 1, checkout: p.root,
      commands: [{ kind: "setup", command: "sleep 120" }], width: 1, rssBytes: 0, priority: 0,
      holder: { pid: process.pid, start: procStart(process.pid)!, bootId: "F1-boot-id" }, proof: "f2-s22-A-proof", waitUntil: null,
    }, 1);
    assert.equal(holder.ok, "granted");

    const t0 = ctx.now();
    queuedRun(p, "f2-s22-B", t0 - 1_000);
    const queued = admit(dbPath, d, {
      runId: "f2-s22-B", attemptN: 1, checkout: p.root,
      commands: [{ kind: "setup", command: "sleep 120" }], width: 1, rssBytes: 0, priority: 0,
      holder: { pid: waiter.pid!, start: procStart(waiter.pid!)!, bootId: "F1-boot-id" }, proof: "f2-s22-B-proof", waitUntil: t0 + 60_000,
    }, 1);
    assert.equal(queued.ok, "queued");

    assert.deepEqual(await stop(ctx, ["f2-s22-B"]), { stopped: ["f2-s22-B"], unknown: [], already_ended: [] });
    assert.equal(readPrefixRow(dbPath, d, "f2-s22-B", 1), undefined);
    assert.equal(readPrefixRow(dbPath, d, "f2-s22-A", 1)?.state, "granted");
  } finally {
    waiter.kill("SIGKILL");
  }
});

test("F1 S14 stop does not signal a holder pid whose procStart no longer matches the snapshot", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  const dbPath = leaseDbPath(ctx.env, () => ctx.env.HOME!);
  const d = deps(ctx.env);

  // A real, live process, but the queue row's recorded holder_start is stale
  // (as if the pid had been reused since the row was written): stop must
  // delete the row without signalling this pid.
  const waiter = spawn("sleep", ["30"]);
  try {
    await new Promise<void>((resolve) => waiter.once("spawn", resolve));
    const staleStart = "1"; // deliberately wrong: real procStart(waiter.pid) differs

    const t0 = ctx.now();
    queuedRun(p, "queued-run", t0 - 5_000);
    const queuedAdmit = admit(dbPath, d, {
      runId: "queued-run", attemptN: 1, checkout: p.root,
      commands: [{ kind: "setup", command: "sleep 120" }],
      width: 1, rssBytes: 0, priority: 0,
      holder: { pid: waiter.pid!, start: staleStart, bootId: "F1-boot-id" },
      proof: "queued-proof", waitUntil: null,
    }, 1);
    assert.equal(queuedAdmit.ok, "granted");

    const out = await stop(ctx, ["queued-run"]);
    assert.deepEqual(out, { stopped: ["queued-run"], unknown: [], already_ended: [] });

    const attempt = p.store.getAttempt("queued-run", 1)!;
    assert.notEqual(attempt.stop_requested_at, undefined);
    assert.equal(attempt.exit_code, 137);

    // The row is still deleted...
    assert.equal(readPrefixRow(dbPath, d, "queued-run", 1), undefined);
    // ...but the pid, whose start no longer matches the snapshot, was never signalled.
    await new Promise((r) => setTimeout(r, 1100)); // past stopAttempt's SIGTERM/SIGKILL window
    assert.notEqual(procStart(waiter.pid!), null, "a stale-snapshot pid must not be signalled");

    const run = p.store.getRun("queued-run")!;
    assert.equal(run.status, "stopped");
    assert.notEqual(run.concluded_at, undefined);
  } finally {
    waiter.kill("SIGKILL");
  }
});

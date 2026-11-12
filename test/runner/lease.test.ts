import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runAttempt } from "../../src/runner/run.ts";
import { fakeClock, makeProject } from "../helpers/project.ts";
import { procStart } from "../../src/runner/procs.ts";

const currentBoot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
const mounts = "rootfs / ext4 rw 0 0\n/dev/sda1 /tmp ext4 rw 0 0\n";

function leaseDeps(env: Record<string, string>, now: () => number, procStartFn = procStart) {
  return {
    env, homedir: () => env.HOME!, now, procStart: procStartFn, bootId: () => currentBoot,
    readMounts: () => mounts,
    hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 },
  };
}

async function setup(id: string, clock: ReturnType<typeof fakeClock>) {
  const { leaseDbPath } = await import("../../src/config/home.ts");
  const lease = await import("../../src/lease/db.ts");
  const p = makeProject();
  const ctx = p.ctx({ now: clock.now });
  const d = leaseDeps(ctx.env, clock.now);
  Object.assign(ctx, { leaseDeps: d });
  const dbPath = leaseDbPath(ctx.env, () => ctx.env.HOME!);
  lease.openLease(dbPath, d as never);
  p.bin("worker", { stdout: "" });
  p.store.insertRun({ id, role: "explorer", requested_tier: "free-cloud", label: "", tags: {},
    brief_path: join(p.runsDir, `${id}.brief.md`), checkout: p.root, cwd: p.root, timeout_s: 60,
    deadline_at: clock.now() + 60_000, created_at: clock.now(), status: "pending",
    lease_wait_ms: 0, lease_deadline_remaining_ms: null, lease_wait_started_at: null, lease_wait_until: null,
  } as never);
  return { p, ctx, clock, d, dbPath, lease };
}

function grant(f: Awaited<ReturnType<typeof setup>>, id: string, proof: string, holderPid = 12345, holderStart = "dispatcher-start") {
  return f.lease.admit(f.dbPath, f.d as never, {
    runId: id, attemptN: 1, checkout: f.p.root,
    commands: [{ kind: "setup", command: "sleep 120" }], width: 1, rssBytes: 0, priority: 0,
    holder: { pid: holderPid, start: holderStart, bootId: currentBoot }, proof, waitUntil: null,
  }, 1);
}

test("F1 S12 runner adopt", async () => {
  const clock = fakeClock();
  const id = "runner-adopt";
  const f = await setup(id, clock);
  const admission = grant(f, id, "good-proof");
  assert.equal(admission.ok, "granted");
  if (admission.ok !== "granted") assert.fail("runner fixture needs a granted lease");
  const row = f.lease.readPrefixRow(f.dbPath, f.d as never, id, 1)!;
  const marker = join(f.p.runsDir, "holder-at-prefix-start");
  f.p.bin("worker", { stdout: "" });
  const workerPath = join(f.p.binDir, "worker");
  const script = readFileSync(workerPath, "utf8");
  const probe = `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(f.dbPath)});\n` +
    `const row = db.prepare("SELECT holder_pid FROM lease WHERE id = ?").get(${row.id}); db.close();\n` +
    `fs.writeFileSync(${JSON.stringify(marker)}, String(row.holder_pid));\n`;
  writeFileSync(workerPath, script.replace("if (o.trapTerm)", `${probe}if (o.trapTerm)`), { mode: 0o755 });
  f.p.store.insertAttempt({ run_id: id, n: 1, tier: "free-cloud", runtime: "opencode", model: "m",
    argv: [workerPath], env: { ...f.ctx.env, MAESTRO_LEASE_ID: String(row.id),
      MAESTRO_LEASE_PROOF: row.proof }, mux: "none", log_path: join(f.p.runsDir, `${id}.1.jsonl`) });

  const code = await runAttempt({ store: f.p.store, runId: id, n: 1, now: clock.now, env: f.ctx.env } as never);

  assert.equal(code, 0);
  assert.equal(readFileSync(marker, "utf8"), String(process.pid), "the runner adopted before the prefix spawned");
  assert.equal(f.p.store.getAttempt(id, 1)?.exit_code, 0);
  assert.equal(f.lease.readPrefixRow(f.dbPath, f.d as never, id, 1), undefined);
});

test("F1 S12 runner rejects a missing grant or wrong proof before prefix spawn", async () => {
  const clock = fakeClock();
  const id = "runner-lost-lease";
  const f = await setup(id, clock);
  const admission = grant(f, id, "good-proof");
  assert.equal(admission.ok, "granted");
  if (admission.ok !== "granted") assert.fail("runner fixture needs a granted lease");
  const row = f.lease.readPrefixRow(f.dbPath, f.d as never, id, 1)!;
  const workerPath = join(f.p.binDir, "worker");
  f.p.store.insertAttempt({ run_id: id, n: 1, tier: "free-cloud", runtime: "opencode", model: "m",
    argv: [workerPath], env: { ...f.ctx.env, MAESTRO_LEASE_ID: String(row.id),
      MAESTRO_LEASE_PROOF: "wrong-proof" }, mux: "none", log_path: join(f.p.runsDir, `${id}.1.jsonl`) });

  const code = await runAttempt({ store: f.p.store, runId: id, n: 1, now: clock.now, env: f.ctx.env } as never);
  const attempt = f.p.store.getAttempt(id, 1)!;

  assert.equal(code, 127);
  assert.equal(attempt.exit_code, 127);
  assert.equal(attempt.stop_reason, "lease lost");
  assert.equal(attempt.launched_at, undefined);
  assert.equal(f.p.calls("worker").length, 0);
  assert.equal(f.p.store.getRun(id)?.lease_wait_until ?? null, null);
  assert.equal(f.lease.readPrefixRow(f.dbPath, f.d as never, id, 1)?.proof, row.proof);
  f.lease.release(f.dbPath, f.d as never, row.proof);
});

test("F1 S12 runner releases the grant when the prefix fails to spawn", async () => {
  const clock = fakeClock();
  const id = "runner-spawn-failure";
  const f = await setup(id, clock);
  const admission = grant(f, id, "spawn-failure-proof");
  assert.equal(admission.ok, "granted");
  if (admission.ok !== "granted") assert.fail("runner fixture needs a granted lease");
  const row = f.lease.readPrefixRow(f.dbPath, f.d as never, id, 1)!;
  f.p.store.insertAttempt({ run_id: id, n: 1, tier: "free-cloud", runtime: "opencode", model: "m",
    argv: [join(f.p.binDir, "does-not-exist")], env: { ...f.ctx.env,
      MAESTRO_LEASE_ID: String(row.id), MAESTRO_LEASE_PROOF: row.proof }, mux: "none",
    log_path: join(f.p.runsDir, `${id}.1.jsonl`) });

  await runAttempt({ store: f.p.store, runId: id, n: 1, now: clock.now, env: f.ctx.env } as never);

  assert.equal(f.lease.readPrefixRow(f.dbPath, f.d as never, id, 1), undefined);
});

test("F1 S12 hand-off expiry conditionally releases only the caller's grant", async () => {
  const clock = fakeClock();
  const id = "handoff-expires";
  const f = await setup(id, clock);
  const callerPid = 12345;
  const callerStart = "caller-start";
  const d = leaseDeps(f.ctx.env, clock.now, (pid) => pid === callerPid ? callerStart : procStart(pid));
  Object.assign(f.ctx, { leaseDeps: d });
  const admission = grant(f, id, "handoff-proof", callerPid, callerStart);
  assert.equal(admission.ok, "granted");
  if (admission.ok !== "granted") assert.fail("handoff fixture needs a granted lease");
  f.p.store.insertAttempt({ run_id: id, n: 1, tier: "free-cloud", runtime: "opencode", model: "m",
    argv: [], env: {}, mux: "none", log_path: join(f.p.runsDir, `${id}.1.jsonl`) });
  const { waitForAdopt } = await import("../../src/lease/wait.ts");

  const startedAt = clock.now();
  const result = await waitForAdopt({ ...f.ctx, sleep: async (ms: number) => { clock.advance(ms); } } as never, id, 1, callerPid);
  const run = f.p.store.getRun(id)!;
  const attempt = f.p.store.getAttempt(id, 1)!;
  const report = run.report as { status: string; result: string };

  assert.equal(result, "released");
  assert.ok(clock.now() - startedAt >= 5_000);
  assert.equal(f.lease.readPrefixRow(f.dbPath, d as never, id, 1), undefined);
  assert.equal(attempt.exit_code, 127);
  assert.equal(attempt.stop_reason, "lease lost");
  assert.equal(run.status, "error");
  assert.equal(report.status, "error");
  assert.equal(report.result, "lease lost");
});

test("F1 S12 hand-off does not release or fail after another holder adopts", async () => {
  const clock = fakeClock();
  const id = "handoff-adopted";
  const f = await setup(id, clock);
  const callerPid = 12345;
  const callerStart = "caller-start";
  const newHolder = process.pid;
  const d = leaseDeps(f.ctx.env, clock.now, (pid) => pid === callerPid ? callerStart : procStart(pid));
  Object.assign(f.ctx, { leaseDeps: d });
  const admission = grant(f, id, "adopted-proof", callerPid, callerStart);
  assert.equal(admission.ok, "granted");
  if (admission.ok !== "granted") assert.fail("handoff fixture needs a granted lease");
  const original = f.lease.readPrefixRow(f.dbPath, d as never, id, 1)!;
  assert.equal(f.lease.compareAndSetHolder(f.dbPath, d as never, original.id,
    { pid: callerPid, start: callerStart, bootId: currentBoot },
    { pid: newHolder, start: procStart(newHolder)!, bootId: currentBoot }), "transferred");
  f.p.store.insertAttempt({ run_id: id, n: 1, tier: "free-cloud", runtime: "opencode", model: "m",
    argv: [], env: {}, mux: "none", log_path: join(f.p.runsDir, `${id}.1.jsonl`) });
  const before = f.lease.readPrefixRow(f.dbPath, d as never, id, 1)!;
  const { waitForAdopt } = await import("../../src/lease/wait.ts");

  await waitForAdopt({ ...f.ctx, sleep: async (ms: number) => { clock.advance(ms); } } as never, id, 1, callerPid);

  const after = f.lease.readPrefixRow(f.dbPath, d as never, id, 1);
  assert.ok(after);
  assert.equal(after!.id, before.id);
  assert.equal(after!.holderPid, newHolder);
  assert.equal(f.p.store.getAttempt(id, 1)?.exit_code, undefined);
  assert.equal(f.p.store.getAttempt(id, 1)?.stop_reason, undefined);
  assert.equal(f.p.store.getRun(id)?.status, "pending");
});

test("F7 S9 queued explicit pause extends an expired deadline before the runner timeout check", async () => {
  const clock = fakeClock();
  const id = "f7-s9-runner";
  const f = await setup(id, clock);
  const originalDeadline = clock.now() - 500;
  f.p.store.casRun(id, {}, { status: "running", deadline_at: originalDeadline });
  const blocker = grant(f, id, "f7-s9-blocker", process.pid, procStart(process.pid)!);
  assert.equal(blocker.ok, "granted");
  const request = f.lease.admitExplicit(f.dbPath, f.d as never, {
    ownerKey: "f7-s9-owner", checkout: f.p.root, command: "heavy", commands: [{ kind: "explicit", command: "heavy" }],
    width: 1, rssBytes: 0, priority: 0, runId: id, attemptN: 1,
    holder: { pid: process.pid, start: procStart(process.pid)!, bootId: currentBoot },
    proof: "f7-s9-proof", waitUntil: null,
  }, 1);
  assert.equal(request.ok, "queued");
  const enqueuedAt = clock.now() - 1_000;
  // The row was enqueued just before the original deadline, so accounting that
  // queued interval should move the already-past deadline into the future.
  const db = new (await import("node:sqlite")).DatabaseSync(f.dbPath);
  db.prepare("UPDATE lease SET enqueued_at = ? WHERE owner_key = ?").run(enqueuedAt, "f7-s9-owner");
  db.close();
  f.p.store.insertAttempt({ run_id: id, n: 1, tier: "free-cloud", runtime: "opencode", model: "m",
    argv: [process.execPath, "-e", "setTimeout(() => {}, 2_000)"], env: {}, mux: "none", launched_at: clock.now() - 1_000,
    log_path: join(f.p.runsDir, `${id}.1.jsonl`) });

  const running = runAttempt({ store: f.p.store, runId: id, n: 1, now: clock.now, env: f.ctx.env,
    leaseDeps: f.d } as never);
  await new Promise<void>((resolve) => setTimeout(resolve, 400));
  const duringPause = f.p.store.getRun(id)!;
  const attempt = f.p.store.getAttempt(id, 1)!;
  assert.equal(attempt.stop_reason, undefined, "the first runner tick must not time out on the stale deadline");
  assert.ok(duringPause.deadline_at! > clock.now());
  assert.ok((duringPause.lease_wait_ms ?? 0) > 0);
  const pause = await import("../../src/lease/pause.ts");
  f.lease.cancelExplicit(f.dbPath, f.d as never, request.id, "f7-s9-owner", 1);
  const empty = pause.explicitPauseView({ holders: [], queue: [] }, id, 1);
  pause.accountExplicitPause(f.p.store, id, 1, empty, clock.now());
  const closedDeadline = f.p.store.getRun(id)!.deadline_at!;
  clock.advance(closedDeadline - clock.now() + 1);
  assert.equal(await running, 143);
  assert.equal(f.p.store.getAttempt(id, 1)?.stop_reason, "timeout",
    "after the explicit row leaves, the remaining deadline budget still applies");
});

test("F7 S10 runner flushes the open explicit pause before writing the exit", async () => {
  const pause = await import("../../src/lease/pause.ts");
  assert.equal(typeof pause.accountExplicitPause, "function");
  const clock = fakeClock();
  const id = "f7-s10-runner";
  const f = await setup(id, clock);
  f.p.store.casRun(id, {}, { status: "running", lease_wait_ms: 0, lease_wait_started_at: null,
    lease_pause_attempt_n: null, lease_pause_accounted_until: null } as never);
  const blocker = grant(f, id, "f7-s10-runner-blocker", process.pid, procStart(process.pid)!);
  assert.equal(blocker.ok, "granted");
  const queued = f.lease.admitExplicit(f.dbPath, f.d as never, {
    ownerKey: "f7-s10-runner-owner", checkout: f.p.root, command: "heavy", commands: [{ kind: "explicit", command: "heavy" }],
    width: 1, rssBytes: 0, priority: 0, runId: id, attemptN: 1,
    holder: { pid: process.pid, start: procStart(process.pid)!, bootId: currentBoot }, proof: "f7-s10-runner-proof", waitUntil: null,
  }, 1);
  assert.equal(queued.ok, "queued");
  f.p.store.insertAttempt({ run_id: id, n: 1, tier: "free-cloud", runtime: "opencode", model: "m",
    argv: [process.execPath, "-e", "setTimeout(() => {}, 75)"], env: {}, mux: "none", launched_at: clock.now() - 100,
    log_path: join(f.p.runsDir, `${id}.1.jsonl`) });
  let waitAtExit = 0;
  const originalCasAttempt = f.p.store.casAttempt.bind(f.p.store);
  f.p.store.casAttempt = ((runId: string, n: number, where: object, set: Record<string, unknown>) => {
    if (runId === id && set.exit_code !== undefined) waitAtExit = f.p.store.getRun(id)?.lease_wait_ms ?? 0;
    return originalCasAttempt(runId, n, where as never, set as never);
  }) as typeof f.p.store.casAttempt;
  const advanceDuringWait = setTimeout(() => clock.advance(100), 20);
  assert.equal(await runAttempt({ store: f.p.store, runId: id, n: 1, now: clock.now, env: f.ctx.env, leaseDeps: f.d } as never), 0);
  clearTimeout(advanceDuringWait);
  assert.ok(waitAtExit > 0, "finish flush must precede the persisted attempt exit");
  assert.ok((f.p.store.getRun(id)?.lease_wait_ms ?? 0) >= waitAtExit);
});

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
    fits: (live: { width: number }[], request: { width: number }, cap: number | undefined) =>
      cap === undefined || live.reduce((sum, row) => sum + row.width, 0) + request.width <= cap,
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

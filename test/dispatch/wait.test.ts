import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { status } from "../../src/dispatch/status.ts";
import { wait } from "../../src/dispatch/wait.ts";
import type { Ctx } from "../../src/dispatch/launch.ts";
import { leaseDbPath } from "../../src/config/home.ts";
import { admit, readPrefixRow, type LeaseDeps } from "../../src/lease/db.ts";
import { procStart } from "../../src/runner/procs.ts";
import { makeProject, type Project } from "../helpers/project.ts";

function deps(env: Record<string, string>, over: Partial<LeaseDeps> = {}): LeaseDeps {
  return {
    env,
    homedir: () => env.HOME!,
    now: () => Date.now(),
    procStart,
    bootId: () => "F1-boot-id",
    readMounts: () => "rootfs / ext4 rw 0 0\n",
    fits: (live, request, cap) => cap === undefined || live.reduce((sum, l) => sum + l.width, 0) + request.width <= cap,
    ...over,
  };
}

const DEAD_PID = 999_999_937; // extremely unlikely to be live
const DEAD_START = "0";

function queuedRun(p: Project, id: string, waitStartedAt: number, waitUntil: number): void {
  const brief_path = join(p.runsDir, `${id}.brief.md`);
  writeFileSync(brief_path, "brief");
  p.store.insertRun({
    id, role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path,
    checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: undefined,
    created_at: waitStartedAt, status: "waiting_lease",
    lease_wait_started_at: waitStartedAt, lease_wait_until: waitUntil,
  } as unknown as Parameters<typeof p.store.insertRun>[0]);
  p.store.insertAttempt({
    run_id: id, n: 1, tier: "free-cloud", runtime: "opencode", model: "opencode/big-pickle",
    argv: [], env: {}, mux: "none", log_path: join(p.runsDir, `${id}.1.jsonl`),
  });
}

test("F1 S20 waiting lease pending and waiter recovery", async () => {
  const p = makeProject();
  const base = p.ctx();
  const replacementPid = DEAD_PID + 2;
  const d = deps(base.env, { procStart: pid => pid === replacementPid ? "replacement-start" : procStart(pid) });
  const ctx = { ...base, cfg: { ...base.cfg, leaseCapacity: 1 }, leaseDeps: d } as Ctx;
  const dbPath = leaseDbPath(ctx.env, () => ctx.env.HOME!);

  const t0 = ctx.now();
  const waitUntil = t0 + 60_000;
  queuedRun(p, "queued-run", t0 - 5_000, waitUntil);
  const occupierAdmit = admit(dbPath, d, {
    runId: "occupier-run", attemptN: 1, checkout: p.root,
    commands: [{ kind: "setup", command: "sleep 120" }],
    width: 1, rssBytes: 0, priority: 0,
    holder: { pid: process.pid, start: procStart(process.pid)!, bootId: "F1-boot-id" },
    proof: "occupier-proof", waitUntil: null,
  }, 1);
  assert.equal(occupierAdmit.ok, "granted");
  const admitted = admit(dbPath, d, {
    runId: "queued-run", attemptN: 1, checkout: p.root,
    commands: [{ kind: "setup", command: "sleep 120" }],
    width: 1, rssBytes: 0, priority: 0,
    // A dead holder: the previous waiter already died.
    holder: { pid: DEAD_PID, start: DEAD_START, bootId: "F1-boot-id" },
    proof: "queued-proof", waitUntil,
  }, 1);
  assert.equal(admitted.ok, "queued");

  // `status` never respawns a waiter, even though this one is dead.
  let spawned = 0;
  const statusCtx: Ctx = { ...ctx, spawnWaiter: async () => { spawned++; return { pid: DEAD_PID + 1 }; } };
  const row = status(statusCtx, { ids: ["queued-run"] })[0] as unknown as { status: string; lease_waiter?: string; lease_position?: number };
  assert.equal(row.status, "waiting_lease");
  assert.equal(row.lease_waiter, "dead");
  assert.equal(spawned, 0);

  // `wait` recovers the dead waiter by ensuring a replacement, without hosting.
  const waitCtx: Ctx = { ...ctx, spawnWaiter: async () => { spawned++; return { pid: replacementPid }; } };
  const result = await wait(waitCtx, ["queued-run"], 0.05);
  assert.deepEqual(result, { reports: [], pending: ["queued-run"], questions: [], tasks: [] });
  assert.equal(spawned, 1, "wait must call ensureWaiter exactly once for a dead waiter");
  assert.equal(p.calls("opencode").length, 0, "wait must not host a queued run");

  const attempt = p.store.getAttempt("queued-run", 1)!;
  assert.equal(attempt.launched_at, undefined);
  assert.equal(attempt.stop_requested_at, undefined);
  assert.equal(p.store.getRun("queued-run")!.status, "waiting_lease");

  // The replacement preserves the original bound and does not reset the open-wait clock.
  const replaced = readPrefixRow(dbPath, d, "queued-run", 1);
  assert.ok(replaced);
  assert.equal(replaced!.waitUntil, waitUntil);
  assert.equal((p.store.getRun("queued-run") as unknown as { lease_wait_started_at?: number }).lease_wait_started_at, t0 - 5_000);
});

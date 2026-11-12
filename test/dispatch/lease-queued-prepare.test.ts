import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dispatch } from "../../src/dispatch/launch.ts";
import { prepareLogPath, PREPARE_FAILED } from "../../src/dispatch/prepare.ts";
import { bootId, procStart } from "../../src/runner/procs.ts";
import { makeProject, seedFullCohort, until } from "../helpers/project.ts";

const runIdOf = (value: unknown): string => (value as { run_id: string }).run_id;

function leaseDeps(env: Record<string, string>) {
  return {
    env, homedir: () => env.HOME!, now: Date.now, procStart, bootId: () => bootId() ?? "test-boot-id",
    readMounts: () => { try { return readFileSync("/proc/mounts", "utf8"); } catch { return null; } },
    fits: (live: { width: number }[], request: { width: number }, cap: number | undefined) =>
      cap === undefined || live.reduce((sum, row) => sum + row.width, 0) + request.width <= cap,
    hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 },
  };
}

// #213: a lease granted by the detached waiter must carry the same attempt env as an immediate grant,
// so the prepare script's `"$MAESTRO_LEASE_NODE" _lease adopt` really runs instead of exiting 127.
test("#213 a waiter-granted (queued) lease runs the prepare script end to end", async () => {
  const { leaseDbPath } = await import("../../src/config/home.ts");
  const { admit, openLease, readPrefixRow, release } = await import("../../src/lease/db.ts");
  const { leaseWait } = await import("../../src/lease/wait.ts");
  const p = makeProject();
  const ctx = p.ctx();
  ctx.env.MAESTRO_LEASE_CAPACITY = "1";
  Object.assign(ctx.cfg, { leaseCapacity: 1 });
  ctx.cfg.roles["ts-writer"]!.prepare = ["echo prepared"];
  seedFullCohort(p, "prepare", "echo prepared");
  const deps = leaseDeps(ctx.env);
  Object.assign(ctx, { leaseDeps: deps });
  const dbPath = leaseDbPath(ctx.env, () => ctx.env.HOME!);
  openLease(dbPath, deps as never);

  // Fill the only slot so the dispatch below queues.
  const me = { pid: process.pid, start: procStart(process.pid)!, bootId: deps.bootId() };
  const blocker = admit(dbPath, deps as never, {
    runId: "blocker", attemptN: 1, checkout: p.root, commands: [{ kind: "setup", command: "sleep 120" }],
    width: 1, rssBytes: 0, priority: 0, holder: me, proof: "blocker-proof", waitUntil: null,
  }, 1);
  assert.equal(blocker.ok, "granted");

  // The test process stands in for the detached `_lease-wait` waiter.
  const spawnWaiter = async () => ({ pid: process.pid });
  const dispatchCtx = { ...ctx, spawnWaiter } as typeof ctx;
  const queued = await dispatch(dispatchCtx, { role: "ts-writer", brief: "queued", cwd: p.root, detach: true });
  const id = runIdOf(queued);
  assert.equal((queued as { status?: string }).status, "waiting_lease");
  assert.equal(readPrefixRow(dbPath, deps as never, id, 1)?.state, "queued");

  release(dbPath, deps as never, "blocker-proof");
  await leaseWait(dispatchCtx, id);

  const attempt = await until(() => {
    const a = p.store.getAttempt(id, 1);
    return a?.exit_code !== undefined ? a : undefined;
  }, 20_000);
  const prepLog = prepareLogPath(attempt.log_path);
  const prepared = existsSync(prepLog) ? readFileSync(prepLog, "utf8") : "";
  assert.equal(prepared.includes(PREPARE_FAILED), false, `prepare failed:\n${prepared}`);
  assert.match(prepared, /\$ echo prepared\nprepared\n/);
  assert.equal(attempt.exit_code, 0);
  assert.equal(readPrefixRow(dbPath, deps as never, id, 1), undefined, "the lease is released after prepare");
});

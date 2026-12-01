import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAttempt, dispatch, type Ctx } from "../../src/dispatch/launch.ts";
import type { Report } from "../../src/dispatch/report.ts";
import { leaseDbPath } from "../../src/config/home.ts";
import { admit, readPrefixRow, type LeaseDeps } from "../../src/lease/db.ts";
import { bootId, procStart } from "../../src/runner/procs.ts";
import { CONFIG, makeProject, seedFullCohort } from "../helpers/project.ts";
import { existsSync } from "node:fs";

const LEASE_FOUR = ["MAESTRO_LEASE_ID", "MAESTRO_LEASE_PROOF", "MAESTRO_LEASE_NODE", "MAESTRO_LEASE_MAIN"];

/** Deps for driving `src/lease/db.ts` directly in these tests, never the developer's real home. */
function deps(env: Record<string, string>, over: Partial<LeaseDeps> = {}): LeaseDeps {
  return {
    env,
    homedir: () => env.HOME!,
    now: () => Date.now(),
    procStart: (pid) => pid === process.pid ? "test-process-start" : procStart(pid),
    bootId: () => "F1-boot-id",
    readMounts: () => "rootfs / ext4 rw 0 0\n",
    hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 },
    ...over,
  };
}

const CONFIG_WITH_SETUP = `${CONFIG}workflow:\n  setup_command: "true"\n`;

test("F4 S7 merge-queue host prefix rejected before run creation", async () => {
  for (const opts of [{ setup: true }, { test: true }, { worktree: true, setup: true }]) {
    const p = makeProject(`${CONFIG}workflow:\n  setup_command: "true"\n  test_command: "true"\n`);
    await assert.rejects(() => dispatch(p.ctx(), { role: "merge-queue", brief: "b", cwd: p.root, ...opts } as any),
      /merge-queue cannot run a host prefix; the merge-queue session is never leased/);
    assert.equal(p.store.listRuns({}).length, 0);
    assert.equal(existsSync(leaseDbPath(p.ctx().env, () => p.ctx().env.HOME!)), false);
  }
  const p = makeProject();
  const ctx = p.ctx();
  ctx.cfg.roles["merge-queue"]!.prepare = ["true"];
  await assert.rejects(() => dispatch(ctx, { role: "merge-queue", brief: "b", cwd: p.root, detach: true }),
    /merge-queue cannot run a host prefix; the merge-queue session is never leased/);
  assert.equal(p.store.listRuns({}).length, 0);
});

test("F1 S16 reusableTestLog empty-prefix and setup-prefix cases", async () => {
  const p = makeProject();
  const ctx = { ...p.ctx(), leaseDeps: deps(p.ctx().env) } as Ctx;
  const dbPath = leaseDbPath(ctx.env, () => ctx.env.HOME!);

  // Empty prefix: no setup, no prepare commands, no test tag. No lease is ever taken.
  const empty = (await dispatch(ctx, { role: "ts-writer", brief: "b", cwd: p.root, detach: false })) as Report;
  assert.equal(empty.status, "done");
  const emptyAttempt = p.store.getAttempt(empty.run_id, 1)!;
  for (const key of LEASE_FOUR) assert.equal(key in emptyAttempt.env, false, `${key} must be absent for an empty prefix`);
  assert.equal(readPrefixRow(dbPath, deps(ctx.env), empty.run_id, 1), undefined);

  // Non-empty setup prefix: the shell leases only the setup command and releases before the worker's argv.
  const withSetup = makeProject(CONFIG_WITH_SETUP);
  const setupBase = withSetup.ctx();
  const setupCtx = { ...setupBase, leaseDeps: deps(setupBase.env) } as Ctx;
  const setupDbPath = leaseDbPath(setupCtx.env, () => setupCtx.env.HOME!);
  seedFullCohort(withSetup, "setup", "true");
  const report = (await dispatch(setupCtx, { role: "ts-writer", brief: "b", cwd: withSetup.root, setup: true, detach: false })) as Report;
  assert.equal(report.status, "done");
  const attempt = withSetup.store.getAttempt(report.run_id, 1)!;
  for (const key of LEASE_FOUR) assert.equal(key in attempt.env, true, `${key} must be set for a non-empty prefix`);
  // The prefix released its lease before `exec`: no row remains after the run concludes.
  assert.equal(readPrefixRow(setupDbPath, deps(setupCtx.env), report.run_id, 1), undefined);
  // The worker itself never saw the lease identity: the prefix unset it before exec.
  const call = withSetup.calls(attempt.runtime).at(-1)!;
  for (const key of LEASE_FOUR) assert.equal(key in call.env, false, `${key} must not reach the worker`);
});

test("F1 S19 dispatch JSON for immediate and queued lease paths", async () => {
  const p = makeProject(CONFIG_WITH_SETUP);
  const raw = p.ctx();
  const ctx: Ctx = { ...raw, leaseDeps: deps(raw.env, { bootId: () => bootId()! }) };

  // No lease needed: today's bare object, unchanged.
  const immediate = await dispatch(ctx, { role: "ts-writer", brief: "b", cwd: p.root, detach: true });
  assert.deepEqual(Object.keys(immediate).sort(), ["run_id"]);

  // Queued: capacity 1, already occupied by another holder, so this dispatch must queue.
  const cappedCtx: Ctx = { ...ctx, cfg: { ...ctx.cfg, leaseCapacity: 1 } };
  const dbPath = leaseDbPath(cappedCtx.env, () => cappedCtx.env.HOME!);
  const holderBootId = bootId()!;
  const occupierDeps = deps(cappedCtx.env, { bootId: () => holderBootId });
  const occupied = admit(dbPath, occupierDeps, {
    runId: "occupier", attemptN: 1, checkout: p.root,
    commands: [{ kind: "setup", command: "sleep 120" }],
    width: 1, rssBytes: 0, priority: 0,
    holder: { pid: process.pid, start: occupierDeps.procStart(process.pid)!, bootId: holderBootId },
    proof: "occupier-proof", waitUntil: null,
  }, 1);
  assert.equal(occupied.ok, "granted");

  let spawned = 0;
  const queuedCtx: Ctx = { ...cappedCtx, spawnWaiter: async () => { spawned++; return { pid: process.pid }; } };
  seedFullCohort(p, "setup", "true");
  const queued = await dispatch(queuedCtx, { role: "ts-writer", brief: "b", cwd: p.root, setup: true, detach: true }) as { run_id: string; status?: string; lease_position?: number };
  assert.deepEqual(Object.keys(queued).sort(), ["cohort", "cohort_identity", "lease_position", "run_id", "status"]);
  assert.equal((queued as typeof queued & { cohort: string }).cohort, "brokered");
  assert.equal((queued as typeof queued & { cohort_identity: string | null }).cohort_identity, null);
  assert.equal(queued.status, "waiting_lease");
  assert.equal(queued.lease_position, 1);
  assert.equal(p.store.getRun(queued.run_id)!.status, "waiting_lease");
  assert.equal(p.store.getAttempt(queued.run_id, 1)!.launched_at, undefined);
  assert.equal(spawned, 1);
});

test("F8 S10 throwing cores preserves an override and leaves absent override unknown", async () => {
  const p = makeProject();
  const base = p.ctx();
  const role = base.cfg.roles["ts-writer"]!;
  const tier = base.cfg.tiers.find(t => t.name === role.default_tier)!;
  const run = { id: "f8-threshold", role: role.name, requested_tier: tier.name, label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root,
    timeout_s: 1, created_at: 1, status: "pending" as const };
  p.store.insertRun(run);
  const brokenProbe = { load1: () => 0, freeMemBytes: () => 100, cores: () => { throw new Error("cores unavailable"); } };
  const overridden = { ...base, cfg: { ...base.cfg, leaseCapacity: 3 }, leaseDeps: deps(base.env, { hostProbe: brokenProbe }) } as any;
  const withOverride = buildAttempt(overridden, run as any, 1, { tier, model: tier.models[0]! }, role, "brief") as any;
  assert.equal(withOverride.load_threshold, 3);
  const noThresholdRun = { ...run, id: "f8-no-threshold" };
  p.store.insertRun(noThresholdRun);
  const withoutOverride = buildAttempt({ ...base, leaseDeps: deps(base.env, { hostProbe: brokenProbe }) } as any, noThresholdRun as any, 1,
    { tier, model: tier.models[0]! }, role, "brief") as any;
  assert.equal(withoutOverride.load_threshold, undefined);
  const { resolveLoadVerdict } = await import("../../src/lease/load-verdict.ts") as any;
  assert.equal(resolveLoadVerdict(true, 10, [], { at: 10, valid: false }).reason, "invalid_reading");
});

test("#379 tier env and role env reach the worker; the role wins on conflict; passthrough and runtime env stay in charge", () => {
  const p = makeProject();
  const base = p.ctx();
  const role = { ...base.cfg.roles["ts-writer"]!, env: { SHARED: "role", ROLE_ONLY: "r", PASSED: "config" } };
  const t0 = base.cfg.tiers.find(t => t.name === role.default_tier)!;
  const tier = { ...t0, env: { SHARED: "tier", MIX_OS_CONCURRENCY_LOCK: "0" } };
  const ctx = { ...base, env: { ...base.env, PASSED: "host" }, cfg: { ...base.cfg, env_passthrough: ["PASSED"] }, leaseDeps: deps(base.env) } as any;
  const run = { id: "env-379", role: role.name, requested_tier: tier.name, label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root,
    timeout_s: 1, created_at: 1, status: "pending" as const };
  p.store.insertRun(run);
  const a = buildAttempt(ctx, run as any, 1, { tier, model: tier.models[0]! }, role, "brief") as any;
  assert.equal(a.env.MIX_OS_CONCURRENCY_LOCK, "0");
  assert.equal(a.env.ROLE_ONLY, "r");
  assert.equal(a.env.SHARED, "role");
  assert.equal(a.env.PASSED, "config");
  assert.equal(a.env.MAESTRO_RUN_ID, "env-379");
});

test("#379 the attempt pins its config env keys for the runner, and only when there are any", () => {
  const p = makeProject();
  const base = p.ctx();
  const r0 = base.cfg.roles["ts-writer"]!;
  const t0 = base.cfg.tiers.find(t => t.name === r0.default_tier)!;
  const ctx = { ...base, leaseDeps: deps(base.env) } as any;
  const mk = (id: string) => { const run = { id, role: r0.name, requested_tier: t0.name, label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root,
    timeout_s: 1, created_at: 1, status: "pending" as const }; p.store.insertRun(run); return run as any; };
  const pinned = buildAttempt(ctx, mk("pin-379"), 1, { tier: { ...t0, env: { B: "1" } }, model: t0.models[0]! }, { ...r0, env: { A: "2", B: "3" } }, "brief") as any;
  assert.equal(pinned.env.MAESTRO_PINNED_ENV, "B,A");
  const plain = buildAttempt(ctx, mk("plain-379"), 1, { tier: t0, model: t0.models[0]! }, r0, "brief") as any;
  assert.equal("MAESTRO_PINNED_ENV" in plain.env, false);
});

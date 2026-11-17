import { test } from "node:test";
import assert from "node:assert/strict";
import { buildReport } from "../../src/dispatch/report.ts";
import { dispatch } from "../../src/dispatch/launch.ts";
import { leaseDbPath } from "../../src/config/home.ts";
import { admit } from "../../src/lease/db.ts";
import { bootId, procStart } from "../../src/runner/procs.ts";
import { CONFIG, makeProject, seedFullCohort } from "../helpers/project.ts";
import { status } from "../../src/dispatch/status.ts";
import { wait } from "../../src/dispatch/wait.ts";
import { stop } from "../../src/dispatch/stop.ts";
import { leaseWait } from "../../src/lease/wait.ts";

const parse = () => ({ isError: false, result: "", tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 } });

test("F8 S11 finalizer classifies eligible terminal outcomes and lease waiter timeout", async () => {
  const { resolveAttemptLoadVerdict } = await import("../../src/dispatch/load-finalize.ts") as any;
  const p = makeProject();
  const cases = [
    { name: "timeout", status: "timeout", stop_reason: "timeout", launched_at: 1, failure_at: 10 },
    { name: "never-started", status: "never_started", stop_reason: "never started", failure_at: 10 },
    { name: "host-failed", status: "error", stop_reason: "host failed: spawn", ended_at: 10, failure_at: 10 },
  ];
  for (const item of cases) {
    const run: any = { id: `eligible-${item.name}`, role: "x", requested_tier: "t", label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root,
      timeout_s: 1, created_at: 1, status: item.status };
    p.store.insertRun(run);
    p.store.insertAttempt({ run_id: run.id, n: 1, tier: "t", runtime: "codex", model: "m", argv: [], env: {}, mux: "none", log_path: `${p.runsDir}/${run.id}.jsonl`,
      stop_reason: item.stop_reason, launched_at: item.launched_at, ended_at: item.ended_at, failure_at: item.failure_at, failure_reading_valid: true, failure_load1: 3, load_threshold: 2 } as any);
    const resolved = resolveAttemptLoadVerdict(p.ctx(), run, p.store.getAttempt(run.id, 1));
    assert.equal(resolved.load_attributable, true, item.name);
    assert.equal(typeof resolved.load_reason, "string", item.name);
    assert.equal(resolved.failure_at, 10, item.name);
    const report = buildReport(run, [resolved], parse, p.root, 11) as any;
    assert.equal(report.load_failure?.failureAt, 10, item.name);
  }
  for (const [i, reason] of ["stop: user", "error", "pane closed", "signal: SIGTERM", "lease busy", "lease wait exceeded", "lease lost", "lease wider than capacity"].entries()) {
    const run: any = { id: `ineligible-${i}`, role: "x", requested_tier: "t", label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root,
      timeout_s: 1, created_at: 1, status: reason === "stop: user" ? "stopped" : "error" };
    p.store.insertRun(run);
    p.store.insertAttempt({ run_id: run.id, n: 1, tier: "t", runtime: "codex", model: "m", argv: [], env: {}, mux: "none", log_path: `${p.runsDir}/${run.id}.jsonl`, stop_reason: reason } as any);
    const resolved = resolveAttemptLoadVerdict(p.ctx(), run, p.store.getAttempt(run.id, 1));
    assert.equal(resolved.load_attributable, false, reason);
    assert.equal(resolved.load_reason, "ineligible_outcome", reason);
    assert.equal(resolved.failure_at, undefined, reason);
    assert.deepEqual((buildReport(run, [resolved], parse, p.root, 11) as any).load_failure,
      { attributable: false, reason: "ineligible_outcome", failureAt: null }, reason);
  }
  const waiterRun: any = { id: "waiter-timeout", role: "x", requested_tier: "t", label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root,
    timeout_s: 1, created_at: 1, status: "timeout" };
  p.store.insertRun(waiterRun);
  p.store.insertAttempt({ run_id: waiterRun.id, n: 1, tier: "t", runtime: "codex", model: "m", argv: [], env: {}, mux: "none", log_path: `${p.runsDir}/waiter.jsonl`, stop_reason: "timeout" } as any);
  const waiter = resolveAttemptLoadVerdict(p.ctx(), waiterRun, p.store.getAttempt(waiterRun.id, 1));
  assert.equal(waiter.load_reason, "ineligible_outcome");
  assert.deepEqual(Object.keys(waiter).filter((key) => key.startsWith("failure_")), []);
  assert.deepEqual((buildReport(waiterRun, [waiter], parse, p.root, 11) as any).load_failure,
    { attributable: false, reason: "ineligible_outcome", failureAt: null });
  p.store.close();
});

test("F8 S12 done report omits load_failure", () => {
  const run = { id: "r", role: "x", requested_tier: "t", label: "", tags: {}, brief_path: "b", checkout: "/c", cwd: "/c", timeout_s: 1, created_at: 1, status: "done" as const };
  const attempt = { run_id: "r", n: 1, tier: "t", runtime: "codex", model: "m", argv: [], env: {}, mux: "none", log_path: "/tmp/r.jsonl", exit_code: 0 };
  assert.equal("load_failure" in (buildReport(run as any, [attempt as any], parse, "/c", 11) as any), false);
});

test("F8 S13 finalized load verdict remains stable across report builds", () => {
  const run = { id: "r", role: "x", requested_tier: "t", label: "", tags: {}, brief_path: "b", checkout: "/c", cwd: "/c", timeout_s: 1, created_at: 1, status: "timeout" as const };
  const attempt = { run_id: "r", n: 1, tier: "t", runtime: "codex", model: "m", argv: [], env: {}, mux: "none", log_path: "/tmp/r.jsonl", stop_reason: "timeout", stop_requested_at: 10,
    load_attributable: true, load_reason: "above_threshold", failure_at: 10, load_matching_reading: JSON.stringify({ at: 10, load1: 3, threshold: 2 }) };
  const first = (buildReport(run as any, [attempt as any], parse, "/c", 11) as any).load_failure;
  const second = (buildReport(run as any, [attempt as any], parse, "/c", 12) as any).load_failure;
  assert.equal(first?.reason, "above_threshold");
  assert.deepEqual(second, first);
});

test("F8 S13 verdict stays byte-identical across live status, repeated status, and wait", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  const run = { id: "f8-stable", role: "ts-writer", requested_tier: "sonnet", label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root,
    timeout_s: 1, created_at: 1, status: "running" as const };
  p.store.insertRun(run);
  const attempt = { run_id: run.id, n: 1, tier: "sonnet", runtime: "codex", model: "m", argv: [], env: {}, mux: "none", launched_at: 1, exit_code: 124,
    ended_at: 10, stop_reason: "timeout", stop_requested_at: 10, failure_at: 10, failure_reading_valid: true, failure_load1: 3, load_threshold: 2,
    log_path: `${p.runsDir}/stable.jsonl` };
  p.store.insertAttempt(attempt as any);
  const first = (await status(ctx, { ids: [run.id] }))[0] as any;
  const second = (await status(ctx, { ids: [run.id] }))[0] as any;
  const waited = (await wait(ctx, [run.id], 0, { tasks: false })).reports[0] as any;
  assert.equal(typeof first.load_failure, "object");
  assert.deepEqual(Buffer.from(JSON.stringify(second.load_failure)), Buffer.from(JSON.stringify(first.load_failure)));
  assert.deepEqual(Buffer.from(JSON.stringify(waited.load_failure)), Buffer.from(JSON.stringify(first.load_failure)));
  p.store.close();
});

test("F8 S13 never_started status finalizes the same verdict as wait", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  const run = { id: "f8-never-started-status", role: "ts-writer", requested_tier: "sonnet", label: "", tags: {}, brief_path: "b",
    checkout: p.root, cwd: p.root, timeout_s: 1, created_at: 1, status: "running" as const };
  p.store.insertRun(run);
  p.store.insertAttempt({ run_id: run.id, n: 1, tier: "sonnet", runtime: "codex", model: "m", argv: [], env: {}, mux: "none",
    launched_at: 1, stop_reason: "never started", stop_requested_at: 10, failure_at: 10, failure_reading_valid: true,
    failure_load1: 3, load_threshold: 2, log_path: `${p.runsDir}/never-started-status.jsonl` } as any);

  const statusReport = (await status(ctx, { ids: [run.id] }))[0] as any;
  const waitReport = (await wait(ctx, [run.id], 0, { tasks: false })).reports[0] as any;
  assert.equal(typeof statusReport.load_failure, "object");
  assert.deepEqual(Buffer.from(JSON.stringify(waitReport.load_failure)), Buffer.from(JSON.stringify(statusReport.load_failure)));
  p.store.close();
});

test("F8 S13 stop and lease-waiter conclusions preserve their finalized verdict", async () => {
  const p = makeProject(`${CONFIG}workflow:\n  setup_command: "true"\n`);
  const ctx = p.ctx();
  let now = 10;
  const leaseDeps = { env: ctx.env, homedir: () => ctx.env.HOME!, now: () => now,
    procStart: (pid: number) => pid === process.pid ? procStart(pid) : null, bootId: () => bootId()!, readMounts: () => "rootfs / ext4 rw 0 0\n",
    hostProbe: { load1: () => 0, freeMemBytes: () => 1e9, cores: () => 1 } };
  const waiting = { id: "f8-waiter-timeout", role: "ts-writer", requested_tier: "sonnet", label: "", tags: { setup: "true" }, brief_path: "b",
    checkout: p.root, cwd: p.root, timeout_s: 0, deadline_at: undefined, lease_deadline_remaining_ms: 0, lease_wait_started_at: 1,
    created_at: 1, status: "waiting_lease" as const };
  p.store.insertRun(waiting as any);
  p.store.insertAttempt({ run_id: waiting.id, n: 1, tier: "sonnet", runtime: "codex", model: "m", argv: [], env: {}, mux: "none", log_path: `${p.runsDir}/waiter.jsonl` });
  admit(leaseDbPath(ctx.env, () => ctx.env.HOME!), leaseDeps, { runId: waiting.id, attemptN: 1, checkout: p.root,
    commands: [{ kind: "setup", command: "true" }], width: 1, rssBytes: 1, priority: 0,
    holder: { pid: process.pid, start: procStart(process.pid)!, bootId: bootId()! }, proof: "f8-waiter-proof", waitUntil: null }, 1);
  await leaseWait({ ...ctx, leaseDeps }, waiting.id, { sleep: async () => { now += 1; } });
  const waiterReport = p.store.getRun(waiting.id)!.report as any;
  assert.deepEqual(waiterReport.load_failure, { attributable: false, reason: "ineligible_outcome", failureAt: null });
  assert.equal(p.store.getAttempt(waiting.id, 1)!.launched_at, undefined);
  assert.equal("failure_at" in p.store.getAttempt(waiting.id, 1)!, false);

  const stopped = { id: "f8-stop", role: "ts-writer", requested_tier: "sonnet", label: "", tags: { setup: "true" }, brief_path: "b", checkout: p.root, cwd: p.root,
    timeout_s: 1, lease_wait_ms: 0, lease_wait_started_at: 1, lease_wait_until: null, created_at: 1, status: "waiting_lease" as const };
  p.store.insertRun(stopped);
  p.store.insertAttempt({ run_id: stopped.id, n: 1, tier: "sonnet", runtime: "codex", model: "m", argv: [], env: {}, mux: "none",
    log_path: `${p.runsDir}/stop.jsonl` });
  await stop(ctx, [stopped.id]);
  const stoppedStatus = (await status(ctx, { ids: [stopped.id] }))[0] as any;
  assert.deepEqual(stoppedStatus.load_failure, { attributable: false, reason: "ineligible_outcome", failureAt: null });
  p.store.close();
});

test("F8 S14 report carries the persisted cohort and null identity", () => {
  const run = { id: "r", role: "x", requested_tier: "t", label: "", tags: {}, brief_path: "b", checkout: "/c", cwd: "/c", timeout_s: 1, created_at: 1, status: "done" as const, cohort: "baseline", cohort_identity: null, had_host_prefix: true };
  const attempt = { run_id: "r", n: 1, tier: "t", runtime: "codex", model: "m", argv: [], env: {}, mux: "none", log_path: "/tmp/r.jsonl", exit_code: 0 };
  const report = buildReport(run as any, [attempt as any], parse, "/c", 11) as any;
  assert.equal(report.cohort, "baseline");
  assert.equal(report.cohort_identity, null);
});

test("F8 S14 detached queued and no-prefix fallback shapes expose cohort only for prefixes", async () => {
  const p = makeProject(`${CONFIG}workflow:\n  setup_command: "true"\n`);
  const raw = p.ctx();
  raw.cfg.leaseCapacity = 1;
  const deps = { env: raw.env, homedir: () => raw.env.HOME!, now: () => 1, procStart: (pid: number) => pid === process.pid ? "s" : procStart(pid),
    bootId: () => bootId()!, readMounts: () => "rootfs / ext4 rw 0 0\n", hostProbe: { load1: () => 0, freeMemBytes: () => 1e9, cores: () => 1 } };
  const holder = admit(leaseDbPath(raw.env, () => raw.env.HOME!), deps, { runId: "occupier", attemptN: 1, checkout: p.root,
    commands: [{ kind: "setup", command: "sleep 60" }], width: 1, rssBytes: 1, priority: 0,
    holder: { pid: process.pid, start: "s", bootId: bootId()! }, proof: "occupied", waitUntil: null }, 1);
  assert.equal(holder.ok, "granted");
  const queuedCtx = { ...raw, leaseDeps: deps, spawnWaiter: async () => ({ pid: process.pid }) } as any;
  seedFullCohort(p, "setup", "true");
  const queued = await dispatch(queuedCtx, { role: "ts-writer", brief: "b", cwd: p.root, setup: true, detach: true }) as any;
  assert.equal(queued.status, "waiting_lease");
  assert.equal("cohort" in queued, true);
  assert.equal("cohort_identity" in queued, true);

  const empty = makeProject();
  const detached = await dispatch(empty.ctx(), { role: "ts-writer", brief: "b", cwd: empty.root, detach: true }) as any;
  assert.deepEqual(Object.keys(detached), ["run_id"]);
  for (const key of ["cohort", "cohort_identity"]) assert.equal(key in detached, false);
  p.store.close();
  empty.store.close();
});

test("F8 S18 report contract excludes F9 aggregates", () => {
  const run = { id: "r", role: "x", requested_tier: "t", label: "", tags: {}, brief_path: "b", checkout: "/c", cwd: "/c", timeout_s: 1, created_at: 1, status: "done" as const, cohort: "brokered" };
  const attempt = { run_id: "r", n: 1, tier: "t", runtime: "codex", model: "m", argv: [], env: {}, mux: "none", log_path: "/tmp/r.jsonl", exit_code: 0 };
  const report = buildReport(run as any, [attempt as any], parse, "/c", 11) as any;
  for (const key of ["failure_rate", "throughput", "qualification_count", "aggregate"]) assert.equal(key in report, false);
});

test("F8 S15 baseline has zero lease wait", () => {
  const run = { id: "r", role: "x", requested_tier: "t", label: "", tags: {}, brief_path: "b", checkout: "/c", cwd: "/c", timeout_s: 1, created_at: 1, status: "done" as const, cohort: "baseline" };
  const attempt = { run_id: "r", n: 1, tier: "t", runtime: "codex", model: "m", argv: [], env: {}, mux: "none", log_path: "/tmp/r.jsonl", exit_code: 0 };
  assert.equal((buildReport(run as any, [attempt as any], parse, "/c", 11) as any).lease_wait_s, 0);
});

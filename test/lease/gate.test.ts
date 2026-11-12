import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { CONFIG, makeProject } from "../helpers/project.ts";
import { leaseThenHost, ensureWaiter } from "../../src/lease/gate.ts";
import type { LeaseDeps } from "../../src/lease/db.ts";
import { leaseDbPath } from "../../src/config/home.ts";
import { existsSync } from "node:fs";
import { resume } from "../../src/dispatch/resume.ts";

function admittedSizing(path: string, runId: string): { width: number; rssBytes: number } | undefined {
  const db = new DatabaseSync(path);
  try {
    const row = db.prepare("SELECT width, rss_bytes FROM lease WHERE run_id = ? AND kind = 'prefix'").get(runId) as
      { width: number; rss_bytes: number } | undefined;
    return row && { width: Number(row.width), rssBytes: Number(row.rss_bytes) };
  } finally { db.close(); }
}

test("F3 S8 admission uses median-derived RSS and CPU width", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  ctx.cfg.workflow.test_command = "echo test";
  ctx.cfg.leaseCapacity = 4;
  Object.assign(ctx, { leaseDeps: {
    env: ctx.env, homedir: () => ctx.env.HOME!, now: () => 1, procStart: () => "start", bootId: () => "boot",
    readMounts: () => "dev / ext4 rw 0 0",
    hostProbe: { load1: () => 0, freeMemBytes: () => 0, cores: () => 24 },
  } satisfies LeaseDeps, spawnWaiter: async () => ({ pid: 424242 }) });
  for (const [index, peakRssBytes] of [100, 201, 300].entries()) {
    p.store.commandSamples.append({ checkout: p.root, kind: "test", command: "echo test", runId: `sample-${index}`, attemptN: 1,
      commandIndex: 0, startedAt: index, endedAt: index + 1, wallMs: 1, cpuMs: 1.4, cpuRatio: 1.4, peakRssBytes,
      exitCode: 0, exitSignal: null, method: "linux-proc" });
  }
  p.store.insertRun({ id: "f3", role: "ts-writer", requested_tier: "x", label: "", tags: { test: "true" }, brief_path: "b", checkout: p.root,
    cwd: p.root, timeout_s: 60, created_at: 1, status: "pending" });
  p.store.insertAttempt({ run_id: "f3", n: 1, tier: "x", runtime: "codex", model: "m", argv: ["true"], env: {}, mux: "none", launched_at: undefined, log_path: "/tmp/f3.jsonl" });
  const run = p.store.getRun("f3")!;
  const attempt = p.store.getAttempt("f3", 1)!;
  await leaseThenHost(ctx, run, attempt);
  const dbPath = leaseDbPath(ctx.env, () => ctx.env.HOME!);
  assert.deepEqual(admittedSizing(dbPath, "f3"), { rssBytes: 201, width: 2 });
  p.store.casRun("f3", {}, { status: "waiting_lease" });
  const db = new DatabaseSync(dbPath);
  try { db.prepare("DELETE FROM lease WHERE run_id = ? AND kind = 'prefix'").run("f3"); }
  finally { db.close(); }
  assert.equal(admittedSizing(dbPath, "f3"), undefined);
  await ensureWaiter(ctx, "f3");
  assert.deepEqual(admittedSizing(dbPath, "f3"), { rssBytes: 201, width: 2 });
});

test("F8 S4 baseline retry and waiter recovery retain the persisted cohort without lease admission", async () => {
  const p = makeProject(`${CONFIG}workflow:\n  setup_command: "true"\n`);
  let tick = 1;
  const ctx = p.ctx({ now: () => (tick += 10_000) });
  const leasePath = leaseDbPath(ctx.env, () => ctx.env.HOME!);
  const run = { id: "f8-baseline", role: "ts-writer", requested_tier: "sonnet", label: "", tags: { setup: "true" }, brief_path: "b",
    checkout: p.root, cwd: p.root, timeout_s: 60, created_at: 1, status: "pending" as const, cohort: "baseline", cohort_identity: "setup: true",
    had_host_prefix: true, prefix_identities: JSON.stringify([{ kind: "setup", command: "true" }]) };
  p.store.insertRun(run as any);
  const retry = { run_id: run.id, n: 1, tier: "sonnet", runtime: "codex", model: "m", argv: ["true"], env: {}, mux: "none", log_path: `${p.runsDir}/f8.1.jsonl` };
  const fallback = { ...retry, n: 2, fallback_reason: "model unavailable", log_path: `${p.runsDir}/f8.2.jsonl` };
  p.store.insertAttempt(retry);
  p.store.insertAttempt(fallback);
  const api = (p.store as any).cohorts;
  assert.ok(api, "Store.cohorts API must exist");
  let selections = 0;
  const original = api.selectAndInsertRun;
  api.selectAndInsertRun = (...args: unknown[]) => { selections++; return original(...args); };
  await leaseThenHost(ctx, p.store.getRun(run.id) as any, p.store.getAttempt(run.id, 1) as any);
  await leaseThenHost(ctx, p.store.getRun(run.id) as any, p.store.getAttempt(run.id, 2) as any);
  assert.equal(selections, 0, "retry and fallback attempts must reuse the persisted run decision");
  assert.equal(existsSync(leasePath), false, "baseline attempt must skip lease preflight and admission");
  p.store.close();
});

test("F8 S4 resume inherits baseline cohort without selecting or advancing the cursor", async () => {
  const p = makeProject(`${CONFIG}workflow:\n  setup_command: "true"\n`);
  const ctx = p.ctx({ now: () => 100 });
  const parent = { id: "f8-parent", role: "ts-writer", requested_tier: "sonnet", label: "", tags: { setup: "true" }, brief_path: `${p.runsDir}/parent.md`,
    checkout: p.root, cwd: p.root, timeout_s: 60, created_at: 1, status: "error" as const, concluded_at: 2, cohort: "baseline", cohort_identity: "setup: true",
    had_host_prefix: true };
  p.store.insertRun(parent as any);
  p.store.insertAttempt({ run_id: parent.id, n: 1, tier: "sonnet", runtime: "codex", model: "m", argv: [], env: {}, mux: "none", exit_code: 1,
    session_id: "f8-session", log_path: `${p.runsDir}/parent.jsonl` });
  const cohortApi = (p.store as any).cohorts;
  assert.ok(cohortApi, "Store.cohorts API must exist");
  let selections = 0;
  const original = cohortApi.selectAndInsertRun;
  cohortApi.selectAndInsertRun = (...args: unknown[]) => { selections++; return original(...args); };
  const result = await resume(ctx, { runId: parent.id, brief: "continue", detach: true }) as any;
  const child = p.store.getRun(result.run_id) as any;
  assert.equal(child.cohort, "baseline");
  assert.equal(child.cohort_identity, "setup: true");
  assert.equal(selections, 0);
  p.store.close();
});

test("F8 S4 waiter recovery reads the stored baseline cohort without advancing the selector", async () => {
  const p = makeProject(`${CONFIG}workflow:\n  setup_command: "true"\n`);
  let now = 1;
  const ctx = p.ctx({ now: () => (now += 10_000) });
  const run = { id: "f8-waiter-baseline", role: "ts-writer", requested_tier: "sonnet", label: "", tags: { setup: "true" }, brief_path: "b",
    checkout: p.root, cwd: p.root, timeout_s: 60, lease_wait_ms: 0, lease_wait_started_at: 1, lease_wait_until: null, created_at: 1,
    status: "waiting_lease" as const, cohort: "baseline", cohort_identity: "setup: true", had_host_prefix: true };
  p.store.insertRun(run as any);
  p.store.insertAttempt({ run_id: run.id, n: 1, tier: "sonnet", runtime: "codex", model: "m", argv: ["true"], env: {}, mux: "none", log_path: `${p.runsDir}/waiter.jsonl` });
  const api = (p.store as any).cohorts;
  let selections = 0;
  const original = api.selectAndInsertRun;
  api.selectAndInsertRun = (...args: unknown[]) => { selections++; return original(...args); };
  await ensureWaiter(ctx, run.id);
  assert.equal((p.store.getRun(run.id) as any).cohort, "baseline");
  assert.equal(selections, 0);
  assert.equal(existsSync(leaseDbPath(ctx.env, () => ctx.env.HOME!)), false);
  p.store.close();
});

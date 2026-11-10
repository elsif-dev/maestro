import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { makeProject } from "../helpers/project.ts";
import { leaseThenHost, ensureWaiter } from "../../src/lease/gate.ts";
import type { LeaseDeps } from "../../src/lease/db.ts";
import { leaseDbPath } from "../../src/config/home.ts";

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

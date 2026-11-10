import { test } from "node:test";
import assert from "node:assert/strict";
import { makeProject } from "../helpers/project.ts";
import { leaseThenHost, ensureWaiter } from "../../src/lease/gate.ts";
import type { LeaseDeps } from "../../src/lease/db.ts";

test("F3 S8 admission uses median-derived RSS and CPU width", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  const requests: { width: number; rssBytes: number }[] = [];
  ctx.cfg.workflow.test_command = "echo test";
  ctx.cfg.leaseCapacity = 4;
  Object.assign(ctx, { leaseDeps: {
    env: ctx.env, homedir: () => ctx.env.HOME!, now: () => 1, procStart: (pid: number) => pid === 424242 ? null : "start", bootId: () => "boot",
    readMounts: () => "dev / ext4 rw 0 0",
    fits: (_live: unknown, request: { width: number; rssBytes: number }) => { requests.push(request); return false; },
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
  assert.equal(requests.at(-1)?.rssBytes, 201);
  assert.equal(requests.at(-1)?.width, 2);
  p.store.casRun("f3", {}, { status: "waiting_lease" });
  await ensureWaiter(ctx, "f3");
  assert.equal(requests.at(-1)?.rssBytes, 201);
  assert.equal(requests.at(-1)?.width, 2);
});

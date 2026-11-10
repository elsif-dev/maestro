import { test } from "node:test";
import assert from "node:assert/strict";
import { makeProject } from "../helpers/project.ts";
import { leaseThenHost, ensureWaiter } from "../../src/lease/gate.ts";
import type { LeaseDeps } from "../../src/lease/db.ts";

test("F3 S8 admission RSS", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  const requests: { width: number; rssBytes: number }[] = [];
  ctx.cfg.workflow.setup_command = "echo setup";
  ctx.cfg.leaseCapacity = 1;
  Object.assign(ctx, { leaseDeps: {
    env: ctx.env, homedir: () => ctx.env.HOME!, now: () => 1, procStart: (pid: number) => pid === 424242 ? null : "start", bootId: () => "boot",
    readMounts: () => "dev / ext4 rw 0 0",
    fits: (_live: unknown, request: { width: number; rssBytes: number }) => { requests.push(request); return false; },
  } satisfies LeaseDeps, spawnWaiter: async () => ({ pid: 424242 }) });
  p.store.insertRun({ id: "f3", role: "ts-writer", requested_tier: "x", label: "", tags: { setup: "true" }, brief_path: "b", checkout: p.root,
    cwd: p.root, timeout_s: 60, created_at: 1, status: "pending" });
  p.store.insertAttempt({ run_id: "f3", n: 1, tier: "x", runtime: "codex", model: "m", argv: ["true"], env: {}, mux: "none", launched_at: undefined, log_path: "/tmp/f3.jsonl" });
  const run = p.store.getRun("f3")!;
  const attempt = p.store.getAttempt("f3", 1)!;
  await leaseThenHost(ctx, run, attempt);
  assert.equal(requests.at(-1)?.rssBytes, 1_073_741_824);
  p.store.casRun("f3", {}, { status: "waiting_lease" });
  await ensureWaiter(ctx, "f3");
  assert.equal(requests.at(-1)?.rssBytes, 1_073_741_824);
});

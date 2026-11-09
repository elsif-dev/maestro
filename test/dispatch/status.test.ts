import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { status } from "../../src/dispatch/status.ts";
import type { Ctx } from "../../src/dispatch/launch.ts";
import { recordPath } from "../../src/serve/lifecycle.ts";
import { procStart } from "../../src/runner/procs.ts";
import { makeProject, type Project } from "../helpers/project.ts";

// `src/config/home.ts` and `src/lease/db.ts` land in later tasks; import them lazily so a
// missing module fails only the F1 test below, not the pre-existing test in this file.
type LeaseDeps = {
  env: Record<string, string>; homedir: () => string; now: () => number;
  procStart: (pid: number) => string | null; bootId: () => string | null; readMounts: () => string | null;
  fits: (live: { width: number; rssBytes: number }[], request: { width: number; rssBytes: number }, cap: number | undefined) => boolean;
};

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

const DEAD_PID = 999_999_929;
const DEAD_START = "0";

function queuedRun(p: Project, id: string, now: number, waitStartedAt: number): void {
  const brief_path = join(p.runsDir, `${id}.brief.md`);
  writeFileSync(brief_path, "brief");
  p.store.insertRun({
    id, role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path,
    checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: undefined,
    created_at: now, status: "waiting_lease",
    lease_wait_started_at: waitStartedAt, lease_wait_until: now + 60_000,
  } as unknown as Parameters<typeof p.store.insertRun>[0]);
  p.store.insertAttempt({
    run_id: id, n: 1, tier: "free-cloud", runtime: "opencode", model: "opencode/big-pickle",
    argv: [], env: {}, mux: "none", log_path: join(p.runsDir, `${id}.1.jsonl`),
  });
}

test("status adds the docs URL from the matching worktree serve record", () => {
  const p = makeProject();
  const path = join(p.root, ".maestro/worktrees/feat-docs");
  const branch = "feat/docs";
  p.store.insertRun({ id: "r", role: "explorer", requested_tier: "free-cloud", label: "", tags: {},
    brief_path: "b", checkout: p.root, cwd: path, timeout_s: 60, deadline_at: 1, created_at: 1, status: "running",
    worktree: { path, branch, base: "main", links: [], mux: "none", ref: null } });
  p.store.insertAttempt({ run_id: "r", n: 1, tier: "free-cloud", runtime: "opencode", model: "local/qwen", argv: [], env: {}, mux: "none", log_path: "missing" });
  const record = recordPath(p.root, branch);
  mkdirSync(join(p.root, ".maestro/runs/serve"), { recursive: true });
  writeFileSync(record, JSON.stringify({ port: 3456, pid: 123, root: path }));
  try {
    assert.equal(status(p.ctx(), { ids: ["r"] })[0]?.docs_url, "http://127.0.0.1:3456/docs/");
    writeFileSync(record, JSON.stringify({ port: 3456, pid: 123, root: join(p.root, "other") }));
    assert.equal(status(p.ctx(), { ids: ["r"] })[0]?.docs_url, undefined);
  } finally { p.store.close(); }
});

test("F1 S18 waiting status JSON live, dead, and DB error shapes", async () => {
  const { leaseDbPath } = await import("../../src/config/home.ts");
  const { admit } = await import("../../src/lease/db.ts");
  const p = makeProject();
  const base = p.ctx();
  const fixedNow = Date.now();
  const now = () => fixedNow;
  const ctx = { ...base, now, leaseDeps: deps(base.env, { now }) } as Ctx;
  const dbPath = leaseDbPath(ctx.env, () => ctx.env.HOME!);
  const d = deps(ctx.env, { now });
  const fixtureNow = now();

  const occupierAdmit = admit(dbPath, d, {
    runId: "occupier-run", attemptN: 1, checkout: p.root,
    commands: [{ kind: "setup", command: "sleep 120" }],
    width: 1, rssBytes: 0, priority: 0,
    holder: { pid: process.pid, start: procStart(process.pid)!, bootId: "F1-boot-id" },
    proof: "occupier-proof", waitUntil: null,
  }, 1);
  assert.equal(occupierAdmit.ok, "granted");

  // Live: a real holder (this process) is the queue head.
  queuedRun(p, "live-run", fixtureNow, fixtureNow - 12_400);
  const liveAdmit = admit(dbPath, d, {
    runId: "live-run", attemptN: 1, checkout: p.root,
    commands: [{ kind: "setup", command: "sleep 120" }],
    width: 1, rssBytes: 0, priority: 0,
    holder: { pid: process.pid, start: procStart(process.pid)!, bootId: "F1-boot-id" },
    proof: "live-proof", waitUntil: null,
  }, 1);
  assert.equal(liveAdmit.ok, "queued");
  const live = status(ctx, { ids: ["live-run"] })[0] as unknown as {
    status: string; lease_wait_s?: number; lease_position?: number; lease_waiter?: string; lease_error?: string;
  };
  assert.equal(live.status, "waiting_lease");
  assert.equal(live.lease_wait_s, 12.4);
  assert.equal(live.lease_position, 1);
  assert.equal(live.lease_waiter, "live");
  assert.equal("lease_error" in live, false);

  // Dead: the stored holder is not alive.
  queuedRun(p, "dead-run", fixtureNow, fixtureNow - 3_000);
  const deadAdmit = admit(dbPath, d, {
    runId: "dead-run", attemptN: 1, checkout: p.root,
    commands: [{ kind: "setup", command: "sleep 120" }],
    width: 1, rssBytes: 0, priority: 0,
    holder: { pid: DEAD_PID, start: DEAD_START, bootId: "F1-boot-id" },
    proof: "dead-proof", waitUntil: null,
  }, 2);
  assert.equal(deadAdmit.ok, "queued");
  const dead = status(ctx, { ids: ["dead-run"] })[0] as unknown as {
    status: string; lease_wait_s?: number; lease_position?: number; lease_waiter?: string; lease_error?: string;
  };
  assert.equal(dead.status, "waiting_lease");
  assert.equal(dead.lease_wait_s, 3.0);
  assert.equal(dead.lease_waiter, "dead");
  assert.equal("lease_position" in dead, false);
  assert.equal("lease_error" in dead, false);

  // DB error: a corrupt lease file fails every read closed.
  queuedRun(p, "error-run", fixtureNow, fixtureNow - 7_000);
  writeFileSync(dbPath, "not a sqlite database");
  const errored = status(ctx, { ids: ["error-run"] })[0] as unknown as {
    status: string; lease_wait_s?: number; lease_position?: number; lease_waiter?: string; lease_error?: string;
  };
  assert.equal(errored.status, "waiting_lease");
  assert.equal(errored.lease_wait_s, 7.0);
  assert.equal("lease_position" in errored, false);
  assert.equal("lease_waiter" in errored, false);
  assert.equal(typeof errored.lease_error, "string");
  assert.ok(errored.lease_error!.includes(dbPath));
});

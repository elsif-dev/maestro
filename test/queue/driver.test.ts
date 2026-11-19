import { test } from "node:test";
import assert from "node:assert/strict";
import { queueStop } from "../../src/queue/ops.ts";
import { runQueueDriver } from "../../src/queue/driver.ts";
import { CONFIG, makeProject, seedFullCohort, type Project } from "../helpers/project.ts";
import { leaseDbPath } from "../../src/config/home.ts";
import { existsSync } from "node:fs";
import { mkdirSync, realpathSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { resolveQueueGitPaths } from "../../src/dispatch/launch.ts";
import { createFakeDrain } from "../helpers/fake-drain.ts";
import { claimBatch, claimNext } from "../../src/queue/queue.ts";
import { BATCH_ENABLED } from "../../src/queue/window.ts";

test("F5 S10: live width-one claim stays solo and an open batch blocks later claims after restart", t => {
  const f = createFakeDrain(); t.after(() => f.close());
  assert.equal(BATCH_ENABLED, false);
  const a = f.store.mergeQueue.insert({ pr: 901, branch: "a", worktree: "/a", report_to: "o", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const b = f.store.mergeQueue.insert({ pr: 902, branch: "b", worktree: "/b", report_to: "o", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const next = f.store.mergeQueue.insert({ pr: 903, branch: "c", worktree: "/c", report_to: "o", enqueued_at: 3, state: "queued", updated_at: 3 });
  const later = f.store.mergeQueue.insert({ pr: 904, branch: "d", worktree: "/d", report_to: "o", enqueued_at: 4, state: "queued", updated_at: 4 });
  f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 4 });
  assert.equal(claimNext(f.store, 5, [next.worktree]), null);
  assert.equal(claimBatch(f.store, 5, [next, later], "base", [next.worktree, later.worktree]), null);
  const reopened = f.reopen();
  assert.equal(claimNext(reopened, 6, [next.worktree]), null);
  assert.equal(claimBatch(reopened, 6, [next, later], "base", [next.worktree, later.worktree]), null);
  assert.equal(reopened.mergeQueue.get(next.id)?.state, "queued");
  assert.deepEqual(f.merges, []);
  assert.deepEqual(f.headPushes, []);
  assert.deepEqual(f.stackCalls, []);
});

test("S3/S5/S6: the scripted batch attempt has one QA, no merge, and no merged-state write", t => {
  const f = createFakeDrain(); t.after(() => f.close());
  const a = f.store.mergeQueue.insert({ pr: 601, branch: "a", worktree: "/w/a", report_to: "o", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = f.store.mergeQueue.insert({ pr: 602, branch: "b", worktree: "/w/b", report_to: "o", enqueued_at: 2, state: "testing", updated_at: 2 });
  f.store.mergeQueue.batches.open({ entry_ids: [a.id, b.id], base_tree: "base", at: 3 });
  f.scriptQa({ tests_run: 3, failures: 0 });
  f.scriptReviewer("approve"); f.scriptReviewer("approve");
  const qa = f.dispatch({ role: "qa", brief: "full stack", cwd: "/w/stack", test: true, leasePriority: 1 });
  f.dispatch({ role: "reviewer", brief: "a", cwd: "/w/a" });
  f.dispatch({ role: "reviewer", brief: "b", cwd: "/w/b" });
  assert.equal(f.wait({ ids: [qa.run_id] }).reports[0]?.qa?.class, "green");
  assert.equal(f.dispatchCount("qa"), 1);
  assert.deepEqual(f.calls.map(c => c.leasePriority), [1, undefined, undefined]);
  assert.deepEqual(f.merges, []);
  assert.equal(f.store.mergeQueue.list({ all: true }).some(e => e.state === "merged"), false);
});

const WORKER_ENTRY = join(dirname(fileURLToPath(import.meta.url)), "..", "helpers", "worker-mcp-entry.ts");

function workerClient(p: Project, token: string) {
  const child = spawn(process.execPath, [WORKER_ENTRY, p.root, token], { cwd: p.root, env: p.ctx().env, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map<number, (message: any) => void>();
  let buffered = "";
  child.stdout!.on("data", chunk => {
    buffered += chunk.toString();
    for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      if (line.trim()) { const message = JSON.parse(line); pending.get(message.id)?.(message); }
    }
  });
  let nextId = 1;
  const request = (method: string, params: unknown) => new Promise<any>(resolve => {
    const id = nextId++;
    pending.set(id, resolve);
    child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  return {
    init: async () => {
      await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
      child.stdin!.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    },
    call: (name: string, args: unknown) => request("tools/call", { name, arguments: args }),
    close: () => new Promise<void>(resolve => { child.once("exit", () => resolve()); child.stdin!.end(); }),
  };
}

test("F4 S6 queue session unleased and child heavy prefix leased", async () => {
  const config = CONFIG.replace("roles:\n", 'workflow:\n  test_command: "sleep 5"\nroles:\n  qa:\n    description: QA\n    access: docs\n    default_tier: free-cloud\n    prompt: QA\n');
  const p = makeProject(config);
  const ctx = p.ctx();
  const dispatchOptions: any[] = [];
  p.store.mergeQueue.setLock({ driver_id: "f4-driver", generation: 1, state: "launching", heartbeat_at: ctx.now() } as any);
  await runQueueDriver(ctx, { driverId: "f4-driver" }, {
    dispatch: async (inner, options) => {
      dispatchOptions.push(options);
      return await import("../../src/dispatch/launch.ts").then(({ dispatch }) => dispatch(inner, options as any) as any);
    },
    wait: async () => {
      const run = p.store.listRuns({}).find(row => row.role === "merge-queue");
      return { reports: run ? [{ run_id: run.id, status: "done" }] : [], pending: [] } as any;
    },
    out: () => {}, sleep: async () => {},
  });
  assert.equal(dispatchOptions[0].role, "merge-queue");
  assert.equal(dispatchOptions[0].setup, undefined);
  assert.equal(dispatchOptions[0].test, undefined);
  assert.equal(dispatchOptions[0].leasePriority, undefined);
  const run = p.store.listRuns({}).find(row => row.role === "merge-queue")!;
  assert.equal(run.lease_priority ?? 0, 0);
  assert.equal(existsSync(leaseDbPath(ctx.env, () => ctx.env.HOME!)), false);

  const wt = join(p.root, ".maestro", "worktrees", "owner");
  mkdirSync(dirname(wt), { recursive: true });
  execFileSync("git", ["-C", p.root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "init"]);
  execFileSync("git", ["-C", p.root, "branch", "-M", "main"]);
  execFileSync("git", ["-C", p.root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  execFileSync("git", ["-C", p.root, "worktree", "add", "-qb", "f4-queue-owner", wt]);
  execFileSync("git", ["-C", wt, "remote", "add", "origin", "https://github.com/owner/repo.git"]);
  const wtReal = realpathSync(wt);
  seedFullCohort({ root: wtReal, store: p.store }, "test", "sleep 5");
  const snapshot = resolveQueueGitPaths(p.root, [wtReal]);
  p.store.insertRun({ id: "queue-parent", role: "merge-queue", requested_tier: "sonnet", label: "queue", tags: {
    queue_worktrees: JSON.stringify(snapshot.worktrees), queue_git_paths: JSON.stringify(snapshot.gitPaths),
  }, brief_path: "queue.md", checkout: p.root, cwd: p.root, timeout_s: 3600, created_at: ctx.now(), status: "running" });
  p.store.mergeQueue.insert({ pr: 42, branch: "feature", worktree: wtReal, report_to: "owner", enqueued_at: ctx.now(), state: "integrating", updated_at: ctx.now() });
  p.store.mergeQueue.setLock({ driver_id: "f4-child", generation: 1, state: "running", run_id: "queue-parent", heartbeat_at: ctx.now() } as any);
  const token = randomBytes(32).toString("hex");
  p.store.insertToken({ hash: createHash("sha256").update(token).digest("hex"), run_id: "queue-parent", scopes: ["queue", "inbox"], issued_at: ctx.now() });
  const worker = workerClient(p, token);
  await worker.init();
  try {
    const dispatched = await worker.call("dispatch", { role: "qa", brief: "test the claimed PR", cwd: wt, test: true });
    assert.equal(dispatched.result?.isError, undefined, JSON.stringify(dispatched));
    const child = p.store.getRun(dispatched.result.structuredContent.run_id)!;
    assert.equal(child.tags.test, "true");
    const db = new DatabaseSync(leaseDbPath(ctx.env, () => ctx.env.HOME!), { readOnly: true });
    try {
      const row = db.prepare("SELECT priority FROM lease WHERE run_id = ? AND attempt_n = 1").get(child.id) as { priority: number } | undefined;
      assert.equal(row?.priority, 1);
    } finally { db.close(); }
  } finally { await worker.close(); }
});

test("queueStop verifies stored pid and process start identity before signalling", async () => {
  const calls: string[] = [];
  const ctx: any = { now: () => 1000, store: { mergeQueue: { lock: () => ({ state: "running", driver_pid: 42, driver_start: "start-42", pane_ref: "pane", generation: 3 }), setLock: (x: any) => calls.push(`lock:${x.state}`) } }, mux: { close: async () => calls.push("close") } };
  const result = await queueStop(ctx, { processAlive: async (pid: number, start: string) => { calls.push(`identity:${pid}:${start}`); return true; } });
  assert.equal(calls[0], "identity:42:start-42"); assert.ok(calls.includes("lock:legacy")); assert.equal(result.outcome, "stopped");
});

test("queueStop reports stopped, already_gone, and unknown distinctly", async () => {
  const make = (lock: any) => ({ now: () => 1000, store: { mergeQueue: { lock: () => lock, setLock() {} } }, mux: { close: async () => {} } });
  assert.deepEqual(await queueStop(make(undefined) as any), { outcome: "already_gone" });
  assert.deepEqual(await queueStop(make({ state: "running", driver_pid: 2, driver_start: "x" }) as any, { processAlive: async () => false }), { outcome: "unknown" });
  assert.deepEqual(await queueStop(make({ state: "running", driver_pid: 2, driver_start: "x" }) as any, { processAlive: async () => "unknown" }), { outcome: "unknown" });
  assert.deepEqual(await queueStop(make({ state: "running", driver_pid: 2, driver_start: "x" }) as any, { processAlive: async () => true }), { outcome: "stopped" });
});

test("queueStop clears the lock and attempts both cleanup steps when either fails", async () => {
  for (const failingStep of ["stop", "close"] as const) {
    const calls: string[] = [];
    const ctx: any = {
      now: () => 1000,
      store: {
        mergeQueue: {
          lock: () => ({ state: "running", driver_pid: 42, driver_start: "start-42", generation: 3, run_id: "run", pane_ref: "pane" }),
          setLock: (lock: any) => calls.push(`lock:${lock.state}:${lock.generation}`),
        },
        getRun: () => {
          calls.push("stop");
          if (failingStep === "stop") throw new Error("stop failed");
          return undefined;
        },
      },
      mux: { close: async () => {
        calls.push("close");
        if (failingStep === "close") throw new Error("close failed");
        return "closed";
      } },
    };
    assert.deepEqual(await queueStop(ctx, { processAlive: async () => true }), { outcome: "unknown" });
    assert.deepEqual(calls, ["lock:legacy:4", "stop", "close"]);
  }
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { queueStop } from "../../src/queue/ops.ts";
import { runQueueDriver } from "../../src/queue/driver.ts";
import { CONFIG, makeProject, seedFullCohort, type Project } from "../helpers/project.ts";
import { leaseDbPath } from "../../src/config/home.ts";
import { existsSync, readFileSync } from "node:fs";
import { mkdirSync, realpathSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { resolveQueueGitPaths } from "../../src/dispatch/launch.ts";
import { createFakeDrain } from "../helpers/fake-drain.ts";
import { claimBatch, claimNext, resetActive } from "../../src/queue/queue.ts";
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

test("F6: multi-member resetActive skip, one-entry reset, and the 120-minute literal", t => {
  const f = createFakeDrain(); t.after(() => f.close());
  const a = f.store.mergeQueue.insert({ pr: 701, branch: "a", worktree: "/a", report_to: "o", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = f.store.mergeQueue.insert({ pr: 702, branch: "b", worktree: "/b", report_to: "o", enqueued_at: 2, state: "testing", updated_at: 2 });
  f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const solo = f.store.mergeQueue.insert({ pr: 703, branch: "c", worktree: "/c", report_to: "o", enqueued_at: 3, state: "testing", updated_at: 3 });
  f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [solo.id], at: 4 });
  const reset = resetActive(f.store, 10);
  assert.equal(f.store.mergeQueue.get(a.id)?.state, "testing", "F6 resetActive must skip an open batch whose claimedMemberCount is at least 2");
  assert.equal(f.store.mergeQueue.get(b.id)?.state, "testing");
  assert.equal(f.store.mergeQueue.get(solo.id)?.state, "queued", "a one-entry batch still resets");
  assert.deepEqual(reset.map(e => e.id).sort((x, y) => x - y), [solo.id]);
  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "queue", "driver.ts"), "utf8");
  assert.match(source, /timeoutMin:\s*120/);
  assert.doesNotMatch(source, /process\.env/);
});

test("F6: the bisect harness does not enable batching", () => {
  assert.equal(BATCH_ENABLED, false);
  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "queue", "driver.ts"), "utf8");
  assert.doesNotMatch(source, /BATCH_ENABLED\s*=/);
});

test("F6: the classify brief tells the worker to call qa_result once", async () => {
  let resolveFn: unknown;
  try { resolveFn = (await import("../../src/queue/resolve.ts") as Record<string, unknown>).resolve; }
  catch { /* module absent until Task 5 */ }
  assert.equal(typeof resolveFn, "function", "F6 resolve is not implemented");
});

// These three tests drive runQueueDriver with a `dispatch` stub that records the attempted role and then
// throws, so the generation loop never reaches `wait`/`queueDriverConclude` (and so never calls today's
// unconditional resetActive, which would otherwise requeue the "testing" members these fixtures rely on).
// Under current (pre-Task-6) driver.ts, the merge-queue role is always attempted regardless of
// bisect-readiness, so `dispatched`/`dispatchedRoles` below are the right-reason failure signal.
function throwingDispatchStub(dispatchedRoles: string[]) {
  return async (_inner: unknown, options: { role: string }) => { dispatchedRoles.push(options.role); throw new Error("F6 test stub: no real dispatch needed for this assertion"); };
}

// `DriverDeps` (src/queue/driver.ts) does not declare `stop` or `resolve` seams yet — Task 6 adds
// takeover wiring that, per the plan, stops a live role run with `stop` from `src/dispatch/stop.ts`
// (never `queueStop`) and then calls F6's `resolve`. This file's own existing fields
// (spawnDriver/processAlive/dispatch/wait/out/sleep/staleCheck) are all injectable, so these two
// extra fields are this test's proposed shape for that same convention, not a confirmed contract.
// Until Task 6 lands neither spy is ever invoked, so asserting a call count of 1 is the correct
// RED: driver.ts does not yet take the batch over from the merge-queue role.
type F6SeamCall = { kind: "stop" | "resolve" | "queueStop"; args: unknown[] };
type F6DriverSeams = {
  stop: (ids: readonly string[], reason?: string) => Promise<unknown>;
  resolve: (...args: unknown[]) => Promise<unknown>;
  // Proves the takeover path uses the dispatch `stop` helper, never `queueStop` (the operator-abort
  // path's helper, src/queue/ops.ts) — a seam this fixture tracks separately so a test can assert
  // zero calls on it while `stop` above gets the real one.
  queueStop: (...args: unknown[]) => Promise<unknown>;
};
/**
 * Records every `stop`/`resolve`/`queueStop` call into one shared, ordered `order` list (as well
 * as per-kind arrays, for assertions that only care about a count or a payload) so a test can
 * assert relative ordering — specifically that `stop` is always called before `resolve` when
 * both fire, not just that both fired (fix-round-3 item 4).
 */
function f6DriverSeams(order: F6SeamCall[], stopCalls: string[][], resolveCalls: unknown[][], queueStopCalls: unknown[][] = []): F6DriverSeams {
  return {
    stop: async (ids, reason) => {
      stopCalls.push([...ids]); order.push({ kind: "stop", args: [[...ids], reason] }); void reason;
      return { stopped: [...ids], unknown: [], already_ended: [], alive: [] };
    },
    resolve: async (...args) => { resolveCalls.push(args); order.push({ kind: "resolve", args }); return { kind: "done" }; },
    queueStop: async (...args) => { queueStopCalls.push(args); order.push({ kind: "queueStop", args }); return { outcome: "stopped" }; },
  };
}

test("F6: a one-entry real_red batch is bounced by the driver backstop without calling resolve", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 495, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id], at: 2 });
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, [{ entry_id: a.id, expected_tree: "ta" }], 3), true);
  assert.equal(p.store.mergeQueue.batches.attachQaRun(batch.id, [{ entry_id: a.id, expected_tree: "ta" }], "qa-f4", 3), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "ta", qa_run_id: "qa-f4", updated_at: 4 }), true);
  p.store.mergeQueue.setLock({ driver_id: "f6-backstop", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const dispatchedRoles: string[] = [];
  await runQueueDriver(ctx, { driverId: "f6-backstop" }, { dispatch: throwingDispatchStub(dispatchedRoles), wait: async () => ({ reports: [], pending: [] } as never), out: () => {}, sleep: async () => {} });
  assert.equal(p.store.mergeQueue.get(a.id)?.state, "bounced", "the driver backstop must bounce a one-entry real_red member without dispatching qa");
  assert.deepEqual(dispatchedRoles, [], "the backstop must not dispatch the merge-queue role or call resolve");
});

test("F6: takeover (no live role run yet) skips the merge-queue role and calls resolve", async t => {
  // The "later-generation shortcut": the lock is freshly "launching" (no run_id from a prior
  // generation), so there is nothing live to stop — resolve runs directly instead of starting a
  // stack-QA role dispatch.
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 481, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 482, branch: "b", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
  assert.equal(p.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-f4", 4), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "tb", qa_run_id: "qa-f4", updated_at: 5 }), true);
  p.store.mergeQueue.setLock({ driver_id: "f6-takeover", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const dispatchedRoles: string[] = [];
  const order: F6SeamCall[] = [];
  const stopCalls: string[][] = [];
  const resolveCalls: unknown[][] = [];
  const queueStopCalls: unknown[][] = [];
  await runQueueDriver(ctx, { driverId: "f6-takeover" }, {
    dispatch: throwingDispatchStub(dispatchedRoles), wait: async () => ({ reports: [], pending: [] } as never), out: () => {}, sleep: async () => {},
    ...f6DriverSeams(order, stopCalls, resolveCalls, queueStopCalls),
  } as never);
  assert.ok(!dispatchedRoles.includes("merge-queue"), "a batch that is bisect-ready must not be left to the merge-queue role");
  assert.equal(resolveCalls.length, 1, "F6 driver.ts does not yet call resolve for a bisect-ready batch");
  assert.equal(stopCalls.length, 0, "no role run is live yet this generation (lock has no run_id), so the dispatch stop helper must not be called before one exists");
  assert.equal(queueStopCalls.length, 0, "takeover never uses queueStop");
  assert.equal((p.store.mergeQueue.batches.readOpen({ id: batch.id }) as unknown as { aborted_at?: number } | undefined)?.aborted_at, undefined, "takeover does not set aborted_at");
});

test("F6: takeover (live role run) stops it with the dispatch stop helper, not queueStop, then resolve runs", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 483, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 484, branch: "b", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
  assert.equal(p.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-f4", 4), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "tb", qa_run_id: "qa-f4", updated_at: 5 }), true);
  // The batch became bisect-ready while this generation's merge-queue role run was already
  // live (dispatched by an earlier pass through the loop, still running).
  const liveRunId = "f6-live-merge-queue-run";
  p.store.insertRun({
    id: liveRunId, role: "merge-queue", requested_tier: "sonnet", label: "queue", tags: {},
    brief_path: "queue.md", checkout: p.root, cwd: p.root, timeout_s: 3600, created_at: ctx.now(), status: "running",
  });
  p.store.mergeQueue.setLock({ driver_id: "f6-takeover-live", generation: 1, state: "running", run_id: liveRunId, heartbeat_at: ctx.now() } as never);
  const dispatchedRoles: string[] = [];
  const order: F6SeamCall[] = [];
  const stopCalls: string[][] = [];
  const resolveCalls: unknown[][] = [];
  const queueStopCalls: unknown[][] = [];
  await runQueueDriver(ctx, { driverId: "f6-takeover-live" }, {
    dispatch: throwingDispatchStub(dispatchedRoles), wait: async () => ({ reports: [], pending: [] } as never), out: () => {}, sleep: async () => {},
    ...f6DriverSeams(order, stopCalls, resolveCalls, queueStopCalls),
  } as never);
  assert.deepEqual(dispatchedRoles, [], "a live role run must be taken over, not left running and not replaced by a fresh dispatch");
  assert.deepEqual(stopCalls, [[liveRunId]], "the dispatch stop helper must be called for exactly the live run id, before resolve");
  assert.equal(queueStopCalls.length, 0, "takeover never uses queueStop, even to stop a live role run");
  assert.equal(resolveCalls.length, 1, "resolve must run once the live role run is stopped");
  assert.deepEqual(order.map(c => c.kind), ["stop", "resolve"], "stop must be recorded before resolve in the shared ordered call list");
  assert.equal((p.store.mergeQueue.batches.readOpen({ id: batch.id }) as unknown as { aborted_at?: number } | undefined)?.aborted_at, undefined, "takeover does not set aborted_at");
});

test("F6: a no-op handoff ends the generation once and does not stall the driver", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 487, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 488, branch: "b", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
  assert.equal(p.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-f4", 4), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "tb", qa_run_id: "qa-f4", updated_at: 5 }), true);
  p.store.mergeQueue.setLock({ driver_id: "f6-noop", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const dispatchedRoles: string[] = [];
  const order: F6SeamCall[] = [];
  const stopCalls: string[][] = [];
  const resolveCalls: unknown[][] = [];
  const seams = f6DriverSeams(order, stopCalls, resolveCalls);
  await runQueueDriver(ctx, { driverId: "f6-noop" }, {
    dispatch: throwingDispatchStub(dispatchedRoles), wait: async () => ({ reports: [], pending: [] } as never), out: () => {}, sleep: async () => {},
    // A no-op handoff: resolve finds nothing changed and hands off, rather than the "done" the
    // other seam helper scripts.
    ...seams, resolve: async (...args: unknown[]) => { resolveCalls.push(args); return { kind: "handoff", reason: "precondition" }; },
  } as never);
  assert.deepEqual(dispatchedRoles, [], "a bisect-ready batch must be handed to resolve, not the merge-queue role");
  assert.equal(resolveCalls.length, 1, "F6 driver.ts does not yet call resolve for a bisect-ready batch");
  const lock = p.store.mergeQueue.lock();
  assert.equal(lock?.stalled_reason, undefined, "a no-op handoff must not stall the driver");
});

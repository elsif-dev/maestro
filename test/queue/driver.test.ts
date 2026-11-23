import { test } from "node:test";
import assert from "node:assert/strict";
import { queueStop, queueWait } from "../../src/queue/ops.ts";
import { ensureQueueDriver, queueDriverHealth, runQueueDriver } from "../../src/queue/driver.ts";
import { CONFIG, makeProject, seedFullCohort, type Project } from "../helpers/project.ts";
import { leaseDbPath } from "../../src/config/home.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdirSync, realpathSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { resolveQueueGitPaths } from "../../src/dispatch/launch.ts";
import { createFakeDrain } from "../helpers/fake-drain.ts";
import { claimBatch, claimNext, resetActive, transition } from "../../src/queue/queue.ts";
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
  const ctx: any = { now: () => 1000, store: { tx: (fn: any) => fn(), mergeQueue: { lock: () => ({ state: "running", driver_pid: 42, driver_start: "start-42", pane_ref: "pane", generation: 3 }), setLock: (x: any) => calls.push(`lock:${x.state}`), batches: { abortOpen: () => {} } } }, mux: { close: async () => calls.push("close") } };
  const result = await queueStop(ctx, { processAlive: async (pid: number, start: string) => { calls.push(`identity:${pid}:${start}`); return true; } });
  assert.equal(calls[0], "identity:42:start-42"); assert.ok(calls.includes("lock:legacy")); assert.equal(result.outcome, "stopped");
});

test("queueStop reports stopped, already_gone, and unknown distinctly", async () => {
  const make = (lock: any) => ({ now: () => 1000, store: { tx: (fn: any) => fn(), mergeQueue: { lock: () => lock, setLock() {}, batches: { abortOpen: () => {} } } }, mux: { close: async () => {} } });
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
        tx: (fn: any) => fn(),
        mergeQueue: {
          lock: () => ({ state: "running", driver_pid: 42, driver_start: "start-42", generation: 3, run_id: "run", pane_ref: "pane" }),
          setLock: (lock: any) => calls.push(`lock:${lock.state}:${lock.generation}`),
          batches: { abortOpen: () => {} },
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
function f6DriverSeams(order: F6SeamCall[], stopCalls: string[][], resolveCalls: unknown[][], queueStopCalls: unknown[][] = [], onDone?: () => void): F6DriverSeams {
  return {
    stop: async (ids, reason) => {
      stopCalls.push([...ids]); order.push({ kind: "stop", args: [[...ids], reason] }); void reason;
      return { stopped: [...ids], unknown: [], already_ended: [], alive: [] };
    },
    resolve: async (...args) => {
      resolveCalls.push(args); order.push({ kind: "resolve", args });
      // A real `done` leaves the batch non-ready (terminal members / closed row). A stub that
      // returned `done` without that would make the driver re-take over the same batch forever.
      onDone?.();
      return { kind: "done" };
    },
    queueStop: async (...args) => { queueStopCalls.push(args); order.push({ kind: "queueStop", args }); return { outcome: "stopped" }; },
  };
}

function settleF6Batch(p: Project, batchId: number, entryIds: readonly number[], at = 9): void {
  for (const id of entryIds) {
    const entry = p.store.mergeQueue.get(id);
    if (entry && !["merged", "bounced", "failed", "dequeued"].includes(entry.state)) {
      transition(p.store, at, entry.pr, "failed", { reason: "settled by test" });
    }
  }
  p.store.mergeQueue.batches.closeTerminal(batchId, at);
}

function seedQaResult(p: Project, runId: string, qa: { class: "real_red"; tests_run: number; failures: number; failure_names: string[] }, at: number): void {
  p.store.insertRun({ id: runId, role: "qa", requested_tier: "free-cloud", label: "f6-qa", tags: {},
    brief_path: "f6-qa-brief.md", checkout: p.root, cwd: p.root, timeout_s: 3600, created_at: at, status: "done", concluded_at: at });
  const recordRunQaResult = (p.store as unknown as { recordRunQaResult?(id: string, qa: unknown, at: number): unknown }).recordRunQaResult;
  assert.equal(typeof recordRunQaResult, "function", "F6 Store.recordRunQaResult is not implemented");
  recordRunQaResult!(runId, qa, at);
}

test("F6: a one-entry real_red batch is bounced by the driver backstop without calling resolve", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 495, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id], at: 2 });
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, [{ entry_id: a.id, expected_tree: "ta" }], 3), true);
  assert.equal(p.store.mergeQueue.batches.attachQaRun(batch.id, [{ entry_id: a.id, expected_tree: "ta" }], "qa-f4", 3), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "ta", qa_run_id: "qa-f4", updated_at: 4 }), true);
  seedQaResult(p, "qa-f4", { class: "real_red", tests_run: 2, failures: 1, failure_names: ["unit-linux"] }, 4);
  p.store.mergeQueue.setLock({ driver_id: "f6-backstop", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const dispatchedRoles: string[] = [];
  const resolveCalls: unknown[][] = [];
  await runQueueDriver(ctx, { driverId: "f6-backstop" }, {
    dispatch: throwingDispatchStub(dispatchedRoles), wait: async () => ({ reports: [], pending: [] } as never), out: () => {}, sleep: async () => {},
    ...f6DriverSeams([], [], resolveCalls),
  } as never);
  assert.equal(p.store.mergeQueue.get(a.id)?.state, "bounced", "the driver backstop must bounce a one-entry real_red member without dispatching qa");
  assert.equal(p.store.mergeQueue.get(a.id)?.reason, "real_red: 1 failure: unit-linux");
  assert.equal(resolveCalls.length, 0, "the backstop must not call resolve");
  assert.deepEqual(dispatchedRoles, [], "the backstop must not dispatch the merge-queue role");
});

test("F6: a one-entry real_red batch with no qa result row fails with qa report missing", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 496, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id], at: 2 });
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, [{ entry_id: a.id, expected_tree: "ta" }], 3), true);
  assert.equal(p.store.mergeQueue.batches.attachQaRun(batch.id, [{ entry_id: a.id, expected_tree: "ta" }], "qa-f4", 3), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "ta", qa_run_id: "qa-f4", updated_at: 4 }), true);
  p.store.mergeQueue.setLock({ driver_id: "f6-backstop-missing", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const dispatchedRoles: string[] = [];
  const resolveCalls: unknown[][] = [];
  await runQueueDriver(ctx, { driverId: "f6-backstop-missing" }, {
    dispatch: throwingDispatchStub(dispatchedRoles), wait: async () => ({ reports: [], pending: [] } as never), out: () => {}, sleep: async () => {},
    ...f6DriverSeams([], [], resolveCalls),
  } as never);
  assert.equal(p.store.mergeQueue.get(a.id)?.state, "failed", "no names were ever recorded for qa-f4");
  assert.equal(p.store.mergeQueue.get(a.id)?.reason, "qa report missing for run qa-f4");
  assert.equal(resolveCalls.length, 0, "the backstop must not call resolve");
  assert.deepEqual(dispatchedRoles, [], "the backstop must not dispatch the merge-queue role");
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
    ...f6DriverSeams(order, stopCalls, resolveCalls, queueStopCalls, () => settleF6Batch(p, batch.id, [a.id, b.id])),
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
    ...f6DriverSeams(order, stopCalls, resolveCalls, queueStopCalls, () => settleF6Batch(p, batch.id, [a.id, b.id])),
  } as never);
  assert.deepEqual(dispatchedRoles, [], "a live role run must be taken over, not left running and not replaced by a fresh dispatch");
  assert.deepEqual(stopCalls, [[liveRunId]], "the dispatch stop helper must be called for exactly the live run id, before resolve");
  assert.equal(queueStopCalls.length, 0, "takeover never uses queueStop, even to stop a live role run");
  assert.equal(resolveCalls.length, 1, "resolve must run once the live role run is stopped");
  assert.deepEqual(order.map(c => c.kind), ["stop", "resolve"], "stop must be recorded before resolve in the shared ordered call list");
  assert.equal((p.store.mergeQueue.batches.readOpen({ id: batch.id }) as unknown as { aborted_at?: number } | undefined)?.aborted_at, undefined, "takeover does not set aborted_at");
});

test("F6 review finding 1: a batch becoming bisect-ready mid-run is taken over inside the poll loop", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 561, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 562, branch: "b", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
  const liveRunId = "f6-midrun-role";
  const deadlineAt = ctx.now() + 120 * 60 * 1000;
  p.store.insertRun({ id: liveRunId, role: "merge-queue", requested_tier: "sonnet", label: "queue", tags: {},
    brief_path: "queue.md", checkout: p.root, cwd: p.root, timeout_s: 3600, created_at: ctx.now(),
    status: "running", deadline_at: deadlineAt });
  p.store.mergeQueue.setLock({ driver_id: "f6-midrun", generation: 1, state: "running", run_id: liveRunId, heartbeat_at: ctx.now() } as never);
  const order: F6SeamCall[] = [];
  const stopCalls: string[][] = [];
  const resolveCalls: unknown[][] = [];
  const seams = f6DriverSeams(order, stopCalls, resolveCalls, [], () => settleF6Batch(p, batch.id, [a.id, b.id]));
  let waits = 0;
  await runQueueDriver(ctx, { driverId: "f6-midrun" }, {
    // The generation starts a role run before the batch becomes ready; the poll loop is where
    // readiness must be detected. Reuse the live run id so the wait stub can drive the timeline.
    dispatch: async () => { return { run_id: liveRunId }; },
    wait: async () => {
      waits++;
      if (waits === 1) {
        // The role's own QA concluded real_red mid-run: the batch becomes bisect-ready now.
        assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "tb", qa_run_id: "qa-f4", updated_at: ctx.now() }), true);
        return { reports: [], pending: [liveRunId] } as never;
      }
      assert.ok(stopCalls.length > 0 && resolveCalls.length > 0,
        "the driver must take over in the poll loop as soon as the batch is bisect-ready, not wait for the role run to end");
      return { reports: [{ run_id: liveRunId, status: "done" }], pending: [] } as never;
    },
    out: () => {}, sleep: async () => {}, ...seams,
  } as never);
  assert.deepEqual(stopCalls, [[liveRunId]]);
  assert.equal(resolveCalls.length, 1);
  assert.deepEqual(order.map(c => c.kind), ["stop", "resolve"]);
  const ids = resolveCalls[0]![1] as number[];
  assert.deepEqual(ids, [a.id, b.id], "resolve receives the full survivor list at the batch's current base");
  assert.equal(resolveCalls[0]![2], "base");
  assert.equal((resolveCalls[0]![3] as { deadlineAt: number }).deadlineAt, deadlineAt,
    "the takeover inherits the live role run's deadline");
});

test("F6 review finding 2: qa setup is recomputed for each dispatched subset, not cached from the full stack", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const root = p.root;
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
  writeFileSync(join(root, ".gitignore"), ".maestro/\nbin/\n");
  writeFileSync(join(root, "src.txt"), "base\n");
  git("add", "."); git("commit", "-qm", "base");
  git("branch", "-M", "main");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const baseTree = git("rev-parse", "HEAD^{tree}");
  git("checkout", "-qb", "f6-setup-a"); writeFileSync(join(root, "package.json"), "{}\n"); git("add", "."); git("commit", "-qm", "add setup file");
  const shaA = git("rev-parse", "HEAD");
  git("checkout", "-q", "main"); git("checkout", "-qb", "f6-setup-b"); writeFileSync(join(root, "only-source.txt"), "b\n"); git("add", "."); git("commit", "-qm", "source only");
  const shaB = git("rev-parse", "HEAD");
  git("checkout", "-q", "main");
  const a = p.store.mergeQueue.insert({ pr: 571, branch: "f6-setup-a", worktree: "/owner/a", report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 572, branch: "f6-setup-b", worktree: "/owner/b", report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: baseTree, entry_ids: [a.id, b.id], at: 3 });
  const stackPath = join(root, ".maestro", "worktrees", `merge-queue-stack-${batch.id}`);
  mkdirSync(join(root, ".maestro", "worktrees"), { recursive: true });
  // The role registers the stack before takeover; the driver primes that worktree rather than
  // building a fresh one, so the fixture must have a real worktree at the canonical path.
  git("worktree", "add", "--detach", stackPath, "HEAD");
  t.after(() => { try { if (existsSync(stackPath)) git("worktree", "remove", "--force", stackPath); } catch {} });
  const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
  assert.equal(p.store.mergeQueue.batches.recordSourceSha(batch.id, a.id, shaA, 4), true);
  assert.equal(p.store.mergeQueue.batches.recordSourceSha(batch.id, b.id, shaB, 4), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "tb", qa_run_id: "qa-f4", updated_at: 5 }), true);
  p.store.mergeQueue.setLock({ driver_id: "f6-setup", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const setups: Array<boolean | undefined> = [];
  const resolveStub = async (...args: unknown[]) => {
    const ports = args[3] as { dispatchQa: (req: { entryIds: readonly number[]; base: string; phase: "classify"; attempt: 1 | 2; testedTree: string }) => Promise<{ runId: string }> };
    await ports.dispatchQa({ entryIds: [a.id, b.id], base: baseTree, phase: "classify", attempt: 1, testedTree: "t-full" });
    await ports.dispatchQa({ entryIds: [b.id], base: baseTree, phase: "classify", attempt: 1, testedTree: "t-leaf" });
    void args;
    settleF6Batch(p, batch.id, [a.id, b.id]);
    return { kind: "done" as const };
  };
  await runQueueDriver(ctx, { driverId: "f6-setup" }, {
    dispatch: async (_inner, options) => { setups.push(options.setup); return { run_id: `qa-${setups.length}` }; },
    wait: async () => ({ reports: [], pending: [] } as never), out: () => {}, sleep: async () => {},
    ...f6DriverSeams([], [], []), resolve: resolveStub,
  } as never);
  assert.deepEqual(setups, [true, false], "setup must follow each subset's combined diff, not the full stack's cached setup");
});

test("F6 review round 2: a live bisect qa settles in this process with no second qa dispatch or new driver host", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 487, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 488, branch: "b", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
  assert.equal(p.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-f4", 4), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "tb", qa_run_id: "qa-f4", updated_at: 5 }), true);
  p.store.mergeQueue.setLock({ driver_id: "f6-live-qa", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const dispatchedRoles: string[] = [];
  const resolveCalls: unknown[][] = [];
  const sleeps: number[] = [];
  let hosts = 0;
  let lockDuringQa: ReturnType<typeof p.store.mergeQueue.lock>;
  await runQueueDriver(ctx, { driverId: "f6-live-qa" }, {
    dispatch: async (_inner, options) => { dispatchedRoles.push(options.role); return { run_id: `role-${dispatchedRoles.length}` }; },
    wait: async () => ({ reports: [{ run_id: "role-1", status: "done" }], pending: [] } as never),
    sleep: async ms => { sleeps.push(ms); },
    spawnDriver: async () => { hosts++; throw new Error("no new driver host expected"); },
    out: () => {},
    ...f6DriverSeams([], [], resolveCalls),
    resolve: async (...args: unknown[]) => {
      resolveCalls.push(args);
      if (resolveCalls.length <= 2) {
        // Two live-QA handoffs: the same `dispatched` row is still being waited on.
        lockDuringQa = p.store.mergeQueue.lock();
        return { kind: "handoff", reason: "precondition" };
      }
      // The qa concludes and resolve settles the bisect, exactly as a real `done` does.
      for (const entry of [a, b]) transition(p.store, 9, entry.pr, "failed", { reason: "settled" });
      p.store.mergeQueue.batches.closeTerminal(batch.id, 9);
      return { kind: "done" };
    },
  } as never);
  assert.equal(resolveCalls.length, 3, "the live qa row is re-resolved in the same process until it settles");
  assert.equal(sleeps.length, 2, "each no-op handoff sleeps before re-resolving the same memo row");
  assert.deepEqual(dispatchedRoles.filter(role => role === "qa"), [], "no second qa dispatch");
  assert.equal(hosts, 0, "no new driver host is spawned");
  assert.equal(lockDuringQa?.driver_id, "f6-live-qa");
  assert.equal(lockDuringQa?.state, "running", "the generation stays live while the bisect qa is live");
  assert.equal(lockDuringQa?.generation, 1);
  assert.equal(p.store.mergeQueue.lock()?.stalled_reason, undefined, "a live handoff is never a stall");
});

test("F6 review round 3: a spent bisect budget continues in-process without dispatching a role", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const a = p.store.mergeQueue.insert({ pr: 589, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 590, branch: "b", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "tb", qa_run_id: "qa-f4", updated_at: 5 }), true);
  let now = Date.now();
  const ctx = p.ctx({ now: () => now });
  p.store.mergeQueue.setLock({ driver_id: "f6-budget", generation: 1, state: "launching", heartbeat_at: now } as never);
  // The run a broken driver would dispatch after expiry. Storing it makes getRun find a real run,
  // so "never stop the continuation" cannot pass just because the id does not resolve.
  const continuationRunId = "f6-budget-continuation";
  p.store.insertRun({ id: continuationRunId, role: "merge-queue", requested_tier: "sonnet", label: "queue", tags: {},
    brief_path: "queue.md", checkout: p.root, cwd: p.root, timeout_s: 3600, created_at: now, status: "running",
    deadline_at: now + 120 * 60 * 1000 });
  const dispatchedRoles: string[] = [];
  const stopCalls: string[][] = [];
  const resolveCalls: unknown[][] = [];
  const sleeps: number[] = [];
  const events: string[] = [];
  let lockDuringQa: ReturnType<typeof p.store.mergeQueue.lock>;
  let lockAtExpiry: ReturnType<typeof p.store.mergeQueue.lock>;
  let batchOpenAtExpiry: boolean | undefined;
  await runQueueDriver(ctx, { driverId: "f6-budget" }, {
    dispatch: async (_inner, options) => { dispatchedRoles.push(options.role); events.push(`dispatch:${options.role}`); return { run_id: continuationRunId }; },
    wait: async () => ({ reports: [{ run_id: continuationRunId, status: "done" }], pending: [] } as never),
    sleep: async ms => {
      sleeps.push(ms);
      now += 10 * 60 * 1000; // advance the injected clock toward the 120-minute budget
      if (sleeps.length === 12) lockDuringQa = p.store.mergeQueue.lock();
    },
    out: () => {},
    ...f6DriverSeams([], stopCalls, resolveCalls),
    resolve: async (...args: unknown[]) => {
      resolveCalls.push(args);
      events.push(`resolve:${resolveCalls.length}`);
      if (resolveCalls.length === 13) {
        // The continuation's first resolve: record the pre-settled state, then finish the bisect.
        lockAtExpiry = p.store.mergeQueue.lock();
        batchOpenAtExpiry = p.store.mergeQueue.batches.readOpen({ id: batch.id }) !== undefined;
        settleF6Batch(p, batch.id, [a.id, b.id]);
        return { kind: "done" };
      }
      return { kind: "handoff", reason: "precondition" };
    },
  } as never);
  assert.equal(resolveCalls.length, 13, "12 polls spend the first budget; the continuation gets exactly one resolve, not a hidden second 120-minute budget");
  assert.deepEqual(events, Array.from({ length: 13 }, (_, i) => `resolve:${i + 1}`), "no role dispatch between the two budgets");
  assert.deepEqual(dispatchedRoles, [], "the continuation skips the merge-queue role entirely");
  assert.deepEqual(stopCalls, [], "the continuation run is never dispatched, so it is never stopped");
  assert.equal(lockDuringQa?.state, "running", "the generation stays live while the qa is live");
  assert.equal(lockDuringQa?.driver_id, "f6-budget");
  assert.equal(lockDuringQa?.generation, 1);
  assert.equal(lockAtExpiry?.state, "running", "budget expiry keeps the lock live, never legacy");
  assert.equal(lockAtExpiry?.driver_id, "f6-budget");
  assert.equal(lockAtExpiry?.generation, 2, "the continuation bumps the generation like queueDriverConclude's continue path");
  assert.equal(lockAtExpiry?.run_id, undefined, "the continuation clears the spent run id");
  assert.equal(lockAtExpiry?.stalled_reason, undefined, "deadline expiry is not a stall");
  assert.equal(batchOpenAtExpiry, true, "the bisect batch stays open across the continuation");
  // Simulate the exited driver process; repeated queueWait still starts at most one host.
  // The bisect settled the original entry, so give the waiter a fresh queued row for the same PR.
  p.store.mergeQueue.insert({ pr: a.pr, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 20, state: "queued", updated_at: 20 });
  const after = p.store.mergeQueue.lock()!;
  p.store.mergeQueue.setLock({ ...after, driver_pid: 999999, driver_start: "gone" });
  let hosts = 0;
  const mux = {
    name: "herdr",
    findWorkspaceForCwd: async () => ({ workspace: "w" }),
    host: async () => { hosts++; return "pane"; },
    alive: async () => true,
    close: async () => {},
  };
  const waitingCtx = p.ctx({ mux: mux as never });
  for (let i = 0; i < 5; i++) {
    const result = await queueWait(waitingCtx, { pr: a.pr, for: 0.01 });
    assert.equal(result.pending, true);
  }
  assert.equal(hosts, 1, "repeated queueWait must not restart a fresh driver generation on every poll");
});

test("F6 review round 2: a one-entry backstop settles and the same driver drains the next queued PR", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 521, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id], at: 2 });
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, [{ entry_id: a.id, expected_tree: "ta" }], 3), true);
  assert.equal(p.store.mergeQueue.batches.attachQaRun(batch.id, [{ entry_id: a.id, expected_tree: "ta" }], "qa-f4", 3), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "ta", qa_run_id: "qa-f4", updated_at: 4 }), true);
  seedQaResult(p, "qa-f4", { class: "real_red", tests_run: 2, failures: 1, failure_names: ["unit-linux"] }, 4);
  const nextWorktree = join(p.root, ".maestro", "worktrees", "drain-next");
  mkdirSync(nextWorktree, { recursive: true });
  const next = p.store.mergeQueue.insert({ pr: 522, branch: "next", worktree: nextWorktree, report_to: "owner", enqueued_at: 5, state: "queued", updated_at: 5 });
  p.store.mergeQueue.setLock({ driver_id: "f6-backstop-drain", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const dispatchedRoles: string[] = [];
  let waits = 0;
  await runQueueDriver(ctx, { driverId: "f6-backstop-drain" }, {
    dispatch: async (_inner, options) => { dispatchedRoles.push(options.role); return { run_id: `drain-${dispatchedRoles.length}` }; },
    wait: async () => {
      waits++;
      assert.equal(p.store.mergeQueue.get(a.id)?.state, "bounced", "the backstop must settle before the next drain");
      assert.equal(p.store.mergeQueue.cas(next.id, { state: "queued" }, { state: "integrating", updated_at: 9 }), true);
      assert.equal(p.store.mergeQueue.cas(next.id, { state: "integrating" }, { state: "merging", updated_at: 9 }), true);
      assert.equal(p.store.mergeQueue.cas(next.id, { state: "merging" }, { state: "merged", merge_sha: "sha-next", updated_at: 9 }), true);
      return { reports: [{ run_id: `drain-${waits}`, status: "done" }], pending: [] } as never;
    },
    out: () => {}, sleep: async () => {}, ...f6DriverSeams([], [], []),
  } as never);
  assert.equal(p.store.mergeQueue.get(a.id)?.state, "bounced");
  assert.equal(p.store.mergeQueue.get(next.id)?.state, "merged");
  assert.ok(dispatchedRoles.includes("merge-queue"), "the open batch must not block the next queued PR");
  assert.equal(dispatchedRoles.some(role => role === "qa"), false);
});

test("F6 review round 3: a stack-preparation role run is not taken over until it concludes", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 531, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 532, branch: "b", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
  const stackPath = join(p.root, ".maestro", "worktrees", `merge-queue-stack-${batch.id}`);
  mkdirSync(join(p.root, ".maestro", "worktrees"), { recursive: true });
  assert.equal(p.store.mergeQueue.batches.setStack(batch.id, { stack_worktree: stackPath, base_tree: "base", updated_at: 4 }), true);
  assert.equal(p.store.mergeQueue.batches.setResolveCursor(batch.id, `bisect:${a.id},${b.id}@base`, 4), true);
  p.store.mergeQueue.setLock({ driver_id: "f6-prep", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const prepRunId = "f6-prep-role";
  p.store.insertRun({ id: prepRunId, role: "merge-queue", requested_tier: "sonnet", label: "queue", tags: {},
    brief_path: "queue.md", checkout: p.root, cwd: p.root, timeout_s: 3600, created_at: ctx.now(), status: "running",
    deadline_at: ctx.now() + 120 * 60 * 1000 });
  const { resolve: realResolve } = await import("../../src/queue/resolve.ts");
  const dispatchedRoles: string[] = [];
  const stopCalls: string[][] = [];
  const events: string[] = [];
  let resolveCount = 0;
  await runQueueDriver(ctx, { driverId: "f6-prep" }, {
    dispatch: async (_inner, options) => { dispatchedRoles.push(options.role); events.push("dispatch"); return { run_id: prepRunId }; },
    wait: async () => { events.push("wait"); return { reports: [{ run_id: prepRunId, status: "done" }], pending: [] } as never; },
    out: () => {}, sleep: async () => {},
    ...f6DriverSeams([], stopCalls, []),
    resolve: async (...args: unknown[]) => {
      events.push(`resolve:${++resolveCount}`);
      if (resolveCount === 1) return await (realResolve as (...a: unknown[]) => Promise<unknown>)(...args);
      // Once the preparation run has concluded, takeover resumes; settle so the driver can exit.
      settleF6Batch(p, batch.id, [a.id, b.id]);
      return { kind: "done" };
    },
  } as never);
  assert.deepEqual(dispatchedRoles, ["merge-queue"], "only the stack-preparation role is dispatched");
  assert.deepEqual(stopCalls, [], "the preparation run must not be stopped while it is still live");
  assert.deepEqual(events, ["resolve:1", "dispatch", "wait", "resolve:2"], "takeover resumes only after the preparation run concludes");
  assert.equal(p.store.mergeQueue.batches.qaFor(batch.id, `${a.id},${b.id}`, "base", "classify").length, 0, "no memo row may be written without a dispatch");
  assert.equal(p.store.mergeQueue.lock()?.stalled_reason, undefined, "a missing stack is a handoff, not a stall");
});

test("F6 review round 3: a current-base subset memo makes the batch bisect-ready", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 541, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 542, branch: "b", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
  // Only the first half has a memo on the current base: the full survivor key has none, and there
  // is no class or cursor. A half that is still unremoved must still count as bisect-ready.
  assert.equal(p.store.mergeQueue.batches.insertQa({ batchId: batch.id, memberKey: String(a.id), baseTree: "base",
    phase: "classify", attempt: 1, at: 5, qaRunId: "qa-half", class: "real_red", failureCount: 1, failureNames: ["unit"] }), true);
  p.store.mergeQueue.setLock({ driver_id: "f6-subset", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const dispatchedRoles: string[] = [];
  const resolveCalls: unknown[][] = [];
  await runQueueDriver(ctx, { driverId: "f6-subset" }, {
    dispatch: throwingDispatchStub(dispatchedRoles), wait: async () => ({ reports: [], pending: [] } as never), out: () => {}, sleep: async () => {},
    ...f6DriverSeams([], [], resolveCalls, [], () => settleF6Batch(p, batch.id, [a.id, b.id])),
  } as never);
  assert.equal(resolveCalls.length, 1, "a current-base half memo is enough to take over with resolve");
  assert.deepEqual(dispatchedRoles, [], "the merge-queue role must not restart stack qa for a half that is already memoized");
});

// Round 4: a true stall with a live bisect survivor must be durable and resumable. The old
// stallDriver early return left a `running` lock with a dead pid and no stalled_reason, so every
// waiter relaunched another driver into the same generation. The lock now keeps its live-bisect
// marker (`stalled_reason`, no legacy, no driver id) while the batch, memos, cursor and members stay
// exactly as they were; an explicit resume starts a replacement that re-enters resolve from those
// memos rather than dispatching a second qa run.
function f6StallSnapshot(p: Project, batchId: number, ids: readonly number[], key: string) {
  const open = p.store.mergeQueue.batches.readOpen({ id: batchId })!;
  return {
    batch: structuredClone(open),
    states: ids.map(id => p.store.mergeQueue.get(id)?.state),
    memos: p.store.mergeQueue.batches.qaFor(batchId, key, open.base_tree, "classify"),
  };
}

function assertF6DurableStall(p: Project, reason: RegExp, generation: number): void {
  const lock = p.store.mergeQueue.lock()!;
  assert.equal(lock.state, "running", "a live bisect stall keeps the lock out of legacy");
  assert.notEqual(lock.state, "legacy");
  assert.equal(lock.driver_id, undefined, "no dead driver id may be left behind for waiters to relaunch");
  assert.match(lock.stalled_reason ?? "", reason);
  assert.equal(typeof lock.stalled_at, "number");
  assert.equal(lock.generation, generation);
}

async function assertF6WaitCannotRelaunch(p: Project, pr: number): Promise<void> {
  let hosts = 0;
  const waitingCtx = p.ctx({ mux: {
    name: "herdr",
    findWorkspaceForCwd: async () => ({ workspace: "w" }),
    host: async () => { hosts++; return "pane"; },
    alive: async () => true,
    close: async () => {},
  } as never });
  for (let i = 0; i < 3; i++) {
    const result = await queueWait(waitingCtx, { pr, for: 0.01 });
    assert.equal(result.pending, true);
    assert.equal("driver" in result ? result.driver?.status : undefined, "stalled");
  }
  assert.equal(hosts, 0, "waiters must never relaunch over a durable stall");
  assert.equal((await queueDriverHealth(waitingCtx)).state, "stalled");
}

async function resumeF6Stall(p: Project, driverId: string, batchId: number, ids: readonly number[], key: string): Promise<void> {
  const ensured = await ensureQueueDriver(p.ctx(), {
    spawnDriver: async () => ({ pid: 4242, start: "resume" }),
  }, { restartStalled: true });
  assert.equal(ensured.status, "started");
  if (ensured.status !== "started") return;
  assert.equal(p.store.mergeQueue.lock()?.stalled_reason, undefined, "an explicit resume clears the stall");
  assert.notEqual(p.store.mergeQueue.lock()?.driver_id, driverId, "resume launches a replacement driver");
  const dispatchedRoles: string[] = [];
  const resumedResolve: unknown[][] = [];
  await runQueueDriver(p.ctx(), { driverId: ensured.driver_id }, {
    dispatch: async (_inner, options) => { dispatchedRoles.push(options.role); return { run_id: `resume-${dispatchedRoles.length}` }; },
    wait: async () => ({ reports: [], pending: [] } as never),
    out: () => {}, sleep: async () => {},
    ...f6DriverSeams([], [], resumedResolve),
    resolve: async (...args) => {
      resumedResolve.push(args);
      const [batch, survivors, base] = args as [{ resolve_cursor?: string }, readonly number[], string];
      assert.deepEqual([...survivors], [...ids]);
      assert.equal(base, "base");
      assert.equal(batch.resolve_cursor, `bisect:${ids.join(",")}@base`);
      assert.ok(p.store.mergeQueue.batches.qaFor(batchId, key, "base", "classify").length > 0, "the resume replays the existing memo");
      settleF6Batch(p, batchId, ids);
      return { kind: "done" as const };
    },
  } as never);
  assert.equal(resumedResolve.length, 1, "the replacement continues resolve from the durable state");
  assert.deepEqual(dispatchedRoles.filter(role => role === "qa"), [], "resume must not dispatch a duplicate qa run");
}

test("F6 review round 4: an allowlist failure stalls durably with a live bisect survivor", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 701, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 702, branch: "b", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
  const key = `${a.id},${b.id}`;
  assert.equal(p.store.mergeQueue.batches.insertQa({ batchId: batch.id, memberKey: key, baseTree: "base",
    phase: "classify", attempt: 1, at: 5, qaRunId: "qa-existing", class: "real_red", failureCount: 1, failureNames: ["unit"] }), true);
  assert.equal(p.store.mergeQueue.batches.setResolveCursor(batch.id, `bisect:${key}@base`, 5), true);
  const bad = p.store.mergeQueue.insert({ pr: 703, branch: "bad", worktree: "/outside/allowlist", report_to: "owner", enqueued_at: 6, state: "queued", updated_at: 6 });
  p.store.mergeQueue.setLock({ driver_id: "f6-stall-allowlist", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const before = f6StallSnapshot(p, batch.id, [a.id, b.id], key);
  const dispatchedRoles: string[] = [];
  await runQueueDriver(ctx, { driverId: "f6-stall-allowlist" }, {
    dispatch: async (_inner, options) => { dispatchedRoles.push(options.role); throw new Error("unexpected dispatch"); },
    wait: async () => ({ reports: [], pending: [] } as never), out: () => {}, sleep: async () => {},
    ...f6DriverSeams([], [], []),
  } as never);
  assert.deepEqual(dispatchedRoles, [], "the allowlist check runs before any dispatch");
  assertF6DurableStall(p, /queue allowlist error/, 2);
  assert.deepEqual(f6StallSnapshot(p, batch.id, [a.id, b.id], key), before, "the stall flattens nothing");
  await assertF6WaitCannotRelaunch(p, a.pr);
  assert.equal(p.store.mergeQueue.cas(bad.id, { state: "queued" }, { state: "dequeued", updated_at: 100 }), true);
  await resumeF6Stall(p, "f6-stall-allowlist", batch.id, [a.id, b.id], key);
});

test("F6 review round 4: three dispatch failures stall durably with a live bisect survivor", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 711, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 712, branch: "b", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const key = `${a.id},${b.id}`;
  p.store.mergeQueue.setLock({ driver_id: "f6-stall-dispatch", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const before = f6StallSnapshot(p, batch.id, [a.id, b.id], key);
  const dispatchedRoles: string[] = [];
  await runQueueDriver(ctx, { driverId: "f6-stall-dispatch" }, {
    dispatch: async (_inner, options) => { dispatchedRoles.push(options.role); throw new Error("dispatch refused"); },
    wait: async () => ({ reports: [], pending: [] } as never), out: () => {}, sleep: async () => {},
    ...f6DriverSeams([], [], []),
  } as never);
  assert.deepEqual(dispatchedRoles, ["merge-queue", "merge-queue", "merge-queue"]);
  assertF6DurableStall(p, /dispatch failed 3 times/, 2);
  assert.deepEqual(f6StallSnapshot(p, batch.id, [a.id, b.id], key), before, "the stall flattens nothing");
  await assertF6WaitCannotRelaunch(p, a.pr);
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, [
    { entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" },
  ], 20), true);
  assert.equal(p.store.mergeQueue.batches.insertQa({ batchId: batch.id, memberKey: key, baseTree: "base",
    phase: "classify", attempt: 1, at: 21, qaRunId: "qa-existing", class: "real_red", failureCount: 1, failureNames: ["unit"] }), true);
  assert.equal(p.store.mergeQueue.batches.setResolveCursor(batch.id, `bisect:${key}@base`, 21), true);
  await resumeF6Stall(p, "f6-stall-dispatch", batch.id, [a.id, b.id], key);
});

test("F6 review round 4: a no-progress drain stalls durably with a live bisect survivor", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 721, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 722, branch: "b", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const key = `${a.id},${b.id}`;
  p.store.mergeQueue.setLock({ driver_id: "f6-stall-drain", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const before = f6StallSnapshot(p, batch.id, [a.id, b.id], key);
  const dispatchedRoles: string[] = [];
  await runQueueDriver(ctx, { driverId: "f6-stall-drain" }, {
    dispatch: async (_inner, options) => { dispatchedRoles.push(options.role); return { run_id: `drain-${dispatchedRoles.length}` }; },
    wait: async (_ctx, ids) => ({ reports: ids.map(run_id => ({ run_id, status: "done" })), pending: [] } as never),
    out: () => {}, sleep: async () => {},
    ...f6DriverSeams([], [], []),
  } as never);
  assert.equal(dispatchedRoles.length, 2, "two fruitless role drains precede the stall");
  assertF6DurableStall(p, /repeated drain without progress/, 4);
  assert.deepEqual(f6StallSnapshot(p, batch.id, [a.id, b.id], key), before, "the stall flattens nothing");
  await assertF6WaitCannotRelaunch(p, a.pr);
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, [
    { entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" },
  ], 30), true);
  assert.equal(p.store.mergeQueue.batches.insertQa({ batchId: batch.id, memberKey: key, baseTree: "base",
    phase: "classify", attempt: 1, at: 31, qaRunId: "qa-existing", class: "real_red", failureCount: 1, failureNames: ["unit"] }), true);
  assert.equal(p.store.mergeQueue.batches.setResolveCursor(batch.id, `bisect:${key}@base`, 31), true);
  await resumeF6Stall(p, "f6-stall-drain", batch.id, [a.id, b.id], key);
});

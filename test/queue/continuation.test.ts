import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { queueDriverConclude, queueStatus, queueWait } from "../../src/queue/ops.ts";
import { ensureQueueDriver, queueDriverHealth, runQueueDriver } from "../../src/queue/driver.ts";
import { claimNext, enqueueEntry, transition } from "../../src/queue/queue.ts";
import { BATCH_ENABLED } from "../../src/queue/window.ts";
import { addStackToRunAllowlist, canonicalPath } from "../../src/queue/stack.ts";
import { dispatchRetest, type RetestDeps } from "../../src/queue/retest-dispatch.ts";
import { commitInit, makeProject, type Project } from "../helpers/project.ts";
import { createFakeDrain } from "../helpers/fake-drain.ts";
import { tempDir } from "../helpers/tmp.ts";
import { resolveQueueGitPaths } from "../../src/dispatch/launch.ts";
import type { Ctx } from "../../src/dispatch/launch.ts";
import type { RemovalDeps } from "../../src/queue/member-removal.ts";
import type { MergeQueueBatch, QueueEntry, QueueState, Run, Store } from "../../src/store/store.ts";

type PullView = { merged: boolean; state: "open" | "closed"; mergeSha: string | null };
type ContinuationResult = { kind: "resume" } | { kind: "hold"; reason: string };
type ContinueFn = (ctx: Ctx, deps: {
  pull(pr: number): Promise<PullView | "unavailable">;
  mainTree(): string | undefined;
  wait(runId: string): Promise<"live" | "concluded" | "gone">;
  readRunQaResult(runId: string): { qa_result: string } | undefined;
  now(): number;
  removalDeps(batch: MergeQueueBatch): RemovalDeps;
}) => Promise<ContinuationResult>;
type Drain = ReturnType<typeof createFakeDrain>;

const WORKER_ENTRY = join(dirname(fileURLToPath(import.meta.url)), "..", "helpers", "worker-mcp-entry.ts");
const DRIVER_SOURCE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "queue", "driver.ts");

async function part(t: TestContext, name: string, fn: () => Promise<void>, timeout = 20_000): Promise<void> {
  try { await t.test(name, { timeout }, fn); }
  catch { /* the subtest records the failure; later halves still run */ }
}

function runRow(id: string, overrides: Partial<Run> = {}): Run {
  return {
    id, role: "qa", requested_tier: "sonnet", label: id, tags: {},
    brief_path: "b.md", checkout: "/checkout", cwd: "/checkout",
    timeout_s: 3600, created_at: 1, status: "running", ...overrides,
  };
}

function queueRow(pr: number, state: QueueState, worktree: string, at = 1): Omit<QueueEntry, "id"> {
  return { pr, branch: `b${pr}`, worktree, report_to: "owner", enqueued_at: at, state, updated_at: at };
}

function bind(p: Project, f: Drain, now: () => number): Ctx {
  return p.ctx({ store: f.store, now });
}

function snapshot(store: Store, batchId: number) {
  const batch = store.mergeQueue.batches.readOpen({ id: batchId });
  assert.ok(batch, `batch ${batchId} is open`);
  return {
    id: batch.id,
    base_tree: batch.base_tree,
    qa_class: batch.qa_class ?? null,
    tested_tree: batch.tested_tree ?? null,
    inconclusive_retries: batch.inconclusive_retries,
    resolve_cursor: batch.resolve_cursor ?? null,
    members: batch.members.map(member => ({
      entry_id: member.entry_id,
      expected_tree: member.expected_tree ?? null,
      position: member.position,
      state: store.mergeQueue.get(member.entry_id)?.state ?? null,
    })),
  };
}

function fingerprintOf(batch: MergeQueueBatch, base = batch.base_tree): string {
  const trees = batch.members.map(member => ({ entry_id: member.entry_id, expected_tree: member.expected_tree ?? "" }));
  return createHash("sha256").update(JSON.stringify([batch.id, base, trees])).digest("hex");
}

async function loadContinueBatch(): Promise<ContinueFn> {
  const mod = await import("../../src/queue/continuation.ts").catch(() => ({})) as Record<string, unknown>;
  assert.equal(typeof mod.continueBatch, "function", "F8 continueBatch is not implemented");
  return mod.continueBatch as ContinueFn;
}

async function loadReadPullView(): Promise<(pr: number, get: (pr: number) => Promise<PullView>) => Promise<PullView | "unavailable">> {
  const mod = await import("../../src/queue/pull-view.ts").catch(() => ({})) as Record<string, unknown>;
  assert.equal(typeof mod.readPullView, "function", "F8 readPullView is not implemented");
  return mod.readPullView as (pr: number, get: (pr: number) => Promise<PullView>) => Promise<PullView | "unavailable">;
}

async function loadFingerprint(): Promise<(batch: MergeQueueBatch) => string> {
  const mod = await import("../../src/queue/retest-dispatch.ts").catch(() => ({})) as Record<string, unknown>;
  assert.equal(typeof mod.batchAttemptFingerprint, "function", "F8 batchAttemptFingerprint is not implemented");
  return mod.batchAttemptFingerprint as (batch: MergeQueueBatch) => string;
}

function storeMethod(store: Store, name: "listQa" | "childRecorded" | "settlePendingComparison"): (...args: never[]) => unknown {
  const batches = store.mergeQueue.batches as unknown as Record<string, unknown>;
  assert.equal(typeof batches[name], "function", `F8 ${name} is not implemented`);
  return batches[name] as (...args: never[]) => unknown;
}

function recordingRemoval(store: Store, checkoutRoot = "/checkout"): RemovalDeps {
  return {
    store,
    clock: { now: () => 10 },
    stack: {
      mainTree: () => "main",
      prepareStack: () => {},
      ownerDirty: () => ({ dirty: false, paths: [] }),
      apply: () => ({ class: "clean", paths: [], tree: "t" }),
      resetStack: () => {},
      checkoutTree: () => { throw new Error("unscripted checkout"); },
      removeStack: () => {},
    },
    diff: { patchId: () => "patch" },
    lockIdentity: { run_id: "gen", generation: 1 },
    checkoutRoot,
  };
}

function continueDeps(f: Drain, over: Partial<Parameters<ContinueFn>[1]> = {}): Parameters<ContinueFn>[1] {
  const waits: string[] = [];
  return {
    pull: pr => f.pull(pr),
    mainTree: () => f.mainTree(),
    wait: async runId => { waits.push(runId); return "concluded"; },
    readRunQaResult: runId => f.store.readRunQaResult(runId),
    now: () => 10,
    removalDeps: batch => recordingRemoval(f.store),
    ...over,
  };
}

function setBatchColumn(f: Drain, batchId: number, column: string, value: unknown): void {
  const db = new DatabaseSync(f.dbPath);
  try { db.prepare(`UPDATE merge_queue_batches SET ${column} = ? WHERE id = ?`).run(value as never, batchId); }
  finally { db.close(); }
}

function gitAt(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
}

function prepareRemovalRepo(root: string, labels: readonly string[]): { baseTree: string; sources: string[] } {
  writeFileSync(join(root, ".gitignore"), ".maestro/\nbin/\n");
  writeFileSync(join(root, "src.txt"), "base\n");
  gitAt(root, "add", ".");
  gitAt(root, "commit", "-qm", "base");
  gitAt(root, "branch", "-M", "main");
  gitAt(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  const baseTree = gitAt(root, "rev-parse", "HEAD^{tree}");
  const sources: string[] = [];
  for (const label of labels) {
    gitAt(root, "checkout", "-q", "main");
    gitAt(root, "checkout", "-qb", `f8-${label}`);
    writeFileSync(join(root, `${label}.txt`), `${label}\n`);
    gitAt(root, "add", ".");
    gitAt(root, "commit", "-qm", label);
    sources.push(gitAt(root, "rev-parse", "HEAD"));
  }
  gitAt(root, "checkout", "-q", "main");
  return { baseTree, sources };
}

function stackExpectedTrees(checkout: string, batchId: number, sources: readonly string[]): { stackPath: string; trees: string[] } {
  const stackPath = canonicalPath(batchId, checkout);
  mkdirSync(dirname(stackPath), { recursive: true });
  gitAt(checkout, "worktree", "add", "--detach", stackPath, "HEAD");
  const trees: string[] = [];
  for (const sha of sources) {
    gitAt(stackPath, "merge", "--no-ff", "--no-edit", sha);
    trees.push(gitAt(stackPath, "rev-parse", "HEAD^{tree}"));
  }
  return { stackPath, trees };
}

function arm(f: Drain, driverId: string, now: number, extra: Record<string, unknown> = {}): void {
  f.store.mergeQueue.setLock({ driver_id: driverId, generation: 1, state: "launching", heartbeat_at: now, ...extra } as never);
}

function workerClient(p: Project, token: string) {
  const child = spawn(process.execPath, [WORKER_ENTRY, p.root, token], { cwd: p.root, env: p.ctx().env, stdio: ["pipe", "pipe", "pipe"] });
  child.stderr?.resume();
  const pending = new Map<number, (message: { id?: number; result?: { isError?: boolean; content?: { text?: string }[]; structuredContent?: unknown }; error?: { message?: string } }) => void>();
  let buffered = "";
  child.stdout!.on("data", chunk => {
    buffered += chunk.toString();
    for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      if (line.trim()) {
        const message = JSON.parse(line) as { id?: number };
        if (message.id !== undefined) pending.get(message.id)?.(message as never);
      }
    }
  });
  let nextId = 1;
  const request = (method: string, params: unknown) => new Promise<Awaited<ReturnType<typeof pending.get>> extends infer _ ? never : never>((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 8_000);
    pending.set(id, message => { clearTimeout(timer); resolve(message as never); });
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

test("multi-member batch survives conclusion, deadline, stall, crash and replacement", { timeout: 30_000 }, async () => {
  const p = makeProject();
  const f = createFakeDrain();
  const base = 1_700_000_000_000;
  let now = base;
  const ctx = bind(p, f, () => now);
  try {
    const a = f.store.mergeQueue.insert(queueRow(801, "testing", "/wt/a", 1));
    const b = f.store.mergeQueue.insert(queueRow(802, "testing", "/wt/b", 2));
    const batch = f.store.mergeQueue.batches.open({ base_tree: "base-tree", entry_ids: [a.id, b.id], at: 3 });
    const trees = [{ entry_id: a.id, expected_tree: "tree-a" }, { entry_id: b.id, expected_tree: "tree-b" }];
    assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
    assert.equal(f.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "inconclusive", qa_run_id: "qa-1", updated_at: 5 }), true);
    assert.equal(f.store.mergeQueue.batches.recordQa(batch.id, {
      qa_class: "green", tested_tree: "tested-tree", qa_run_id: "qa-2", updated_at: 6, inconclusive_retries: 1, previousQaRunId: "qa-1",
    }), true);
    const key = `${a.id},${b.id}`;
    assert.equal(f.store.mergeQueue.batches.insertQa({
      batchId: batch.id, memberKey: key, baseTree: "base-tree", phase: "classify", attempt: 1, at: 7, qaRunId: "qa-live",
    }), true);
    assert.equal(f.store.mergeQueue.batches.setResolveCursor(batch.id, `bisect:${key}@base-tree`, 7), true);
    f.store.insertRun(runRow("qa-2", { status: "done", concluded_at: 6 }));
    f.store.insertRun(runRow("qa-live"));
    const before = snapshot(f.store, batch.id);
    assert.equal(before.members.some(member => member.state === "queued"), false);

    f.store.insertRun(runRow("gen-1", { role: "qa" }));
    f.store.mergeQueue.setLock({ driver_id: "s1", generation: 1, state: "running", run_id: "gen-1", heartbeat_at: now } as never);
    const concluded = await queueDriverConclude(ctx, { driverId: "s1", generation: 1, runId: "gen-1" });
    assert.equal(concluded.action, "continue");
    assert.deepEqual(snapshot(f.store, batch.id), before, "conclusion keeps the multi-member batch");

    const resolveCalls: number[] = [];
    const sleeps: number[] = [];
    let atDeadline: ReturnType<typeof snapshot> | undefined;
    await runQueueDriver(ctx, { driverId: "s1" }, {
      dispatch: async () => { throw new Error("deadline path dispatched a role"); },
      wait: async () => ({ reports: [], pending: [] }),
      sleep: async ms => {
        sleeps.push(ms);
        now += 10 * 60 * 1000;
        if (sleeps.length > 20) throw new Error("bisect deadline loop did not expire");
      },
      out: () => {},
      resolve: async () => {
        resolveCalls.push(resolveCalls.length + 1);
        if (resolveCalls.length >= 13) {
          atDeadline = snapshot(f.store, batch.id);
          return { kind: "stop" };
        }
        return { kind: "handoff", reason: "precondition" };
      },
      stop: async () => ({ stopped: [], unknown: [], already_ended: [], alive: [] }),
    } as never);
    assert.equal(resolveCalls.length, 13, "the bisect deadline continues inside runQueueDriver");
    assert.deepEqual(atDeadline, before, "the deadline keeps membership, verdict, trees, retries, and cursor");

    const replaced = await ensureQueueDriver(ctx, {
      processAlive: async () => false,
      spawnDriver: async () => ({ pid: 5151, start: "replacement" }),
    });
    assert.equal(replaced.status, "started");
    assert.deepEqual(snapshot(f.store, batch.id), before, "replacement keeps the multi-member batch");
    if (replaced.status !== "started") return;

    f.store.mergeQueue.insert(queueRow(803, "queued", "/outside/allowlist", 8));
    await runQueueDriver(ctx, { driverId: replaced.driver_id }, {
      dispatch: async () => { throw new Error("stall path dispatched a role"); },
      wait: async () => ({ reports: [], pending: [] }),
      sleep: async () => {},
      out: () => {},
      resolve: async () => ({ kind: "stop" }),
    } as never);
    assert.deepEqual(snapshot(f.store, batch.id), before, "allowlist stall keeps the multi-member batch");
    assert.equal(snapshot(f.store, batch.id).members.some(member => member.state === "queued"), false);

    f.reopen();
    const resumedCtx = bind(p, f, () => now);
    const waited: string[] = [];
    const continueBatch = await loadContinueBatch();
    const result = await continueBatch(resumedCtx, continueDeps(f, {
      wait: async runId => { waited.push(runId); return "concluded"; },
      mainTree: () => "base-tree",
      now: () => now,
    }));
    assert.deepEqual(result, { kind: "resume" });
    assert.deepEqual(snapshot(f.store, batch.id), before, "resume does not clear the recorded columns");
    assert.equal(waited.includes("qa-2") || waited.length === 0, true);
  } finally { f.close(); p.store.close(); }
});

test("depth-1 recovery requeues the entry and retains the stalled lock", { timeout: 30_000 }, async t => {
  await part(t, "conclude requeues the one-entry batch", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    const now = 1_700_000_000_000;
    try {
      const solo = f.store.mergeQueue.insert(queueRow(811, "testing", "/wt/solo", 1));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [solo.id], at: 2 });
      f.store.insertRun(runRow("gen", { role: "qa" }));
      f.store.mergeQueue.setLock({ driver_id: "s2", generation: 1, state: "running", run_id: "gen", heartbeat_at: now } as never);
      await queueDriverConclude(bind(p, f, () => now), { driverId: "s2", generation: 1, runId: "gen" });
      assert.equal(f.store.mergeQueue.get(solo.id)?.state, "queued");
      assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id }), undefined);
    } finally { f.close(); p.store.close(); }
  });

  await part(t, "deadline requeues the one-entry batch", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    const now = 1_700_000_000_000;
    const ctx = bind(p, f, () => now);
    try {
      const solo = f.store.mergeQueue.insert(queueRow(812, "testing", p.root, 1));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [solo.id], at: 2 });
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, [{ entry_id: solo.id, expected_tree: "tree-solo" }], 3), true);
      assert.equal(f.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "green", tested_tree: "tree-solo", qa_run_id: "qa-solo", updated_at: 4 }), true);
      f.store.insertRun(runRow("budget", { role: "qa", deadline_at: now - 1 }));
      f.store.mergeQueue.setLock({ driver_id: "s2-deadline", generation: 1, state: "running", run_id: "budget", heartbeat_at: now } as never);
      // The spent run's deadline is already past, so the first takeover restarts without sleeping.
      // Resolve stops the still-open batch. Once a deadline requeues this entry, the role drain
      // stalls after two fruitless generations and the queued assert can pass.
      await runQueueDriver(ctx, { driverId: "s2-deadline" }, {
        dispatch: async () => ({ run_id: "depth-1" }),
        wait: async () => ({ reports: [{ run_id: "depth-1", status: "done" }], pending: [] }),
        sleep: async () => { throw new Error("depth-1 deadline slept instead of requeuing"); },
        out: () => {},
        resolve: async () => ({ kind: "stop" }),
        stop: async () => ({ stopped: [], unknown: [], already_ended: [], alive: [] }),
      } as never);
      assert.equal(f.store.mergeQueue.get(solo.id)?.state, "queued", "deadline requeues a one-entry batch");
      assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id }), undefined, "deadline closes the one-entry batch");
    } finally { f.close(); p.store.close(); }
  });

  await part(t, "one-member stall keeps a legacy lock", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    const now = 1_700_000_000_000;
    const ctx = bind(p, f, () => now);
    try {
      const solo = f.store.mergeQueue.insert(queueRow(813, "testing", p.root, 1));
      f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [solo.id], at: 2 });
      arm(f, "s2-stall", now);
      let spawned = 0;
      await runQueueDriver(ctx, { driverId: "s2-stall" }, {
        dispatch: async () => { throw new Error("allowlist failure"); },
        wait: async () => ({ reports: [], pending: [] }),
        sleep: async () => {},
        out: () => {},
        spawnDriver: async () => { spawned++; return { pid: 1, start: "x" }; },
      } as never);
      const lock = f.store.mergeQueue.lock();
      assert.equal(lock?.state, "legacy", "a one-member stall leaves state legacy");
      assert.ok(lock?.stalled_reason, "a one-member stall sets stalled_reason");
      assert.equal(lock?.driver_id, undefined);
      const waited = await queueWait(ctx, { pr: solo.pr, for: 0 });
      assert.equal(waited.pending, true);
      assert.equal(spawned, 0, "queueWait does not spawn over the stalled lock");
    } finally { f.close(); p.store.close(); }
  });

  await part(t, "replacement requeues the one-entry batch", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    const now = 1_700_000_000_000;
    try {
      const solo = f.store.mergeQueue.insert(queueRow(814, "testing", p.root, 1));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [solo.id], at: 2 });
      f.store.mergeQueue.setLock({ driver_id: "old", generation: 1, state: "running", driver_pid: 9, driver_start: "gone", heartbeat_at: now } as never);
      const ensured = await ensureQueueDriver(bind(p, f, () => now), {
        processAlive: async () => false,
        spawnDriver: async () => ({ pid: 10, start: "next" }),
      });
      assert.equal(ensured.status, "started");
      assert.equal(f.store.mergeQueue.get(solo.id)?.state, "queued");
      assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id }), undefined);
    } finally { f.close(); p.store.close(); }
  });

  await part(t, "continueBatch is not given the closed depth-1 batch", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    try {
      const solo = f.store.mergeQueue.insert(queueRow(815, "queued", "/wt/closed", 1));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [solo.id], at: 2 });
      assert.equal(f.store.mergeQueue.batches.removeMember(batch.id, solo.id, 3), true);
      assert.equal(f.store.mergeQueue.batches.closeEmpty(batch.id, 3), true);
      const continueBatch = await loadContinueBatch();
      const result = await continueBatch(bind(p, f, () => 10), continueDeps(f));
      assert.deepEqual(result, { kind: "resume" });
      assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id }), undefined);
      assert.equal(f.store.mergeQueue.get(solo.id)?.state, "queued");
    } finally { f.close(); p.store.close(); }
  });
});

test("#325 abort blocks implicit start and explicit resume clears the abort", { timeout: 20_000 }, async t => {
  await part(t, "#325 implicit ensure, enqueue, and wait leave the abort", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    const now = 1_700_000_000_000;
    const ctx = bind(p, f, () => now);
    try {
      const a = f.store.mergeQueue.insert(queueRow(821, "testing", p.root, 1));
      const b = f.store.mergeQueue.insert(queueRow(822, "testing", p.root, 2));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
      assert.ok(f.store.mergeQueue.batches.abortOpen(4) >= 1);
      const abortedAt = f.store.mergeQueue.batches.readOpen({ id: batch.id })?.aborted_at;
      let spawned = 0;
      const ensured = await ensureQueueDriver(ctx, { spawnDriver: async () => { spawned++; return { pid: 1, start: "x" }; } });
      assert.equal(ensured.status, "aborted");
      enqueueEntry(f.store, now, { pr: a.pr, branch: a.branch, worktree: a.worktree, report_to: "owner" });
      const afterEnqueue = await ensureQueueDriver(ctx, { spawnDriver: async () => { spawned++; return { pid: 1, start: "x" }; } });
      assert.equal(afterEnqueue.status, "aborted");
      const waited = await queueWait(ctx, { pr: a.pr, for: 0 });
      assert.equal(waited.pending, true);
      assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id })?.aborted_at, abortedAt);
      assert.equal(f.store.mergeQueue.get(a.id)?.state, "testing");
      assert.equal(f.store.mergeQueue.get(b.id)?.state, "testing");
      assert.equal(spawned, 0, "implicit start does not dispatch");
    } finally { f.close(); p.store.close(); }
  });

  await part(t, "continueBatch waits on the recorded qa id after resume", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    const now = 1_700_000_000_000;
    const ctx = bind(p, f, () => now);
    try {
      const a = f.store.mergeQueue.insert(queueRow(823, "testing", p.root, 1));
      const b = f.store.mergeQueue.insert(queueRow(824, "testing", p.root, 2));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
      const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
      assert.equal(f.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-recorded", 4), true);
      f.store.insertRun(runRow("qa-recorded"));
      assert.ok(f.store.mergeQueue.batches.abortOpen(5) >= 1);
      const resumed = await ensureQueueDriver(ctx, {
        spawnDriver: async () => ({ pid: 3, start: "resume" }),
      }, { resumeAborted: true });
      assert.notEqual(resumed.status, "aborted");
      assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id })?.aborted_at, undefined);
      const waited: string[] = [];
      const continueBatch = await loadContinueBatch();
      await continueBatch(ctx, continueDeps(f, {
        wait: async runId => { waited.push(runId); return "live"; },
        mainTree: () => "base",
        now: () => now,
      }));
      assert.deepEqual(waited, ["qa-recorded"]);
    } finally { f.close(); p.store.close(); }
  });

  await part(t, "window-1 resume requeues the depth-1 entry", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    const now = 1_700_000_000_000;
    try {
      const solo = f.store.mergeQueue.insert(queueRow(825, "testing", p.root, 1));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [solo.id], at: 2 });
      assert.ok(f.store.mergeQueue.batches.abortOpen(3) >= 1);
      const ensured = await ensureQueueDriver(bind(p, f, () => now), {
        processAlive: async () => false,
        spawnDriver: async () => ({ pid: 4, start: "window-1" }),
      }, { resumeAborted: true });
      assert.equal(ensured.status, "started");
      assert.equal(f.store.mergeQueue.get(solo.id)?.state, "queued");
      assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id }), undefined);
    } finally { f.close(); p.store.close(); }
  });
});

test("multi-member stall remains running without a driver and abort stays distinct", { timeout: 20_000 }, async () => {
  const p = makeProject();
  const f = createFakeDrain();
  const now = 1_700_000_000_000;
  const ctx = bind(p, f, () => now);
  try {
    const a = f.store.mergeQueue.insert(queueRow(831, "testing", p.root, 1));
    const b = f.store.mergeQueue.insert(queueRow(832, "reviewing", p.root, 2));
    const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
    f.store.mergeQueue.insert(queueRow(833, "queued", "/outside/allowlist", 4));
    arm(f, "s4", now);
    await runQueueDriver(ctx, { driverId: "s4" }, {
      dispatch: async () => { throw new Error("unexpected dispatch"); },
      wait: async () => ({ reports: [], pending: [] }),
      sleep: async () => {},
      out: () => {},
    } as never);
    assert.equal(f.store.mergeQueue.get(a.id)?.state, "testing");
    assert.equal(f.store.mergeQueue.get(b.id)?.state, "reviewing");
    const lock = f.store.mergeQueue.lock();
    assert.equal(lock?.state, "running");
    assert.equal(lock?.driver_id, undefined);
    assert.ok(lock?.stalled_reason);
    assert.equal(lock?.generation, 2);
    assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id })?.aborted_at, undefined);
  } finally { f.close(); p.store.close(); }

  const abortedProject = makeProject();
  const aborted = createFakeDrain();
  try {
    const a = aborted.store.mergeQueue.insert(queueRow(834, "testing", abortedProject.root, 1));
    const b = aborted.store.mergeQueue.insert(queueRow(835, "testing", abortedProject.root, 2));
    const batch = aborted.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
    assert.ok(aborted.store.mergeQueue.batches.abortOpen(4) >= 1);
    aborted.store.mergeQueue.insert(queueRow(836, "queued", "/outside/allowlist", 5));
    arm(aborted, "s4-abort", now);
    await runQueueDriver(bind(abortedProject, aborted, () => now), { driverId: "s4-abort" }, {
      dispatch: async () => { throw new Error("unexpected dispatch"); },
      wait: async () => ({ reports: [], pending: [] }),
      sleep: async () => {},
      out: () => {},
    } as never);
    const lock = aborted.store.mergeQueue.lock();
    assert.notEqual(lock?.state, "running", "an aborted multi-member batch is not a running stall");
    assert.equal(lock?.state, "legacy");
    assert.equal(aborted.store.mergeQueue.get(a.id)?.state, "testing");
    assert.equal(aborted.store.mergeQueue.get(b.id)?.state, "testing");
    assert.equal(aborted.store.mergeQueue.batches.readOpen({ id: batch.id })?.aborted_at, 4);
  } finally { aborted.close(); abortedProject.store.close(); }
});

test("a stall with a live multi-member batch still requeues an unrelated depth-1 entry", async () => {
  const p = makeProject();
  const f = createFakeDrain();
  const now = 1_700_000_000_000;
  const ctx = bind(p, f, () => now);
  try {
    const a = f.store.mergeQueue.insert(queueRow(837, "testing", "/wt/a", 1));
    const b = f.store.mergeQueue.insert(queueRow(838, "reviewing", "/wt/b", 2));
    const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
    const solo = f.store.mergeQueue.insert(queueRow(839, "testing", p.root, 4));
    arm(f, "s-mixed-stall", now);
    await runQueueDriver(ctx, { driverId: "s-mixed-stall" }, {
      dispatch: async () => { throw new Error("dispatch failure"); },
      wait: async () => ({ reports: [], pending: [] }),
      sleep: async () => {},
      out: () => {},
    } as never);
    assert.equal(f.store.mergeQueue.get(a.id)?.state, "testing", "the live multi-member survivor a is untouched");
    assert.equal(f.store.mergeQueue.get(b.id)?.state, "reviewing", "the live multi-member survivor b is untouched");
    assert.equal(f.store.mergeQueue.get(solo.id)?.state, "queued", "the unrelated depth-1 entry is requeued");
    assert.ok(f.store.mergeQueue.batches.readOpen({ id: batch.id }), "the multi-member batch stays open");
    const lock = f.store.mergeQueue.lock();
    assert.equal(lock?.state, "running", "a live multi-member batch keeps the lock running, not legacy");
    assert.equal(lock?.driver_id, undefined);
    assert.ok(lock?.stalled_reason);
    assert.equal(lock?.generation, 2);
  } finally { f.close(); p.store.close(); }
});

test("reopened continuation adopts recorded qa and worker wait/stop ownership", { timeout: 30_000 }, async t => {
  await part(t, "childRecorded accepts the recorded multi-member qa only", async () => {
    const f = createFakeDrain();
    try {
      const a = f.store.mergeQueue.insert(queueRow(841, "testing", "/wt/a", 1));
      const b = f.store.mergeQueue.insert(queueRow(842, "testing", "/wt/b", 2));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
      const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
      assert.equal(f.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-recorded", 4), true);
      const solo = f.store.mergeQueue.insert(queueRow(843, "testing", "/wt/solo", 5));
      const depth1 = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [solo.id], at: 6 });
      const soloTrees = [{ entry_id: solo.id, expected_tree: "ts" }];
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(depth1.id, soloTrees, 6), true);
      assert.equal(f.store.mergeQueue.batches.attachQaRun(depth1.id, soloTrees, "qa-depth1", 6), true);
      const childRecorded = storeMethod(f.store, "childRecorded") as (runId: string) => boolean;
      assert.equal(childRecorded("qa-recorded"), true);
      assert.equal(childRecorded("qa-depth1"), false);
      assert.equal(childRecorded("missing"), false);
    } finally { f.close(); }
  });

  await part(t, "recorded qa wait and stop accept the predecessor id and refuse another", async () => {
    const p = makeProject();
    try {
      const a = p.store.mergeQueue.insert(queueRow(844, "testing", p.root, 1));
      const b = p.store.mergeQueue.insert(queueRow(845, "testing", p.root, 2));
      const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
      const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
      assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
      p.store.insertRun(runRow("queue-run", { role: "merge-queue", cwd: p.root, checkout: p.root }));
      p.store.insertRun(runRow("qa-recorded", {
        cwd: p.root, checkout: p.root, tags: { queue_child_of: "predecessor-run", queue_batch_id: String(batch.id) },
      }));
      // Same order as dispatch: the attempt row exists before attachQaRun. launched_at keeps wait from hosting it.
      p.store.insertAttempt({
        run_id: "qa-recorded", n: 1, tier: "free-cloud", runtime: "fake", model: "m",
        argv: [], env: {}, mux: "none", log_path: join(p.runsDir, "qa-recorded.1.jsonl"), launched_at: Date.now(),
      });
      p.store.insertRun(runRow("foreign-run", { cwd: p.root, checkout: p.root }));
      assert.equal(p.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-recorded", 4), true);
      p.store.mergeQueue.setLock({ driver_id: "s5", generation: 1, state: "running", run_id: "queue-run", heartbeat_at: 10 } as never);
      const token = randomBytes(32).toString("hex");
      p.store.insertToken({ hash: createHash("sha256").update(token).digest("hex"), run_id: "queue-run", scopes: ["queue", "inbox"], issued_at: 10 });
      const client = workerClient(p, token);
      try {
        await client.init();
        const accepted = await client.call("wait", { ids: ["qa-recorded"], for: 0 });
        const acceptedText = accepted.result?.content?.[0]?.text ?? accepted.error?.message ?? "";
        assert.equal(accepted.result?.isError ?? false, false, `recorded qa wait refused: ${acceptedText}`);
        const refused = await client.call("wait", { ids: ["foreign-run"], for: 0 });
        const refusedText = refused.result?.content?.[0]?.text ?? refused.error?.message ?? "";
        assert.equal(refused.result?.isError, true, refusedText);
        assert.match(refusedText, /not dispatched by this queue run: foreign-run/);
        const stopped = await client.call("stop", { ids: ["qa-recorded"], reason: "adopted" });
        const stoppedText = stopped.result?.content?.[0]?.text ?? stopped.error?.message ?? "";
        assert.equal(stopped.result?.isError ?? false, false, `recorded qa stop refused: ${stoppedText}`);
        const foreignStop = await client.call("stop", { ids: ["foreign-run"] });
        const foreignText = foreignStop.result?.content?.[0]?.text ?? "";
        assert.match(foreignText, /not dispatched by this queue run: foreign-run/);
      } finally { await client.close(); }
      assert.equal(p.store.mergeQueue.batches.readOpen({ id: batch.id })?.qa_run_id, "qa-recorded");
      assert.deepEqual(p.store.mergeQueue.batches.readOpen({ id: batch.id })?.members.map(member => member.entry_id), [a.id, b.id]);
    } finally { p.store.close(); }
  });

  await part(t, "continueBatch adopts the recorded qa once", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    try {
      const a = f.store.mergeQueue.insert(queueRow(846, "testing", "/wt/a", 1));
      const b = f.store.mergeQueue.insert(queueRow(847, "testing", "/wt/b", 2));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
      const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
      f.store.insertRun(runRow("qa-recorded", { tags: { queue_child_of: "predecessor-run", queue_batch_id: String(batch.id) } }));
      assert.equal(f.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-recorded", 4), true);
      f.reopen();
      const waited: string[] = [];
      const continueBatch = await loadContinueBatch();
      const result = await continueBatch(bind(p, f, () => 10), continueDeps(f, {
        wait: async runId => { waited.push(runId); return "live"; },
        mainTree: () => "base",
      }));
      assert.deepEqual(waited, ["qa-recorded"]);
      assert.equal(f.calls.filter(call => call.role === "qa").length, 0, "no second qa is dispatched");
      assert.deepEqual(result, { kind: "resume" });
      const open = f.store.mergeQueue.batches.readOpen({ id: batch.id });
      assert.equal(open?.qa_run_id, "qa-recorded");
      assert.deepEqual(open?.members.map(member => member.entry_id), [a.id, b.id]);
    } finally { f.close(); p.store.close(); }
  });
});

test("attaches one current-fingerprint orphan and holds on ambiguous orphans", async t => {
  await part(t, "fingerprint matches the open batch", async () => {
    const f = createFakeDrain();
    try {
      const a = f.store.mergeQueue.insert(queueRow(851, "testing", "/wt/a", 1));
      const b = f.store.mergeQueue.insert(queueRow(852, "testing", "/wt/b", 2));
      const opened = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(opened.id, [
        { entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" },
      ], 4), true);
      const batch = f.store.mergeQueue.batches.readOpen({ id: opened.id })!;
      const fingerprint = await loadFingerprint();
      assert.equal(fingerprint(batch), fingerprintOf(batch));
    } finally { f.close(); }
  });

  await part(t, "one current-fingerprint orphan is attached", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    try {
      const a = f.store.mergeQueue.insert(queueRow(853, "testing", "/wt/a", 1));
      const b = f.store.mergeQueue.insert(queueRow(854, "testing", "/wt/b", 2));
      const opened = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(opened.id, [
        { entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" },
      ], 4), true);
      const batch = f.store.mergeQueue.batches.readOpen({ id: opened.id })!;
      const attempt = fingerprintOf(batch);
      f.store.insertRun(runRow("predecessor-run", { role: "merge-queue", status: "done", concluded_at: 9 }));
      f.store.insertRun(runRow("orphan-qa", {
        tags: { queue_child_of: "predecessor-run", queue_batch_id: String(batch.id), queue_attempt: attempt },
      }));
      f.store.mergeQueue.setLock({ driver_id: "s6", generation: 1, state: "running", run_id: "generation-run", heartbeat_at: 10 } as never);
      const waited: string[] = [];
      const continueBatch = await loadContinueBatch();
      const result = await continueBatch(bind(p, f, () => 10), continueDeps(f, {
        wait: async runId => { waited.push(runId); return "live"; },
        mainTree: () => batch.base_tree,
      }));
      assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id })?.qa_run_id, "orphan-qa");
      assert.deepEqual(waited, ["orphan-qa"]);
      assert.equal(f.calls.filter(call => call.role === "qa").length, 0);
      assert.deepEqual(result, { kind: "resume" });
    } finally { f.close(); p.store.close(); }
  });

  await part(t, "two current-fingerprint orphans hold orphan_ambiguous", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    try {
      const a = f.store.mergeQueue.insert(queueRow(855, "testing", "/wt/a", 1));
      const b = f.store.mergeQueue.insert(queueRow(856, "testing", "/wt/b", 2));
      const opened = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(opened.id, [
        { entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" },
      ], 4), true);
      const batch = f.store.mergeQueue.batches.readOpen({ id: opened.id })!;
      const attempt = fingerprintOf(batch);
      f.store.insertRun(runRow("predecessor-run", { role: "merge-queue", status: "done", concluded_at: 9 }));
      for (const id of ["orphan-a", "orphan-b"]) {
        f.store.insertRun(runRow(id, {
          tags: { queue_child_of: "predecessor-run", queue_batch_id: String(batch.id), queue_attempt: attempt },
        }));
      }
      f.store.mergeQueue.setLock({ driver_id: "s6b", generation: 1, state: "running", run_id: "generation-run", heartbeat_at: 10 } as never);
      const continueBatch = await loadContinueBatch();
      const result = await continueBatch(bind(p, f, () => 10), continueDeps(f, { mainTree: () => batch.base_tree }));
      assert.deepEqual(result, { kind: "hold", reason: "orphan_ambiguous" });
      assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id })?.qa_run_id, undefined);
      assert.equal(f.calls.filter(call => call.role === "qa").length, 0, "ambiguous orphans dispatch no third qa");
    } finally { f.close(); p.store.close(); }
  });
});

test("reviewer orphan requires current fingerprint, owner cwd and empty reviewer slot", async t => {
  await part(t, "fingerprint stamps the retest qa and reviewer", async () => {
    const f = createFakeDrain();
    try {
      const a = f.store.mergeQueue.insert(queueRow(861, "integrating", "/owner/a", 1));
      const b = f.store.mergeQueue.insert(queueRow(862, "integrating", "/owner/b", 2));
      const opened = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(opened.id, [
        { entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" },
      ], 4), true);
      assert.equal(f.store.mergeQueue.batches.commitRestack(opened.id, "base", "base-2", [
        { entry_id: a.id, expected_tree: "ta2", merged_diff_id: "d1" },
        { entry_id: b.id, expected_tree: "tb2", merged_diff_id: "d2" },
      ], [], 5, true), true);
      const batch = f.store.mergeQueue.batches.readOpen({ id: opened.id })!;
      const fingerprint = await loadFingerprint();
      assert.equal(fingerprint(batch), fingerprintOf(batch));
      const deps: RetestDeps = {
        store: f.store, clock: { now: () => 10 }, dispatch: req => f.dispatch(req),
        stackCwd: "/stack", generationRunId: "gen-1", setup: false, qaBrief: "qa", reviewerBrief: () => "rev",
      };
      f.scriptReviewer("approve");
      f.scriptReviewer("approve");
      await dispatchRetest(batch, deps);
      assert.ok(f.launchAttempts.length >= 2);
      for (const attempt of f.launchAttempts) {
        const stamped = attempt as typeof attempt & { queueChildOf?: string; tags?: Record<string, string> };
        assert.equal(stamped.queueChildOf, "gen-1");
        assert.deepEqual(stamped.tags, { queue_batch_id: String(batch.id), queue_attempt: fingerprint(batch) });
        assert.equal(stamped.tags?.queue_child_of, undefined);
      }
    } finally { f.close(); }
  });

  await part(t, "continueBatch attaches only the current empty-slot reviewer orphan", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    const ownerA = realpathSync(tempDir("f8-owner-a-"));
    const ownerB = realpathSync(tempDir("f8-owner-b-"));
    try {
      const a = f.store.mergeQueue.insert(queueRow(863, "testing", ownerA, 1));
      const b = f.store.mergeQueue.insert(queueRow(864, "testing", ownerB, 2));
      const opened = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(opened.id, [
        { entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" },
      ], 4), true);
      assert.equal(f.store.mergeQueue.batches.attachReviewRun(opened.id, b.id, "review-kept", 4), true);
      const batch = f.store.mergeQueue.batches.readOpen({ id: opened.id })!;
      const current = fingerprintOf(batch);
      const prior = fingerprintOf(batch, "older-base");
      f.store.insertRun(runRow("predecessor-run", { role: "merge-queue", status: "done", concluded_at: 9 }));
      f.store.insertRun(runRow("review-prior", {
        role: "reviewer", cwd: ownerA, status: "done", concluded_at: 5,
        tags: { queue_child_of: "predecessor-run", queue_batch_id: String(batch.id), queue_attempt: prior },
      }));
      f.store.insertRun(runRow("review-current", {
        role: "reviewer", cwd: ownerA, status: "running",
        tags: { queue_child_of: "predecessor-run", queue_batch_id: String(batch.id), queue_attempt: current },
      }));
      f.store.insertRun(runRow("review-filled", {
        role: "reviewer", cwd: ownerB, status: "running",
        tags: { queue_child_of: "predecessor-run", queue_batch_id: String(batch.id), queue_attempt: current },
      }));
      f.store.insertRun(runRow("review-kept", { role: "reviewer", cwd: ownerB }));
      f.store.mergeQueue.setLock({ driver_id: "s7", generation: 1, state: "running", run_id: "generation-run", heartbeat_at: 10 } as never);
      const continueBatch = await loadContinueBatch();
      await continueBatch(bind(p, f, () => 10), continueDeps(f, { mainTree: () => batch.base_tree }));
      const open = f.store.mergeQueue.batches.readOpen({ id: batch.id })!;
      assert.equal(open.members.find(member => member.entry_id === a.id)?.review_run_id, "review-current");
      assert.equal(open.members.find(member => member.entry_id === b.id)?.review_run_id, "review-kept");
    } finally { f.close(); p.store.close(); }
  });

  await part(t, "two current-fingerprint reviewer orphans for one member hold the whole batch", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    const ownerA = realpathSync(tempDir("f8-ambiguous-a-"));
    const ownerB = realpathSync(tempDir("f8-ambiguous-b-"));
    try {
      const a = f.store.mergeQueue.insert(queueRow(865, "testing", ownerA, 1));
      const b = f.store.mergeQueue.insert(queueRow(866, "testing", ownerB, 2));
      const opened = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(opened.id, [
        { entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" },
      ], 4), true);
      const batch = f.store.mergeQueue.batches.readOpen({ id: opened.id })!;
      const attempt = fingerprintOf(batch);
      f.store.insertRun(runRow("predecessor-run", { role: "merge-queue", status: "done", concluded_at: 9 }));
      // Two current-fingerprint reviewer runs for a's empty slot; one unambiguous reviewer for b.
      f.store.insertRun(runRow("review-amb-1", {
        role: "reviewer", cwd: ownerA, status: "running",
        tags: { queue_child_of: "predecessor-run", queue_batch_id: String(batch.id), queue_attempt: attempt },
      }));
      f.store.insertRun(runRow("review-amb-2", {
        role: "reviewer", cwd: ownerA, status: "running",
        tags: { queue_child_of: "predecessor-run", queue_batch_id: String(batch.id), queue_attempt: attempt },
      }));
      f.store.insertRun(runRow("review-b", {
        role: "reviewer", cwd: ownerB, status: "running",
        tags: { queue_child_of: "predecessor-run", queue_batch_id: String(batch.id), queue_attempt: attempt },
      }));
      f.store.mergeQueue.setLock({ driver_id: "s7-amb", generation: 1, state: "running", run_id: "generation-run", heartbeat_at: 10 } as never);
      const continueBatch = await loadContinueBatch();
      const result = await continueBatch(bind(p, f, () => 10), continueDeps(f, { mainTree: () => batch.base_tree }));
      assert.deepEqual(result, { kind: "hold", reason: "orphan_ambiguous" });
      const open = f.store.mergeQueue.batches.readOpen({ id: batch.id })!;
      assert.equal(open.members.find(member => member.entry_id === a.id)?.review_run_id, undefined,
        "the ambiguous member's slot stays empty");
      assert.equal(open.members.find(member => member.entry_id === b.id)?.review_run_id, undefined,
        "an unrelated member's unambiguous match is not attached either; the whole batch holds");
    } finally { f.close(); p.store.close(); }
  });
});

test("vanished qa is one inconclusive attempt and later continuation adds no attempt", async t => {
  await part(t, "listQa returns the single vanished row", async () => {
    const f = createFakeDrain();
    try {
      const a = f.store.mergeQueue.insert(queueRow(871, "testing", "/wt/a", 1));
      const b = f.store.mergeQueue.insert(queueRow(872, "testing", "/wt/b", 2));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
      const memberKey = `${a.id},${b.id}`;
      assert.equal(f.store.mergeQueue.batches.insertQa({
        batchId: batch.id, memberKey, baseTree: "base", phase: "classify", attempt: 1, at: 5, qaRunId: "qa-v",
      }), true);
      assert.equal(f.store.mergeQueue.batches.vanishQa(batch.id, memberKey, "base", "classify", 1, 6), true);
      const listQa = storeMethod(f.store, "listQa") as (batchId: number) => { state: string; class?: string; inconclusiveReason?: string; attempt: number }[];
      const rows = listQa(batch.id);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.state, "vanished");
      assert.equal(rows[0]?.class, "inconclusive");
      assert.equal(rows[0]?.inconclusiveReason, "timeout");
      assert.equal(rows[0]?.attempt, 1);
    } finally { f.close(); }
  });

  await part(t, "continueBatch vanishes a gone qa once and adds no later attempt", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    try {
      const a = f.store.mergeQueue.insert(queueRow(873, "testing", "/wt/a", 1));
      const b = f.store.mergeQueue.insert(queueRow(874, "testing", "/wt/b", 2));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
      const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
      assert.equal(f.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-gone", 4), true);
      setBatchColumn(f, batch.id, "qa_class", null);
      f.store.insertRun(runRow("qa-gone", { status: "done", concluded_at: 5 }));
      const memberKey = `${a.id},${b.id}`;
      const continueBatch = await loadContinueBatch();
      const deps = continueDeps(f, {
        wait: async () => "gone",
        mainTree: () => "base",
        readRunQaResult: () => undefined,
      });
      await continueBatch(bind(p, f, () => 10), deps);
      await continueBatch(bind(p, f, () => 11), deps);
      const rows = f.store.mergeQueue.batches.qaFor(batch.id, memberKey, "base", "classify");
      assert.equal(rows.length, 1, "a second continuation adds no attempt");
      assert.equal(rows[0]?.state, "vanished");
      assert.equal(rows[0]?.class, "inconclusive");
      assert.equal(rows[0]?.inconclusiveReason, "timeout");
      assert.notEqual(rows[0]?.class, "real_red");
      assert.equal(rows.some(row => row.attempt === 2), false);
      assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id })?.qa_class, undefined);
    } finally { f.close(); p.store.close(); }
  });
});

test("attempt-2 liveness is decided by the injected wait port, not the store row", async t => {
  await part(t, "wait says gone while the store row still looks active: vanished", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    try {
      const a = f.store.mergeQueue.insert(queueRow(994, "testing", "/wt/a", 1));
      const b = f.store.mergeQueue.insert(queueRow(995, "testing", "/wt/b", 2));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
      const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
      const key = `${a.id},${b.id}`;
      assert.equal(f.store.mergeQueue.batches.insertQa({
        batchId: batch.id, memberKey: key, baseTree: "base", phase: "classify", attempt: 1, at: 5,
        qaRunId: "qa-outer", class: "real_red", failureCount: 1, failureNames: ["unit"],
      }), true);
      assert.equal(f.store.mergeQueue.batches.insertQa({
        batchId: batch.id, memberKey: key, baseTree: "base", phase: "classify", attempt: 2, at: 6, qaRunId: "qa-attempt2",
      }), true);
      assert.equal(f.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-outer", 7), true);
      // The attempt-2 run's store row still looks active (status running, no concluded_at); only
      // the injected wait port says gone.
      f.store.insertRun(runRow("qa-attempt2", { status: "running" }));
      const continueBatch = await loadContinueBatch();
      const result = await continueBatch(bind(p, f, () => 10), continueDeps(f, {
        mainTree: () => "base",
        wait: async () => "gone",
        readRunQaResult: () => undefined,
      }));
      assert.deepEqual(result, { kind: "resume" });
      const listQa = storeMethod(f.store, "listQa") as (batchId: number) => { attempt: number; state: string }[];
      const attempt2 = listQa(batch.id).find(row => row.attempt === 2);
      assert.equal(attempt2?.state, "vanished", "wait says gone, so attempt 2 vanishes despite the store row looking active");
    } finally { f.close(); p.store.close(); }
  });

  await part(t, "wait says live while the store row is absent: not vanished", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    try {
      const a = f.store.mergeQueue.insert(queueRow(996, "testing", "/wt/a", 1));
      const b = f.store.mergeQueue.insert(queueRow(997, "testing", "/wt/b", 2));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
      const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
      const key = `${a.id},${b.id}`;
      assert.equal(f.store.mergeQueue.batches.insertQa({
        batchId: batch.id, memberKey: key, baseTree: "base", phase: "classify", attempt: 1, at: 5,
        qaRunId: "qa-outer", class: "real_red", failureCount: 1, failureNames: ["unit"],
      }), true);
      assert.equal(f.store.mergeQueue.batches.insertQa({
        batchId: batch.id, memberKey: key, baseTree: "base", phase: "classify", attempt: 2, at: 6, qaRunId: "qa-attempt2-absent",
      }), true);
      assert.equal(f.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-outer", 7), true);
      // No Run row at all for the attempt-2 id; only the injected wait port says live.
      const continueBatch = await loadContinueBatch();
      const result = await continueBatch(bind(p, f, () => 10), continueDeps(f, {
        mainTree: () => "base",
        wait: async runId => (runId === "qa-attempt2-absent" ? "live" : "gone"),
        readRunQaResult: () => undefined,
      }));
      assert.deepEqual(result, { kind: "resume" });
      const listQa = storeMethod(f.store, "listQa") as (batchId: number) => { attempt: number; state: string }[];
      const attempt2 = listQa(batch.id).find(row => row.attempt === 2);
      assert.equal(attempt2?.state, "dispatched", "wait says live, so attempt 2 is not vanished despite the absent store row");
    } finally { f.close(); p.store.close(); }
  });
});

test("matched uncertain merge settles pending comparison and resumes remaining members", async t => {
  await part(t, "settlePendingComparison matched deletes the pending comparison", async () => {
    const f = createFakeDrain();
    try {
      const landed = f.store.mergeQueue.insert({ ...queueRow(881, "merging", "/wt/a", 1), merge_sha: "sha-landed" });
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [landed.id], at: 2 });
      assert.equal(f.store.mergeQueue.batches.recordIncident({
        batchId: batch.id, entryId: landed.id, landedPr: landed.pr, mergeSha: "sha-landed", expectedTree: "tree-a",
        actualTree: null, state: "pending_comparison", drain: "stopped", nextStep: "inspect", at: 3,
      }), true);
      const settle = storeMethod(f.store, "settlePendingComparison") as (batchId: number, action: { kind: "matched"; at: number }) => boolean;
      assert.equal(settle(batch.id, { kind: "matched", at: 4 }), true);
      assert.equal(f.store.mergeQueue.batches.latestUnresolvedIncident(), undefined);
    } finally { f.close(); }
  });

  await part(t, "continueBatch resumes after the matched merge", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    try {
      const landed = f.store.mergeQueue.insert(queueRow(882, "merging", "/wt/a", 1));
      const rest = f.store.mergeQueue.insert(queueRow(883, "testing", "/wt/b", 2));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base-0", entry_ids: [landed.id, rest.id], at: 3 });
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, [
        { entry_id: landed.id, expected_tree: "tree-a" }, { entry_id: rest.id, expected_tree: "tree-b" },
      ], 4), true);
      assert.equal(f.store.mergeQueue.cas(landed.id, { state: "merging" }, { merge_sha: "sha-landed", updated_at: 4 }), true);
      assert.equal(f.store.mergeQueue.batches.setResolveCursor(batch.id, `uncertain_merge:${landed.id}:4`, 4), true);
      assert.equal(f.store.mergeQueue.batches.recordIncident({
        batchId: batch.id, entryId: landed.id, landedPr: landed.pr, mergeSha: "sha-landed", expectedTree: "tree-a",
        actualTree: null, state: "pending_comparison", drain: "stopped", nextStep: "inspect", at: 4,
      }), true);
      f.scriptPull(landed.pr, { merged: true, state: "closed", mergeSha: "sha-landed" });
      const continueBatch = await loadContinueBatch();
      const result = await continueBatch(bind(p, f, () => 10), continueDeps(f, {
        pull: pr => f.pull(pr),
        mainTree: () => "tree-a",
      }));
      assert.deepEqual(result, { kind: "resume" });
      assert.equal(f.store.mergeQueue.get(landed.id)?.state, "merged");
      assert.equal(f.store.mergeQueue.get(landed.id)?.merge_sha, "sha-landed");
      assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id })?.base_tree, "tree-a");
      assert.equal(f.store.mergeQueue.batches.latestUnresolvedIncident(), undefined);
      assert.deepEqual(f.merges, [], "resume lets the existing merge path call prMerge once; continuation itself records none");
      const status = await queueStatus(bind(p, f, () => 10));
      assert.equal(status.incident, null);
      f.reopen();
      assert.equal((await queueStatus(bind(p, f, () => 11))).incident, null);
      assert.equal(f.store.mergeQueue.get(rest.id)?.state, "testing");
    } finally { f.close(); p.store.close(); }
  });
});

test("mismatched landed merge confirms immutable incident and stops survivors", async t => {
  await part(t, "confirmed incident is not updated or deleted", async () => {
    const f = createFakeDrain();
    try {
      const landed = f.store.mergeQueue.insert(queueRow(891, "merged", "/wt/a", 1));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [landed.id], at: 2 });
      assert.equal(f.store.mergeQueue.batches.recordIncident({
        batchId: batch.id, entryId: landed.id, landedPr: landed.pr, mergeSha: "sha", expectedTree: "tree-a",
        actualTree: "tree-actual", state: "confirmed_mismatch", drain: "stopped", nextStep: "inspect", at: 3,
      }), true);
      const before = f.store.mergeQueue.batches.latestUnresolvedIncident();
      const settle = storeMethod(f.store, "settlePendingComparison") as (
        batchId: number, action: { kind: "matched"; at: number } | { kind: "mismatched"; actualTree: string; at: number },
      ) => boolean;
      assert.equal(settle(batch.id, { kind: "mismatched", actualTree: "other", at: 9 }), false);
      assert.equal(settle(batch.id, { kind: "matched", at: 9 }), false);
      assert.deepEqual(f.store.mergeQueue.batches.latestUnresolvedIncident(), before);
    } finally { f.close(); }
  });

  await part(t, "continueBatch confirms the mismatch and does not merge again", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    try {
      const landed = f.store.mergeQueue.insert(queueRow(892, "merging", "/wt/a", 1));
      const survivor = f.store.mergeQueue.insert(queueRow(893, "testing", "/wt/b", 2));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base-0", entry_ids: [landed.id, survivor.id], at: 3 });
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, [
        { entry_id: landed.id, expected_tree: "tree-a" }, { entry_id: survivor.id, expected_tree: "tree-b" },
      ], 4), true);
      assert.equal(f.store.mergeQueue.cas(landed.id, { state: "merging" }, { merge_sha: "sha-landed", updated_at: 4 }), true);
      f.scriptPull(landed.pr, { merged: true, state: "closed", mergeSha: "sha-landed" });
      const continueBatch = await loadContinueBatch();
      const deps = continueDeps(f, { pull: pr => f.pull(pr), mainTree: () => "tree-actual" });
      const result = await continueBatch(bind(p, f, () => 10), deps);
      assert.deepEqual(result, { kind: "hold", reason: "confirmed_mismatch" });
      assert.equal(f.store.mergeQueue.get(landed.id)?.state, "merged");
      assert.equal(f.store.mergeQueue.get(landed.id)?.merge_sha, "sha-landed");
      assert.equal(f.store.mergeQueue.get(survivor.id)?.state, "failed");
      assert.equal(f.store.mergeQueue.get(survivor.id)?.reason, "batch stopped after tree mismatch; expected_tree=tree-b; actual_tree=tree-actual");
      const incident = f.store.mergeQueue.batches.latestUnresolvedIncident();
      assert.equal(incident?.state, "confirmed_mismatch");
      assert.equal(incident?.actualTree, "tree-actual");
      assert.deepEqual(f.merges, []);
      const detectedAt = incident?.detectedAt;
      f.reopen();
      const status = await queueStatus(bind(p, f, () => 11));
      assert.equal(status.incident?.state, "confirmed_mismatch");
      assert.equal(status.incident?.actual_tree, "tree-actual");
      await continueBatch(bind(p, f, () => 12), deps);
      assert.equal(f.store.mergeQueue.batches.latestUnresolvedIncident()?.detectedAt, detectedAt);
      assert.equal(f.store.mergeQueue.batches.latestUnresolvedIncident()?.actualTree, "tree-actual");
    } finally { f.close(); p.store.close(); }
  });

  await part(t, "a newer incident on another batch does not hide confirmed_mismatch", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    try {
      const olderA = f.store.mergeQueue.insert(queueRow(981, "testing", "/wt/a", 1));
      const olderB = f.store.mergeQueue.insert(queueRow(982, "testing", "/wt/b", 2));
      const older = f.store.mergeQueue.batches.open({ base_tree: "base-old", entry_ids: [olderA.id, olderB.id], at: 3 });
      assert.equal(f.store.mergeQueue.batches.recordIncident({
        batchId: older.id, entryId: olderA.id, landedPr: olderA.pr, mergeSha: "sha-old", expectedTree: "tree-old",
        actualTree: "tree-actual", state: "confirmed_mismatch", drain: "stopped", nextStep: "inspect", at: 4,
      }), true);
      const newerA = f.store.mergeQueue.insert(queueRow(983, "merging", "/wt/c", 5));
      const newerB = f.store.mergeQueue.insert(queueRow(984, "testing", "/wt/d", 6));
      const newer = f.store.mergeQueue.batches.open({ base_tree: "base-new", entry_ids: [newerA.id, newerB.id], at: 7 });
      assert.equal(f.store.mergeQueue.batches.recordIncident({
        batchId: newer.id, entryId: newerA.id, landedPr: newerA.pr, mergeSha: "sha-new", expectedTree: "tree-new",
        actualTree: null, state: "pending_comparison", drain: "stopped", nextStep: "inspect", at: 8,
      }), true);
      const continueBatch = await loadContinueBatch();
      const result = await continueBatch(bind(p, f, () => 10), continueDeps(f, { mainTree: () => "base-old" }));
      assert.deepEqual(result, { kind: "hold", reason: "confirmed_mismatch" });
      const incidents = {
        older: f.store.mergeQueue.batches.incidentFor(older.id),
        newer: f.store.mergeQueue.batches.incidentFor(newer.id),
      };
      assert.equal(incidents.older?.state, "confirmed_mismatch");
      assert.equal(incidents.older?.actualTree, "tree-actual");
      assert.equal(incidents.older?.detectedAt, 4);
      assert.equal(incidents.newer?.state, "pending_comparison");
      assert.equal(incidents.newer?.actualTree, null);
      assert.equal(f.store.mergeQueue.get(olderA.id)?.state, "testing");
      assert.equal(f.store.mergeQueue.get(newerA.id)?.state, "merging");
      assert.deepEqual(f.merges, []);
    } finally { f.close(); p.store.close(); }
  });
});

test("not-merged reconciliation retries one merge while unavailable reads hold", async t => {
  await part(t, "readPullView maps a resolved get and a rejected get to unavailable", async () => {
    const readPullView = await loadReadPullView();
    const view = await readPullView(11, async pr => {
      assert.equal(pr, 11);
      return { merged: false, state: "open", mergeSha: null };
    });
    assert.deepEqual(view, { merged: false, state: "open", mergeSha: null });
    const closed = await readPullView(12, async () => ({ merged: true, state: "closed", mergeSha: null }));
    assert.deepEqual(closed, { merged: true, state: "closed", mergeSha: null });
    const unavailable = await readPullView(13, async () => { throw new Error("scripted pull"); });
    assert.equal(unavailable, "unavailable");
  });

  await part(t, "unavailable reads hold and a merged false read resumes without prMerge", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    try {
      const merging = f.store.mergeQueue.insert(queueRow(894, "merging", "/wt/a", 1));
      const rest = f.store.mergeQueue.insert(queueRow(895, "testing", "/wt/b", 2));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [merging.id, rest.id], at: 3 });
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, [
        { entry_id: merging.id, expected_tree: "tree-a" }, { entry_id: rest.id, expected_tree: "tree-b" },
      ], 4), true);
      const cursor = `uncertain_merge:${merging.id}:4`;
      assert.equal(f.store.mergeQueue.batches.setResolveCursor(batch.id, cursor, 4), true);
      const continueBatch = await loadContinueBatch();
      f.scriptPull(merging.pr, { merged: false, state: "open", mergeSha: null });
      const resumed = await continueBatch(bind(p, f, () => 10), continueDeps(f, {
        pull: pr => f.pull(pr),
        mainTree: () => "base",
      }));
      assert.deepEqual(resumed, { kind: "resume" });
      assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id })?.resolve_cursor ?? null, null);
      assert.equal(f.store.mergeQueue.get(merging.id)?.state, "merging");
      assert.deepEqual(f.merges, [], "resume lets the existing merge path call prMerge once; continuation itself records none");

      assert.equal(f.store.mergeQueue.batches.setResolveCursor(batch.id, cursor, 5), true);
      f.scriptPullThrow(merging.pr);
      const thrown = await continueBatch(bind(p, f, () => 11), continueDeps(f, { pull: pr => f.pull(pr), mainTree: () => "base" }));
      assert.deepEqual(thrown, { kind: "hold", reason: "uncertain_merge" });
      assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id })?.resolve_cursor, cursor);
      assert.deepEqual(f.merges, []);

      const unscripted = await continueBatch(bind(p, f, () => 12), continueDeps(f, {
        pull: async () => "unavailable",
        mainTree: () => "base",
      }));
      assert.deepEqual(unscripted, { kind: "hold", reason: "uncertain_merge" });
      assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id })?.resolve_cursor, cursor);

      const noMain = await continueBatch(bind(p, f, () => 13), continueDeps(f, {
        pull: async () => ({ merged: true, state: "closed" as const, mergeSha: "sha-landed" }),
        mainTree: () => undefined,
      }));
      assert.equal(noMain.kind, "hold");
      assert.ok(noMain.kind === "hold" && (noMain.reason === "uncertain_merge" || noMain.reason === "pending_comparison"));
      assert.deepEqual(f.merges, []);
    } finally { f.close(); p.store.close(); }
  });
});

test("SHA disagreement holds uncertain merge without mutation", async () => {
  const p = makeProject();
  const f = createFakeDrain();
  try {
    const merging = f.store.mergeQueue.insert(queueRow(901, "merging", "/wt/a", 1));
    const rest = f.store.mergeQueue.insert(queueRow(902, "testing", "/wt/b", 2));
    const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [merging.id, rest.id], at: 3 });
    assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, [
      { entry_id: merging.id, expected_tree: "tree-a" }, { entry_id: rest.id, expected_tree: "tree-b" },
    ], 4), true);
    assert.equal(f.store.mergeQueue.cas(merging.id, { state: "merging" }, { merge_sha: "sha-stored", updated_at: 4 }), true);
    const cursor = `uncertain_merge:${merging.id}:4`;
    assert.equal(f.store.mergeQueue.batches.setResolveCursor(batch.id, cursor, 4), true);
    f.scriptPull(merging.pr, { merged: true, state: "closed", mergeSha: "sha-other" });
    const continueBatch = await loadContinueBatch();
    const result = await continueBatch(bind(p, f, () => 10), continueDeps(f, { pull: pr => f.pull(pr), mainTree: () => "tree-a" }));
    assert.deepEqual(result, { kind: "hold", reason: "uncertain_merge" });
    assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id })?.base_tree, "base");
    assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id })?.resolve_cursor, cursor);
    assert.equal(f.store.mergeQueue.batches.latestUnresolvedIncident()?.state, undefined);
    assert.equal(f.store.mergeQueue.get(merging.id)?.state, "merging");
    assert.equal(f.store.mergeQueue.get(merging.id)?.merge_sha, "sha-stored");
    assert.deepEqual(f.merges, []);
  } finally { f.close(); p.store.close(); }
});

test("pending comparison deletion preserves confirmed incident and F9 duration samples", async () => {
  const p = makeProject();
  const f = createFakeDrain();
  try {
    const closedEntry = f.store.mergeQueue.insert({ ...queueRow(911, "merged", "/wt/closed", 1_000), merge_sha: "sha-closed" });
    const closed = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [closedEntry.id], at: 1_000 });
    assert.equal(f.store.mergeQueue.batches.recordQa(closed.id, { qa_class: "green", qa_run_id: "qa-closed", updated_at: 1_000 }), true);
    assert.equal(f.store.mergeQueue.batches.closeTerminal(closed.id, 1_500), true);

    const pendingEntry = f.store.mergeQueue.insert(queueRow(912, "merging", "/wt/pending", 2));
    const pending = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [pendingEntry.id], at: 3 });
    assert.equal(f.store.mergeQueue.batches.recordIncident({
      batchId: pending.id, entryId: pendingEntry.id, landedPr: pendingEntry.pr, mergeSha: "sha-p", expectedTree: "exp",
      actualTree: null, state: "pending_comparison", drain: "stopped", nextStep: "inspect", at: 10,
    }), true);
    const confirmedEntry = f.store.mergeQueue.insert(queueRow(913, "failed", "/wt/confirmed", 4));
    const confirmed = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [confirmedEntry.id], at: 5 });
    assert.equal(f.store.mergeQueue.batches.recordIncident({
      batchId: confirmed.id, entryId: confirmedEntry.id, landedPr: confirmedEntry.pr, mergeSha: "sha-c", expectedTree: "exp-c",
      actualTree: "act-c", state: "confirmed_mismatch", drain: "stopped", nextStep: "inspect", at: 11,
    }), true);
    const beforeDurations = f.store.mergeQueue.batches.recentDurations(20);
    const confirmedBefore = f.store.mergeQueue.batches.latestUnresolvedIncident();
    const settle = storeMethod(f.store, "settlePendingComparison") as (
      batchId: number, action: { kind: "matched"; at: number } | { kind: "mismatched"; actualTree: string; at: number },
    ) => boolean;
    assert.equal(settle(pending.id, { kind: "matched", at: 12 }), true);
    assert.equal(settle(confirmed.id, { kind: "matched", at: 13 }), false);
    assert.deepEqual(f.store.mergeQueue.batches.recentDurations(20), beforeDurations);
    f.reopen();
    assert.equal(f.store.mergeQueue.batches.latestUnresolvedIncident()?.batchId, confirmed.id);
    assert.deepEqual(f.store.mergeQueue.batches.latestUnresolvedIncident(), confirmedBefore);
    assert.deepEqual(f.store.mergeQueue.batches.recentDurations(20), beforeDurations);
    const status = await queueStatus(bind(p, f, () => 20));
    assert.equal(status.incident?.state, "confirmed_mismatch");
    assert.equal(status.incident?.batch_id, `batch-${confirmed.id}`);
  } finally { f.close(); p.store.close(); }
});

test("remote hold refreshes heartbeat without spawning a driver", { timeout: 20_000 }, async () => {
  const p = makeProject();
  const f = createFakeDrain();
  writeFileSync(join(p.binDir, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const base = 1_700_000_000_000;
  let now = base;
  const ctx = bind(p, f, () => now);
  const roles: string[] = [];
  const sleeps: number[] = [];
  const heartbeats: number[] = [];
  let spawned = 0;
  try {
    const merging = f.store.mergeQueue.insert(queueRow(921, "merging", p.root, 1));
    const rest = f.store.mergeQueue.insert(queueRow(922, "testing", p.root, 2));
    const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [merging.id, rest.id], at: 3 });
    assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, [
      { entry_id: merging.id, expected_tree: "tree-a" }, { entry_id: rest.id, expected_tree: "tree-b" },
    ], 4), true);
    assert.equal(f.store.mergeQueue.batches.setResolveCursor(batch.id, `uncertain_merge:${merging.id}:4`, 4), true);
    f.scriptPull(merging.pr, "unavailable");
    arm(f, "s14", now);
    await runQueueDriver(ctx, { driverId: "s14" }, {
      dispatch: async (_inner: unknown, options: { role: string }) => {
        roles.push(options.role);
        throw new Error("role dispatch is not a hold");
      },
      pull: async () => "unavailable" as const,
      wait: async () => ({ reports: [], pending: [] }),
      sleep: async (ms: number) => {
        sleeps.push(ms);
        const health = await queueDriverHealth(ctx);
        const lock = f.store.mergeQueue.lock();
        heartbeats.push(lock?.heartbeat_at ?? 0);
        assert.equal(health.state, "running");
        assert.equal(lock?.driver_id, "s14");
        if (sleeps.length >= 3) f.store.mergeQueue.batches.abortOpen(now);
        now += 1000;
      },
      spawnDriver: async () => { spawned++; return { pid: 1, start: "x" }; },
      out: () => {},
      resolve: async () => ({ kind: "stop" }),
    } as never);
    assert.deepEqual(roles, [], `hold must not dispatch a replacement role: ${roles.join(",")}`);
    assert.ok(sleeps.length >= 3, "unavailable pulls sleep instead of leaving the generation");
    for (const ms of sleeps) assert.ok(ms <= 10_000 && ms > 0, `sleep ${ms} exceeds the 10000 ms cap`);
    for (let i = 1; i < heartbeats.length; i++) assert.ok(heartbeats[i]! > heartbeats[i - 1]!, "heartbeat_at advances");
    const lock = f.store.mergeQueue.lock();
    assert.equal(lock?.driver_id, "s14");
    assert.equal(lock?.generation, 1);
    assert.equal(spawned, 0, "ensureQueueDriver is not asked to spawn");
    assert.deepEqual(f.merges, []);
  } finally { f.close(); p.store.close(); }
});

test("a remote hold that exhausts the budget still requeues an unrelated depth-1 entry", { timeout: 20_000 }, async () => {
  const p = makeProject();
  const f = createFakeDrain();
  const base = 1_700_000_000_000;
  let now = base;
  const ctx = bind(p, f, () => now);
  const sleeps: number[] = [];
  try {
    const merging = f.store.mergeQueue.insert(queueRow(971, "merging", p.root, 1));
    const rest = f.store.mergeQueue.insert(queueRow(972, "testing", p.root, 2));
    const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [merging.id, rest.id], at: 3 });
    assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, [
      { entry_id: merging.id, expected_tree: "tree-a" }, { entry_id: rest.id, expected_tree: "tree-b" },
    ], 4), true);
    assert.equal(f.store.mergeQueue.batches.setResolveCursor(batch.id, `uncertain_merge:${merging.id}:4`, 4), true);
    const solo = f.store.mergeQueue.insert(queueRow(973, "testing", p.root, 5));
    arm(f, "s14-budget", now);
    await runQueueDriver(ctx, { driverId: "s14-budget" }, {
      dispatch: async () => { throw new Error("budget path dispatched a role"); },
      pull: async () => "unavailable" as const,
      wait: async () => ({ reports: [], pending: [] }),
      sleep: async (ms: number) => {
        sleeps.push(ms);
        now += 20 * 60 * 1000;
        if (sleeps.length > 20) throw new Error("budget loop did not expire");
      },
      out: () => {},
      resolve: async () => ({ kind: "stop" }),
    } as never);
    assert.equal(f.store.mergeQueue.get(solo.id)?.state, "queued", "the unrelated depth-1 entry is requeued at the budget");
    assert.equal(f.store.mergeQueue.get(merging.id)?.state, "merging", "the multi-member survivor a is untouched");
    assert.equal(f.store.mergeQueue.get(rest.id)?.state, "testing", "the multi-member survivor b is untouched");
    assert.ok(f.store.mergeQueue.batches.readOpen({ id: batch.id }), "the multi-member batch stays open");
  } finally { f.close(); p.store.close(); }
});

test("external main move restacks survivors without bounce or pre-qa merge", async t => {
  await part(t, "continueBatch does not restack when main moves; the batch stays eligible for the role", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    try {
      const a = f.store.mergeQueue.insert(queueRow(931, "testing", "/wt/a", 1));
      const b = f.store.mergeQueue.insert(queueRow(932, "testing", "/wt/b", 2));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, [
        { entry_id: a.id, expected_tree: "tree-a" }, { entry_id: b.id, expected_tree: "tree-b" },
      ], 4), true);
      const continueBatch = await loadContinueBatch();
      // Continuation runs before the generation's role run id is attached, so a real restack here
      // would fail `addStackToRunAllowlist` and throw. F5's `mergeBatch` restacks under a valid
      // identity once the driver dispatches the role; continuation only resumes.
      const result = await continueBatch(bind(p, f, () => 10), continueDeps(f, {
        mainTree: () => "moved-main",
      }));
      assert.deepEqual(result, { kind: "resume" }, "continuation leaves the moved main for the driver to dispatch the role under");
      assert.equal(f.store.mergeQueue.get(a.id)?.state, "testing", "no member is bounced because main moved");
      assert.equal(f.store.mergeQueue.get(b.id)?.state, "testing");
      assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id })?.base_tree, "base", "continuation does not advance the base itself");
      assert.ok(f.store.mergeQueue.batches.readOpen({ id: batch.id }), "the batch stays open and eligible for the role");
      assert.deepEqual(f.merges, [], "no merge runs before the replacement stack qa");
    } finally { f.close(); p.store.close(); }
  });

  await part(t, "matched pending comparison does not leave a status incident", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    try {
      const entry = f.store.mergeQueue.insert(queueRow(933, "merging", "/wt/a", 1));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [entry.id], at: 2 });
      assert.equal(f.store.mergeQueue.batches.recordIncident({
        batchId: batch.id, entryId: entry.id, landedPr: entry.pr, mergeSha: "sha", expectedTree: "exp",
        actualTree: null, state: "pending_comparison", drain: "stopped", nextStep: "inspect", at: 3,
      }), true);
      const settle = storeMethod(f.store, "settlePendingComparison") as (batchId: number, action: { kind: "matched"; at: number }) => boolean;
      assert.equal(settle(batch.id, { kind: "matched", at: 4 }), true);
      const status = await queueStatus(bind(p, f, () => 10));
      assert.equal(status.incident, null);
    } finally { f.close(); p.store.close(); }
  });

  await part(t, "a live recorded qa holds the batch before the external-move check runs", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    const waited: string[] = [];
    try {
      const a = f.store.mergeQueue.insert(queueRow(987, "testing", "/wt/a", 1));
      const b = f.store.mergeQueue.insert(queueRow(988, "testing", "/wt/b", 2));
      const opened = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
      const trees = [{ entry_id: a.id, expected_tree: "tree-a" }, { entry_id: b.id, expected_tree: "tree-b" }];
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(opened.id, trees, 4), true);
      f.store.insertRun(runRow("qa-live", { status: "running" }));
      assert.equal(f.store.mergeQueue.batches.attachQaRun(opened.id, trees, "qa-live", 5), true);
      const continueBatch = await loadContinueBatch();
      const result = await continueBatch(bind(p, f, () => 10), continueDeps(f, {
        mainTree: () => "moved-main",
        wait: async runId => { waited.push(runId); return "live"; },
      }));
      assert.deepEqual(result, { kind: "resume" });
      assert.deepEqual(waited, ["qa-live"]);
      const open = f.store.mergeQueue.batches.readOpen({ id: opened.id });
      assert.equal(open?.base_tree, "base", "a live recorded qa stops this batch before the external-move check runs");
      assert.equal(open?.qa_run_id, "qa-live");
      assert.equal(f.store.mergeQueue.get(a.id)?.state, "testing");
      assert.equal(f.store.mergeQueue.get(b.id)?.state, "testing");
    } finally { f.close(); p.store.close(); }
  });
});

test("F7 removal and retest flags resume before resolve", { timeout: 40_000 }, async t => {
  await part(t, "continueBatch removes one predecessor not-approve", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    const ownerA = realpathSync(tempDir("f8-rev-a-"));
    const ownerB = realpathSync(tempDir("f8-rev-b-"));
    try {
      const rejected = f.store.mergeQueue.insert(queueRow(941, "testing", ownerA, 1));
      const live = f.store.mergeQueue.insert(queueRow(942, "testing", ownerB, 2));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [rejected.id, live.id], at: 3 });
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, [
        { entry_id: rejected.id, expected_tree: "tree-a" }, { entry_id: live.id, expected_tree: "tree-b" },
      ], 4), true);
      f.store.insertRun(runRow("predecessor-run", { role: "merge-queue", status: "done", concluded_at: 3 }));
      f.store.insertRun(runRow("rev-rejected", {
        role: "reviewer", cwd: ownerA, status: "done", concluded_at: 5, report: { result: "verdict: changes\nchanges requested" },
        tags: { queue_child_of: "predecessor-run" },
      }));
      f.store.insertRun(runRow("rev-live", {
        role: "reviewer", cwd: ownerB, status: "running", tags: { queue_child_of: "predecessor-run" },
      }));
      assert.equal(f.store.mergeQueue.batches.attachReviewRun(batch.id, rejected.id, "rev-rejected", 5), true);
      assert.equal(f.store.mergeQueue.batches.attachReviewRun(batch.id, live.id, "rev-live", 5), true);
      const continueBatch = await loadContinueBatch();
      const result = await continueBatch(bind(p, f, () => 10), continueDeps(f, {
        mainTree: () => "base",
        removalDeps: () => recordingRemoval(f.store, p.root),
      }));
      assert.equal(result.kind, "resume");
      assert.equal(f.store.mergeQueue.get(rejected.id)?.state, "bounced");
      assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id })?.removal_entry_id, rejected.id);
      assert.equal(f.store.mergeQueue.get(live.id)?.state, "testing");
      assert.ok(f.store.mergeQueue.batches.readOpen({ id: batch.id })?.members.some(member => member.entry_id === live.id));
    } finally { f.close(); p.store.close(); }
  });

  await part(t, "a not-approve tagged to an undispatched parent is not removed", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    const ownerA = realpathSync(tempDir("f8-rev-undispatched-"));
    const ownerB = realpathSync(tempDir("f8-rev-undispatched-b-"));
    try {
      const rejected = f.store.mergeQueue.insert(queueRow(951, "testing", ownerA, 1));
      const live = f.store.mergeQueue.insert(queueRow(952, "testing", ownerB, 2));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [rejected.id, live.id], at: 3 });
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, [
        { entry_id: rejected.id, expected_tree: "tree-a" }, { entry_id: live.id, expected_tree: "tree-b" },
      ], 4), true);
      // "not-dispatched-yet" has no run row: it names a run this generation has not dispatched
      // yet, not a predecessor, so this rejection is left for the in-loop `generationRejections`
      // drain exactly as it was before continuation existed.
      f.store.insertRun(runRow("rev-not-yet", {
        role: "reviewer", cwd: ownerA, status: "done", concluded_at: 5, report: { result: "changes requested" },
        tags: { queue_child_of: "not-dispatched-yet" },
      }));
      assert.equal(f.store.mergeQueue.batches.attachReviewRun(batch.id, rejected.id, "rev-not-yet", 5), true);
      const continueBatch = await loadContinueBatch();
      const result = await continueBatch(bind(p, f, () => 10), continueDeps(f, {
        mainTree: () => "base",
        removalDeps: () => recordingRemoval(f.store, p.root),
      }));
      assert.deepEqual(result, { kind: "resume" });
      assert.equal(f.store.mergeQueue.get(rejected.id)?.state, "testing", "an undispatched parent is not a predecessor");
      assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id })?.removal_entry_id, undefined);
      assert.ok(f.store.mergeQueue.batches.readOpen({ id: batch.id })?.members.some(member => member.entry_id === rejected.id));
    } finally { f.close(); p.store.close(); }
  });

  await part(t, "removal checkout finishes before resolve", async () => {
    const p = makeProject();
    const root = p.root;
    let stackPath: string | undefined;
    try {
      const { baseTree, sources } = prepareRemovalRepo(root, ["a", "b"]);
      const a = p.store.mergeQueue.insert(queueRow(943, "integrating", root, 1));
      const b = p.store.mergeQueue.insert(queueRow(944, "integrating", root, 2));
      const batch = p.store.mergeQueue.batches.open({ base_tree: baseTree, entry_ids: [a.id, b.id], at: 3 });
      const stacked = stackExpectedTrees(root, batch.id, sources);
      stackPath = stacked.stackPath;
      assert.equal(p.store.mergeQueue.batches.setStack(batch.id, { stack_worktree: stackPath, base_tree: baseTree, updated_at: 4 }), true);
      assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, [
        { entry_id: a.id, expected_tree: stacked.trees[0]! }, { entry_id: b.id, expected_tree: stacked.trees[1]! },
      ], 4), true);
      assert.equal(p.store.mergeQueue.batches.recordSourceSha(batch.id, a.id, sources[0]!, 4), true);
      assert.equal(p.store.mergeQueue.batches.recordSourceSha(batch.id, b.id, sources[1]!, 4), true);
      transition(p.store, 5, a.pr, "bounced", { reason: "changes requested" });
      assert.equal(p.store.mergeQueue.batches.removeMember(batch.id, a.id, 5), true);
      assert.equal(p.store.mergeQueue.batches.invalidateRemovedStack(batch.id, a.id, 5), true);
      p.store.mergeQueue.setLock({ driver_id: "s16-checkout", generation: 1, state: "launching", heartbeat_at: 10 } as never);
      let resolvedWhilePending = false;
      await runQueueDriver(p.ctx(), { driverId: "s16-checkout" }, {
        dispatch: async (_inner: unknown, options: { role: string }) => {
          if (options.role === "merge-queue") throw new Error("stop after checkout");
          return { run_id: `s16-${options.role}` };
        },
        wait: async () => ({ reports: [], pending: [] }),
        sleep: async () => {},
        out: () => {},
        resolve: async () => {
          resolvedWhilePending = p.store.mergeQueue.batches.readOpen({ id: batch.id })?.removal_entry_id != null;
          return { kind: "stop" };
        },
        stop: async () => ({ stopped: [], unknown: [], already_ended: [], alive: [] }),
      } as never);
      assert.equal(resolvedWhilePending, false, "resolve runs while removal_entry_id is still set");
      assert.equal(p.store.mergeQueue.batches.readOpen({ id: batch.id })?.removal_entry_id, undefined, "the pending checkout finishes before resolve");
    } finally {
      try { if (stackPath && existsSync(stackPath)) gitAt(root, "worktree", "remove", "--force", stackPath); } catch { /* temp cleanup */ }
      p.store.close();
    }
  }, 40_000);

  await part(t, "needs_retest dispatches one retest qa and keeps the stale memo", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    try {
      const a = f.store.mergeQueue.insert(queueRow(945, "integrating", "/owner/a", 1));
      const b = f.store.mergeQueue.insert(queueRow(946, "integrating", "/owner/b", 2));
      const opened = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(opened.id, [
        { entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" },
      ], 4), true);
      assert.equal(f.store.mergeQueue.batches.commitRestack(opened.id, "base", "base-2", [
        { entry_id: a.id, expected_tree: "ta2", merged_diff_id: "d1" },
        { entry_id: b.id, expected_tree: "tb2", merged_diff_id: "d2" },
      ], [], 5, true), true);
      const key = `${a.id},${b.id}`;
      assert.equal(f.store.mergeQueue.batches.insertQa({
        batchId: opened.id, memberKey: key, baseTree: "base", phase: "classify", attempt: 1, at: 6,
        qaRunId: "qa-stale", class: "real_red", failureCount: 1, failureNames: ["unit"],
      }), true);
      const roles: string[] = [];
      arm(f, "s16-retest", 10);
      await runQueueDriver(bind(p, f, () => 10), { driverId: "s16-retest" }, {
        dispatch: async (_inner: unknown, options: { role: string }) => {
          roles.push(options.role);
          if (options.role === "merge-queue") throw new Error("stop after retest");
          return { run_id: `retest-${roles.length}` };
        },
        wait: async () => ({ reports: [], pending: [] }),
        sleep: async () => {},
        out: () => {},
        resolve: async () => ({ kind: "stop" }),
      } as never);
      assert.deepEqual(roles.filter(role => role === "qa"), ["qa"]);
      const open = f.store.mergeQueue.batches.readOpen({ id: opened.id });
      assert.equal(f.store.mergeQueue.batches.qaFor(opened.id, key, "base-2", "classify").some(row => row.class === "real_red"), false);
      assert.equal(f.store.mergeQueue.batches.qaFor(opened.id, key, "base", "classify").length, 1);
      assert.notEqual(open?.qa_class, "real_red");
    } finally { f.close(); p.store.close(); }
  });

  await part(t, "a predecessor not-approve is removed before the driver drain", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    const owner = realpathSync(tempDir("f8-pred-"));
    try {
      const rejected = f.store.mergeQueue.insert(queueRow(947, "integrating", owner, 1));
      const kept = f.store.mergeQueue.insert(queueRow(948, "integrating", owner, 2));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [rejected.id, kept.id], at: 3 });
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, [
        { entry_id: rejected.id, expected_tree: "ta" }, { entry_id: kept.id, expected_tree: "tb" },
      ], 4), true);
      f.store.insertRun(runRow("gen-run", { role: "merge-queue" }));
      f.store.insertRun(runRow("predecessor-run", { role: "merge-queue", status: "done", concluded_at: 3 }));
      f.store.insertRun(runRow("rev-pred", {
        role: "reviewer", cwd: owner, status: "done", concluded_at: 5, report: { result: "verdict: changes\nchanges requested" },
        tags: { queue_child_of: "predecessor-run" },
      }));
      assert.equal(f.store.mergeQueue.batches.attachReviewRun(batch.id, rejected.id, "rev-pred", 5), true);
      arm(f, "s16-pred", 10, { run_id: "gen-run", state: "launching" });
      await runQueueDriver(bind(p, f, () => 10), { driverId: "s16-pred" }, {
        dispatch: async () => ({ run_id: "gen-run" }),
        wait: async () => ({ reports: [{ run_id: "gen-run", status: "done" }], pending: [] }),
        sleep: async () => {},
        out: () => {},
        resolve: async () => ({ kind: "stop" }),
        stop: async () => ({ stopped: [], unknown: [], already_ended: [], alive: [] }),
      } as never);
      assert.equal(f.store.mergeQueue.get(rejected.id)?.state, "bounced", "a predecessor not-approve is removed before the drain");
    } finally { f.close(); p.store.close(); }
  });

  await part(t, "a live reviewer is not removed", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    const owner = realpathSync(tempDir("f8-live-"));
    try {
      const live = f.store.mergeQueue.insert(queueRow(949, "integrating", owner, 1));
      const other = f.store.mergeQueue.insert(queueRow(950, "integrating", owner, 2));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [live.id, other.id], at: 3 });
      f.store.insertRun(runRow("gen-live", { role: "merge-queue" }));
      f.store.insertRun(runRow("rev-live", {
        role: "reviewer", cwd: owner, status: "running", tags: { queue_child_of: "gen-live" },
      }));
      assert.equal(f.store.mergeQueue.batches.attachReviewRun(batch.id, live.id, "rev-live", 4), true);
      arm(f, "s16-live", 10, { run_id: "gen-live", state: "launching" });
      await runQueueDriver(bind(p, f, () => 10), { driverId: "s16-live" }, {
        dispatch: async () => ({ run_id: "gen-live" }),
        wait: async () => ({ reports: [{ run_id: "gen-live", status: "done" }], pending: [] }),
        sleep: async () => {},
        out: () => {},
        resolve: async () => ({ kind: "stop" }),
        stop: async () => ({ stopped: [], unknown: [], already_ended: [], alive: [] }),
      } as never);
      assert.equal(f.store.mergeQueue.get(live.id)?.state, "integrating");
      assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id })?.removal_entry_id, undefined);
    } finally { f.close(); p.store.close(); }
  });

  await part(t, "needs_retest stays set when a current-fingerprint orphan exists", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    try {
      const a = f.store.mergeQueue.insert(queueRow(985, "testing", "/wt/a", 1));
      const b = f.store.mergeQueue.insert(queueRow(986, "testing", "/wt/b", 2));
      const opened = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(opened.id, [
        { entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" },
      ], 4), true);
      setBatchColumn(f, opened.id, "needs_retest", 1);
      const batch = f.store.mergeQueue.batches.readOpen({ id: opened.id })!;
      assert.equal(batch.needs_retest, 1);
      f.store.insertRun(runRow("orphan-retest", {
        tags: { queue_child_of: "predecessor-run", queue_batch_id: String(batch.id), queue_attempt: fingerprintOf(batch) },
      }));
      f.store.mergeQueue.setLock({ driver_id: "s16-orphan", generation: 1, state: "running", run_id: "generation-run", heartbeat_at: 10 } as never);
      const continueBatch = await loadContinueBatch();
      const result = await continueBatch(bind(p, f, () => 10), continueDeps(f, { mainTree: () => batch.base_tree }));
      const open = f.store.mergeQueue.batches.readOpen({ id: batch.id });
      assert.deepEqual(result, { kind: "resume" });
      assert.equal(open?.needs_retest, 1);
      assert.equal(open?.qa_run_id, undefined);
    } finally { f.close(); p.store.close(); }
  });
});

test("four-member red continues from bisect cursor after 120-minute deadline", { timeout: 20_000 }, async t => {
  await part(t, "the 120-minute deadline keeps the bisect cursor and does not redispatch", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    const base = 1_700_000_000_000;
    let now = base;
    try {
      const members = [1, 2, 3, 4].map(n => f.store.mergeQueue.insert(queueRow(960 + n, "testing", p.root, n)));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: members.map(member => member.id), at: 5 });
      const trees = members.map((member, index) => ({ entry_id: member.id, expected_tree: `t${index}` }));
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 6), true);
      assert.equal(f.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "t3", qa_run_id: "qa-red", updated_at: 7 }), true);
      const key = members.map(member => member.id).join(",");
      const cursor = `bisect:${key}@base`;
      assert.equal(f.store.mergeQueue.batches.insertQa({
        batchId: batch.id, memberKey: key, baseTree: "base", phase: "classify", attempt: 1, at: 7,
        qaRunId: "qa-classed", class: "real_red", failureCount: 1, failureNames: ["unit"],
      }), true);
      assert.equal(f.store.mergeQueue.batches.insertQa({
        batchId: batch.id, memberKey: key, baseTree: "base", phase: "classify", attempt: 2, at: 8, qaRunId: "qa-live",
      }), true);
      assert.equal(f.store.mergeQueue.batches.setResolveCursor(batch.id, cursor, 8), true);
      arm(f, "s17", now);
      const roles: string[] = [];
      const resolveCalls: number[] = [];
      let cursorAtContinuation: string | undefined;
      await runQueueDriver(bind(p, f, () => now), { driverId: "s17" }, {
        dispatch: async (_inner: unknown, options: { role: string }) => { roles.push(options.role); return { run_id: `role-${roles.length}` }; },
        wait: async () => ({ reports: [], pending: [] }),
        sleep: async () => {
          now += 10 * 60 * 1000;
          if (resolveCalls.length > 20) throw new Error("bisect deadline loop did not expire");
        },
        out: () => {},
        resolve: async () => {
          resolveCalls.push(resolveCalls.length + 1);
          if (resolveCalls.length === 13) {
            cursorAtContinuation = f.store.mergeQueue.batches.readOpen({ id: batch.id })?.resolve_cursor;
            return { kind: "stop" };
          }
          return { kind: "handoff", reason: "precondition" };
        },
        stop: async () => ({ stopped: [], unknown: [], already_ended: [], alive: [] }),
      } as never);
      assert.equal(resolveCalls.length, 13);
      assert.equal(cursorAtContinuation, cursor);
      assert.deepEqual(roles.filter(role => role === "qa"), []);
      assert.equal(f.store.mergeQueue.batches.qaFor(batch.id, key, "base", "classify").some(row => row.class === "real_red"), true);
      assert.match(readFileSync(DRIVER_SOURCE, "utf8"), /timeoutMin:\s*120/);
    } finally { f.close(); p.store.close(); }
  });

  await part(t, "continueBatch resumes the classed bisect cursor", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    try {
      const members = [1, 2, 3, 4].map(n => f.store.mergeQueue.insert(queueRow(970 + n, "testing", "/wt", n)));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: members.map(member => member.id), at: 5 });
      const key = members.map(member => member.id).join(",");
      const cursor = `bisect:${key}@base`;
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, members.map(member => ({ entry_id: member.id, expected_tree: "t" })), 6), true);
      assert.equal(f.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "t", qa_run_id: "qa-red", updated_at: 7 }), true);
      assert.equal(f.store.mergeQueue.batches.setResolveCursor(batch.id, cursor, 8), true);
      f.store.insertRun(runRow("qa-red", { status: "done", concluded_at: 7 }));
      const continueBatch = await loadContinueBatch();
      const result = await continueBatch(bind(p, f, () => 10), continueDeps(f, {
        wait: async () => "concluded",
        mainTree: () => "base",
        readRunQaResult: () => ({ qa_result: JSON.stringify({ class: "real_red", tests_run: 1, failures: 1, failure_names: ["unit"] }) }),
      }));
      assert.deepEqual(result, { kind: "resume" });
      assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id })?.resolve_cursor, cursor);
      assert.equal(f.calls.filter(call => call.role === "qa").length, 0);
    } finally { f.close(); p.store.close(); }
  });
});

test("continuation widens allowlist before dispatch and keeps the stack in the lock allowlist", { timeout: 30_000 }, async t => {
  await part(t, "dispatch receives only member paths; the lock allowlist also gets the stack", async () => {
    const p = makeProject();
    commitInit(p.root);
    mkdirSync(join(p.root, ".maestro", "worktrees"), { recursive: true });
    const addOwned = (name: string) => {
      const path = join(p.root, ".maestro", "worktrees", name);
      // A real owner worktree sits on its own feature branch, never detached and never on the
      // default branch (`resolveQueueGitPaths` rejects both).
      gitAt(p.root, "worktree", "add", "-b", `feature-${name}`, path, "HEAD");
      return realpathSync(path);
    };
    const ownedA = addOwned("member-a");
    const ownedB = addOwned("member-b");
    let stackPath: string | undefined;
    try {
      const a = p.store.mergeQueue.insert(queueRow(981, "testing", ownedA, 1));
      const b = p.store.mergeQueue.insert(queueRow(982, "testing", ownedB, 2));
      const missing = p.store.mergeQueue.insert(queueRow(983, "testing", join(p.root, ".maestro", "worktrees", "gone-member"), 3));
      const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id, missing.id], at: 4 });
      stackPath = canonicalPath(batch.id, p.root);
      // The stack worktree is always detached, same as `createStackGitBoundary.prepareStack`
      // (`git worktree add --detach`): a snapshot naming it would fail `resolveQueueGitPaths`.
      gitAt(p.root, "worktree", "add", "--detach", stackPath, "HEAD");
      assert.equal(p.store.mergeQueue.batches.setStack(batch.id, { stack_worktree: stackPath, base_tree: "base", updated_at: 5 }), true);
      p.store.mergeQueue.setLock({ driver_id: "s18", generation: 1, state: "launching", heartbeat_at: 10 } as never);
      let snapshotPaths: string[] | undefined;
      let lockAllowlistAtDispatch: readonly string[] | undefined;
      await runQueueDriver(p.ctx(), { driverId: "s18" }, {
        dispatch: async (_inner: unknown, options: { role: string; queueWorktrees?: string[] }) => {
          if (snapshotPaths === undefined) {
            snapshotPaths = options.queueWorktrees;
            lockAllowlistAtDispatch = p.store.mergeQueue.lock()?.run_allowlist;
          }
          const lock = p.store.mergeQueue.lock();
          assert.equal(addStackToRunAllowlist(p.store, batch.id, stackPath!, { run_id: "not-attached", generation: lock?.generation ?? 0 }, p.root, { now: () => 10 }), false);
          throw new Error("stop after allowlist snapshot");
        },
        wait: async () => ({ reports: [], pending: [] }),
        sleep: async () => {},
        out: () => {},
      } as never);
      const expectedSnapshot = [ownedA, ownedB].sort();
      assert.deepEqual([...(snapshotPaths ?? [])].sort(), expectedSnapshot, "dispatch never sees the detached stack");
      assert.equal((snapshotPaths ?? []).includes(join(p.root, ".maestro", "worktrees", "gone-member")), false);
      const expectedLockAllowlist = [ownedA, ownedB, realpathSync(stackPath)].sort();
      assert.deepEqual([...(lockAllowlistAtDispatch ?? [])].sort(), expectedLockAllowlist,
        "the lock allowlist (what the worker reads the stack from) still has the stack");
    } finally {
      for (const path of [ownedA, ownedB, stackPath]) {
        try { if (path && existsSync(path)) gitAt(p.root, "worktree", "remove", "--force", path); } catch { /* temp cleanup */ }
      }
      p.store.close();
    }
  });

  await part(t, "a real detached stack worktree does not fail the dispatch snapshot's own git revalidation", async () => {
    const p = makeProject();
    commitInit(p.root);
    mkdirSync(join(p.root, ".maestro", "worktrees"), { recursive: true });
    const addOwned = (name: string) => {
      const path = join(p.root, ".maestro", "worktrees", name);
      // A real owner worktree sits on its own feature branch, never detached and never on the
      // default branch (`resolveQueueGitPaths` rejects both).
      gitAt(p.root, "worktree", "add", "-b", `feature-${name}`, path, "HEAD");
      return realpathSync(path);
    };
    const ownedA = addOwned("member-real-a");
    const ownedB = addOwned("member-real-b");
    let stackPath: string | undefined;
    try {
      const a = p.store.mergeQueue.insert(queueRow(999, "testing", ownedA, 1));
      const b = p.store.mergeQueue.insert(queueRow(998, "testing", ownedB, 2));
      const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
      stackPath = canonicalPath(batch.id, p.root);
      gitAt(p.root, "worktree", "add", "--detach", stackPath, "HEAD");
      assert.equal(p.store.mergeQueue.batches.setStack(batch.id, { stack_worktree: stackPath, base_tree: "base", updated_at: 4 }), true);
      p.store.mergeQueue.setLock({ driver_id: "s18-real", generation: 1, state: "launching", heartbeat_at: 10 } as never);
      let snapshotPaths: string[] | undefined;
      await runQueueDriver(p.ctx(), { driverId: "s18-real" }, {
        dispatch: async (_inner: unknown, options: { role: string; queueWorktrees?: string[] }) => {
          snapshotPaths = options.queueWorktrees;
          // The real validator the dispatch tool and a retry revalidate `queueWorktrees` through
          // (src/dispatch/launch.ts). It rejects a detached HEAD, so this only succeeds if the
          // snapshot excludes the stack.
          resolveQueueGitPaths(p.root, snapshotPaths ?? []);
          throw new Error("stop after real resolveQueueGitPaths validation");
        },
        wait: async () => ({ reports: [], pending: [] }),
        sleep: async () => {},
        out: () => {},
      } as never);
      assert.deepEqual([...(snapshotPaths ?? [])].sort(), [ownedA, ownedB].sort());
    } finally {
      for (const path of [ownedA, ownedB, stackPath]) {
        try { if (path && existsSync(path)) gitAt(p.root, "worktree", "remove", "--force", path); } catch { /* temp cleanup */ }
      }
      p.store.close();
    }
  });

  await part(t, "a detached member worktree is omitted from the dispatch snapshot, not a stall", async () => {
    const p = makeProject();
    commitInit(p.root);
    mkdirSync(join(p.root, ".maestro", "worktrees"), { recursive: true });
    const addBranchOwned = (name: string) => {
      const path = join(p.root, ".maestro", "worktrees", name);
      gitAt(p.root, "worktree", "add", "-b", `feature-${name}`, path, "HEAD");
      return realpathSync(path);
    };
    const addDetachedOwned = (name: string) => {
      const path = join(p.root, ".maestro", "worktrees", name);
      gitAt(p.root, "worktree", "add", "--detach", path, "HEAD");
      return realpathSync(path);
    };
    const ownedA = addBranchOwned("member-valid");
    const ownedDetached = addDetachedOwned("member-detached");
    try {
      const a = p.store.mergeQueue.insert(queueRow(985, "testing", ownedA, 1));
      const detached = p.store.mergeQueue.insert(queueRow(986, "testing", ownedDetached, 2));
      p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, detached.id], at: 3 });
      p.store.mergeQueue.setLock({ driver_id: "s18-detached", generation: 1, state: "launching", heartbeat_at: 10 } as never);
      let snapshotPaths: string[] | undefined;
      let dispatched = false;
      await runQueueDriver(p.ctx(), { driverId: "s18-detached" }, {
        dispatch: async (_inner: unknown, options: { role: string; queueWorktrees?: string[] }) => {
          snapshotPaths = options.queueWorktrees;
          dispatched = true;
          // The real validator the dispatch tool revalidates `queueWorktrees` through; a
          // detached member in the snapshot would make this throw instead of the driver omitting it.
          resolveQueueGitPaths(p.root, snapshotPaths ?? []);
          throw new Error("stop after real resolveQueueGitPaths validation");
        },
        wait: async () => ({ reports: [], pending: [] }),
        sleep: async () => {},
        out: () => {},
      } as never);
      assert.ok(dispatched, "the detached member does not stall the generation before dispatch");
      assert.deepEqual([...(snapshotPaths ?? [])].sort(), [ownedA], "the detached member is omitted, not included");
    } finally {
      for (const path of [ownedA, ownedDetached]) {
        try { if (existsSync(path)) gitAt(p.root, "worktree", "remove", "--force", path); } catch { /* temp cleanup */ }
      }
      p.store.close();
    }
  });

  await part(t, "an escaped queued path still stalls with the allowlist error", async () => {
    const p = makeProject();
    try {
      mkdirSync(join(p.root, ".maestro", "worktrees"), { recursive: true });
      p.store.mergeQueue.insert(queueRow(984, "queued", "/outside/allowlist", 1));
      p.store.mergeQueue.setLock({ driver_id: "s18-escape", generation: 1, state: "launching", heartbeat_at: 10 } as never);
      const roles: string[] = [];
      await runQueueDriver(p.ctx(), { driverId: "s18-escape" }, {
        dispatch: async (_inner: unknown, options: { role: string }) => { roles.push(options.role); throw new Error("dispatched"); },
        wait: async () => ({ reports: [], pending: [] }),
        sleep: async () => {},
        out: () => {},
      } as never);
      assert.deepEqual(roles, []);
      assert.match(p.store.mergeQueue.lock()?.stalled_reason ?? "", /queue allowlist error/);
    } finally { p.store.close(); }
  });
});

test("stack cleanup follows closed batch state and retries failed removal", { timeout: 20_000 }, async () => {
  const p = makeProject();
  const f = createFakeDrain();
  const now = 1_700_000_000_000;
  try {
    const openA = f.store.mergeQueue.insert(queueRow(991, "testing", p.root, 1));
    const openB = f.store.mergeQueue.insert(queueRow(992, "testing", p.root, 2));
    const openBatch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [openA.id, openB.id], at: 3 });
    const closedA = f.store.mergeQueue.insert(queueRow(993, "testing", p.root, 4));
    const closedB = f.store.mergeQueue.insert(queueRow(994, "testing", p.root, 5));
    const closedBatch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [closedA.id, closedB.id], at: 6 });
    mkdirSync(canonicalPath(openBatch.id, p.root), { recursive: true });
    mkdirSync(canonicalPath(closedBatch.id, p.root), { recursive: true });
    transition(f.store, 7, closedA.pr, "failed", { reason: "settled" });
    transition(f.store, 7, closedB.pr, "failed", { reason: "settled" });
    assert.equal(f.store.mergeQueue.batches.closeSettled(closedBatch.id, 8), true);
    f.scriptStackRemove(new Error("scripted stack remove"));
    const drive = async (driverId: string) => {
      f.store.mergeQueue.setLock({ driver_id: driverId, generation: f.store.mergeQueue.lock()?.generation ?? 1, state: "launching", heartbeat_at: now } as never);
      try {
        await runQueueDriver(bind(p, f, () => now), { driverId }, {
          dispatch: async () => { throw new Error("stop generation"); },
          wait: async () => ({ reports: [], pending: [] }),
          sleep: async () => {},
          out: () => {},
          removeClosedStack: (batchId: number, path: string) => f.removeClosedStack(batchId, path),
        } as never);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "scripted stack remove") throw error;
      }
    };
    await drive("s19-a");
    await drive("s19-b");
    const removed = f.stackCalls.filter(call => call.op === "remove-closed").map(call => call.batchId);
    assert.deepEqual(removed, [closedBatch.id, closedBatch.id], "a thrown remove is retried and an open batch is never removed");
  } finally { f.close(); p.store.close(); }
});

test("stack cleanup also runs on the path where the driver exits because the queue drained", async () => {
  const p = makeProject();
  const f = createFakeDrain();
  const now = 1_700_000_000_000;
  try {
    const a = f.store.mergeQueue.insert(queueRow(995, "testing", p.root, 1));
    const b = f.store.mergeQueue.insert(queueRow(996, "testing", p.root, 2));
    const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
    const stackPath = canonicalPath(batch.id, p.root);
    mkdirSync(stackPath, { recursive: true });
    assert.equal(f.store.mergeQueue.batches.setStack(batch.id, { stack_worktree: stackPath, base_tree: "base", updated_at: 4 }), true);
    f.store.mergeQueue.setLock({ driver_id: "s19-exit", generation: 1, state: "launching", heartbeat_at: now } as never);
    await runQueueDriver(bind(p, f, () => now), { driverId: "s19-exit" }, {
      dispatch: async () => ({ run_id: "gen-run" }),
      wait: async () => {
        // The batch closes only once the role's own work concludes — well after this generation's
        // start-of-generation cleanup pass already ran and found it still open.
        transition(f.store, now, a.pr, "failed", { reason: "settled" });
        transition(f.store, now, b.pr, "failed", { reason: "settled" });
        assert.equal(f.store.mergeQueue.batches.closeSettled(batch.id, now), true);
        return { reports: [{ run_id: "gen-run", status: "done" }], pending: [] };
      },
      sleep: async () => {},
      out: () => {},
      removeClosedStack: (batchId: number, path: string) => f.removeClosedStack(batchId, path),
    } as never);
    assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id }), undefined, "the batch is closed");
    assert.equal(f.store.mergeQueue.lock()?.state, "legacy", "the queue drained and the driver exited");
    const removed = f.stackCalls.filter(call => call.op === "remove-closed").map(call => call.batchId);
    assert.deepEqual(removed, [batch.id], "the stack is removed on the queue-drained exit path, not left for a driver that may not restart");
  } finally { f.close(); p.store.close(); }
});

test("stack cleanup removes a closed stack directory that is no longer a git worktree", async () => {
  const p = makeProject();
  const f = createFakeDrain();
  const now = 1_700_000_000_000;
  const lines: string[] = [];
  try {
    const a = f.store.mergeQueue.insert(queueRow(997, "testing", p.root, 1));
    const b = f.store.mergeQueue.insert(queueRow(998, "testing", p.root, 2));
    const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
    const stackPath = canonicalPath(batch.id, p.root);
    mkdirSync(join(stackPath, "_build"), { recursive: true });
    writeFileSync(join(stackPath, "_build", "artifact"), "left behind");
    assert.equal(f.store.mergeQueue.batches.setStack(batch.id, { stack_worktree: stackPath, base_tree: "base", updated_at: 4 }), true);
    // The production leftover: git no longer knows this path as a worktree (no `.git` entry), so
    // `git worktree remove` fails with "is not a working tree".
    assert.equal(existsSync(join(stackPath, ".git")), false);
    f.store.mergeQueue.setLock({ driver_id: "s19-stale-stack", generation: 1, state: "launching", heartbeat_at: now } as never);
    await runQueueDriver(bind(p, f, () => now), { driverId: "s19-stale-stack" }, {
      dispatch: async () => ({ run_id: "gen-run" }),
      wait: async () => {
        transition(f.store, now, a.pr, "failed", { reason: "settled" });
        transition(f.store, now, b.pr, "failed", { reason: "settled" });
        assert.equal(f.store.mergeQueue.batches.closeSettled(batch.id, now), true);
        return { reports: [{ run_id: "gen-run", status: "done" }], pending: [] };
      },
      sleep: async () => {},
      out: (line: string) => { lines.push(line); },
    } as never);
    assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id }), undefined, "the batch is closed");
    assert.equal(existsSync(stackPath), false, "the stale canonical stack directory is removed");
    assert.equal(lines.some(line => line.includes("[STACK CLEANUP]")), false, "an unregistered leftover is not a failed removal");
  } finally { f.close(); p.store.close(); }
});

test("continuation keeps status/wait JSON keys stable with batching enabled", async () => {
  const p = makeProject();
  const f = createFakeDrain();
  const now = 1_700_000_000_000;
  const ctx = bind(p, f, () => now);
  try {
    assert.equal(BATCH_ENABLED, true);
    const active = f.store.mergeQueue.insert(queueRow(1001, "integrating", p.root, 1));
    const queued = f.store.mergeQueue.insert(queueRow(1002, "queued", p.root, 2));
    assert.equal(claimNext(f.store, now), null);
    assert.equal(f.store.mergeQueue.get(queued.id)?.state, "queued");
    assert.equal(f.store.mergeQueue.get(active.id)?.state, "integrating");

    const status = await queueStatus(ctx);
    assert.deepEqual(Object.keys(status).sort(), ["driver", "entries", "incident", "lock", "queue"]);
    assert.equal(status.incident, null);

    const pending = await queueWait(ctx, { pr: active.pr, for: 0 });
    assert.equal(pending.pending, true);
    if (!("pending" in pending)) return;
    for (const key of Object.keys(pending)) {
      assert.ok(["entry_id", "pr", "pending", "state", "position", "batch_id", "eta_s", "batch_activity", "driver"].includes(key), key);
    }
    for (const key of ["entry_id", "pr", "pending", "state", "position", "batch_id", "eta_s"]) assert.ok(key in pending, key);

    const merged = f.store.mergeQueue.insert({ ...queueRow(1003, "merged", p.root, 3), merge_sha: "sha-m" });
    const bounced = f.store.mergeQueue.insert({ ...queueRow(1004, "bounced", p.root, 4), reason: "fix the test" });
    const failed = f.store.mergeQueue.insert({ ...queueRow(1005, "failed", p.root, 5), reason: "could not merge" });
    const dequeued = f.store.mergeQueue.insert(queueRow(1006, "dequeued", p.root, 6));
    assert.deepEqual(Object.keys(await queueWait(ctx, { pr: merged.pr, for: 0 })).sort(), ["entry_id", "merge_sha", "pr", "state"]);
    assert.deepEqual(Object.keys(await queueWait(ctx, { pr: bounced.pr, for: 0 })).sort(), ["entry_id", "next_step", "pr", "reason", "state"]);
    assert.deepEqual(Object.keys(await queueWait(ctx, { pr: failed.pr, for: 0 })).sort(), ["entry_id", "pr", "reason", "state"]);
    assert.deepEqual(Object.keys(await queueWait(ctx, { pr: dequeued.pr, for: 0 })).sort(), ["entry_id", "pr", "state"]);

    const incidentEntry = f.store.mergeQueue.insert(queueRow(1007, "merging", p.root, 7));
    const incidentBatch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [incidentEntry.id], at: 8 });
    assert.equal(f.store.mergeQueue.batches.recordIncident({
      batchId: incidentBatch.id, entryId: incidentEntry.id, landedPr: incidentEntry.pr, mergeSha: "sha-i", expectedTree: "exp",
      actualTree: null, state: "pending_comparison", drain: "stopped", nextStep: "inspect the landed tree", at: 9,
    }), true);
    const withIncident = await queueStatus(ctx);
    assert.deepEqual(Object.keys(withIncident).sort(), ["driver", "entries", "incident", "lock", "queue"]);
    assert.deepEqual(Object.keys(withIncident.incident ?? {}).sort(), ["actual_tree", "batch_id", "drain", "expected_tree", "landed_pr", "merge_sha", "next_step", "state"]);
    assert.equal(withIncident.driver.state, "stopped");
    if (withIncident.driver.state === "stopped") assert.equal(withIncident.driver.reason, "tree mismatch");

    const continueBatch = await loadContinueBatch();
    await continueBatch(ctx, continueDeps(f, { mainTree: () => "base" }));
    const after = await queueStatus(ctx);
    assert.deepEqual(Object.keys(after).sort(), ["driver", "entries", "incident", "lock", "queue"]);
  } finally { f.close(); p.store.close(); }
});

test("A2: a tagged extra reviewer recovers after a crash before replaceReviewRun", async t => {
  await part(t, "a live tagged extra reviewer is adopted and the member is not bounced", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    const ownerA = realpathSync(tempDir("f8-a2-live-a-"));
    const ownerB = realpathSync(tempDir("f8-a2-live-b-"));
    try {
      const a = f.store.mergeQueue.insert(queueRow(981, "testing", ownerA, 1));
      const b = f.store.mergeQueue.insert(queueRow(982, "testing", ownerB, 2));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, [
        { entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" },
      ], 4), true);
      f.store.insertRun(runRow("predecessor-run", { role: "merge-queue", status: "done", concluded_at: 9 }));
      f.store.insertRun(runRow("review-first", {
        role: "reviewer", cwd: ownerA, status: "done", concluded_at: 5,
        report: { result: "unable to run tests: sandbox limit, listen EPERM" },
        tags: { queue_child_of: "predecessor-run" },
      }));
      f.store.insertRun(runRow("review-extra-live", {
        role: "reviewer", cwd: ownerA, status: "running",
        tags: {
          queue_child_of: "predecessor-run", queue_batch_id: String(batch.id),
          queue_attempt: fingerprintOf(f.store.mergeQueue.batches.readOpen({ id: batch.id })!),
          queue_review_extra: "1", queue_review_entry: String(a.id),
        },
      }));
      f.store.insertRun(runRow("review-b", { role: "reviewer", cwd: ownerB, status: "done", concluded_at: 5, report: { result: "verdict: approve" } }));
      assert.equal(f.store.mergeQueue.batches.attachReviewRun(batch.id, a.id, "review-first", 5), true);
      assert.equal(f.store.mergeQueue.batches.attachReviewRun(batch.id, b.id, "review-b", 5), true);
      f.store.mergeQueue.setLock({ driver_id: "a2-live", generation: 1, state: "running", run_id: "generation-run", heartbeat_at: 10 } as never);
      const continueBatch = await loadContinueBatch();
      const result = await continueBatch(bind(p, f, () => 10), continueDeps(f, {
        mainTree: () => "base",
        removalDeps: () => recordingRemoval(f.store, p.root),
      }));
      assert.deepEqual(result, { kind: "resume" }, "the live extra reviewer must not be bounced as a stale not-approve");
      const open = f.store.mergeQueue.batches.readOpen({ id: batch.id })!;
      assert.equal(open.members.find(member => member.entry_id === a.id)?.review_run_id, "review-extra-live",
        "the pointer moves to the tagged extra run the crash never attached");
      assert.equal(f.store.mergeQueue.get(a.id)?.state, "testing", "the member is not bounced");
      assert.ok(f.store.getRun("review-first"), "the first run row remains");
    } finally { f.close(); p.store.close(); }
  });

  await part(t, "a concluded approving extra reviewer is adopted and the member is not bounced", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    const ownerA = realpathSync(tempDir("f8-a2-approve-a-"));
    const ownerB = realpathSync(tempDir("f8-a2-approve-b-"));
    try {
      const a = f.store.mergeQueue.insert(queueRow(983, "testing", ownerA, 1));
      const b = f.store.mergeQueue.insert(queueRow(984, "testing", ownerB, 2));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, [
        { entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" },
      ], 4), true);
      f.store.insertRun(runRow("predecessor-run", { role: "merge-queue", status: "done", concluded_at: 9 }));
      f.store.insertRun(runRow("review-first", {
        role: "reviewer", cwd: ownerA, status: "done", concluded_at: 5,
        report: { result: "inconclusive: ambiguous result" },
        tags: { queue_child_of: "predecessor-run" },
      }));
      f.store.insertRun(runRow("review-extra-approve", {
        role: "reviewer", cwd: ownerA, status: "done", concluded_at: 7, report: { result: "verdict: approve" },
        tags: {
          queue_child_of: "predecessor-run", queue_batch_id: String(batch.id),
          queue_attempt: fingerprintOf(f.store.mergeQueue.batches.readOpen({ id: batch.id })!),
          queue_review_extra: "1", queue_review_entry: String(a.id),
        },
      }));
      f.store.insertRun(runRow("review-b", { role: "reviewer", cwd: ownerB, status: "done", concluded_at: 5, report: { result: "verdict: approve" } }));
      assert.equal(f.store.mergeQueue.batches.attachReviewRun(batch.id, a.id, "review-first", 5), true);
      assert.equal(f.store.mergeQueue.batches.attachReviewRun(batch.id, b.id, "review-b", 5), true);
      f.store.mergeQueue.setLock({ driver_id: "a2-approve", generation: 1, state: "running", run_id: "generation-run", heartbeat_at: 10 } as never);
      const continueBatch = await loadContinueBatch();
      const result = await continueBatch(bind(p, f, () => 10), continueDeps(f, {
        mainTree: () => "base",
        removalDeps: () => recordingRemoval(f.store, p.root),
      }));
      assert.deepEqual(result, { kind: "resume" });
      const open = f.store.mergeQueue.batches.readOpen({ id: batch.id })!;
      assert.equal(open.members.find(member => member.entry_id === a.id)?.review_run_id, "review-extra-approve",
        "the pointer moves to the concluded approving extra run");
      assert.equal(f.store.mergeQueue.get(a.id)?.state, "testing", "the member is not bounced");
      assert.ok(f.store.getRun("review-first"), "the first run row remains");
    } finally { f.close(); p.store.close(); }
  });

  await part(t, "two tagged extra reviewers hold orphan_ambiguous and keep the pointer on the first run", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    const ownerA = realpathSync(tempDir("f8-a2-amb-a-"));
    const ownerB = realpathSync(tempDir("f8-a2-amb-b-"));
    try {
      const a = f.store.mergeQueue.insert(queueRow(985, "testing", ownerA, 1));
      const b = f.store.mergeQueue.insert(queueRow(986, "testing", ownerB, 2));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, [
        { entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" },
      ], 4), true);
      f.store.insertRun(runRow("predecessor-run", { role: "merge-queue", status: "done", concluded_at: 9 }));
      f.store.insertRun(runRow("review-first", {
        role: "reviewer", cwd: ownerA, status: "done", concluded_at: 5,
        report: { result: "unable to run tests: sandbox limit" },
        tags: { queue_child_of: "predecessor-run" },
      }));
      const attempt = fingerprintOf(f.store.mergeQueue.batches.readOpen({ id: batch.id })!);
      for (const id of ["review-extra-amb-1", "review-extra-amb-2"]) {
        f.store.insertRun(runRow(id, {
          role: "reviewer", cwd: ownerA, status: "running",
          tags: {
            queue_child_of: "predecessor-run", queue_batch_id: String(batch.id), queue_attempt: attempt,
            queue_review_extra: "1", queue_review_entry: String(a.id),
          },
        }));
      }
      f.store.insertRun(runRow("review-b", { role: "reviewer", cwd: ownerB, status: "done", concluded_at: 5, report: { result: "verdict: approve" } }));
      assert.equal(f.store.mergeQueue.batches.attachReviewRun(batch.id, a.id, "review-first", 5), true);
      assert.equal(f.store.mergeQueue.batches.attachReviewRun(batch.id, b.id, "review-b", 5), true);
      f.store.mergeQueue.setLock({ driver_id: "a2-amb", generation: 1, state: "running", run_id: "generation-run", heartbeat_at: 10 } as never);
      const continueBatch = await loadContinueBatch();
      const result = await continueBatch(bind(p, f, () => 10), continueDeps(f, {
        mainTree: () => "base",
        removalDeps: () => recordingRemoval(f.store, p.root),
      }));
      assert.deepEqual(result, { kind: "hold", reason: "orphan_ambiguous" });
      const open = f.store.mergeQueue.batches.readOpen({ id: batch.id })!;
      assert.equal(open.members.find(member => member.entry_id === a.id)?.review_run_id, "review-first",
        "ambiguity leaves the pointer on the first run; it does not pick either extra");
      assert.equal(f.store.mergeQueue.get(a.id)?.state, "testing", "ambiguity holds; it does not bounce");
    } finally { f.close(); p.store.close(); }
  });

  await part(t, "ambiguity on the reviewer slot blocks an otherwise-attachable qa orphan on the same batch", async () => {
    const p = makeProject();
    const f = createFakeDrain();
    const ownerA = realpathSync(tempDir("f8-a2-qa-block-a-"));
    const ownerB = realpathSync(tempDir("f8-a2-qa-block-b-"));
    try {
      const a = f.store.mergeQueue.insert(queueRow(987, "testing", ownerA, 1));
      const b = f.store.mergeQueue.insert(queueRow(988, "testing", ownerB, 2));
      const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, [
        { entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" },
      ], 4), true);
      f.store.insertRun(runRow("predecessor-run", { role: "merge-queue", status: "done", concluded_at: 9 }));
      f.store.insertRun(runRow("review-first", {
        role: "reviewer", cwd: ownerA, status: "done", concluded_at: 5,
        report: { result: "unable to run tests: sandbox limit" },
        tags: { queue_child_of: "predecessor-run" },
      }));
      const attempt = fingerprintOf(f.store.mergeQueue.batches.readOpen({ id: batch.id })!);
      for (const id of ["review-extra-blk-1", "review-extra-blk-2"]) {
        f.store.insertRun(runRow(id, {
          role: "reviewer", cwd: ownerA, status: "running",
          tags: {
            queue_child_of: "predecessor-run", queue_batch_id: String(batch.id), queue_attempt: attempt,
            queue_review_extra: "1", queue_review_entry: String(a.id),
          },
        }));
      }
      f.store.insertRun(runRow("review-b", { role: "reviewer", cwd: ownerB, status: "done", concluded_at: 5, report: { result: "verdict: approve" } }));
      f.store.insertRun(runRow("orphan-qa-attachable", {
        tags: { queue_child_of: "predecessor-run", queue_batch_id: String(batch.id), queue_attempt: attempt },
      }));
      assert.equal(f.store.mergeQueue.batches.attachReviewRun(batch.id, a.id, "review-first", 5), true);
      assert.equal(f.store.mergeQueue.batches.attachReviewRun(batch.id, b.id, "review-b", 5), true);
      f.store.mergeQueue.setLock({ driver_id: "a2-qa-block", generation: 1, state: "running", run_id: "generation-run", heartbeat_at: 10 } as never);
      const continueBatch = await loadContinueBatch();
      const result = await continueBatch(bind(p, f, () => 10), continueDeps(f, {
        mainTree: () => "base",
        removalDeps: () => recordingRemoval(f.store, p.root),
      }));
      assert.deepEqual(result, { kind: "hold", reason: "orphan_ambiguous" });
      const open = f.store.mergeQueue.batches.readOpen({ id: batch.id })!;
      assert.equal(open.qa_run_id, undefined, "the qa slot stays unattached while another member's slot is ambiguous");
      assert.equal(open.members.find(member => member.entry_id === a.id)?.review_run_id, "review-first", "the reviewer pointer is unchanged");
    } finally { f.close(); p.store.close(); }
  });
});

test("regression suites stay on F13 fakes", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const name of ["driver.test.ts", "resolve.test.ts", "abort-recovery.test.ts", "member-removal.test.ts", "batch-merge.test.ts"]) {
    assert.equal(existsSync(join(here, name)), true, name);
  }
  const source = readFileSync(fileURLToPath(import.meta.url), "utf8");
  const needles = ["prClient" + "(", "fake-" + "gh", "fakeBin" + "(", "cla" + "ude", "co" + "dex", "open" + "code"];
  for (const needle of needles) assert.equal(source.includes(needle), false, `continuation tests must not reference ${needle}`);
});

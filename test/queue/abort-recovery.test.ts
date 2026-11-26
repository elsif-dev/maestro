import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ensureQueueDriver } from "../../src/queue/driver.ts";
import { queueDequeue, queueEnqueue, queueStatus, queueStop, queueUpdate } from "../../src/queue/ops.ts";
import { writePr } from "../../src/pr/state.ts";
import type { Ctx } from "../../src/dispatch/launch.ts";
import type { MergeQueueBatch, QueueState } from "../../src/store/store.ts";
import { fakeGh } from "../helpers/fake-gh.ts";
import { CONFIG, commitInit, fakeClock, makeProject } from "../helpers/project.ts";

// #325: window-1 batches were never closed when their member settled, and a wrap-up stop
// (`queueStop` → `abortOpen`) then left the queue refusing to resume forever.

type Aborted = MergeQueueBatch & { aborted_at?: number };

function fixture(t: { after(fn: () => void): void }) {
  const p = makeProject(CONFIG + "issue_tracker: {kind: github, repo: o/r}\n");
  t.after(() => p.store.close());
  commitInit(p.root);
  const fake = fakeGh(join(p.root, "ghbin"));
  const env = { ...p.ctx().env, PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}` };
  const clock = fakeClock(1_000);
  const ctx: Ctx = p.ctx({ env, now: clock.now });
  const launches: unknown[] = [];
  const driverDeps = {
    spawnDriver: async (o: unknown) => { launches.push(o); return { pid: 41, start: "start-41" }; },
    processAlive: async () => false as const,
  };
  return { p, ctx, fake, clock, launches, driverDeps };
}

function seedPr(f: ReturnType<typeof fixture>, number: number): void {
  writePr(f.p.store, f.p.root, { number, url: `https://github.com/o/r/pull/${number}`, branch: "main", base: "main", rounds: 0, reruns: {} });
  f.fake.set({ pulls: [...(f.fake.state().pulls ?? []), { number, head: "main", base: "main", title: "t", body: "", state: "open", merged: false, sha: "sha", labels: [] }] });
}

function seedRunningLock(f: ReturnType<typeof fixture>): void {
  f.p.store.mergeQueue.setLock({ heartbeat_at: f.clock.now(), generation: 1, state: "running", driver_id: "driver", run_id: "queue-session", run_allowlist: [f.p.root] });
}

const green = { tests_run: 10, failures: 0, failure_names: [] };

/** Enqueue one entry, claim it, and record a green qa verdict: this opens a window-1 batch. */
async function soloBatch(f: ReturnType<typeof fixture>, pr: number): Promise<{ entryId: number; batchId: number }> {
  seedPr(f, pr);
  const entry = f.p.store.mergeQueue.insert({ pr, branch: "main", worktree: f.p.root, report_to: "owner", enqueued_at: f.clock.now(), state: "testing", updated_at: f.clock.now() });
  await queueUpdate(f.ctx, { pr, qa: green, state: "reviewing", base_tree: "base-tree", qa_run_id: `qa-${pr}`, session: "queue-session", bin: f.fake.bin });
  const batchId = f.p.store.mergeQueue.batches.forEntry(entry.id);
  assert.notEqual(batchId, undefined, "a qa verdict opens a window-1 batch");
  assert.notEqual(f.p.store.mergeQueue.batches.readOpen({ id: batchId! }), undefined);
  return { entryId: entry.id, batchId: batchId! };
}

test("#325: a window-1 batch closes when its member merges", async t => {
  const f = fixture(t);
  seedRunningLock(f);
  const { entryId, batchId } = await soloBatch(f, 284);
  assert.equal(f.p.store.mergeQueue.get(entryId)?.state, "reviewing");
  await queueUpdate(f.ctx, { pr: 284, state: "merging", session: "queue-session", bin: f.fake.bin });
  assert.notEqual(f.p.store.mergeQueue.batches.readOpen({ id: batchId }), undefined, "the batch stays open while merging");
  await queueUpdate(f.ctx, { pr: 284, state: "merged", merge_sha: "sha-284", session: "queue-session", bin: f.fake.bin });
  assert.equal(f.p.store.mergeQueue.batches.readOpen({ id: batchId }), undefined, "the merged member's batch is closed");
  assert.deepEqual(f.p.store.mergeQueue.batches.listOpen(), []);
});

test("#325: a window-1 batch closes when its member fails or is dequeued", async t => {
  for (const [pr, to] of [[302, "failed"], [303, "dequeued"]] as const) {
    const f = fixture(t);
    seedRunningLock(f);
    const { batchId } = await soloBatch(f, pr);
    if (to === "dequeued") await queueDequeue(f.ctx, { pr, cwd: f.p.root, bin: f.fake.bin });
    else await queueUpdate(f.ctx, { pr, state: to as QueueState, reason: "r", session: "queue-session", bin: f.fake.bin });
    assert.equal(f.p.store.mergeQueue.batches.readOpen({ id: batchId }), undefined, `${to} closes the batch`);
  }
});

test("#325: a bounced window-1 batch is dropped on re-enqueue and swept at the next claim", async t => {
  const f = fixture(t);
  seedRunningLock(f);
  const { entryId, batchId } = await soloBatch(f, 301);
  await queueUpdate(f.ctx, { pr: 301, state: "bounced", reason: "review", session: "queue-session", bin: f.fake.bin });
  assert.notEqual(f.p.store.mergeQueue.batches.readOpen({ id: batchId }), undefined, "a bounce keeps the batch for a verdict replay");
  const again = await queueEnqueue(f.ctx, { cwd: f.p.root, reportTo: "owner", bin: f.fake.bin });
  assert.equal(again.entry.id, entryId);
  assert.equal(again.entry.state, "queued");
  assert.equal(f.p.store.mergeQueue.batches.readOpen({ id: batchId }), undefined, "re-enqueue drops the spent batch");

  const g = fixture(t);
  seedRunningLock(g);
  const other = await soloBatch(g, 305);
  await queueUpdate(g.ctx, { pr: 305, state: "bounced", reason: "review", session: "queue-session", bin: g.fake.bin });
  g.p.store.mergeQueue.setLock({ state: "legacy", generation: 2, heartbeat_at: g.clock.now() });
  assert.equal((await ensureQueueDriver(g.ctx, g.driverDeps)).status, "started");
  assert.equal(g.p.store.mergeQueue.batches.readOpen({ id: other.batchId }), undefined, "the claim sweeps a settled batch");
});

test("#325: wrap-up stop then resume closes stale settled batches and starts the driver", async t => {
  const f = fixture(t);
  // The shape found in the live store: open window-1 batches whose only member is merged.
  const stale: number[] = [];
  for (const pr of [284, 282, 302]) {
    const entry = f.p.store.mergeQueue.insert({ pr, branch: `b${pr}`, worktree: f.p.root, report_to: "o", enqueued_at: 1, state: "merged", merge_sha: `sha-${pr}`, updated_at: 1 });
    stale.push(f.p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [entry.id], at: 2 }).id);
  }
  const waiting = f.p.store.mergeQueue.insert({ pr: 321, branch: "b321", worktree: f.p.root, report_to: "o", enqueued_at: 3, state: "testing", updated_at: 3 });
  seedRunningLock(f);
  await queueStop(f.ctx, { processAlive: async () => "unknown" as const });
  assert.equal(f.p.store.mergeQueue.batches.listOpen().every(b => (b as Aborted).aborted_at !== undefined), true);
  assert.deepEqual((await queueStatus(f.ctx)).driver, { state: "stopped", reason: "aborted" });

  const resumed = await ensureQueueDriver(f.ctx, f.driverDeps, { restartStalled: true, resumeAborted: true });
  assert.equal(resumed.status, "started");
  assert.equal(f.launches.length, 1);
  for (const id of stale) assert.equal(f.p.store.mergeQueue.batches.readOpen({ id }), undefined, `stale batch ${id} is closed`);
  assert.equal(f.p.store.mergeQueue.get(waiting.id)?.state, "queued", "the in-flight entry is returned to the queue");
});

test("#325: settled aborted batches do not block even an implicit ensure", async t => {
  const f = fixture(t);
  const entry = f.p.store.mergeQueue.insert({ pr: 284, branch: "b", worktree: f.p.root, report_to: "o", enqueued_at: 1, state: "merged", merge_sha: "sha", updated_at: 1 });
  const batch = f.p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [entry.id], at: 2 });
  f.p.store.mergeQueue.batches.abortOpen(3);
  assert.equal((await ensureQueueDriver(f.ctx, f.driverDeps)).status, "started");
  assert.equal(f.p.store.mergeQueue.batches.readOpen({ id: batch.id }), undefined);
});

test("#325: an aborted live multi-member batch stays stopped until an explicit resume, which keeps its state", async t => {
  const f = fixture(t);
  const a = f.p.store.mergeQueue.insert({ pr: 511, branch: "a", worktree: f.p.root, report_to: "o", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = f.p.store.mergeQueue.insert({ pr: 512, branch: "b", worktree: f.p.root, report_to: "o", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = f.p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  assert.equal(f.p.store.mergeQueue.batches.setResolveCursor(batch.id, `bisect:${a.id},${b.id}@base`, 4), true);
  seedRunningLock(f);
  await queueStop(f.ctx, { processAlive: async () => "unknown" as const });

  assert.equal((await ensureQueueDriver(f.ctx, f.driverDeps)).status, "aborted", "an implicit ensure (wait, enqueue) keeps the operator stop");
  assert.equal(f.launches.length, 0);

  const resumed = await ensureQueueDriver(f.ctx, f.driverDeps, { restartStalled: true, resumeAborted: true });
  assert.equal(resumed.status, "started");
  const open = f.p.store.mergeQueue.batches.readOpen({ id: batch.id }) as Aborted | undefined;
  assert.notEqual(open, undefined, "the live batch stays open and resumes from its own state");
  assert.equal(open?.aborted_at, undefined, "an explicit resume clears aborted_at");
  assert.equal(open?.resolve_cursor, `bisect:${a.id},${b.id}@base`);
  assert.equal(f.p.store.mergeQueue.get(a.id)?.state, "testing");
  assert.equal(f.p.store.mergeQueue.get(b.id)?.state, "testing");
  assert.notDeepEqual((await queueStatus(f.ctx)).driver, { state: "stopped", reason: "aborted" });
});

test("#325: resume after stop drops an in-flight window-1 batch so its entry re-runs cleanly", async t => {
  const f = fixture(t);
  seedRunningLock(f);
  const { entryId, batchId } = await soloBatch(f, 330);
  await queueStop(f.ctx, { processAlive: async () => "unknown" as const });
  const resumed = await ensureQueueDriver(f.ctx, f.driverDeps, { restartStalled: true, resumeAborted: true });
  assert.equal(resumed.status, "started");
  assert.equal(f.p.store.mergeQueue.get(entryId)?.state, "queued");
  assert.equal(f.p.store.mergeQueue.batches.readOpen({ id: batchId }), undefined, "the reset entry's stale qa batch is closed");
  assert.equal(f.p.store.mergeQueue.batches.readOpen({ entry_id: entryId }), undefined);
});

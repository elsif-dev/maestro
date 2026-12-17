import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { UsageError } from "../../src/dispatch/launch.ts";
import { procStart } from "../../src/runner/procs.ts";
import { DRIVER_STALE_HEARTBEAT_MS } from "../../src/queue/driver.ts";
import { ON_DECK, QUEUED, reconcile } from "../../src/queue/labels.ts";
import { QueueError, resetActive } from "../../src/queue/queue.ts";
import { prClient } from "../../src/pr/github-pr.ts";
import { resolveRepo } from "../../src/pr/repo.ts";
import { batchAttemptFingerprint } from "../../src/queue/retest-dispatch.ts";
import { QUEUE_DISABLED_NEXT_STEP, queueDequeue, queueEnqueue, queueNext, queueStatus, queueStop, queueUpdate } from "../../src/queue/ops.ts";
import * as queueOps from "../../src/queue/ops.ts";
import type { StackBoundary } from "../../src/queue/boundaries.ts";
import type { Multiplexer } from "../../src/mux/mux.ts";
import { writePr } from "../../src/pr/state.ts";
import { fakeGh } from "../helpers/fake-gh.ts";
import { createFakeQueue } from "../helpers/fake-queue.ts";
import { tempDir } from "../helpers/tmp.ts";
import type { QueueEntry, QueueState, Store } from "../../src/store/store.ts";
import { CONFIG, commitInit, fakeClock, makeProject, type Project } from "../helpers/project.ts";

/* Expected new ops contracts:
 * queueWait(ctx, {pr, for?}) resolves one entry id at invocation and returns a
 * terminal/dequeued result or {entry_id, pr, pending: true, state, position}.
 * queueDriverConclude(ctx, {driverId, generation, runId}) atomically returns
 * {action: "continue" | "cleared"} while resolving the final-empty race.
 */

function fixture(t: { after(fn: () => void): void }) {
  const p = makeProject(CONFIG + "issue_tracker: {kind: github, repo: o/r}\n");
  t.after(() => p.store.close());
  commitInit(p.root);
  const fake = fakeGh(join(p.root, "ghbin"));
  const env = { ...p.ctx().env, PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}` };
  const clock = fakeClock(1_000);
  const ctx = p.ctx({ env, now: clock.now });
  return { p, ctx, fake, clock };
}

function seedPr(f: ReturnType<typeof fixture>, number: number, branch = "main"): void {
  writePr(f.p.store, f.p.root, { number, url: `https://github.com/o/r/pull/${number}`, branch, base: "main", rounds: 0, reruns: {} });
  f.fake.set({ pulls: [...(f.fake.state().pulls ?? []), { number, head: branch, base: "main", title: "t", body: "", state: "open", merged: false, sha: "sha", labels: [] }] });
}

function seedRunningLock(f: ReturnType<typeof fixture>, paneRef?: unknown): void {
  f.p.store.mergeQueue.setLock({ heartbeat_at: f.clock.now(), generation: 1, state: "running", driver_id: "driver", run_id: "queue-session", run_allowlist: [f.p.root], ...(paneRef === undefined ? {} : { pane_ref: paneRef }) });
}

function queueClient(f: ReturnType<typeof fixture>) {
  return prClient({ repo: resolveRepo(f.ctx.cfg, f.p.root, f.ctx.env), env: f.ctx.env, bin: f.fake.bin });
}

test("enqueue without a PR is a usage error", async t => {
  const f = fixture(t);
  await assert.rejects(queueEnqueue(f.ctx, { cwd: f.p.root, reportTo: "controller", bin: f.fake.bin }), UsageError);
});

test("enqueue adds the merge-queue label and starts the session", async t => {
  const f = fixture(t);
  seedPr(f, 1);
  const result = await queueEnqueue(f.ctx, { cwd: f.p.root, reportTo: "controller", bin: f.fake.bin });
  assert.equal(result.created, true);
  assert.equal(result.entry.state, "queued");
  assert.equal(result.position, 1);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(await f.fake.state().pulls?.find(p => p.number === 1)?.labels, [QUEUED]);
  assert.equal(result.queue.status, "manual");
});

test("enqueue with no mux retains an existing legacy row but requests manual resume", async t => {
  const f = fixture(t);
  seedPr(f, 1);
  f.p.store.mergeQueue.setLock({ session: "queue-session", workspace: undefined, heartbeat_at: f.clock.now() });
  const result = await queueEnqueue(f.ctx, { cwd: f.p.root, reportTo: "controller", bin: f.fake.bin });
  assert.equal(result.queue.status, "manual");
  assert.equal(result.notify, undefined);
});

test("recovery reconciles stale labels, then the fenced run claims", async t => {
  const f = fixture(t);
  seedPr(f, 1);
  f.fake.set({ pulls: [...(f.fake.state().pulls ?? []).filter(p => p.number !== 1), { number: 1, head: "main", base: "main", title: "t", body: "", state: "open", merged: false, sha: "sha", labels: [] }, { number: 99, head: "stale", base: "main", title: "s", body: "", state: "open", merged: false, sha: "s", labels: [QUEUED, ON_DECK] }] });
  await queueEnqueue(f.ctx, { cwd: f.p.root, reportTo: "controller", bin: f.fake.bin });
  const client = queueClient(f);
  const reconciled = await reconcile(client, f.p.store.mergeQueue.list({}), await client.labelledPrs());
  seedRunningLock(f);
  const result = await queueNext(f.ctx, { session: "queue-session", bin: f.fake.bin });
  assert.equal(result.entry?.pr, 1);
  assert.equal(result.entry?.state, "integrating");
  assert.deepEqual(reconciled, []);
  assert.deepEqual(f.fake.state().pulls?.find(p => p.number === 99)?.labels, []);
  assert.deepEqual(f.fake.state().pulls?.find(p => p.number === 1)?.labels, [QUEUED, ON_DECK]);
  const lock = f.p.store.mergeQueue.lock();
  assert.equal(lock?.run_id, "queue-session");

  const second = await queueNext(f.ctx, { session: "queue-session", bin: f.fake.bin });
  assert.equal(second.entry, null);
  assert.equal(second.reconciled, undefined);
});

test("F2 S3 batch size 1 keeps claimNext and leaves the second row queued", async t => {
    const f = fixture(t);
    f.ctx.cfg.merge_queue.batch_size = 1;
    seedPr(f, 41);
    seedPr(f, 42);
    const first = f.p.store.mergeQueue.insert({
      pr: 41, branch: "b41", worktree: f.p.root, report_to: "owner",
      enqueued_at: 1, state: "queued", updated_at: 1,
    });
    const second = f.p.store.mergeQueue.insert({
      pr: 42, branch: "b42", worktree: f.p.root, report_to: "owner",
      enqueued_at: 2, state: "queued", updated_at: 2,
    });
    seedRunningLock(f);

    const result = await queueNext(f.ctx, { session: "queue-session", bin: f.fake.bin });
    assert.equal(result.entry?.id, first.id);
    assert.equal(f.p.store.mergeQueue.get(first.id)?.state, "integrating");
    assert.equal(f.p.store.mergeQueue.get(second.id)?.state, "queued");
    assert.deepEqual(result.warnings, []);
    assert.equal((await queueNext(f.ctx, { session: "queue-session", bin: f.fake.bin })).entry, null);
});

test("F2 S6 one-entry drain claim", async t => {
  const f = fixture(t);
  f.ctx.cfg.merge_queue.batch_size = 8;
  seedPr(f, 43);
  const entry = f.p.store.mergeQueue.insert({
    pr: 43, branch: "b43", worktree: f.p.root, report_to: "owner",
    enqueued_at: 1, state: "queued", updated_at: 1,
  });
  seedRunningLock(f);

  const result = await queueNext(f.ctx, { session: "queue-session", bin: f.fake.bin });
  assert.equal(result.entry?.id, entry.id);
  assert.equal(f.p.store.mergeQueue.get(entry.id)?.state, "integrating");
});

test("S7 batch size 1 release gate keeps queueNext on one-entry claimNext", async t => {
  const f = fixture(t);
  f.ctx.cfg.merge_queue.batch_size = 1;
  seedPr(f, 430); seedPr(f, 431);
  const first = f.p.store.mergeQueue.insert({ pr: 430, branch: "b430", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "queued", updated_at: 1 });
  const second = f.p.store.mergeQueue.insert({ pr: 431, branch: "b431", worktree: f.p.root, report_to: "owner", enqueued_at: 2, state: "queued", updated_at: 2 });
  seedRunningLock(f);
  const result = await queueNext(f.ctx, { session: "queue-session", bin: f.fake.bin });
  assert.equal(result.entry?.id, first.id);
  assert.equal(f.p.store.mergeQueue.get(second.id)?.state, "queued");
});

test("driver recovery requeues a stale active entry before the fenced run claims it", async t => {
  const f = fixture(t);
  seedPr(f, 1);
  const inserted = f.p.store.mergeQueue.insert({
    pr: 1, branch: "main", worktree: f.p.root, report_to: "controller",
    enqueued_at: f.clock.now(), state: "testing", updated_at: f.clock.now(),
  });
  resetActive(f.p.store, f.clock.now());
  assert.equal(f.p.store.mergeQueue.get(inserted.id)?.state, "queued");
  seedRunningLock(f);
  const result = await queueNext(f.ctx, { session: "queue-session", bin: f.fake.bin });
  assert.equal(result.entry?.id, inserted.id);
  assert.equal(result.entry?.state, "integrating");
});

test("fenced next still claims when recovery label search fails", async t => {
  const f = fixture(t);
  seedPr(f, 1);
  await queueEnqueue(f.ctx, { cwd: f.p.root, reportTo: "controller", bin: f.fake.bin });
  f.fake.set({ failOnce: { path: "search/issues", stderr: "gh: Forbidden (HTTP 403)", exit: 1 } });
  await assert.rejects(queueClient(f).labelledPrs());
  seedRunningLock(f);
  const result = await queueNext(f.ctx, { session: "queue-session", bin: f.fake.bin });
  assert.equal(result.entry?.pr, 1);
  assert.equal(result.entry?.state, "integrating");
  assert.deepEqual(result.warnings, []);
});

test("update merged removes on-deck and keeps merge-queue", async t => {
  const f = fixture(t);
  seedPr(f, 1);
  await queueEnqueue(f.ctx, { cwd: f.p.root, reportTo: "controller", bin: f.fake.bin });
  seedRunningLock(f);
  await queueNext(f.ctx, { session: "queue-session", bin: f.fake.bin });
  await queueUpdate(f.ctx, { pr: 1, state: "reviewing", session: "queue-session", bin: f.fake.bin });
  await queueUpdate(f.ctx, { pr: 1, state: "merging", session: "queue-session", bin: f.fake.bin });
  const result = await queueUpdate(f.ctx, { pr: 1, state: "merged", merge_sha: "abc123", session: "queue-session", bin: f.fake.bin });
  assert.equal(result.entry.state, "merged");
  assert.deepEqual(f.fake.state().pulls?.find(p => p.number === 1)?.labels, [QUEUED]);
  const lock = f.p.store.mergeQueue.lock();
  assert.equal(lock?.run_id, "queue-session");
});

test("dequeue of the cwd's PR removes both labels", async t => {
  const f = fixture(t);
  seedPr(f, 1);
  await queueEnqueue(f.ctx, { cwd: f.p.root, reportTo: "controller", bin: f.fake.bin });
  seedRunningLock(f);
  await queueNext(f.ctx, { session: "queue-session", bin: f.fake.bin });
  const result = await queueDequeue(f.ctx, { cwd: f.p.root, bin: f.fake.bin });
  assert.equal(result.entry.state, "dequeued");
  assert.deepEqual(f.fake.state().pulls?.find(p => p.number === 1)?.labels, []);
});

test("a label failure is a warning and the state still changes", async t => {
  const f = fixture(t);
  seedPr(f, 1);
  f.fake.set({ failOnce: { path: `repos/o/r/issues/1/labels`, stderr: "gh: Forbidden (HTTP 403)", exit: 1 } });
  const result = await queueEnqueue(f.ctx, { cwd: f.p.root, reportTo: "controller", bin: f.fake.bin });
  assert.equal(result.entry.state, "queued");
  assert.ok(result.warnings.length > 0);
  assert.match(result.warnings[0]!, /#1/);
});

test("status returns ordered entries and the lock", async t => {
  const f = fixture(t);
  seedPr(f, 1);
  await queueEnqueue(f.ctx, { cwd: f.p.root, reportTo: "controller", bin: f.fake.bin });
  const status = await queueStatus(f.ctx);
  assert.equal(status.entries.length, 1);
  assert.equal(status.entries[0]!.pr, 1);
  assert.equal(status.lock, null);
  assert.equal(status.driver.state, "dead");
  f.p.store.mergeQueue.setLock({ heartbeat_at: f.clock.now(), state: "legacy", generation: 3,
    pane_ref: { pane: "retained" }, driver_pid: 41, driver_start: "start-41" });
  const retained = (await queueStatus(f.ctx)).lock;
  assert.equal(retained?.state, "legacy");
  assert.deepEqual(retained?.pane_ref, { pane: "retained" });
});

test("status distinguishes running, dead, and stalled drivers", async t => {
  const f = fixture(t);
  f.p.store.mergeQueue.insert({ pr: 134, branch: "b134", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "queued", updated_at: 1 });
  f.p.store.mergeQueue.setLock({ heartbeat_at: f.clock.now(), state: "running", generation: 1, driver_id: "driver", driver_pid: 41, driver_start: "start" });
  assert.equal((await queueStatus(f.ctx, { processAlive: async () => true })).driver.state, "running");
  const dead = (await queueStatus(f.ctx, { processAlive: async () => false })).driver;
  assert.equal(dead.state, "dead");
  assert.match(dead.next_step ?? "", /merge_queue_resume/);
  f.p.store.mergeQueue.clearLock();
  f.p.store.mergeQueue.setLock({ heartbeat_at: f.clock.now(), state: "legacy", generation: 2, stalled_reason: "repeated drain without progress", stalled_at: f.clock.now() });
  const stalled = (await queueStatus(f.ctx)).driver;
  assert.equal(stalled.state, "stalled");
  assert.equal(stalled.reason, "repeated drain without progress");
});

test("wait reports a stalled driver immediately without changing its lock", async t => {
  const f = fixture(t);
  const entry = f.p.store.mergeQueue.insert({ pr: 134, branch: "b134", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "queued", updated_at: 1 });
  f.p.store.mergeQueue.setLock({ heartbeat_at: f.clock.now(), state: "legacy", generation: 2, stalled_reason: "repeated drain without progress", stalled_at: f.clock.now() });
  const result = await queueWait(f, 134, 100);
  assert.equal(result.entry_id, entry.id);
  assert.equal(result.driver?.status, "stalled");
  assert.match(result.driver?.next_step ?? "", /merge_queue_resume/);
  assert.equal(f.p.store.mergeQueue.lock()?.generation, 2);
});

test("wait surfaces an uncertain driver launch instead of a bare pending", async t => {
  const f = fixture(t);
  f.p.store.mergeQueue.insert({ pr: 136, branch: "b136", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "queued", updated_at: 1 });
  f.p.store.mergeQueue.setLock({ heartbeat_at: f.clock.now(), launch_at: f.clock.now(), state: "launching", generation: 4, driver_id: "driver-x" });
  const result = await queueWait(f, 136, 0);
  assert.equal(result.pending, true);
  assert.equal(result.driver?.status, "pending");
  assert.match(result.driver?.diagnostic ?? "", /not yet disproved/);
});

test("a newly enqueued entry retries a stalled driver and clears its marker", async t => {
  const f = fixture(t);
  seedPr(f, 135);
  f.p.store.mergeQueue.setLock({ heartbeat_at: f.clock.now(), state: "legacy", generation: 2, stalled_reason: "dispatch failed", stalled_at: f.clock.now() });
  f.ctx.mux.name = "herdr";
  f.ctx.mux.findWorkspaceForCwd = async () => ({ session: null, workspace: "main" });
  f.ctx.mux.host = async () => ({ pane: "queue" });
  const result = await queueEnqueue(f.ctx, { cwd: f.p.root, reportTo: "owner", bin: f.fake.bin });
  assert.equal(result.created, true);
  assert.equal(result.queue.status, "started");
  assert.equal(f.p.store.mergeQueue.lock()?.stalled_reason, undefined);
});

function losingCas(f: ReturnType<typeof fixture>) {
  const store = { ...f.p.store, mergeQueue: { ...f.p.store.mergeQueue, cas: () => false } };
  return { ...f.ctx, store };
}

function seedEntry(f: ReturnType<typeof fixture>, state: "bounced" | "integrating"): void {
  f.p.store.mergeQueue.insert({ pr: 1, branch: "main", worktree: f.p.root, report_to: "controller", enqueued_at: 1, state, updated_at: 1 });
}

test("enqueue maps a lost re-enqueue race to a usage error", async t => {
  const f = fixture(t);
  seedPr(f, 1);
  seedEntry(f, "bounced");
  await assert.rejects(queueEnqueue(losingCas(f), { cwd: f.p.root, reportTo: "controller", bin: f.fake.bin }), UsageError);
});

test("driver recovery leaves a stale active entry untouched when its reset loses a race", async t => {
  const f = fixture(t);
  seedPr(f, 1);
  seedEntry(f, "integrating");
  assert.throws(() => resetActive(losingCas(f).store, f.clock.now()), QueueError);
  seedRunningLock(f);
  const result = await queueNext(losingCas(f), { session: "queue-session", bin: f.fake.bin });
  assert.equal(result.entry, null);
  assert.equal(f.p.store.mergeQueue.open(1)?.state, "integrating");
});

type WaitResult = { entry_id: number; pr: number; state?: string; pending?: true; position?: number; batch_id?: string; eta_s?: number; batch_activity?: string; merge_sha?: string; reason?: string; next_step?: string; stacked_head?: { sha: string; source_sha: string; note: string }; driver?: { status: string; reason?: string; next_step?: string; command?: string; diagnostic?: string } };
function queueWait(f: ReturnType<typeof fixture>, pr: number, seconds = 0): Promise<WaitResult> {
  const wait = (queueOps as unknown as { queueWait: (ctx: typeof f.ctx, o: { pr: number; for?: number }) => Promise<WaitResult> }).queueWait;
  return wait(f.ctx, { pr, for: seconds });
}

test("S5: wait binds the latest entry id, including a bounced entry reopened in place", async t => {
  const f = fixture(t);
  const old = f.p.store.mergeQueue.insert({ pr: 5, branch: "old", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "failed", reason: "old failure", updated_at: 1 });
  const newest = f.p.store.mergeQueue.insert({ pr: 5, branch: "new", worktree: f.p.root, report_to: "owner", enqueued_at: 2, state: "queued", updated_at: 2 });
  const waiting = await queueWait(f, 5);
  assert.notEqual(newest.id, old.id);
  assert.deepEqual({ ...waiting, driver: undefined }, { entry_id: newest.id, pr: 5, pending: true, state: "queued", position: 1, batch_id: `projected-${newest.id}`, eta_s: 1080, driver: undefined });
  assert.equal(waiting.driver?.status, "manual");

  const bounced = f.p.store.mergeQueue.insert({ pr: 6, branch: "b6", worktree: f.p.root, report_to: "owner", enqueued_at: 3, state: "bounced", reason: "conflict", updated_at: 3 });
  f.p.store.mergeQueue.cas(bounced.id, { state: "bounced" }, { state: "queued", reason: null });
  assert.equal((await queueWait(f, 6)).entry_id, bounced.id);
});

test("S6: wait for a PR with no queue entry returns UsageError", async t => {
  const f = fixture(t);
  await assert.rejects(queueWait(f, 999), UsageError);
});

test("#400: wait announces a stacked batch head on pending, bounced and failed results", async t => {
  const f = fixture(t);
  const first = f.p.store.mergeQueue.insert({ pr: 601, branch: "a", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const second = f.p.store.mergeQueue.insert({ pr: 602, branch: "b", worktree: f.p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = f.p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [first.id, second.id], at: 3 });
  assert.equal(f.p.store.mergeQueue.batches.recordSourceSha(batch.id, second.id, "source-sha-602", 4), true);
  assert.equal(f.p.store.mergeQueue.batches.recordHead(batch.id, second.id, "head-sha-602", 4), true);

  const pending = await queueWait(f, 602);
  assert.equal(pending.pending, true);
  assert.deepEqual(pending.stacked_head && { sha: pending.stacked_head.sha, source_sha: pending.stacked_head.source_sha },
    { sha: "head-sha-602", source_sha: "source-sha-602" });
  assert.match(pending.stacked_head?.note ?? "", /stacked batch head.*do not commit or push while queued.*if bounced or failed, fetch first.*every earlier member has merged.*continue from it.*force-push/i);

  assert.equal(f.p.store.mergeQueue.batches.removeMember(batch.id, second.id, 5), true);
  assert.equal(f.p.store.mergeQueue.cas(second.id, { state: "testing" }, { state: "bounced", reason: "reviewer", updated_at: 6 }), true);
  const bounced = await queueWait(f, 602);
  assert.equal(bounced.state, "bounced");
  assert.equal(bounced.stacked_head?.sha, "head-sha-602");
  assert.equal(bounced.stacked_head?.source_sha, "source-sha-602");

  assert.equal(f.p.store.mergeQueue.cas(second.id, { state: "bounced" }, { state: "failed", reason: "infra", updated_at: 7 }), true);
  const failed = await queueWait(f, 602);
  assert.equal(failed.state, "failed");
  assert.equal(failed.stacked_head?.sha, "head-sha-602");
  assert.equal(failed.stacked_head?.source_sha, "source-sha-602");
});

test("#409: pending wait omits stacked_head from an open batch the entry was removed from", async t => {
  const f = fixture(t);
  const first = f.p.store.mergeQueue.insert({ pr: 611, branch: "a", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const second = f.p.store.mergeQueue.insert({ pr: 612, branch: "b", worktree: f.p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = f.p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [first.id, second.id], at: 3 });
  assert.equal(f.p.store.mergeQueue.batches.recordSourceSha(batch.id, second.id, "source-sha-612", 4), true);
  assert.equal(f.p.store.mergeQueue.batches.recordHead(batch.id, second.id, "head-sha-612", 4), true);

  assert.equal(f.p.store.mergeQueue.batches.removeMember(batch.id, second.id, 5), true);
  assert.equal(f.p.store.mergeQueue.cas(second.id, { state: "testing" }, { state: "bounced", reason: "bisect", updated_at: 6 }), true);
  assert.equal(f.p.store.mergeQueue.cas(second.id, { state: "bounced" }, { state: "queued", reason: null, updated_at: 7 }), true);
  assert.ok(f.p.store.mergeQueue.batches.readOpen({ id: batch.id }), "batch stays open while the first member bisects");

  const pending = await queueWait(f, 612);
  assert.equal(pending.pending, true);
  assert.equal(pending.stacked_head, undefined);
});

test("#400: wait omits stacked_head when no head differs from the source", async t => {
  const f = fixture(t);
  const only = f.p.store.mergeQueue.insert({ pr: 603, branch: "c", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const batch = f.p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [only.id], at: 2 });
  assert.equal(f.p.store.mergeQueue.batches.recordSourceSha(batch.id, only.id, "same-sha", 3), true);
  assert.equal(f.p.store.mergeQueue.batches.recordHead(batch.id, only.id, "same-sha", 3), true);
  const pending = await queueWait(f, 603);
  assert.equal(pending.stacked_head, undefined);
});

test("F5 pending wait projects batch activity from durable restack and QA state", async t => {
  const f = fixture(t);
  const restacking = f.p.store.mergeQueue.insert({ pr: 501, branch: "r", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "testing", reason: "restacked on external main tree; new QA required", updated_at: 1 });
  const bisecting = f.p.store.mergeQueue.insert({ pr: 502, branch: "b", worktree: f.p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const first = f.p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [restacking.id], at: 3 });
  const second = f.p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [bisecting.id], at: 4 });
  f.p.store.mergeQueue.batches.recordQa(second.id, { qa_class: "real_red", updated_at: 5 });
  const restackResult = await queueWait(f, 501);
  assert.equal(restackResult.batch_id, `batch-${first.id}`);
  assert.equal(restackResult.batch_activity, "restacked on external main tree; new QA required");
  const bisectResult = await queueWait(f, 502);
  assert.equal(bisectResult.batch_id, `batch-${second.id}`);
  // F6: Task 7 deletes the "handed to F6 bisect" fallback; a real_red batch with no
  // bisect: cursor yet carries no batch_activity at all (S27).
  assert.equal(bisectResult.batch_activity, undefined);
});

test("F6: pending wait carries the bisect activity and the handoff sentence is gone", async t => {
  const f = fixture(t);
  const base = "8a3f9c20d14b672e9f0c31a86bd47210c5e83f61";
  const a = f.p.store.mergeQueue.insert({ pr: 481, branch: "a", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = f.p.store.mergeQueue.insert({ pr: 482, branch: "b", worktree: f.p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = f.p.store.mergeQueue.batches.open({ base_tree: base, entry_ids: [a.id, b.id], at: 3 });
  assert.equal(f.p.store.mergeQueue.batches.setResolveCursor(batch.id, `bisect:${a.id},${b.id}@${base}`, 4), true);
  const result = await queueWait(f, 481);
  assert.equal(result.batch_activity, `bisect PRs #481 #482 on ${base}`);
  assert.doesNotMatch(result.batch_activity ?? "", /handed to F6 bisect/);
});

test("F6: queueStop sets aborted_at and leaves the cursor", async t => {
  const f = fixture(t);
  const a = f.p.store.mergeQueue.insert({ pr: 511, branch: "a", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = f.p.store.mergeQueue.insert({ pr: 512, branch: "b", worktree: f.p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = f.p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  assert.equal(f.p.store.mergeQueue.batches.setResolveCursor(batch.id, "bisect:9101,9102@base", 4), true);
  seedRunningLock(f);
  await queueStop(f.ctx, { processAlive: async () => "unknown" as const });
  const reopened = f.p.store.mergeQueue.batches.readOpen({ id: batch.id }) as (ReturnType<typeof f.p.store.mergeQueue.batches.readOpen> & { aborted_at?: number });
  assert.equal(reopened?.aborted_at !== undefined, true, "F6 abortOpen is not wired into queueStop yet");
  assert.equal(reopened?.resolve_cursor, "bisect:9101,9102@base", "queueStop must not clear the resolve cursor");
  assert.equal(f.p.store.mergeQueue.get(a.id)?.state, "testing", "queueStop must not touch member states");
  assert.equal(f.p.store.mergeQueue.get(b.id)?.state, "testing");
});

test("F6 review round 2: queueStop marks an open batch aborted even with a legacy lock", async t => {
  const f = fixture(t);
  const a = f.p.store.mergeQueue.insert({ pr: 513, branch: "a", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = f.p.store.mergeQueue.insert({ pr: 514, branch: "b", worktree: f.p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = f.p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  assert.equal(f.p.store.mergeQueue.batches.setResolveCursor(batch.id, "bisect:9101,9102@base", 4), true);
  f.p.store.mergeQueue.setLock({ state: "legacy", generation: 2, heartbeat_at: f.clock.now() });
  assert.deepEqual(await queueStop(f.ctx), { outcome: "already_gone" });
  const reopened = f.p.store.mergeQueue.batches.readOpen({ id: batch.id }) as (ReturnType<typeof f.p.store.mergeQueue.batches.readOpen> & { aborted_at?: number });
  assert.equal(reopened?.aborted_at !== undefined, true, "a legacy lock must still abort an open batch");
  assert.equal(reopened?.resolve_cursor, "bisect:9101,9102@base");
  assert.equal(f.p.store.mergeQueue.get(a.id)?.state, "testing");
  assert.equal(f.p.store.mergeQueue.get(b.id)?.state, "testing");
});

test("S7: wait returns a dequeued entry immediately", async t => {
  const f = fixture(t);
  const entry = f.p.store.mergeQueue.insert({ pr: 7, branch: "b7", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "dequeued", updated_at: 1 });
  assert.deepEqual(await queueWait(f, 7, 30), { entry_id: entry.id, pr: 7, state: "dequeued" });
});

test("S8: re-enqueue after terminal and dequeued entries waits on the new pending entry", async t => {
  for (const [pr, terminal] of [[8, "merged"], [9, "dequeued"]] as const) {
    const f = fixture(t);
    f.p.store.mergeQueue.insert({ pr, branch: `b${pr}`, worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: terminal, updated_at: 1 });
    const current = f.p.store.mergeQueue.insert({ pr, branch: `b${pr}`, worktree: f.p.root, report_to: "owner", enqueued_at: 2, state: "queued", updated_at: 2 });
    const result = await queueWait(f, pr);
    assert.deepEqual({ ...result, driver: undefined }, { entry_id: current.id, pr, pending: true, state: "queued", position: 1, batch_id: `projected-${current.id}`, eta_s: 1080, driver: undefined });
    assert.equal(result.driver?.status, "manual");
  }
});

test("S20: wait binds once and observes the same entry through pending then terminal", async t => {
  const f = fixture(t);
  seedRunningLock(f);
  const entry = f.p.store.mergeQueue.insert({ pr: 20, branch: "b20", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "queued", updated_at: 1 });
  const pending = queueWait(f, 20, 1);
  f.clock.advance(1_000);
  assert.deepEqual(await pending, { entry_id: entry.id, pr: 20, pending: true, state: "queued", position: 1, batch_id: `projected-${entry.id}`, eta_s: 1080 });
  const waiting = queueWait(f, 20, 1);
  f.clock.advance(250);
  f.p.store.mergeQueue.cas(entry.id, { state: "queued" }, { state: "bounced", reason: "needs changes" });
  const terminal = await waiting;
  assert.equal(terminal.entry_id, entry.id);
  assert.equal(terminal.state, "bounced");
  assert.equal(terminal.reason, "needs changes");
});

test("wait accepts a 100-second bound beyond the 50-second default", async t => {
  const f = fixture(t);
  seedRunningLock(f);
  const entry = f.p.store.mergeQueue.insert({ pr: 21, branch: "b21", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "queued", updated_at: 1 });
  const waiting = queueWait(f, 21, 100);
  f.clock.advance(51_000);
  await new Promise(resolve => setTimeout(resolve, 150));
  f.p.store.mergeQueue.cas(entry.id, { state: "queued" }, { state: "bounced", reason: "needs changes" });
  assert.equal((await waiting).state, "bounced");
});

test("S29: wait's terminal result matches the durable SHA or reason", async t => {
  const f = fixture(t);
  const merged = f.p.store.mergeQueue.insert({ pr: 29, branch: "b29", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "merged", updated_at: 1 });
  const bounced = f.p.store.mergeQueue.insert({ pr: 30, branch: "b30", worktree: f.p.root, report_to: "owner", enqueued_at: 2, state: "bounced", reason: "conflict", updated_at: 2 });
  const failed = f.p.store.mergeQueue.insert({ pr: 31, branch: "b31", worktree: f.p.root, report_to: "owner", enqueued_at: 3, state: "failed", reason: "checks", updated_at: 3 });
  f.p.store.mergeQueue.cas(merged.id, {}, { merge_sha: "merge-sha-29" } as never);
  assert.deepEqual(await queueWait(f, 29), { entry_id: merged.id, pr: 29, state: "merged", merge_sha: "merge-sha-29" });
  assert.deepEqual(await queueWait(f, 30), { entry_id: bounced.id, pr: 30, state: "bounced", reason: "conflict", next_step: "fix, then merge_queue_enqueue again" });
  assert.deepEqual(await queueWait(f, 31), { entry_id: failed.id, pr: 31, state: "failed", reason: "checks" });
});

test("S13: stale queue run cannot claim work", async t => {
  const f = fixture(t);
  seedPr(f, 1);
  await queueEnqueue(f.ctx, { cwd: f.p.root, reportTo: "controller", bin: f.fake.bin });
  seedRunningLock(f);
  const before = f.p.store.mergeQueue.list({ all: true });
  const heartbeatBefore = f.p.store.mergeQueue.lock()?.heartbeat_at;
  await assert.rejects(queueNext(f.ctx, { session: "superseded-run", bin: f.fake.bin }), error =>
    error instanceof Error && /stale_queue_run/.test(error.message));
  assert.deepEqual(f.p.store.mergeQueue.list({ all: true }), before);
  assert.equal(f.p.store.mergeQueue.lock()?.heartbeat_at, heartbeatBefore);
});

test("S14: stale queue update has no state, heartbeat, or label side effects", async t => {
  const f = fixture(t);
  seedPr(f, 1);
  const inserted = f.p.store.mergeQueue.insert({ pr: 1, branch: "main", worktree: f.p.root, report_to: "controller", enqueued_at: 1, state: "integrating", updated_at: 1 });
  f.p.store.mergeQueue.setLock({ session: "current-run", heartbeat_at: 50 });
  const beforeLabels = f.fake.state().pulls?.find(p => p.number === 1)?.labels;
  await assert.rejects(queueUpdate(f.ctx, { pr: 1, state: "failed", reason: "stale", session: "old-run", bin: f.fake.bin }), error =>
    error instanceof Error && /stale_queue_run/.test(error.message));
  assert.equal(f.p.store.mergeQueue.get(inserted.id)?.state, "integrating");
  assert.equal(f.p.store.mergeQueue.lock()?.heartbeat_at, 50);
  assert.deepEqual(f.fake.state().pulls?.find(p => p.number === 1)?.labels, beforeLabels);
});

function queueCtx(q: ReturnType<typeof createFakeQueue>, ghBin: string) {
  const env = { ...process.env, PATH: `${dirname(ghBin)}:${process.env.PATH ?? ""}` };
  return { cfg: q.cfg, store: q.store, mux: q.mux, probe: q.probe, now: q.clock.now, env, self: [] };
}

test("S9: concurrent enqueue claims one driver and returns running to the contender", async () => {
  const q = createFakeQueue();
  try {
    commitInit(q.cfg.mainCheckout);
    const fake = fakeGh(join(q.cfg.mainCheckout, "ghbin"));
    const ctx = queueCtx(q, fake.bin);
    writePr(q.store, q.cfg.mainCheckout, { number: 90, url: "https://github.com/o/r/pull/90", branch: "b90", base: "main", rounds: 0, reruns: {} });
    fake.set({ pulls: [{ number: 90, head: "b90", base: "main", title: "t", body: "", state: "open", merged: false, sha: "sha", labels: [] }] });
    const claimBarrier = Promise.withResolvers<void>();
    const enqueue = (reportTo: string) => (async () => {
      await claimBarrier.promise;
      return queueEnqueue(ctx, { cwd: q.cfg.mainCheckout, reportTo, bin: fake.bin });
    })();
    const aPromise = enqueue("a");
    const bPromise = enqueue("b");
    claimBarrier.resolve();
    const [a, b] = await Promise.all([aPromise, bPromise]);
    const statuses = [a, b].map(result => (result as unknown as { status: string }).status);
    assert.deepEqual(statuses, ["manual", "manual"]);
    assert.equal(q.store.mergeQueue.lock(), undefined);
  } finally { q.close(); }
});

test("S10: enqueue during a held launching claim does not launch a second worker", async t => {
  const q = createFakeQueue();
  try {
    commitInit(q.cfg.mainCheckout);
    const fake = fakeGh(join(q.cfg.mainCheckout, "ghbin"));
    const ctx = queueCtx(q, fake.bin);
    writePr(q.store, q.cfg.mainCheckout, { number: 10, url: "https://github.com/o/r/pull/10", branch: "b10", base: "main", rounds: 0, reruns: {} });
    fake.set({ pulls: [{ number: 10, head: "b10", base: "main", title: "t", body: "", state: "open", merged: false, sha: "sha", labels: [] }] });
    q.store.mergeQueue.setLock({ heartbeat_at: q.clock.now(), state: "launching", driver_id: "driver-a", generation: 1 } as never);
    const result = await queueEnqueue(ctx, { cwd: q.cfg.mainCheckout, reportTo: "controller", bin: fake.bin });
    assert.notEqual((result as unknown as { status: string }).status, "started");
    assert.equal((q.store.mergeQueue.lock() as unknown as { driver_id?: string })?.driver_id, "driver-a");
  } finally { q.close(); }
});

test("S16: enqueue after next returns null but before conclude selects continuation", async t => {
  const f = fixture(t);
  seedPr(f, 16);
  seedPr(f, 16);
  f.p.store.mergeQueue.setLock({ session: "run-16", heartbeat_at: 1, driver_id: "driver-16", generation: 4, state: "running", run_id: "run-16" } as never);
  assert.equal((await queueNext(f.ctx, { session: "run-16", bin: f.fake.bin })).entry, null);
  const conclude = (queueOps as unknown as { queueDriverConclude: (ctx: typeof f.ctx, o: { driverId: string; generation: number; runId: string }) => Promise<{ action: string }> }).queueDriverConclude;
  const ready = Promise.withResolvers<void>();
  const continueConclude = Promise.withResolvers<void>();
  const resultPromise = (async () => { ready.resolve(); await continueConclude.promise; return conclude(f.ctx, { driverId: "driver-16", generation: 4, runId: "run-16" }); })();
  await ready.promise;
  f.p.store.mergeQueue.insert({ pr: 16, branch: "b16", worktree: f.p.root, report_to: "owner", enqueued_at: 2, state: "queued", updated_at: 2 });
  continueConclude.resolve();
  const result = await resultPromise;
  assert.deepEqual(result, { action: "continue" });
  assert.equal(f.p.store.mergeQueue.lock()?.generation, 5);
  assert.equal(f.p.store.mergeQueue.lock()?.run_id, undefined);
  await assert.rejects(queueNext(f.ctx, { session: "run-16", bin: f.fake.bin }), /stale_queue_run/);
  await assert.rejects(queueUpdate(f.ctx, { pr: 16, state: "failed", reason: "stale", session: "run-16", bin: f.fake.bin }), /stale_queue_run/);
});

test("S17: enqueue racing final clear is continued or claims a new generation exactly once", async t => {
  const f = fixture(t);
  seedPr(f, 17);
  const conclude = (queueOps as unknown as { queueDriverConclude: (ctx: typeof f.ctx, o: { driverId: string; generation: number; runId: string }) => Promise<{ action: string }> }).queueDriverConclude;
  f.p.store.mergeQueue.setLock({ session: "run-17", heartbeat_at: 1, driver_id: "driver-17", generation: 5, run_id: "run-17", state: "running" } as never);
  const barrier = Promise.withResolvers<void>();
  const concludeCall = (async () => { await barrier.promise; return conclude(f.ctx, { driverId: "driver-17", generation: 5, runId: "run-17" }); })();
  const enqueueCall = (async () => {
    await barrier.promise;
    return queueEnqueue(f.ctx, { cwd: f.p.root, reportTo: "owner", bin: f.fake.bin });
  })();
  barrier.resolve();
  const [result, enqueueResult] = await Promise.all([concludeCall, enqueueCall]);
  assert.ok(result.action === "continue" || result.action === "cleared");
  assert.ok(["manual", "running", "pending"].includes((enqueueResult as unknown as { status: string }).status));
  const rows = f.p.store.mergeQueue.list({ all: true }).filter(entry => entry.pr === 17);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.state, "queued");
  if (result.action === "continue") {
    assert.equal((f.p.store.mergeQueue.lock() as unknown as { driver_id?: string })?.driver_id, "driver-17");
    assert.equal(f.p.store.mergeQueue.lock()?.generation, 6);
    assert.equal(f.p.store.mergeQueue.lock()?.run_id, undefined);
  }
  if (result.action === "cleared") assert.notEqual((f.p.store.mergeQueue.lock() as unknown as { generation?: number })?.generation, 5);
});

test("S30: terminal updates persist before sending the outcome notice", async t => {
  const f = fixture(t);
  const notices: unknown[] = [];
  f.ctx.mux.notify = async (_ref, notice) => { notices.push(notice); };
  seedPr(f, 1);
  const started = await queueEnqueue(f.ctx, { cwd: f.p.root, reportTo: "controller", bin: f.fake.bin });
  seedRunningLock(f, { pane: "queue" });
  await queueNext(f.ctx, { session: "queue-session", bin: f.fake.bin });
  await queueUpdate(f.ctx, { pr: 1, state: "failed", reason: "red checks", session: "queue-session", bin: f.fake.bin });
  assert.equal(f.p.store.mergeQueue.get(started.entry.id)?.reason, "red checks");
  assert.equal(notices.length, 1);
  assert.deepEqual(notices[0], { title: "PR #1 failed", body: "red checks", level: "error" });
});

test("S31: missing or failing notification target cannot undo a durable terminal result", async t => {
  for (const notifier of ["missing", "throws"] as const) {
    const f = fixture(t);
    seedPr(f, notifier === "missing" ? 31 : 32);
    if (notifier === "throws") f.ctx.mux.notify = async () => { throw new Error("notification failed"); };
    const pr = notifier === "missing" ? 31 : 32;
    const started = await queueEnqueue(f.ctx, { cwd: f.p.root, reportTo: "controller", bin: f.fake.bin });
    seedRunningLock(f, notifier === "throws" ? { pane: "queue" } : undefined);
    await queueNext(f.ctx, { session: "queue-session", bin: f.fake.bin });
    await assert.doesNotReject(queueUpdate(f.ctx, { pr, state: "failed", reason: "red checks", session: "queue-session", bin: f.fake.bin }));
    assert.equal(f.p.store.mergeQueue.get(started.entry.id)?.state, "failed");
    assert.equal(f.p.store.mergeQueue.get(started.entry.id)?.reason, "red checks");
  }
});

test("F1 S5 non-QA bounce and failure write no class", async t => {
  const f = fixture(t); seedRunningLock(f);
  const reasons = ["dirty owner worktree", "non-trivial conflict", "reviewer rejection", "pr_merge gate refusal", "tool error"];
  for (let i = 0; i < reasons.length; i++) {
    const entry = f.p.store.mergeQueue.insert({ pr: 70 + i, branch: `b${i}`, worktree: f.p.root, report_to: "owner", enqueued_at: i + 1, state: "testing", updated_at: i + 1 });
    await queueUpdate(f.ctx, { pr: entry.pr, state: i === 4 ? "failed" : "bounced", reason: reasons[i], session: "queue-session", bin: f.fake.bin });
    assert.equal(f.p.store.mergeQueue.get(entry.id)?.state, i === 4 ? "failed" : "bounced");
    assert.equal(f.p.store.mergeQueue.get(entry.id)?.reason, reasons[i]);
    assert.equal(f.p.store.mergeQueue.batches.readOpen({ entry_id: entry.id }), undefined);
  }
});

test("F1 S7 one-entry claim unchanged", async t => {
  const f = fixture(t); seedPr(f, 80); seedPr(f, 81);
  f.ctx.cfg.merge_queue.batch_size = 1;
  const first = f.p.store.mergeQueue.insert({ pr: 80, branch: "b80", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "queued", updated_at: 1 });
  const second = f.p.store.mergeQueue.insert({ pr: 81, branch: "b81", worktree: f.p.root, report_to: "owner", enqueued_at: 2, state: "queued", updated_at: 2 });
  seedRunningLock(f);
  await queueNext(f.ctx, { session: "queue-session", bin: f.fake.bin });
  assert.equal(f.p.store.mergeQueue.get(first.id)?.state, "integrating");
  assert.equal(f.p.store.mergeQueue.get(second.id)?.state, "queued");
  assert.equal(f.p.store.mergeQueue.batches?.readOpen({ entry_id: first.id }), undefined);
});

test("F1 S7 update without qa writes no batch", async t => {
  const f = fixture(t); seedPr(f, 82); seedRunningLock(f);
  const entry = f.p.store.mergeQueue.insert({ pr: 82, branch: "b82", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  await queueUpdate(f.ctx, { pr: 82, state: "reviewing", session: "queue-session", bin: f.fake.bin });
  assert.equal(f.p.store.mergeQueue.get(entry.id)?.state, "reviewing");
  assert.equal(f.p.store.mergeQueue.batches?.readOpen({ entry_id: entry.id }), undefined);
});

test("F1 S8 strict qa object, conflicts, and accepted verdict", async t => {
  const f = fixture(t); seedRunningLock(f);
  const rejected: { qa: Record<string, unknown>; extra?: Record<string, unknown>; match: RegExp }[] = [
    { qa: { tests_run: 1, failures: 1, failure_names: ["a"], class: "green" }, match: /qa has unknown key class/ },
    { qa: { tests_run: 1, failures: 1, failure_names: ["a"], prose: "failed" }, match: /qa has unknown key prose/ },
    { qa: { tests_run: 1, failures: 1, failure_names: ["a"], result: "red" }, match: /qa has unknown key result/ },
    { qa: { tests_run: 1, failures: 0 }, extra: { state: "bounced" }, match: /illegal_transition/ },
    { qa: { tests_run: 1, failures: 1, failure_names: ["a"] }, extra: { state: "failed" }, match: /illegal_transition/ },
    { qa: { tests_run: 1, failures: 1, failure_names: ["a"] }, extra: { reason: "wrong real-red reason" }, match: /illegal_transition/ },
    { qa: { error: "timeout" }, extra: { state: "bounced" }, match: /illegal_transition/ },
    { qa: { error: "timeout" }, extra: { reason: "wrong" }, match: /illegal_transition/ },
    { qa: { tests_run: 1, failures: 0 }, extra: { merge_sha: "sha" }, match: /illegal_transition/ },
  ];
  for (let i = 0; i < rejected.length; i++) {
    const r = rejected[i]!; const pr = 90 + i; seedPr(f, pr);
    const entry = f.p.store.mergeQueue.insert({ pr, branch: `b${pr}`, worktree: f.p.root, report_to: "owner", enqueued_at: pr, state: "testing", updated_at: pr });
    const heartbeat = f.p.store.mergeQueue.lock()!.heartbeat_at; f.clock.advance(1);
    await assert.rejects(queueUpdate(f.ctx, { pr, qa: r.qa as never, base_tree: "base-1", session: "queue-session", bin: f.fake.bin, ...r.extra } as never), r.match);
    assert.equal(f.p.store.mergeQueue.get(entry.id)?.state, "testing");
    assert.equal(f.p.store.mergeQueue.get(entry.id)?.reason, undefined);
    assert.equal(f.p.store.mergeQueue.batches?.readOpen({ entry_id: entry.id }), undefined);
    assert.equal(f.p.store.mergeQueue.lock()?.heartbeat_at, heartbeat);
  }
  const batchMembers = [101, 102].map(pr => {
    seedPr(f, pr);
    return f.p.store.mergeQueue.insert({ pr, branch: `b${pr}`, worktree: f.p.root, report_to: "owner", enqueued_at: pr, state: "testing", updated_at: pr });
  });
  const batch = f.p.store.mergeQueue.batches!.open({ entry_ids: batchMembers.map(e => e.id), base_tree: "base-1", at: f.clock.now() });
  const heartbeat = f.p.store.mergeQueue.lock()!.heartbeat_at; f.clock.advance(1);
  await assert.rejects(queueUpdate(f.ctx, { pr: 101, qa: { tests_run: 2, failures: 0 }, state: "reviewing", session: "queue-session", bin: f.fake.bin } as never), /illegal_transition/);
  assert.equal(f.p.store.mergeQueue.get(batchMembers[0]!.id)?.state, "testing");
  assert.equal(f.p.store.mergeQueue.get(batchMembers[1]!.id)?.state, "testing");
  assert.equal(f.p.store.mergeQueue.batches!.readOpen({ id: batch.id })?.qa_class, undefined);
  assert.equal(f.p.store.mergeQueue.lock()?.heartbeat_at, heartbeat);

  const terminating: { pr: number; qa: Record<string, unknown>; state: string; reason: string }[] = [
    { pr: 103, qa: { tests_run: 1, failures: 1, failure_names: ["a"] }, state: "bounced", reason: "real_red: 1 failure: a" },
    { pr: 104, qa: { error: "timeout" }, state: "failed", reason: "timeout" },
    { pr: 105, qa: { tests_run: "1", failures: 0 }, state: "failed", reason: "invalid_totals" },
  ];
  for (const verdict of terminating) {
    seedPr(f, verdict.pr);
    const terminal = f.p.store.mergeQueue.insert({ pr: verdict.pr, branch: `b${verdict.pr}`, worktree: f.p.root, report_to: "owner", enqueued_at: verdict.pr, state: "testing", updated_at: verdict.pr });
    const heartbeatBefore = f.p.store.mergeQueue.lock()!.heartbeat_at; f.clock.advance(1);
    await queueUpdate(f.ctx, { pr: verdict.pr, qa: verdict.qa, base_tree: "base-1", session: "queue-session", bin: f.fake.bin } as never);
    const actual = f.p.store.mergeQueue.get(terminal.id)!;
    assert.equal(actual.state, verdict.state); assert.equal(actual.reason, verdict.reason);
    assert.equal(f.p.store.mergeQueue.batches!.readOpen({ entry_id: terminal.id })?.qa_class, verdict.state === "bounced" ? "real_red" : "inconclusive");
    assert.ok(f.p.store.mergeQueue.lock()!.heartbeat_at > heartbeatBefore);
  }

  seedPr(f, 99);
  const accepted = f.p.store.mergeQueue.insert({ pr: 99, branch: "b99", worktree: f.p.root, report_to: "owner", enqueued_at: 99, state: "testing", updated_at: 99 });
  const heartbeatBefore = f.p.store.mergeQueue.lock()!.heartbeat_at; f.clock.advance(1);
  await queueUpdate(f.ctx, { pr: 99, qa: { tests_run: 2, failures: 0 }, base_tree: "base-1", session: "queue-session", bin: f.fake.bin } as never);
  assert.equal(f.p.store.mergeQueue.get(accepted.id)?.state, "testing");
  assert.equal(f.p.store.mergeQueue.batches!.readOpen({ entry_id: accepted.id })?.qa_class, "green");
  assert.equal(f.p.store.mergeQueue.lock()!.heartbeat_at, f.clock.now());
});

test("F1 S10 retry with explicit state on a multi-member batch rejects", async t => {
  const f = fixture(t); seedRunningLock(f);
  const members = [110, 111].map(pr => {
    seedPr(f, pr);
    return f.p.store.mergeQueue.insert({ pr, branch: `b${pr}`, worktree: f.p.root, report_to: "owner", enqueued_at: pr, state: "testing", updated_at: pr });
  });
  const batch = f.p.store.mergeQueue.batches!.open({ entry_ids: members.map(e => e.id), base_tree: "base-1", at: f.clock.now() });
  const trees = [{ entry_id: members[0]!.id, expected_tree: "prefix" }, { entry_id: members[1]!.id, expected_tree: "tree-1" }];
  assert.equal(f.p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, f.clock.now()), true);
  assert.equal(f.p.store.mergeQueue.batches.attachQaRun(batch.id, trees, "run-1", f.clock.now()), true);
  f.clock.advance(1);
  await queueUpdate(f.ctx, { pr: 110, qa: { error: "timeout" }, base_tree: "base-1", qa_run_id: "run-1", tested_tree: "tree-1", session: "queue-session", bin: f.fake.bin } as never);
  const before = f.p.store.mergeQueue.batches!.readOpen({ id: batch.id })!;
  assert.equal(before.qa_class, "inconclusive"); assert.equal(before.qa_run_id, "run-1"); assert.equal(before.inconclusive_retries, 0); assert.equal(before.tested_tree, "tree-1");
  const heartbeat = f.p.store.mergeQueue.lock()!.heartbeat_at; f.clock.advance(1);
  await assert.rejects(queueUpdate(f.ctx, { pr: 110, qa: { tests_run: 1, failures: 0 }, qa_run_id: "run-2", state: "reviewing", session: "queue-session", bin: f.fake.bin } as never), /illegal_transition/);
  const after = f.p.store.mergeQueue.batches!.readOpen({ id: batch.id })!;
  assert.equal(after.qa_class, before.qa_class); assert.equal(after.qa_run_id, before.qa_run_id);
  assert.equal(after.inconclusive_retries, before.inconclusive_retries); assert.equal(after.tested_tree, before.tested_tree); assert.equal(after.updated_at, before.updated_at);
  assert.equal(f.p.store.mergeQueue.get(members[0]!.id)?.state, "testing"); assert.equal(f.p.store.mergeQueue.get(members[1]!.id)?.state, "testing");
  assert.equal(f.p.store.mergeQueue.lock()?.heartbeat_at, heartbeat);
});

test("F1 S11 reviewer bounce keeps the green class", async t => {
  const f = fixture(t); seedPr(f, 100); seedRunningLock(f);
  const entry = f.p.store.mergeQueue.insert({ pr: 100, branch: "b100", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  await queueUpdate(f.ctx, { pr: 100, qa: { tests_run: 1, failures: 0 }, base_tree: "base-1", state: "reviewing", tested_tree: "tree-9", session: "queue-session", bin: f.fake.bin } as never);
  await queueUpdate(f.ctx, { pr: 100, state: "bounced", reason: "reviewer rejected", session: "queue-session", bin: f.fake.bin });
  assert.equal(f.p.store.mergeQueue.get(entry.id)?.state, "bounced");
  const batch = f.p.store.mergeQueue.batches?.readOpen({ entry_id: entry.id });
  assert.equal(batch?.qa_class, "green"); assert.equal(batch?.tested_tree, "tree-9");
});

test("F4 batch QA rejects a base tree that differs from its open batch", async t => {
  const f = fixture(t); seedPr(f, 120); seedPr(f, 121); seedRunningLock(f);
  const members = [120, 121].map((pr, i) => f.p.store.mergeQueue.insert({
    pr, branch: `b${pr}`, worktree: f.p.root, report_to: "owner", enqueued_at: i + 1,
    state: "testing", updated_at: i + 1,
  }));
  const batch = f.p.store.mergeQueue.batches.open({ entry_ids: members.map(m => m.id), base_tree: "base-1", at: f.clock.now() });
  await assert.rejects(queueUpdate(f.ctx, { pr: 120, qa: { tests_run: 1, failures: 0 },
    base_tree: "other-base", session: "queue-session", bin: f.fake.bin }), /base_tree conflicts/);
  assert.equal(f.p.store.mergeQueue.batches.readOpen({ id: batch.id })?.qa_class, undefined);
});

test("F4 batch QA update requires complete expected trees and its attached run", async t => {
  for (const preparation of ["no trees", "no run", "wrong tree"] as const) {
    const f = fixture(t); seedRunningLock(f);
    const prs = preparation === "no trees" ? [130, 131] : preparation === "no run" ? [132, 133] : [134, 135];
    const members = prs.map((pr, i) => {
      seedPr(f, pr);
      return f.p.store.mergeQueue.insert({ pr, branch: `b${pr}`, worktree: f.p.root, report_to: "owner",
        enqueued_at: i + 1, state: "testing", updated_at: i + 1 });
    });
    const batch = f.p.store.mergeQueue.batches.open({ entry_ids: members.map(m => m.id), base_tree: "base-1", at: f.clock.now() });
    const trees = [{ entry_id: members[0]!.id, expected_tree: "prefix" }, { entry_id: members[1]!.id, expected_tree: "tip" }];
    if (preparation !== "no trees") assert.equal(f.p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, f.clock.now()), true);
    if (preparation === "wrong tree") assert.equal(f.p.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-1", f.clock.now()), true);
    const before = f.p.store.mergeQueue.batches.readOpen({ id: batch.id });
    const heartbeat = f.p.store.mergeQueue.lock()?.heartbeat_at;
    await assert.rejects(queueUpdate(f.ctx, { pr: prs[0]!, qa: { tests_run: 1, failures: 0 },
      qa_run_id: "qa-1", tested_tree: preparation === "wrong tree" ? "prefix" : "tip",
      session: "queue-session", bin: f.fake.bin }), /illegal_transition/, preparation);
    assert.deepEqual(f.p.store.mergeQueue.batches.readOpen({ id: batch.id }), before, preparation);
    assert.equal(f.p.store.mergeQueue.lock()?.heartbeat_at, heartbeat, preparation);
  }
});

test("F4 batch QA update accepts its attached run and final expected tree", async t => {
  const f = fixture(t); seedRunningLock(f);
  const members = [136, 137].map((pr, i) => {
    seedPr(f, pr);
    return f.p.store.mergeQueue.insert({ pr, branch: `b${pr}`, worktree: f.p.root, report_to: "owner",
      enqueued_at: i + 1, state: "testing", updated_at: i + 1 });
  });
  const batch = f.p.store.mergeQueue.batches.open({ entry_ids: members.map(m => m.id), base_tree: "base-1", at: f.clock.now() });
  const trees = [{ entry_id: members[0]!.id, expected_tree: "prefix" }, { entry_id: members[1]!.id, expected_tree: "tip" }];
  assert.equal(f.p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, f.clock.now()), true);
  assert.equal(f.p.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-1", f.clock.now()), true);
  await queueUpdate(f.ctx, { pr: 136, qa: { tests_run: 1, failures: 0 }, qa_run_id: "qa-1",
    tested_tree: "tip", session: "queue-session", bin: f.fake.bin });
  const updated = f.p.store.mergeQueue.batches.readOpen({ id: batch.id });
  assert.equal(updated?.qa_class, "green");
  assert.equal(updated?.qa_run_id, "qa-1");
  assert.equal(updated?.tested_tree, "tip");
  assert.deepEqual(members.map(m => f.p.store.mergeQueue.get(m.id)?.state), ["testing", "testing"]);
});

test("F6 review round 3: queueDriverConclude continues while an open batch has a live survivor", async t => {
  const f = fixture(t);
  const members = [148, 149].map((pr, i) => f.p.store.mergeQueue.insert({ pr, branch: `b${pr}`, worktree: f.p.root,
    report_to: "owner", enqueued_at: i + 1, state: "testing", updated_at: i + 1 }));
  f.p.store.mergeQueue.batches.open({ entry_ids: members.map(m => m.id), base_tree: "base", at: f.clock.now() });
  f.p.store.mergeQueue.setLock({ heartbeat_at: f.clock.now(), generation: 1, state: "running",
    driver_id: "driver-bisect", run_id: "run-bisect" } as never);
  const conclude = (queueOps as unknown as { queueDriverConclude: (ctx: typeof f.ctx, o: { driverId: string; generation: number; runId: string }) => Promise<{ action: string }> }).queueDriverConclude;
  assert.deepEqual(await conclude(f.ctx, { driverId: "driver-bisect", generation: 1, runId: "run-bisect" }), { action: "continue" });
  const lock = f.p.store.mergeQueue.lock()!;
  assert.equal(lock.state, "running", "a live bisect must never conclude to legacy");
  assert.equal(lock.generation, 2, "the generation bumps like the queued-work continue path");
  assert.equal(lock.run_id, undefined);
  assert.equal(lock.stalled_reason, undefined);
  assert.deepEqual(members.map(m => f.p.store.mergeQueue.get(m.id)?.state), ["testing", "testing"], "live members are untouched");
  assert.equal(f.p.store.mergeQueue.batches.listOpen().length, 1, "the batch stays open");
});

type EtaRow = { pr: number; id: number; state: string; position?: number; batch_id?: string; eta_s?: number; batch_activity?: string; merge_sha?: string; reason?: string };

function project(t: { after(fn: () => void): void }, config = CONFIG) {
  const p = makeProject(config);
  t.after(() => p.store.close());
  const clock = fakeClock(1_700_000_000_000);
  const ctx = p.ctx({ now: clock.now });
  return { p, clock, ctx };
}

function insertEntry(store: Store, pr: number, state: QueueState, at: number, extra: Partial<Omit<QueueEntry, "id" | "pr" | "state" | "enqueued_at" | "updated_at">> = {}) {
  return store.mergeQueue.insert({
    pr, branch: `b${pr}`, worktree: `/w/${pr}`, report_to: "owner", enqueued_at: at, state, updated_at: at, ...extra,
  });
}

function runningLock(p: Project, at: number): void {
  p.store.mergeQueue.setLock({ heartbeat_at: at, generation: 4, state: "running", driver_id: "driver", run_id: "queue-session" });
}

function waitOn(ctx: ReturnType<Project["ctx"]>, pr: number, seconds = 0): Promise<WaitResult> {
  const wait = (queueOps as unknown as { queueWait: (c: typeof ctx, o: { pr: number; for?: number }) => Promise<WaitResult> }).queueWait;
  return wait(ctx, { pr, for: seconds });
}

function etaRow(entries: readonly EtaRow[], pr: number): EtaRow {
  const row = entries.find(entry => entry.pr === pr);
  assert.ok(row, `status row for pr ${pr}`);
  return row;
}

async function mustReject(promise: Promise<unknown>, pattern: RegExp, label: string): Promise<void> {
  try {
    const value = await promise;
    assert.fail(`${label} resolved ${JSON.stringify(value)} instead of rejecting with ${pattern}`);
  } catch (error) {
    if (error instanceof assert.AssertionError) throw error;
    assert.match(error instanceof Error ? error.message : String(error), pattern, label);
  }
}

function classedDuration(store: Store, pr: number, claimedAt: number, durationMs: number): number {
  const entry = insertEntry(store, pr, "merged", claimedAt, { merge_sha: `sha-${pr}` });
  const batch = store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [entry.id], at: claimedAt });
  assert.equal(store.mergeQueue.batches.recordQa(batch.id, { qa_class: "green", qa_run_id: `qa-${pr}`, updated_at: claimedAt + 1 }), true, `recordQa pr ${pr}`);
  assert.equal(store.mergeQueue.batches.closeTerminal(batch.id, claimedAt + durationMs), true, `closeTerminal pr ${pr}`);
  return batch.id;
}

test("F9 S2: classed durations 10000 and 30000 report 20 and a null-class close does not change it", async t => {
  const { p, ctx } = project(t);
  const ten = classedDuration(p.store, 9001, 1_000_000, 10_000);
  const thirty = classedDuration(p.store, 9002, 2_000_000, 30_000);
  const live = insertEntry(p.store, 50, "queued", 3_000_000);
  const db = new DatabaseSync(join(p.root, ".maestro", "maestro.db"), { readOnly: true });
  const durations = db.prepare("SELECT id, duration_ms, qa_class FROM merge_queue_batches WHERE id IN (?, ?) ORDER BY closed_at").all(ten, thirty) as { id: number; duration_ms: number; qa_class: string }[];
  assert.deepEqual(durations.map(row => [row.id, Number(row.duration_ms), row.qa_class]), [[ten, 10_000, "green"], [thirty, 30_000, "green"]]);
  db.close();
  const before = etaRow((await queueStatus(ctx)).entries as EtaRow[], 50);
  assert.equal(before.id, live.id);
  assert.equal(before.eta_s, 20);
  const emptyEntry = insertEntry(p.store, 9003, "merged", 4_000_000, { merge_sha: "sha-9003" });
  const empty = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [emptyEntry.id], at: 4_000_000 });
  assert.equal(p.store.mergeQueue.batches.removeMember(empty.id, emptyEntry.id, 4_000_001), true);
  assert.equal(p.store.mergeQueue.batches.closeEmpty(empty.id, 4_000_002), true);
  const closed = new DatabaseSync(join(p.root, ".maestro", "maestro.db"), { readOnly: true });
  const nullClass = closed.prepare("SELECT state, qa_class, duration_ms FROM merge_queue_batches WHERE id = ?").get(empty.id) as { state: string; qa_class: string | null; duration_ms: number };
  closed.close();
  assert.equal(nullClass.state, "closed");
  assert.equal(nullClass.qa_class, null);
  assert.equal(Number(nullClass.duration_ms), 2);
  const after = etaRow((await queueStatus(ctx)).entries as EtaRow[], 50);
  assert.equal(after.eta_s, 20);
  assert.equal(p.store.mergeQueue.list({}).some(entry => entry.pr === 9003), false);
});

test("F9 S3: fakeClock.advance leaves status and wait eta_s unchanged", async t => {
  const { p, clock, ctx } = project(t);
  runningLock(p, clock.now());
  const live = insertEntry(p.store, 2, "queued", clock.now());
  const firstStatus = etaRow((await queueStatus(ctx)).entries as EtaRow[], 2);
  clock.advance(120_000);
  const secondStatus = etaRow((await queueStatus(ctx)).entries as EtaRow[], 2);
  assert.equal(firstStatus.eta_s, 1080);
  assert.equal(secondStatus.eta_s, 1080);
  assert.equal(firstStatus.batch_id, `projected-${live.id}`);
  assert.equal(secondStatus.batch_id, firstStatus.batch_id);
  const firstWait = await waitOn(ctx, 2, 0);
  clock.advance(120_000);
  const secondWait = await waitOn(ctx, 2, 0);
  assert.equal(firstWait.eta_s, 1080);
  assert.equal(secondWait.eta_s, 1080);
  assert.equal(secondWait.driver, undefined);
});

test("F9 S4: omitted merge_queue yields 1080 and eta_fallback_s 10 yields 10", async t => {
  const omitted = project(t);
  assert.equal(omitted.ctx.cfg.merge_queue.eta_fallback_s, 1080);
  assert.equal(omitted.ctx.cfg.merge_queue.batch_size, 4);
  insertEntry(omitted.p.store, 2, "queued", 1);
  assert.equal(etaRow((await queueStatus(omitted.ctx)).entries as EtaRow[], 2).eta_s, 1080);

  const loaded = project(t, CONFIG + "merge_queue: {eta_fallback_s: 10}\n");
  assert.equal(loaded.ctx.cfg.merge_queue.eta_fallback_s, 10);
  assert.equal(loaded.ctx.cfg.merge_queue.batch_size, 4);
  insertEntry(loaded.p.store, 2, "queued", 1);
  assert.equal(etaRow((await queueStatus(loaded.ctx)).entries as EtaRow[], 2).eta_s, 10);
});

test("F9 S5: non-terminal fields, terminal rows omit position and eta_s, empty store is idle", async t => {
  const { p, ctx } = project(t);
  const empty = await queueStatus(ctx);
  assert.equal(empty.entries, empty.queue);
  assert.deepEqual(empty, { entries: [], queue: [], lock: null, driver: { state: "idle" }, incident: null });

  const merged = insertEntry(p.store, 1, "merged", 1, { merge_sha: "sha-1" });
  const mergedBatch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [merged.id], at: 1 });
  insertEntry(p.store, 2, "failed", 2, { reason: "checks" });
  insertEntry(p.store, 3, "dequeued", 3);
  const integrating = insertEntry(p.store, 4, "integrating", 4);
  const testing = insertEntry(p.store, 5, "testing", 5);
  const reviewing = insertEntry(p.store, 6, "reviewing", 6);
  const merging = insertEntry(p.store, 7, "merging", 7);
  const queued = insertEntry(p.store, 8, "queued", 8);
  const shared = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [merging.id, queued.id], at: 9 });
  const status = await queueStatus(ctx);
  assert.equal(status.entries, status.queue);
  const rows = status.entries as EtaRow[];
  const mergedRow = etaRow(rows, 1);
  assert.equal(mergedRow.batch_id, `batch-${mergedBatch.id}`);
  assert.equal("position" in mergedRow, false);
  assert.equal("eta_s" in mergedRow, false);
  for (const pr of [2, 3]) {
    const terminal = etaRow(rows, pr);
    assert.equal("position" in terminal, false, `pr ${pr}`);
    assert.equal("eta_s" in terminal, false, `pr ${pr}`);
  }
  const expected = [
    [4, integrating.id, `projected-${integrating.id}`, 1, 1080],
    [5, testing.id, `projected-${integrating.id}`, 2, 1080],
    [6, reviewing.id, `projected-${integrating.id}`, 3, 1080],
    [7, merging.id, `batch-${shared.id}`, 4, 2160],
    [8, queued.id, `batch-${shared.id}`, 5, 2160],
  ] as const;
  for (const [pr, id, batchId, position, eta] of expected) {
    const row = etaRow(rows, pr);
    assert.equal(row.id, id);
    assert.equal(row.position, position, `pr ${pr}`);
    assert.equal(row.batch_id, batchId, `pr ${pr}`);
    assert.equal(row.eta_s, eta, `pr ${pr}`);
    assert.equal(Number.isInteger(row.eta_s), true, `pr ${pr}`);
  }
  assert.equal(etaRow(rows, 7).eta_s, etaRow(rows, 8).eta_s);
  assert.notEqual(etaRow(rows, 7).position, etaRow(rows, 8).position);
});

test("F9 S6: three projected ids and a shared claimed id with a larger count behind it", async t => {
  const { p, ctx } = project(t);
  const first = insertEntry(p.store, 11, "queued", 1);
  const second = insertEntry(p.store, 12, "queued", 2);
  const third = insertEntry(p.store, 13, "queued", 3);
  const projected = (await queueStatus(ctx)).entries as EtaRow[];
  assert.deepEqual(projected.map(row => [row.pr, row.batch_id, row.position, row.eta_s]), [
    [11, `projected-${first.id}`, 1, 1080],
    [12, `projected-${first.id}`, 2, 1080],
    [13, `projected-${first.id}`, 3, 1080],
  ]);
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [first.id, second.id], at: 4 });
  const claimed = (await queueStatus(ctx)).entries as EtaRow[];
  assert.equal(etaRow(claimed, 11).batch_id, `batch-${batch.id}`);
  assert.equal(etaRow(claimed, 12).batch_id, `batch-${batch.id}`);
  assert.equal(etaRow(claimed, 11).eta_s, 1080);
  assert.equal(etaRow(claimed, 12).eta_s, 1080);
  assert.equal(etaRow(claimed, 13).batch_id, `projected-${third.id}`);
  assert.equal(etaRow(claimed, 13).eta_s, 2160);
  assert.notEqual(`projected-${batch.id}`, `batch-${batch.id}`);
  const again = (await queueStatus(ctx)).entries as EtaRow[];
  assert.equal(etaRow(again, 11).batch_id, `batch-${batch.id}`);
  assert.equal(etaRow(again, 12).batch_id, `batch-${batch.id}`);
  assert.equal(etaRow(again, 13).eta_s, 2160);
});

test("F9 S7: pending wait matches status integers and the S5 pending deepEqual gains batch_id and eta_s", async t => {
  const { p, clock, ctx } = project(t);
  runningLock(p, clock.now());
  const live = insertEntry(p.store, 20, "queued", clock.now());
  const status = etaRow((await queueStatus(ctx)).entries as EtaRow[], 20);
  assert.equal(status.position, 1);
  assert.equal(status.batch_id, `projected-${live.id}`);
  assert.equal(status.eta_s, 1080);
  const immediate = await waitOn(ctx, 20, 0);
  assert.equal(JSON.stringify(immediate).includes("(~"), false);
  assert.equal(immediate.driver, undefined);
  assert.equal(immediate.batch_activity, undefined);
  assert.deepEqual(immediate, {
    entry_id: live.id, pr: 20, pending: true, state: "queued", position: 1,
    batch_id: `projected-${live.id}`, eta_s: 1080,
  });
  const waiting = waitOn(ctx, 20, 1);
  clock.advance(1_000);
  const atDeadline = await waiting;
  assert.equal(JSON.stringify(atDeadline).includes("(~"), false);
  assert.deepEqual(atDeadline, immediate);
  assert.equal(p.store.mergeQueue.get(live.id)?.state, "queued");
});

test("F9 S8: merged, bounced, failed, and dequeued deepEqual stay exact and a missing PR throws", async t => {
  const { p, ctx } = project(t);
  const merged = insertEntry(p.store, 29, "merged", 1, { merge_sha: "merge-sha-29" });
  const failed = insertEntry(p.store, 31, "failed", 2, { reason: "checks" });
  const dequeued = insertEntry(p.store, 32, "dequeued", 3);
  const live = insertEntry(p.store, 40, "queued", 4);
  const bounced = insertEntry(p.store, 30, "bounced", 5, { reason: "conflict" });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [live.id, bounced.id], at: 6 });
  assert.deepEqual(await waitOn(ctx, 29), { entry_id: merged.id, pr: 29, state: "merged", merge_sha: "merge-sha-29" });
  assert.deepEqual(await waitOn(ctx, 30), { entry_id: bounced.id, pr: 30, state: "bounced", reason: "conflict", next_step: "fix, then merge_queue_enqueue again" });
  assert.deepEqual(await waitOn(ctx, 31), { entry_id: failed.id, pr: 31, state: "failed", reason: "checks" });
  assert.deepEqual(await waitOn(ctx, 32), { entry_id: dequeued.id, pr: 32, state: "dequeued" });
  await assert.rejects(waitOn(ctx, 404), (error: unknown) => error instanceof UsageError && error.message === "no merge queue entry for pr 404");
  const status = etaRow((await queueStatus(ctx)).entries as EtaRow[], 30);
  const waited = await waitOn(ctx, 30);
  assert.equal(status.position, -1);
  assert.equal(status.batch_id, `batch-${batch.id}`);
  assert.equal(status.eta_s, 1080);
  assert.equal(etaRow((await queueStatus(ctx)).entries as EtaRow[], 40).eta_s, 1080);
  assert.equal("position" in waited, false);
  assert.equal("eta_s" in waited, false);
  assert.equal("pending" in waited, false);
  assert.notDeepEqual(waited, status);
});

test("F9 S9: depth-1 status and wait insert no run and open no batch", async t => {
  const { p, ctx } = project(t);
  const live = insertEntry(p.store, 2, "queued", 1);
  const runsBefore = p.store.listRuns({});
  const openBefore = p.store.mergeQueue.batches.listOpen();
  let opened = 0;
  let casCalls = 0;
  const batches = p.store.mergeQueue.batches;
  const origOpen = batches.open.bind(batches);
  batches.open = input => { opened += 1; return origOpen(input); };
  const origCas = p.store.mergeQueue.cas.bind(p.store.mergeQueue);
  p.store.mergeQueue.cas = (id, where, set) => { casCalls += 1; return origCas(id, where, set); };
  const status = await queueStatus(ctx);
  const waited = await waitOn(ctx, 2, 0);
  const row = etaRow(status.entries as EtaRow[], 2);
  assert.equal(row.position, 1);
  assert.equal(row.batch_id, `projected-${live.id}`);
  assert.equal(row.eta_s, 1080);
  assert.equal(waited.position, 1);
  assert.equal(waited.batch_id, `projected-${live.id}`);
  assert.equal(waited.eta_s, 1080);
  assert.deepEqual(p.store.listRuns({}), runsBefore);
  assert.deepEqual(p.store.mergeQueue.batches.listOpen(), openBefore);
  assert.equal(opened, 0);
  assert.equal(casCalls, 0);
  assert.equal(p.store.mergeQueue.get(live.id)?.state, "queued");
  assert.equal(p.store.mergeQueue.get(live.id)?.merge_sha, undefined);
});

test("F9 S11: a store read error is not replaced with a cached ETA", async t => {
  const listed = project(t);
  runningLock(listed.p, listed.clock.now());
  insertEntry(listed.p.store, 2, "queued", 1);
  const cached = await queueStatus(listed.ctx);
  listed.p.store.mergeQueue.list = () => { throw new Error("list failed"); };
  await mustReject(queueStatus(listed.ctx), /list failed/, "queueStatus list");
  await mustReject(waitOn(listed.ctx, 2, 0), /list failed/, "queueWait list");
  assert.notEqual((cached.entries[0] as EtaRow | undefined)?.eta_s, 0);

  const durations = project(t);
  runningLock(durations.p, durations.clock.now());
  insertEntry(durations.p.store, 3, "queued", 1);
  const prior = await queueStatus(durations.ctx);
  const batches = durations.p.store.mergeQueue.batches as typeof durations.p.store.mergeQueue.batches & { recentDurations(cap: number): number[] };
  batches.recentDurations = () => { throw new Error("durations failed"); };
  await mustReject(queueStatus(durations.ctx), /durations failed/, "queueStatus recentDurations");
  await mustReject(waitOn(durations.ctx, 3, 0), /durations failed/, "queueWait recentDurations");
  assert.notEqual((prior.entries[0] as EtaRow | undefined)?.eta_s, 0);
});

// --- T363 Task 1: S1-S4, heartbeat, A1 (batch claim through queueNext) ---

type FakeStackCall = { op: "prepare" | "reprepare" | "apply" | "reset" | "checkout"; entryId?: number };
type FakeStack = {
  stack: StackBoundary<QueueEntry>;
  calls: FakeStackCall[];
  setMain(tree: string): void;
  markExists(baseTree: string): void;
  block(): { promise: Promise<void>; resolve(): void; reject(e?: unknown): void };
};

/** A minimal StackBoundary fake for queueNext's batch claim path. apply() always reports clean. */
function fakeStack(initialMain: string): FakeStack {
  const calls: FakeStackCall[] = [];
  let main = initialMain;
  let existsAt: string | undefined;
  let gate: { promise: Promise<void>; resolve(): void; reject(e?: unknown): void } | undefined;
  const wait = () => gate ? gate.promise : Promise.resolve();
  const boundary = {
    mainTree: () => main,
    async prepareStack(_batchId: number, _path: string, baseTree: string) {
      await wait();
      if (existsAt !== undefined) throw new Error("merge queue: stack worktree already exists");
      calls.push({ op: "prepare" });
      existsAt = baseTree;
    },
    async reprepareStack(_batchId: number, _path: string, baseTree: string) {
      await wait();
      calls.push({ op: "reprepare" });
      existsAt = baseTree;
    },
    ownerDirty: () => ({ dirty: false, paths: [] }),
    async apply(entry: { id: number }) {
      calls.push({ op: "apply", entryId: entry.id });
      return { class: "clean" as const, paths: [], tree: `tree-${entry.id}` };
    },
    async resetStack() { calls.push({ op: "reset" }); },
    async checkoutTree() { calls.push({ op: "checkout" }); },
    removeStack() { /* no-op */ },
  };
  return {
    stack: boundary as unknown as StackBoundary<QueueEntry>,
    calls,
    setMain(tree: string) { main = tree; },
    markExists(baseTree: string) { existsAt = baseTree; },
    block() { gate = Promise.withResolvers<void>(); return gate; },
  };
}

type QueueNextDeps = { labels?: (pr: number) => Promise<readonly string[]>; stack?: StackBoundary<QueueEntry>; processAlive?: (pid: number, start: string) => Promise<boolean | "unknown"> };
type BatchClaimResult = { entry: QueueEntry | null; warnings: string[]; batch_id?: string; members?: { pr: number; worktree: string; branch: string }[]; stack_worktree?: string };

function callQueueNext(f: ReturnType<typeof fixture>, deps?: QueueNextDeps): Promise<BatchClaimResult> {
  const fn = queueNext as unknown as (ctx: typeof f.ctx, o: { session: string; bin?: string }, deps?: QueueNextDeps) => Promise<BatchClaimResult>;
  return fn(f.ctx, { session: "queue-session", bin: f.fake.bin }, deps);
}

function seedBatchableQueue(f: ReturnType<typeof fixture>, prs: readonly number[], branchOf: (pr: number) => string = pr => `b${pr}`): QueueEntry[] {
  return prs.map((pr, i) => {
    seedPr(f, pr, branchOf(pr));
    return f.p.store.mergeQueue.insert({ pr, branch: branchOf(pr), worktree: f.p.root, report_to: "owner", enqueued_at: i + 1, state: "queued", updated_at: i + 1 });
  });
}

function seedIncompleteBatch(f: ReturnType<typeof fixture>, prs: readonly number[], opts: { stackWorktree?: string; baseTree?: string } = {}): { entries: QueueEntry[]; batch: MergeQueueBatch } {
  const entries = prs.map((pr, i) => {
    seedPr(f, pr, `b${pr}`);
    return f.p.store.mergeQueue.insert({ pr, branch: `b${pr}`, worktree: f.p.root, report_to: "owner", enqueued_at: i + 1, state: "integrating", updated_at: i + 1 });
  });
  const batch = f.p.store.mergeQueue.batches.open({
    base_tree: opts.baseTree ?? "recover-base", entry_ids: entries.map(e => e.id), at: f.clock.now(),
    ...(opts.stackWorktree ? { stack_worktree: opts.stackWorktree } : {}),
  });
  return { entries, batch };
}

test("S1: queueNext claims a four-entry window through claimBatch and buildStack", async t => {
  const f = fixture(t);
  f.ctx.cfg.merge_queue.batch_size = 4;
  const prs = [201, 202, 203, 204];
  const entries = seedBatchableQueue(f, prs);
  seedRunningLock(f);
  const fake = fakeStack("main-tree-s1");
  let labelCalls = 0;
  const result = await callQueueNext(f, { labels: async () => { labelCalls += 1; return []; }, stack: fake.stack });

  assert.ok(labelCalls > 0, "labels must be read for the window");
  assert.equal(result.entry, null);
  const batchId = f.p.store.mergeQueue.batches.forEntry(entries[0]!.id);
  assert.notEqual(batchId, undefined);
  assert.equal(result.batch_id, `batch-${batchId}`);
  assert.deepEqual(result.members?.map(m => m.pr), prs);
  assert.deepEqual(result.members?.map(m => m.worktree), prs.map(() => f.p.root));
  assert.deepEqual(result.members?.map(m => m.branch), prs.map(pr => `b${pr}`));
  assert.equal(typeof result.stack_worktree, "string");
  assert.deepEqual(result.warnings, []);
  for (const entry of entries) assert.equal(f.p.store.mergeQueue.get(entry.id)?.state, "integrating");
  assert.ok(fake.calls.some(c => c.op === "apply"), "apply must run for the claimed window");
  const batch = f.p.store.mergeQueue.batches.readOpen({ id: batchId! });
  assert.deepEqual(batch?.members.map(m => m.entry_id), entries.map(e => e.id));
  assert.equal(batch?.stack_worktree, result.stack_worktree);
});

test("S1: eight queued rows claim only the first four", async t => {
  const f = fixture(t);
  f.ctx.cfg.merge_queue.batch_size = 4;
  const prs = [211, 212, 213, 214, 215, 216, 217, 218];
  const entries = seedBatchableQueue(f, prs);
  seedRunningLock(f);
  const fake = fakeStack("main-tree-s1b");
  const result = await callQueueNext(f, { labels: async () => [], stack: fake.stack });

  assert.deepEqual(result.members?.map(m => m.pr), prs.slice(0, 4));
  for (const entry of entries.slice(0, 4)) assert.equal(f.p.store.mergeQueue.get(entry.id)?.state, "integrating");
  for (const entry of entries.slice(4)) assert.equal(f.p.store.mergeQueue.get(entry.id)?.state, "queued");
});

test("S1: merge_queue_next (ops layer) stays BATCH_ENABLED-agnostic to the window result shape", async t => {
  // A one-entry sanity check that a depth-1 queue never grows a members array, kept beside S1
  // so the ops-layer shape contract for both arms lives in one place.
  const f = fixture(t);
  seedPr(f, 219);
  f.p.store.mergeQueue.insert({ pr: 219, branch: "b219", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "queued", updated_at: 1 });
  seedRunningLock(f);
  const result = await callQueueNext(f);
  assert.equal(result.entry?.pr, 219);
  assert.equal("members" in result, false);
});

/** The merge-queue:solo label write boundary mirror() uses: a POST adding it or a DELETE removing it. */
function soloLabelWriteCalls(fake: ReturnType<typeof fakeGh>): unknown[] {
  const solo = "merge-queue:solo";
  return fake.calls().filter(c => {
    const path = c.argv.join(" ");
    if (c.argv.includes("DELETE")) return path.includes(encodeURIComponent(solo));
    if (c.argv.includes("POST") && /\/issues\/\d+\/labels(?:\?|$| )/.test(path)) return c.stdin.includes(solo);
    return false;
  });
}

test("S2: a window of 1 keeps today's claimNext and returns {entry} with no members", async t => {
  const cases: { label: string; prs: number[]; soloPr?: number; expectedPr: number; expectedQueued: number[] }[] = [
    { label: "single queued entry", prs: [301], expectedPr: 301, expectedQueued: [] },
    { label: "solo head with later entries queued", prs: [302, 303, 304], soloPr: 302, expectedPr: 302, expectedQueued: [303, 304] },
    { label: "batchable head then a solo cuts the window to one", prs: [305, 306, 307], soloPr: 306, expectedPr: 305, expectedQueued: [306, 307] },
  ];
  for (const c of cases) {
    const f = fixture(t);
    f.ctx.cfg.merge_queue.batch_size = 4;
    const entries = seedBatchableQueue(f, c.prs);
    seedRunningLock(f);
    const fake = fakeStack("main-tree-s2");
    const result = await callQueueNext(f, { labels: async pr => (pr === c.soloPr ? ["merge-queue:solo"] : []), stack: fake.stack });

    assert.equal(result.entry?.pr, c.expectedPr, c.label);
    assert.equal("members" in result, false, c.label);
    assert.equal(fake.calls.length, 0, c.label);
    assert.deepEqual(soloLabelWriteCalls(f.fake), [], `${c.label}: merge-queue:solo is never added or removed`);
    for (const pr of c.expectedQueued) {
      const entry = entries.find(e => e.pr === pr)!;
      assert.equal(f.p.store.mergeQueue.get(entry.id)?.state, "queued", `${c.label}: pr ${pr}`);
    }
  }
});

test("S3: a later solo entry stops the FIFO window and a two-entry prefix is a batch", async t => {
  const f = fixture(t);
  f.ctx.cfg.merge_queue.batch_size = 4;
  const prs = [401, 402, 403, 404];
  const entries = seedBatchableQueue(f, prs, pr => (pr === 402 ? "docs-update" : `b${pr}`));
  seedRunningLock(f);
  const fake = fakeStack("main-tree-s3");
  const result = await callQueueNext(f, { labels: async pr => (pr === 403 ? ["merge-queue:solo"] : []), stack: fake.stack });

  assert.deepEqual(result.members?.map(m => m.pr), [401, 402]);
  assert.equal(f.p.store.mergeQueue.get(entries[0]!.id)?.state, "integrating");
  assert.equal(f.p.store.mergeQueue.get(entries[1]!.id)?.state, "integrating");
  assert.equal(f.p.store.mergeQueue.get(entries[2]!.id)?.state, "queued");
  assert.equal(f.p.store.mergeQueue.get(entries[3]!.id)?.state, "queued");
});

test("S4: two concurrent queueNext calls on the same queued FIFO claim exactly one batch", async t => {
  const f = fixture(t);
  f.ctx.cfg.merge_queue.batch_size = 4;
  const prs = [501, 502, 503, 504];
  const entries = seedBatchableQueue(f, prs);
  seedRunningLock(f);
  const fakeA = fakeStack("main-tree-s4a");
  const fakeB = fakeStack("main-tree-s4a");
  const [a, b] = await Promise.all([
    callQueueNext(f, { labels: async () => [], stack: fakeA.stack }),
    callQueueNext(f, { labels: async () => [], stack: fakeB.stack }),
  ]);

  const winners = [a, b].filter(r => r.members !== undefined);
  const losers = [a, b].filter(r => r.members === undefined);
  assert.equal(winners.length, 1, "exactly one caller wins the batch");
  assert.equal(losers.length, 1);
  assert.equal(losers[0]?.entry, null);
  assert.equal("batch_id" in losers[0]!, false);
  assert.deepEqual(winners[0]?.members?.map(m => m.pr), prs);
  assert.equal(f.p.store.mergeQueue.batches.listOpen().length, 1, "one open batch");
  const loserFake = winners[0] === a ? fakeB : fakeA;
  assert.equal(loserFake.calls.length, 0, "the losing caller never touches its stack boundary");
  for (const entry of entries) assert.equal(f.p.store.mergeQueue.get(entry.id)?.state, "integrating");
});

test("S4: a solo label discovered on a later read keeps that head out of the committed batch", async t => {
  const f = fixture(t);
  f.ctx.cfg.merge_queue.batch_size = 4;
  const prs = [511, 512, 513, 514];
  seedBatchableQueue(f, prs);
  seedRunningLock(f);
  const fake = fakeStack("main-tree-s4b");
  let headReadCount = 0;
  const result = await callQueueNext(f, {
    labels: async pr => {
      if (pr !== 511) return [];
      headReadCount += 1;
      return headReadCount === 1 ? [] : ["merge-queue:solo"];
    },
    stack: fake.stack,
  });

  if (result.members !== undefined) {
    assert.ok(!result.members.some(m => m.pr === 511), "a solo head read before commit must not land in a multi-member batch");
  } else {
    assert.equal(result.entry?.pr, 511, "a solo head alone is a one-entry claimNext");
  }
});

test("S4: a first queueNext's blocked prepareStack keeps a second call from reclaiming or touching the stack", async t => {
  const f = fixture(t);
  f.ctx.cfg.merge_queue.batch_size = 4;
  const prs = [521, 522, 523, 524];
  seedBatchableQueue(f, prs);
  seedRunningLock(f);
  const fake = fakeStack("main-tree-s4c");
  const gate = fake.block();
  const firstPromise = callQueueNext(f, { labels: async () => [], stack: fake.stack });
  await new Promise(resolve => setTimeout(resolve, 10));

  const batchId = f.p.store.mergeQueue.batches.listOpen()[0]?.id;
  assert.notEqual(batchId, undefined, "claimBatch must commit before the stack build blocks");
  assert.equal(f.p.store.mergeQueue.batches.readOpen({ id: batchId! })?.resolve_cursor?.startsWith("recover:"), true,
    "an open batch mid-build is marked recoverable");

  const second = await callQueueNext(f, { labels: async () => [], stack: fake.stack });
  assert.equal(second.entry, null);
  assert.equal("batch_id" in second, false);
  assert.equal(fake.calls.length, 0, "the second call makes zero prepare/reprepare/apply/resetStack calls");

  gate.resolve();
  const first = await firstPromise;
  assert.deepEqual(first.members?.map(m => m.pr), prs);
  assert.equal(fake.calls.filter(c => c.op === "prepare" || c.op === "reprepare").length, 1, "the stack method ran once");
  assert.equal(f.p.store.mergeQueue.batches.readOpen({ id: batchId! })?.resolve_cursor, undefined, "the cursor is null again");
  assert.equal(f.p.store.mergeQueue.batches.listOpen().length, 1, "one open batch");
});

test("heartbeat: every queueNext return path writes heartbeat_at for that call's now", async t => {
  const f = fixture(t);
  f.p.store.mergeQueue.insert({ pr: 601, branch: "b601", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "integrating", updated_at: 1 });
  seedRunningLock(f);
  f.clock.advance(5);
  const blocked = await callQueueNext(f);
  assert.equal(blocked.entry, null);
  assert.equal(f.p.store.mergeQueue.lock()?.heartbeat_at, f.clock.now());
  assert.equal(f.p.store.mergeQueue.lock()?.empty_seen_at, undefined, "an active, non-bounced row is not empty");

  const f2 = fixture(t);
  f2.p.store.mergeQueue.insert({ pr: 602, branch: "b602", worktree: f2.p.root, report_to: "owner", enqueued_at: 1, state: "bounced", reason: "x", updated_at: 1 });
  seedRunningLock(f2);
  f2.clock.advance(7);
  await callQueueNext(f2);
  assert.equal(f2.p.store.mergeQueue.lock()?.heartbeat_at, f2.clock.now());
  assert.equal(f2.p.store.mergeQueue.lock()?.empty_seen_at, f2.clock.now(), "every listed row is bounced");

  const f3 = fixture(t);
  seedPr(f3, 603);
  f3.p.store.mergeQueue.insert({ pr: 603, branch: "b603", worktree: f3.p.root, report_to: "owner", enqueued_at: 1, state: "queued", updated_at: 1 });
  seedRunningLock(f3);
  f3.clock.advance(3);
  const claimed = await callQueueNext(f3);
  assert.equal(claimed.entry?.pr, 603);
  assert.equal(f3.p.store.mergeQueue.lock()?.heartbeat_at, f3.clock.now());
});

test("A1: queueNext recovers an open batch with no stack_worktree and no expected trees", async t => {
  const f = fixture(t);
  const { entries, batch } = seedIncompleteBatch(f, [701, 702]);
  seedRunningLock(f);
  const fake = fakeStack("recover-base");
  const result = await callQueueNext(f, { labels: async () => [], stack: fake.stack });

  assert.equal(result.batch_id, `batch-${batch.id}`);
  assert.deepEqual(result.members?.map(m => m.pr), entries.map(e => e.pr));
  assert.ok(fake.calls.some(c => c.op === "prepare" || c.op === "reprepare"));
  assert.ok(fake.calls.some(c => c.op === "apply"));
  assert.equal(f.p.store.mergeQueue.batches.listOpen().length, 1, "no second batch is opened");
});

test("A1: a stack_worktree already on disk is reprepared, not prepared again", async t => {
  const f = fixture(t);
  const { batch } = seedIncompleteBatch(f, [703, 704], { stackWorktree: "/tmp/existing-merge-queue-stack" });
  seedRunningLock(f);
  const fake = fakeStack("recover-base");
  fake.markExists("recover-base");
  const result = await callQueueNext(f, { labels: async () => [], stack: fake.stack });

  assert.equal(result.batch_id, `batch-${batch.id}`);
  assert.ok(fake.calls.some(c => c.op === "reprepare"));
  assert.equal(fake.calls.some(c => c.op === "prepare"), false, "an existing worktree is reprepared, never re-prepared");
  assert.equal(f.p.store.mergeQueue.batches.listOpen().length, 1);
});

test("A1: a main tree that moved before the crash becomes the recovered base", async t => {
  const f = fixture(t);
  const { batch } = seedIncompleteBatch(f, [705, 706]);
  seedRunningLock(f);
  const fake = fakeStack("new-main-tree");
  const result = await callQueueNext(f, { labels: async () => [], stack: fake.stack });

  assert.equal(result.batch_id, `batch-${batch.id}`);
  const reopened = f.p.store.mergeQueue.batches.readOpen({ id: batch.id });
  assert.equal(reopened?.base_tree, "new-main-tree");
  assert.ok(fake.calls.some(c => c.op === "prepare" || c.op === "reprepare"), "the stack is prepared at the new base");
});

test("A1: an incomplete batch that already has expected trees is left for a later step", async t => {
  const f = fixture(t);
  const { entries, batch } = seedIncompleteBatch(f, [707, 708]);
  const trees = entries.map(e => ({ entry_id: e.id, expected_tree: `tree-${e.id}` }));
  assert.equal(f.p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, f.clock.now()), true);
  seedRunningLock(f);
  const fake = fakeStack("recover-base");
  const result = await callQueueNext(f, { labels: async () => [], stack: fake.stack });

  assert.equal(result.entry, null);
  assert.equal("batch_id" in result, false);
  assert.equal(fake.calls.length, 0, "a batch with complete expected trees is not re-prepared");
});

function seedBuiltBatch(f: ReturnType<typeof fixture>, prs: readonly number[], opts: { baseTree?: string } = {}): { entries: QueueEntry[]; batch: MergeQueueBatch } {
  const { entries, batch } = seedIncompleteBatch(f, prs, { stackWorktree: "/tmp/built-merge-queue-stack", ...opts });
  const trees = entries.map(e => ({ entry_id: e.id, expected_tree: `tree-${e.id}` }));
  assert.equal(f.p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, f.clock.now()), true);
  return { entries, batch: f.p.store.mergeQueue.batches.readOpen({ id: batch.id })! };
}

test("#392: a built batch whose drain died before QA is handed back to the next drain", async t => {
  const f = fixture(t);
  const { entries, batch } = seedBuiltBatch(f, [721, 722]);
  for (const entry of entries) assert.equal(f.p.store.mergeQueue.batches.attachReviewRun(batch.id, entry.id, `review-${entry.id}`, f.clock.now()), true);
  seedRunningLock(f);
  const fake = fakeStack("recover-base");
  fake.markExists("recover-base");
  const result = await callQueueNext(f, { labels: async () => [], stack: fake.stack });

  assert.equal(result.batch_id, `batch-${batch.id}`, "the stranded batch is claimed again");
  assert.deepEqual(result.members?.map(m => m.pr), entries.map(e => e.pr));
  assert.equal(result.stack_worktree, "/tmp/built-merge-queue-stack");
  assert.ok(fake.calls.some(c => c.op === "reprepare"), "the existing stack is reprepared on current main");
  assert.equal(fake.calls.some(c => c.op === "prepare"), false);
  const reopened = f.p.store.mergeQueue.batches.readOpen({ id: batch.id });
  assert.deepEqual(reopened?.members.map(m => m.expected_tree), entries.map(e => `tree-${e.id}`));
  assert.equal(reopened?.resolve_cursor, undefined, "the recovery cursor is released");
  assert.deepEqual(reopened?.members.map(m => m.review_run_id), entries.map(e => `review-${e.id}`), "an unchanged base keeps the approvals");
  assert.equal(f.p.store.mergeQueue.batches.listOpen().length, 1, "no second batch is opened");
});

test("#392: a built batch whose base fell behind main is restacked on the new main", async t => {
  const f = fixture(t);
  const { entries, batch } = seedBuiltBatch(f, [723, 724]);
  for (const entry of entries) assert.equal(f.p.store.mergeQueue.batches.attachReviewRun(batch.id, entry.id, `review-${entry.id}`, f.clock.now()), true);
  seedRunningLock(f);
  const fake = fakeStack("moved-main");
  fake.markExists("recover-base");
  const result = await callQueueNext(f, { labels: async () => [], stack: fake.stack });

  assert.equal(result.batch_id, `batch-${batch.id}`);
  assert.equal(f.p.store.mergeQueue.batches.readOpen({ id: batch.id })?.base_tree, "moved-main");
  assert.ok(fake.calls.some(c => c.op === "apply"), "the members are reapplied on the new base");
  assert.deepEqual(f.p.store.mergeQueue.batches.readOpen({ id: batch.id })?.members.map(m => m.review_run_id), [undefined, undefined],
    "approvals of the old stack are cleared so each member is reviewed again");
});

test("#392: a built batch with an attached QA run is not handed back", async t => {
  const f = fixture(t);
  const { entries, batch } = seedBuiltBatch(f, [725, 726]);
  const trees = entries.map(e => ({ entry_id: e.id, expected_tree: `tree-${e.id}` }));
  assert.equal(f.p.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-attached", f.clock.now()), true);
  seedRunningLock(f);
  const fake = fakeStack("recover-base");
  const result = await callQueueNext(f, { labels: async () => [], stack: fake.stack });

  assert.equal(result.entry, null);
  assert.equal("batch_id" in result, false, "the continuation owns a batch whose QA is recorded");
  assert.equal(fake.calls.length, 0);
});

test("#392: a built batch with a live QA run for its attempt is not handed back", async t => {
  const f = fixture(t);
  const { batch } = seedBuiltBatch(f, [727, 728]);
  f.p.store.insertRun({
    id: "qa-in-flight", role: "qa", requested_tier: "t", label: "", brief_path: "b",
    tags: { queue_batch_id: String(batch.id), queue_attempt: batchAttemptFingerprint(batch) },
    checkout: "/tmp/built-merge-queue-stack", cwd: "/tmp/built-merge-queue-stack", timeout_s: 60, created_at: 1, status: "running",
  });
  seedRunningLock(f);
  const fake = fakeStack("recover-base");
  const result = await callQueueNext(f, { labels: async () => [], stack: fake.stack });

  assert.equal(result.entry, null);
  assert.equal("batch_id" in result, false, "a QA launch still in flight is not duplicated");
  assert.equal(fake.calls.length, 0);
});

test("A1: an overlapping recovery of the same incomplete batch takes one owner", async t => {
  const f = fixture(t);
  const { batch } = seedIncompleteBatch(f, [709, 710]);
  seedRunningLock(f);
  const fake = fakeStack("recover-base");
  const gate = fake.block();
  const firstPromise = callQueueNext(f, { labels: async () => [], stack: fake.stack });
  await new Promise(resolve => setTimeout(resolve, 10));

  assert.equal(f.p.store.mergeQueue.batches.readOpen({ id: batch.id })?.resolve_cursor?.startsWith("recover:"), true);
  const second = await callQueueNext(f, { labels: async () => [], stack: fake.stack });
  assert.equal(second.entry, null);
  assert.equal("batch_id" in second, false);
  assert.equal(fake.calls.length, 0);
  assert.equal(f.p.store.mergeQueue.lock()?.heartbeat_at, f.clock.now(), "the heartbeat still advances during recovery");

  gate.resolve();
  const first = await firstPromise;
  assert.equal(first.batch_id, `batch-${batch.id}`);
  assert.equal(fake.calls.filter(c => c.op === "prepare" || c.op === "reprepare").length, 1, "the stack method ran once");
  assert.equal(f.p.store.mergeQueue.batches.readOpen({ id: batch.id })?.resolve_cursor, undefined);
  assert.equal(f.p.store.mergeQueue.batches.listOpen().length, 1, "one open batch");
});

test("A1: recovery refuses to steal a live token owned by another process", async t => {
  const f = fixture(t);
  const { batch } = seedIncompleteBatch(f, [711, 712]);
  seedRunningLock(f);
  assert.equal(f.p.store.mergeQueue.batches.setResolveCursor(batch.id, "recover:other-run:3:424242:other-epoch:other-nonce", f.clock.now()), true);
  const fake = fakeStack("recover-base");
  let probedPid: number | undefined;

  await assert.rejects(callQueueNext(f, {
    stack: fake.stack,
    processAlive: async pid => { probedPid = pid; return true; },
  }), /resolver.*alive|active resolver/i);
  assert.equal(probedPid, 424242);
  assert.equal(fake.calls.length, 0, "a live owner's stack is not touched");
  assert.equal(f.p.store.mergeQueue.batches.readOpen({ id: batch.id })?.resolve_cursor,
    "recover:other-run:3:424242:other-epoch:other-nonce");
});

// --- Review fix (#363): queueNext fetches origin before the initial mainTree read ---

function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function commitOn(cwd: string, file: string, contents: string, message: string): void {
  writeFileSync(join(cwd, file), contents);
  sh(cwd, "add", ".");
  sh(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", message);
}

test("queueNext (claim path) fetches origin so an advanced remote main becomes the stack base", async t => {
  const f = fixture(t);
  const repo = f.p.root;
  sh(repo, "branch", "-M", "main");
  const origin = tempDir("ops-fetch-origin-");
  sh(origin, "init", "-q", "--bare");
  sh(repo, "remote", "add", "origin", origin);
  sh(repo, "push", "-q", "origin", "main");
  mkdirSync(join(repo, ".maestro", "worktrees"), { recursive: true });

  // An external push advances the bare origin's main independently of this checkout, so the
  // local `refs/remotes/origin/main` recorded by the push above is now stale.
  const external = tempDir("ops-fetch-external-");
  execFileSync("git", ["clone", "-q", "--branch", "main", origin, external]);
  commitOn(external, "external.txt", "external\n", "external advance");
  sh(external, "push", "-q", "origin", "HEAD:main");
  const advancedTree = sh(external, "rev-parse", "HEAD^{tree}");
  assert.notEqual(sh(repo, "rev-parse", "origin/main^{tree}"), advancedTree, "the local origin/main ref must still be stale before the claim");

  const entries = [0, 1].map(i => {
    const pr = 601 + i;
    const branch = `fetch-claim-b${i}`;
    const worktree = join(repo, ".maestro", "worktrees", `fetch-claim-owner-${i}`);
    sh(repo, "worktree", "add", "-qb", branch, worktree);
    commitOn(worktree, `change-${i}.txt`, `${pr}\n`, `change ${pr}`);
    seedPr(f, pr, branch);
    return f.p.store.mergeQueue.insert({ pr, branch, worktree, report_to: "owner", enqueued_at: i + 1, state: "queued", updated_at: i + 1 });
  });
  f.p.store.mergeQueue.setLock({
    heartbeat_at: f.clock.now(), generation: 1, state: "running", driver_id: "driver", run_id: "queue-session",
    run_allowlist: [f.p.root, ...entries.map(e => e.worktree)],
  });

  const result = await callQueueNext(f, { labels: async () => [] });

  assert.ok(result.batch_id, "a two-entry window claims a batch");
  assert.deepEqual(result.members?.map(m => m.pr), entries.map(e => e.pr));
  const numericId = Number(result.batch_id!.replace(/^batch-/, ""));
  const batch = f.p.store.mergeQueue.batches.readOpen({ id: numericId });
  assert.equal(batch?.base_tree, advancedTree, "the claim must fetch and use the new remote tree, not the stale cached ref");
});

test("queueNext (A1 recovery) fetches an absent origin/main instead of failing", async t => {
  const f = fixture(t);
  const repo = f.p.root;
  sh(repo, "branch", "-M", "main");
  mkdirSync(join(repo, ".maestro", "worktrees"), { recursive: true });
  const origin = tempDir("ops-fetch-origin2-");
  sh(origin, "init", "-q", "--bare");
  sh(repo, "remote", "add", "origin", origin);

  // Populate the bare origin from a separate clone so this checkout never pushes to it directly.
  const seed = tempDir("ops-fetch-seed-");
  execFileSync("git", ["clone", "-q", origin, seed]);
  commitOn(seed, "seed.txt", "seed\n", "seed");
  sh(seed, "push", "-q", "origin", "HEAD:main");
  const remoteTree = sh(seed, "rev-parse", "HEAD^{tree}");

  // Fetch once to pull the objects so the owner branches below share history with origin/main,
  // then delete the local tracking ref to simulate "never fetched" before the claim.
  sh(repo, "fetch", "-q", "origin", "main");
  sh(repo, "update-ref", "-d", "refs/remotes/origin/main");
  assert.throws(() => sh(repo, "rev-parse", "--verify", "origin/main^{tree}"));

  const entries = [0, 1].map(i => {
    const pr = 611 + i;
    const branch = `fetch-recover-b${i}`;
    const worktree = join(repo, ".maestro", "worktrees", `fetch-recover-owner-${i}`);
    sh(repo, "worktree", "add", "-qb", branch, worktree, "FETCH_HEAD");
    commitOn(worktree, `change-${i}.txt`, `${pr}\n`, `change ${pr}`);
    seedPr(f, pr, branch);
    return f.p.store.mergeQueue.insert({ pr, branch, worktree, report_to: "owner", enqueued_at: i + 1, state: "integrating", updated_at: i + 1 });
  });
  const batch = f.p.store.mergeQueue.batches.open({
    base_tree: "stale-recover-base", entry_ids: entries.map(e => e.id), at: f.clock.now(),
  });
  f.p.store.mergeQueue.setLock({
    heartbeat_at: f.clock.now(), generation: 1, state: "running", driver_id: "driver", run_id: "queue-session",
    run_allowlist: [f.p.root, ...entries.map(e => e.worktree)],
  });

  const result = await callQueueNext(f, { labels: async () => [] });

  assert.equal(result.batch_id, `batch-${batch.id}`);
  const reopened = f.p.store.mergeQueue.batches.readOpen({ id: batch.id });
  assert.equal(reopened?.base_tree, remoteTree, "recovery must fetch origin/main and advance the base to it rather than failing");
});

// #395: a stale heartbeat on a confirmed-alive driver is a busy driver, not a hung one. Telling
// controllers to resume it could start a competing driver.
test("#395: wait never advises merge_queue_resume while the driver process is alive", async t => {
  const f = fixture(t);
  f.p.store.mergeQueue.insert({ pr: 395, branch: "b395", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  f.p.store.insertRun({
    id: "qa-bisect-395", role: "qa", requested_tier: "sonnet", label: "qa", tags: { queue_batch_id: "38" },
    brief_path: "qa.md", checkout: f.p.root, cwd: f.p.root, timeout_s: 3600, created_at: f.clock.now(), status: "running",
  });
  f.p.store.mergeQueue.setLock({ heartbeat_at: f.clock.now(), state: "running", generation: 543, driver_id: "driver-395",
    driver_pid: process.pid, driver_start: procStart(process.pid)! });
  f.clock.advance(DRIVER_STALE_HEARTBEAT_MS + 1);
  const result = await queueWait(f, 395, 0);
  assert.equal(result.pending, true);
  assert.equal(result.driver?.status, "busy");
  assert.match(result.driver?.diagnostic ?? "", /qa-bisect-395/);
  assert.doesNotMatch(JSON.stringify(result.driver), /(?<!not )run merge_queue_resume|maestro queue resume/);
  assert.match(result.driver?.next_step ?? "", /do not run merge_queue_resume/);
  const health = (await queueStatus(f.ctx)).driver;
  assert.equal(health.state, "busy");
  assert.doesNotMatch(JSON.stringify(health), /(?<!not )run merge_queue_resume|maestro queue resume/);
  assert.equal(f.p.store.mergeQueue.lock()?.generation, 543, "no competing driver is claimed");
});

// #408: a run row left `running` after its worker exited (its waiter died with the host) is not a
// live queue run: `status` reports it ended, so the queue's own checks must too.
function endedButUnconcluded(f: ReturnType<typeof fixture>, id: string, tags: Record<string, string>): void {
  f.p.store.insertRun({
    id, role: "qa", requested_tier: "sonnet", label: "qa", tags,
    brief_path: "qa.md", checkout: f.p.root, cwd: f.p.root, timeout_s: 3600, created_at: f.clock.now(), status: "running",
  });
  f.p.store.insertAttempt({ run_id: id, n: 1, tier: "sonnet", runtime: "claude", model: "m", argv: [], env: {}, mux: "none", log_path: "/dev/null" });
  f.p.store.casAttempt(id, 1, {}, { launched_at: 1, pid: 999_999, exit_code: 0, ended_at: 2 });
}

test("#408: a busy driver's diagnostic does not name a queue run whose worker already exited", async t => {
  const f = fixture(t);
  f.p.store.mergeQueue.insert({ pr: 1597, branch: "b1597", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "integrating", updated_at: 1 });
  f.p.store.insertRun({
    id: "qa-live-408", role: "qa", requested_tier: "sonnet", label: "qa", tags: { queue_batch_id: "51" },
    brief_path: "qa.md", checkout: f.p.root, cwd: f.p.root, timeout_s: 3600, created_at: f.clock.now(), status: "running",
  });
  endedButUnconcluded(f, "qa-orphan-408", { queue_batch_id: "41" });
  f.p.store.mergeQueue.setLock({ heartbeat_at: f.clock.now(), state: "running", generation: 601, driver_id: "driver-408",
    driver_pid: process.pid, driver_start: procStart(process.pid)! });
  f.clock.advance(DRIVER_STALE_HEARTBEAT_MS + 1);
  const health = (await queueStatus(f.ctx)).driver;
  assert.equal(health.state, "busy");
  assert.match(health.reason ?? "", /qa-live-408/);
  assert.doesNotMatch(health.reason ?? "", /qa-orphan-408/);
});

test("#408: a built batch whose tagged QA run already exited unconcluded is handed back, not held forever", async t => {
  const f = fixture(t);
  const { entries, batch } = seedBuiltBatch(f, [729, 730]);
  for (const entry of entries) assert.equal(f.p.store.mergeQueue.batches.attachReviewRun(batch.id, entry.id, `review-${entry.id}`, f.clock.now()), true);
  endedButUnconcluded(f, "qa-exited-408", { queue_batch_id: String(batch.id), queue_attempt: batchAttemptFingerprint(batch) });
  seedRunningLock(f);
  const fake = fakeStack("recover-base");
  fake.markExists("recover-base");
  const result = await callQueueNext(f, { labels: async () => [], stack: fake.stack });
  assert.equal(result.batch_id, `batch-${batch.id}`, "the stranded batch is claimed again");
});

function stalledRemovalLock(f: ReturnType<typeof fixture>): void {
  f.p.store.mergeQueue.setLock({
    state: "running", generation: 1, heartbeat_at: f.clock.now(),
    stalled_reason: "removal cannot finish", stalled_at: f.clock.now(),
  });
}

test("#426: queueDequeue of another member succeeds while a pending removal cannot finish", async t => {
  const f = fixture(t);
  seedPr(f, 4262);
  const removed = f.p.store.mergeQueue.insert({ pr: 4261, branch: "removed", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const target = f.p.store.mergeQueue.insert({ pr: 4262, branch: "target", worktree: f.p.root, report_to: "owner", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const keeper = f.p.store.mergeQueue.insert({ pr: 4263, branch: "keeper", worktree: f.p.root, report_to: "owner", enqueued_at: 3, state: "integrating", updated_at: 3 });
  const batch = f.p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [removed.id, target.id, keeper.id], at: 4 });
  assert.equal(f.p.store.mergeQueue.cas(removed.id, { state: "integrating" }, { state: "dequeued", updated_at: 5 }), true);
  assert.equal(f.p.store.mergeQueue.batches.removeMember(batch.id, removed.id, 5), true);
  assert.equal(f.p.store.mergeQueue.batches.invalidateRemovedStack(batch.id, removed.id, 5), true);
  stalledRemovalLock(f);
  const result = await queueDequeue(f.ctx, { pr: 4262, cwd: f.p.root, bin: f.fake.bin }, { processAlive: async () => false });
  assert.equal(result.entry.id, target.id);
  assert.equal(result.entry.state, "dequeued");
  assert.equal(f.p.store.mergeQueue.get(keeper.id)?.state, "integrating");
  assert.equal(f.p.store.mergeQueue.batches.readOpen({ id: batch.id })?.removal_entry_id, target.id);
});

test("#426: queueDequeue throws when a pending removal leaves the entry in place", async t => {
  const f = fixture(t);
  seedPr(f, 4264);
  const blocked = f.p.store.mergeQueue.insert({ pr: 4264, branch: "blocked", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const other = f.p.store.mergeQueue.insert({ pr: 4265, branch: "other", worktree: f.p.root, report_to: "owner", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const batch = f.p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [blocked.id, other.id], at: 3 });
  mkdirSync(join(f.p.root, ".maestro", "worktrees"), { recursive: true });
  assert.equal(f.p.store.mergeQueue.batches.invalidateRemovedStack(batch.id, blocked.id, 4), true);
  stalledRemovalLock(f);
  await assert.rejects(
    queueDequeue(f.ctx, { pr: 4264, cwd: f.p.root, bin: f.fake.bin }, { processAlive: async () => false }),
    (error: unknown) => error instanceof UsageError
      && error.message === `merge queue: cannot dequeue pr 4264: batch ${batch.id} has a pending removal that cannot finish: checkout base base: stack for batch ${batch.id} is not prepared at this base`,
  );
  assert.equal(f.p.store.mergeQueue.get(blocked.id)?.state, "integrating");
  assert.equal(f.p.store.mergeQueue.get(other.id)?.state, "integrating");
});

// --- T505 S3/S9: features.merge_queue disable guard and promoteIfMerged re-kick ---

function withFeatureFlags(f: ReturnType<typeof fixture>, flags: Partial<Record<"merge_queue" | "auto_merge", boolean>>) {
  (f.ctx.cfg as unknown as { featureFlags: Record<string, boolean> }).featureFlags = { merge_queue: true, auto_merge: true, ...flags };
  return f.ctx;
}

test("T505 S19: queueEnqueue runs its ordinary logic (never disabled) when config.yml has no features: key at all", async t => {
  const f = fixture(t);
  assert.equal((f.ctx.cfg as unknown as { featureFlags?: { merge_queue?: boolean } }).featureFlags?.merge_queue, true,
    "this fixture's config has no features: block, so merge_queue resolves to its default of true");
  seedPr(f, 1);
  const result = await queueEnqueue(f.ctx, { cwd: f.p.root, reportTo: "controller", bin: f.fake.bin }) as unknown as { disabled?: true; entry?: { state: string } };
  assert.equal(result.disabled, undefined);
  assert.equal(result.entry?.state, "queued");
});

test("T505 S3: queueEnqueue returns disabled+next_step and never touches the store when features.merge_queue is false", async t => {
  const f = fixture(t);
  seedPr(f, 1);
  const ctx = withFeatureFlags(f, { merge_queue: false });
  const before = f.p.store.mergeQueue.list({ all: true });
  const result = await queueEnqueue(ctx, { cwd: f.p.root, reportTo: "controller", bin: f.fake.bin }) as unknown as { disabled?: true; next_step?: string };
  assert.equal(result.disabled, true);
  assert.equal(typeof result.next_step, "string");
  assert.deepEqual(f.p.store.mergeQueue.list({ all: true }), before, "a disabled enqueue must not insert or claim anything");
  assert.equal(f.p.store.mergeQueue.lock(), undefined, "a disabled enqueue must never claim the driver lock");
});

test("T505 S3: queueDequeue returns disabled+next_step and leaves the entry untouched when features.merge_queue is false", async t => {
  const f = fixture(t);
  seedPr(f, 2);
  const entry = f.p.store.mergeQueue.insert({ pr: 2, branch: "b2", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "queued", updated_at: 1 });
  const ctx = withFeatureFlags(f, { merge_queue: false });
  const result = await queueDequeue(ctx, { cwd: f.p.root, bin: f.fake.bin }) as unknown as { disabled?: true; next_step?: string };
  assert.equal(result.disabled, true);
  assert.equal(typeof result.next_step, "string");
  assert.equal(f.p.store.mergeQueue.get(entry.id)?.state, "queued", "a disabled dequeue must not change entry state");
});

test("T505 S3: queueNext stops a running drain without changing rows, batches, or lock when disabled", async t => {
  const f = fixture(t);
  seedPr(f, 21, "b21"); seedPr(f, 22, "b22");
  f.p.store.mergeQueue.insert({ pr: 21, branch: "b21", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "queued", updated_at: 1 });
  f.p.store.mergeQueue.insert({ pr: 22, branch: "b22", worktree: f.p.root, report_to: "owner", enqueued_at: 2, state: "queued", updated_at: 2 });
  seedRunningLock(f);
  const rows = f.p.store.mergeQueue.list({ all: true });
  const batches = f.p.store.mergeQueue.batches.listOpen();
  const lock = f.p.store.mergeQueue.lock();
  const ctx = withFeatureFlags(f, { merge_queue: false });

  const result = await queueNext(ctx, { session: "queue-session", bin: f.fake.bin }, { labels: async () => [], stack: fakeStack("base").stack });
  assert.deepEqual(result, { disabled: true, next_step: QUEUE_DISABLED_NEXT_STEP });
  assert.deepEqual(f.p.store.mergeQueue.list({ all: true }), rows);
  assert.deepEqual(f.p.store.mergeQueue.batches.listOpen(), batches);
  assert.deepEqual(f.p.store.mergeQueue.lock(), lock);
});

test("T505 S3: queueWait returns disabled+next_step without sleeping or claiming the lock when features.merge_queue is false", async t => {
  const f = fixture(t);
  f.p.store.mergeQueue.insert({ pr: 3, branch: "b3", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "queued", updated_at: 1 });
  withFeatureFlags(f, { merge_queue: false });
  const waited = await queueWait(f, 3, 30);
  assert.equal((waited as unknown as { disabled?: true }).disabled, true);
  assert.equal(typeof (waited as unknown as { next_step?: string }).next_step, "string");
  assert.equal(f.p.store.mergeQueue.lock(), undefined);
});

test("T505 S9 case 4: promoteIfMerged transitions to merged, closes the batch, and re-kicks a blocked queued entry", async t => {
  const f = fixture(t);
  const awaiting = f.p.store.mergeQueue.insert({ pr: 9, branch: "b9", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "awaiting_human_merge" as QueueState, updated_at: 1 });
  const batch = f.p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [awaiting.id], at: 2 });
  const blocked = f.p.store.mergeQueue.insert({ pr: 10, branch: "b10", worktree: f.p.root, report_to: "owner", enqueued_at: 3, state: "queued", updated_at: 3 });
  seedPr(f, 9, "b9");
  f.fake.set({ pulls: (f.fake.state().pulls ?? []).map(p => p.number === 9 ? { ...p, state: "closed", merged: true, mergeSha: "merge-sha-9" } : p) });

  // promoteIfMerged re-kicks ensureQueueDriver(ctx) with no deps injection seam, so to observe a
  // real (non-"manual") claim we swap in a minimal "herdr"-named mux: ensureQueueDriver only skips
  // its own real spawnDriver for a resolved workspace under mux name "herdr" (driver.ts), and this
  // fake never spawns a process, it just hands back an opaque pane ref.
  let hostCalls = 0;
  const fakeMux: Multiplexer = {
    name: "herdr",
    capabilities: new Set(),
    async host() { hostCalls++; return { fake_pane: true }; },
    async alive() { return true; },
    async close() { return "closed" as const; },
    async label() {},
    async findWorkspaceForCwd() { return { session: null, workspace: "fake-ws" }; },
  };
  f.ctx.mux = fakeMux;

  const promoteIfMerged = (queueOps as unknown as { promoteIfMerged?: (ctx: typeof f.ctx, entry: QueueEntry) => Promise<QueueEntry> }).promoteIfMerged;
  assert.equal(typeof promoteIfMerged, "function", "T505 promoteIfMerged is not implemented");
  const promoted = await promoteIfMerged!(f.ctx, f.p.store.mergeQueue.get(awaiting.id)!);
  assert.equal(promoted.state, "merged");
  assert.equal(promoted.merge_sha, "merge-sha-9");
  assert.equal(f.p.store.mergeQueue.batches.readOpen({ id: batch.id }), undefined, "the entry's batch must be closed via closeTerminal once it promotes");
  assert.equal(hostCalls, 1, "ensureQueueDriver must actually re-kick (host a driver), not take the manual/no-op branch");
  const lock = f.p.store.mergeQueue.lock();
  assert.ok(lock && lock.state !== undefined && !("stalled_reason" in lock && lock.stalled_reason), "the driver must be re-kicked, not refused by a stale stalled_reason");
  assert.equal(f.p.store.mergeQueue.get(blocked.id)?.state, "queued", "the blocked entry itself is not claimed by promoteIfMerged directly");
});

test("T505 S9: promoteIfMerged does not re-kick queued work behind another awaiting entry", async t => {
  const f = fixture(t);
  const a = f.p.store.mergeQueue.insert({ pr: 9, branch: "b9", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "awaiting_human_merge" as QueueState, updated_at: 1 });
  f.p.store.mergeQueue.insert({ pr: 10, branch: "b10", worktree: f.p.root, report_to: "owner", enqueued_at: 2, state: "awaiting_human_merge" as QueueState, updated_at: 2 });
  f.p.store.mergeQueue.insert({ pr: 11, branch: "b11", worktree: f.p.root, report_to: "owner", enqueued_at: 3, state: "queued", updated_at: 3 });
  seedPr(f, 9, "b9");
  f.fake.set({ pulls: (f.fake.state().pulls ?? []).map(p => p.number === 9 ? { ...p, state: "closed", merged: true, mergeSha: "sha" } : p) });
  let hostCalls = 0;
  f.ctx.mux = { name: "herdr", capabilities: new Set(), async host() { hostCalls++; return { fake_pane: true }; }, async alive() { return true; }, async close() { return "closed" as const; }, async label() {}, async findWorkspaceForCwd() { return { session: null, workspace: "fake-ws" }; } };
  const promote = (queueOps as unknown as { promoteIfMerged: (ctx: typeof f.ctx, entry: QueueEntry) => Promise<QueueEntry> }).promoteIfMerged;
  await promote(f.ctx, f.p.store.mergeQueue.get(a.id)!);
  assert.equal(hostCalls, 0);
});

test("T505 S9: promoting a merged human-merge entry leaves a batch open while a sibling is non-terminal", async t => {
  const f = fixture(t);
  const awaiting = f.p.store.mergeQueue.insert({ pr: 19, branch: "b19", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "awaiting_human_merge" as QueueState, updated_at: 1 });
  const sibling = f.p.store.mergeQueue.insert({ pr: 20, branch: "b20", worktree: f.p.root, report_to: "owner", enqueued_at: 2, state: "integrating" as QueueState, updated_at: 2 });
  const batch = f.p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [awaiting.id, sibling.id], at: 3 });
  seedPr(f, 19, "b19");
  f.fake.set({ pulls: (f.fake.state().pulls ?? []).map(p => p.number === 19 ? { ...p, state: "closed", merged: true, mergeSha: "merge-sha-19" } : p) });
  const promoteIfMerged = (queueOps as unknown as { promoteIfMerged?: (ctx: typeof f.ctx, entry: QueueEntry) => Promise<QueueEntry> }).promoteIfMerged!;

  const promoted = await promoteIfMerged(f.ctx, f.p.store.mergeQueue.get(awaiting.id)!);
  assert.equal(promoted.state, "merged");
  assert.ok(f.p.store.mergeQueue.batches.readOpen({ id: batch.id }));
  assert.equal(f.p.store.mergeQueue.get(sibling.id)?.state, "integrating");
});

test("T505 S9: queueNext returns no entry while a row is awaiting_human_merge, even with another row queued behind it", async t => {
  const f = fixture(t);
  seedPr(f, 11, "b11"); seedPr(f, 12, "b12");
  f.p.store.mergeQueue.insert({ pr: 11, branch: "b11", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "awaiting_human_merge" as QueueState, updated_at: 1 });
  const queued = f.p.store.mergeQueue.insert({ pr: 12, branch: "b12", worktree: f.p.root, report_to: "owner", enqueued_at: 2, state: "queued", updated_at: 2 });
  seedRunningLock(f);
  const result = await queueNext(f.ctx, { session: "queue-session", bin: f.fake.bin });
  assert.equal(result.entry, null, "an awaiting_human_merge head must block claimNext exactly like any other head-of-line block");
  assert.equal(f.p.store.mergeQueue.get(queued.id)?.state, "queued", "the row behind the awaiting entry must not be claimed");
});

test("T505 S9: merge_queue_wait/status report state awaiting_human_merge with the human hand-off next_step, and wait returns immediately", async t => {
  const f = fixture(t);
  seedPr(f, 13, "b13");
  const entry = f.p.store.mergeQueue.insert({ pr: 13, branch: "b13", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "awaiting_human_merge" as QueueState, updated_at: 1 });
  const start = f.clock.now();
  // Bounded so unimplemented code (no awaiting_human_merge branch, so `ctx.now() >= deadline` never
  // trips against the fake clock) fails this test fast instead of hanging the whole suite.
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("T505 queueWait did not return immediately for awaiting_human_merge (not implemented)")), 2000));
  const waited = await Promise.race([queueWait(f, 13, 30), timeout]);
  assert.equal(f.clock.now(), start, "an awaiting_human_merge entry must return immediately, never sleep toward the deadline");
  assert.equal(waited.state, "awaiting_human_merge");
  assert.equal(waited.next_step, `ready for human merge; wait with pr_watch {until: "merged"}`);

  const status = await queueStatus(f.ctx);
  const row = status.entries.find(e => e.id === entry.id) as unknown as { state: string; next_step?: string } | undefined;
  assert.equal(row?.state, "awaiting_human_merge");
  assert.equal(row?.next_step, `ready for human merge; wait with pr_watch {until: "merged"}`);
});

test("#426: a refused batch dequeue names the refusal reason", async t => {
  const f = fixture(t);
  seedPr(f, 4266);
  const held = f.p.store.mergeQueue.insert({ pr: 4266, branch: "held", worktree: f.p.root, report_to: "owner", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const kept = f.p.store.mergeQueue.insert({ pr: 4267, branch: "kept", worktree: f.p.root, report_to: "owner", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const batch = f.p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [held.id, kept.id], at: 3 });
  assert.equal(f.p.store.mergeQueue.batches.recordIncident({
    batchId: batch.id, entryId: held.id, landedPr: 4266, mergeSha: "sha", expectedTree: "tree", actualTree: "other",
    state: "confirmed_mismatch", drain: "stopped", nextStep: "inspect the incident", at: 4,
  }), true);
  stalledRemovalLock(f);
  await assert.rejects(
    queueDequeue(f.ctx, { pr: 4266, cwd: f.p.root, bin: f.fake.bin }, { processAlive: async () => false }),
    (error: unknown) => error instanceof UsageError
      && error.message === "merge queue: cannot move pr 4266 from integrating to dequeued: incident",
  );
  assert.equal(f.p.store.mergeQueue.get(held.id)?.state, "integrating");
});

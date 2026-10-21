import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { UsageError } from "../../src/dispatch/launch.ts";
import { ON_DECK, QUEUED } from "../../src/queue/labels.ts";
import { queueDequeue, queueEnqueue, queueNext, queueStatus, queueUpdate } from "../../src/queue/ops.ts";
import { writePr } from "../../src/pr/state.ts";
import { fakeGh } from "../helpers/fake-gh.ts";
import { CONFIG, commitInit, fakeClock, makeProject } from "../helpers/project.ts";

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

test("enqueue while running returns notify with the session name", async t => {
  const f = fixture(t);
  seedPr(f, 1);
  f.p.store.mergeQueue.setLock({ session: "queue-session", workspace: undefined, heartbeat_at: f.clock.now() });
  const result = await queueEnqueue(f.ctx, { cwd: f.p.root, reportTo: "controller", bin: f.fake.bin });
  assert.equal(result.queue.status, "running");
  assert.equal(result.notify, "queue-session");
});

test("next from a new session reconciles stale labels then claims", async t => {
  const f = fixture(t);
  seedPr(f, 1);
  f.fake.set({ pulls: [...(f.fake.state().pulls ?? []).filter(p => p.number !== 1), { number: 1, head: "main", base: "main", title: "t", body: "", state: "open", merged: false, sha: "sha", labels: [] }, { number: 99, head: "stale", base: "main", title: "s", body: "", state: "open", merged: false, sha: "s", labels: [QUEUED, ON_DECK] }] });
  await queueEnqueue(f.ctx, { cwd: f.p.root, reportTo: "controller", bin: f.fake.bin });
  const result = await queueNext(f.ctx, { session: "queue-session", bin: f.fake.bin });
  assert.equal(result.entry?.pr, 1);
  assert.equal(result.entry?.state, "integrating");
  assert.ok(result.reconciled !== undefined);
  assert.deepEqual(f.fake.state().pulls?.find(p => p.number === 99)?.labels, []);
  assert.deepEqual(f.fake.state().pulls?.find(p => p.number === 1)?.labels, [QUEUED, ON_DECK]);
  const lock = f.p.store.mergeQueue.lock();
  assert.equal(lock?.session, "queue-session");

  const second = await queueNext(f.ctx, { session: "queue-session", bin: f.fake.bin });
  assert.equal(second.entry, null);
  assert.equal(second.reconciled, undefined);
});

test("next from a new session resets a stale active entry and claims it", async t => {
  const f = fixture(t);
  seedPr(f, 1);
  const inserted = f.p.store.mergeQueue.insert({
    pr: 1, branch: "main", worktree: f.p.root, report_to: "controller",
    enqueued_at: f.clock.now(), state: "testing", updated_at: f.clock.now(),
  });
  const result = await queueNext(f.ctx, { session: "queue-session", bin: f.fake.bin });
  assert.equal(result.entry?.id, inserted.id);
  assert.equal(result.entry?.state, "integrating");
});

test("next still claims when the label search fails", async t => {
  const f = fixture(t);
  seedPr(f, 1);
  await queueEnqueue(f.ctx, { cwd: f.p.root, reportTo: "controller", bin: f.fake.bin });
  f.fake.set({ failOnce: { path: "search/issues", stderr: "gh: Forbidden (HTTP 403)", exit: 1 } });
  const result = await queueNext(f.ctx, { session: "queue-session", bin: f.fake.bin });
  assert.equal(result.entry?.pr, 1);
  assert.equal(result.entry?.state, "integrating");
  assert.ok(result.warnings.some(w => w.startsWith("reconcile:")));
});

test("update merged removes on-deck and keeps merge-queue", async t => {
  const f = fixture(t);
  seedPr(f, 1);
  await queueEnqueue(f.ctx, { cwd: f.p.root, reportTo: "controller", bin: f.fake.bin });
  await queueNext(f.ctx, { session: "queue-session", bin: f.fake.bin });
  await queueUpdate(f.ctx, { pr: 1, state: "reviewing", session: "queue-session", bin: f.fake.bin });
  await queueUpdate(f.ctx, { pr: 1, state: "merging", session: "queue-session", bin: f.fake.bin });
  const result = await queueUpdate(f.ctx, { pr: 1, state: "merged", session: "queue-session", bin: f.fake.bin });
  assert.equal(result.entry.state, "merged");
  assert.deepEqual(f.fake.state().pulls?.find(p => p.number === 1)?.labels, [QUEUED]);
  const lock = f.p.store.mergeQueue.lock();
  assert.equal(lock?.session, "queue-session");
});

test("dequeue of the cwd's PR removes both labels", async t => {
  const f = fixture(t);
  seedPr(f, 1);
  await queueEnqueue(f.ctx, { cwd: f.p.root, reportTo: "controller", bin: f.fake.bin });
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
  const status = queueStatus(f.ctx);
  assert.equal(status.entries.length, 1);
  assert.equal(status.entries[0]!.pr, 1);
  assert.ok(status.lock !== null);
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

test("next from a new session warns when resetting a stale entry loses a race", async t => {
  const f = fixture(t);
  seedPr(f, 1);
  seedEntry(f, "integrating");
  const result = await queueNext(losingCas(f), { session: "queue-session", bin: f.fake.bin });
  assert.equal(result.entry, null);
  assert.ok(result.warnings.some(w => w.startsWith("reset: ")), result.warnings.join("\n"));
});

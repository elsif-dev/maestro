import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../../src/store/sqlite.ts";
import type { QueueEntry } from "../../src/store/store.ts";

function tmpDb(): string { return join(mkdtempSync(join(tmpdir(), "maestro-merge-queue-")), "db.sqlite"); }

function entry(pr: number, enqueued_at: number): Omit<QueueEntry, "id"> {
  return { pr, branch: `b${pr}`, worktree: `/w/${pr}`, report_to: "controller", enqueued_at, state: "queued", updated_at: enqueued_at };
}

test("insert then open returns the entry", () => {
  const store = openStore(tmpDb());
  const created = store.mergeQueue.insert(entry(1, 100));
  assert.equal(created.pr, 1);
  assert.ok(created.id > 0);
  const found = store.mergeQueue.open(1);
  assert.deepEqual(found, created);
  store.close();
});

test("a second non-terminal entry for the same pr throws", () => {
  const store = openStore(tmpDb());
  store.mergeQueue.insert(entry(1, 100));
  assert.throws(() => store.mergeQueue.insert(entry(1, 200)));
  store.close();
});

test("a terminal entry does not block a new one for the same pr", () => {
  const store = openStore(tmpDb());
  const first = store.mergeQueue.insert(entry(1, 100));
  store.mergeQueue.cas(first.id, {}, { state: "merged" });
  const second = store.mergeQueue.insert(entry(1, 200));
  assert.notEqual(second.id, first.id);
  assert.equal(store.mergeQueue.open(1)?.id, second.id);
  store.close();
});

test("list orders by enqueued_at then id and hides terminal unless all", () => {
  const store = openStore(tmpDb());
  const a = store.mergeQueue.insert(entry(1, 200));
  const b = store.mergeQueue.insert(entry(2, 100));
  const c = store.mergeQueue.insert(entry(3, 300));
  store.mergeQueue.cas(c.id, {}, { state: "failed" });
  assert.deepEqual(store.mergeQueue.list({}).map((e) => e.id), [b.id, a.id]);
  assert.deepEqual(store.mergeQueue.list({ all: true }).map((e) => e.id), [b.id, a.id, c.id]);
  store.close();
});

test("cas honours where and leaves the row unchanged on mismatch", () => {
  const store = openStore(tmpDb());
  const created = store.mergeQueue.insert(entry(1, 100));
  assert.equal(store.mergeQueue.cas(created.id, { state: "integrating" }, { state: "testing" }), false);
  assert.equal(store.mergeQueue.get(created.id)?.state, "queued");
  assert.equal(store.mergeQueue.cas(created.id, { state: "queued" }, { state: "integrating" }), true);
  assert.equal(store.mergeQueue.get(created.id)?.state, "integrating");
  store.close();
});

test("cas writes NULL for an explicit null field", () => {
  const store = openStore(tmpDb());
  const created = store.mergeQueue.insert(entry(1, 100));
  store.mergeQueue.cas(created.id, {}, { reason: "conflict", tested_tree: "tree-abc" });
  assert.equal(store.mergeQueue.get(created.id)?.reason, "conflict");
  store.mergeQueue.cas(created.id, {}, { reason: null, tested_tree: null });
  assert.equal(store.mergeQueue.get(created.id)?.reason, undefined);
  assert.equal(store.mergeQueue.get(created.id)?.tested_tree, undefined);
  store.close();
});

test("setLock, lock and clearLock round-trip, including a null session", () => {
  const store = openStore(tmpDb());
  assert.equal(store.mergeQueue.lock(), undefined);
  store.mergeQueue.setLock({ workspace: "ws-1", heartbeat_at: 10 });
  assert.deepEqual(store.mergeQueue.lock(), { workspace: "ws-1", heartbeat_at: 10 });
  store.mergeQueue.setLock({ session: "queue-session", workspace: "ws-1", heartbeat_at: 20 });
  assert.deepEqual(store.mergeQueue.lock(), { session: "queue-session", workspace: "ws-1", heartbeat_at: 20 });
  store.mergeQueue.clearLock();
  assert.equal(store.mergeQueue.lock(), undefined);
  store.close();
});

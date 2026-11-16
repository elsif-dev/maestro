import assert from "node:assert/strict";
import { test } from "node:test";
import { claimBatch } from "../../src/queue/queue.ts";
import { openStore } from "../../src/store/sqlite.ts";
import { tempDir } from "../helpers/tmp.ts";
import { join } from "node:path";

const row = (n: number, at: number, worktree = `/tmp/owner-${n}`) => ({ pr: n, branch: `b${n}`, worktree, report_to: "owner", enqueued_at: at, state: "queued" as const, updated_at: at });

test("S1 claimBatch atomically persists FIFO membership and base tree across reopen", () => {
  const path = join(tempDir("batch-claim-"), "store.db");
  const store = openStore(path);
  const a = store.mergeQueue.insert(row(1, 1)), b = store.mergeQueue.insert(row(2, 2));
  const batch = claimBatch(store, 10, [a, b], "base-tree", [a.worktree, b.worktree]);
  assert.ok(batch);
  assert.deepEqual(batch.members.map(m => m.entry_id), [a.id, b.id]);
  assert.equal(batch.base_tree, "base-tree");
  store.close();
  const reopened = openStore(path);
  assert.deepEqual(reopened.mergeQueue.batches.readOpen({ id: batch.id })?.members.map(m => m.entry_id), [a.id, b.id]);
  reopened.close();
});

test("S1 sequential claims from separate stores exclude the second claim", () => {
  const path = join(tempDir("batch-race-"), "store.db");
  const store = openStore(path);
  const a = store.mergeQueue.insert(row(1, 1)), b = store.mergeQueue.insert(row(2, 2));
  const other = openStore(path);
  assert.ok(claimBatch(store, 10, [a, b], "base", [a.worktree, b.worktree]));
  assert.equal(claimBatch(other, 10, [a, b], "base", [a.worktree, b.worktree]), null);
  other.close();
  store.close();
});

test("S2 rejected stale, disallowed, active, or blocked claims leave queue and batches unchanged", () => {
  const store = openStore(join(tempDir("batch-reject-"), "store.db"));
  const a = store.mergeQueue.insert(row(1, 1)), b = store.mergeQueue.insert(row(2, 2));
  const before = () => ({ entries: store.mergeQueue.list({ all: true }), batches: store.mergeQueue.batches.listOpen() });
  const snapshot = before();
  assert.equal(claimBatch(store, 10, [b, a], "base", [a.worktree, b.worktree]), null);
  assert.deepEqual(before(), snapshot);
  assert.equal(claimBatch(store, 10, [a, b], "base", [a.worktree]), null);
  assert.deepEqual(before(), snapshot);
  store.mergeQueue.cas(a.id, { state: "queued" }, { state: "integrating" });
  assert.equal(claimBatch(store, 10, [a, b], "base", [a.worktree, b.worktree]), null);
  store.close();
});

test("S2 an unremoved bounced member blocks another FIFO claim", () => {
  const store = openStore(join(tempDir("batch-blocked-"), "store.db"));
  const old = store.mergeQueue.insert(row(1, 1));
  const a = store.mergeQueue.insert(row(2, 2)), b = store.mergeQueue.insert(row(3, 3));
  const open = store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [old.id], at: 4 });
  store.mergeQueue.cas(old.id, { state: "queued" }, { state: "bounced", reason: "dirty" });
  const before = store.mergeQueue.list({ all: true });
  assert.equal(claimBatch(store, 5, [a, b], "base-2", [a.worktree, b.worktree]), null);
  assert.deepEqual(store.mergeQueue.list({ all: true }), before);
  assert.equal(store.mergeQueue.batches.readOpen({ id: open.id })?.members[0]?.removed_at, undefined);
  store.close();
});

test("S2 non-FIFO prefix that skips the head makes no queue or batch changes", () => {
  const store = openStore(join(tempDir("batch-prefix-"), "store.db"));
  const rows = [store.mergeQueue.insert(row(1, 1)), store.mergeQueue.insert(row(2, 2)), store.mergeQueue.insert(row(3, 3))];
  const snapshot = () => ({ queue: store.mergeQueue.list({ all: true }), batches: store.mergeQueue.batches.listOpen() });
  const before = snapshot();
  assert.equal(claimBatch(store, 4, [rows[0]!, rows[2]!], "base", rows.map(r => r.worktree)), null);
  assert.deepEqual(snapshot(), before);
  store.close();
});

test("S2 a one or nine member window is rejected without writes", () => {
  for (const count of [1, 9]) {
    const store = openStore(join(tempDir("batch-size-"), "store.db"));
    const rows = Array.from({ length: count }, (_, i) => store.mergeQueue.insert(row(i + 1, i + 1)));
    const before = { queue: store.mergeQueue.list({ all: true }), batches: store.mergeQueue.batches.listOpen() };
    assert.equal(claimBatch(store, 20, rows, "base", rows.map(r => r.worktree)), null);
    assert.deepEqual({ queue: store.mergeQueue.list({ all: true }), batches: store.mergeQueue.batches.listOpen() }, before);
    store.close();
  }
});

test("S2 a disallowed owner worktree makes no queue or batch changes", () => {
  const store = openStore(join(tempDir("batch-allowlist-"), "store.db"));
  const a = store.mergeQueue.insert(row(1, 1)), b = store.mergeQueue.insert(row(2, 2));
  const before = { queue: store.mergeQueue.list({ all: true }), batches: store.mergeQueue.batches.listOpen() };
  assert.equal(claimBatch(store, 3, [a, b], "base", [a.worktree]), null);
  assert.deepEqual({ queue: store.mergeQueue.list({ all: true }), batches: store.mergeQueue.batches.listOpen() }, before);
  store.close();
});

test("S2 an active entry rejects a claim without changing queue or batches", () => {
  const store = openStore(join(tempDir("batch-active-"), "store.db"));
  const active = store.mergeQueue.insert(row(1, 1));
  const a = store.mergeQueue.insert(row(2, 2)), b = store.mergeQueue.insert(row(3, 3));
  store.mergeQueue.cas(active.id, { state: "queued" }, { state: "testing" });
  const before = { queue: store.mergeQueue.list({ all: true }), batches: store.mergeQueue.batches.listOpen() };
  assert.equal(claimBatch(store, 4, [a, b], "base", [a.worktree, b.worktree]), null);
  assert.deepEqual({ queue: store.mergeQueue.list({ all: true }), batches: store.mergeQueue.batches.listOpen() }, before);
  store.close();
});

test("S2 removed membership does not block the next claim", () => {
  const store = openStore(join(tempDir("batch-removed-"), "store.db"));
  const old = store.mergeQueue.insert(row(1, 1));
  const a = store.mergeQueue.insert(row(2, 2)), b = store.mergeQueue.insert(row(3, 3));
  const previous = store.mergeQueue.batches.open({ base_tree: "old-base", entry_ids: [old.id], at: 4 });
  assert.equal(store.mergeQueue.cas(old.id, { state: "queued" }, { state: "bounced", reason: "dirty" }), true);
  assert.equal(store.mergeQueue.batches.removeMember(previous.id, old.id, 5), true);
  const before = store.mergeQueue.list({ all: true });
  const claim = claimBatch(store, 6, [a, b], "new-base", [a.worktree, b.worktree]);
  assert.ok(claim);
  assert.deepEqual(store.mergeQueue.list({ all: true }).filter(e => e.id === old.id), before.filter(e => e.id === old.id));
  store.close();
});

test("batch-open store errors propagate and roll back member claims", () => {
  const store = openStore(join(tempDir("batch-open-error-"), "store.db"));
  const a = store.mergeQueue.insert(row(1, 1)), b = store.mergeQueue.insert(row(2, 2));
  const before = store.mergeQueue.list({ all: true });
  const open = store.mergeQueue.batches.open;
  store.mergeQueue.batches.open = () => { throw new Error("store failed"); };
  try {
    assert.throws(() => claimBatch(store, 3, [a, b], "base", [a.worktree, b.worktree]), /store failed/);
    assert.deepEqual(store.mergeQueue.list({ all: true }), before);
  } finally {
    store.mergeQueue.batches.open = open;
    store.close();
  }
});

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openStore } from "../../src/store/sqlite.ts";
import { tempDir } from "../helpers/tmp.ts";
import { join } from "node:path";

test("batch accessors conditionally set stack, replace exact trees, remove members and close empty", () => {
  const store = openStore(join(tempDir("batch-store-"), "store.db"));
  const a = store.mergeQueue.insert({ pr: 1, branch: "a", worktree: "/w/a", report_to: "o", enqueued_at: 1, state: "queued", updated_at: 1 });
  const b = store.mergeQueue.insert({ pr: 2, branch: "b", worktree: "/w/b", report_to: "o", enqueued_at: 2, state: "queued", updated_at: 2 });
  const batch = store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  assert.equal(store.mergeQueue.batches.setStack(batch.id, { stack_worktree: "/repo/.maestro/worktrees/merge-queue-stack-1", base_tree: "base", updated_at: 4 }), true);
  assert.equal(store.mergeQueue.batches.setExpectedTrees(batch.id, [{ entry_id: a.id, expected_tree: "tree-a" }, { entry_id: b.id, expected_tree: "tree-b" }], 5), true);
  assert.equal(store.mergeQueue.batches.setExpectedTrees(batch.id, [{ entry_id: a.id, expected_tree: "wrong" }], 6), false);
  assert.equal(store.mergeQueue.batches.removeMember(batch.id, a.id, 7), true);
  assert.equal(store.mergeQueue.batches.setExpectedTrees(batch.id, [{ entry_id: b.id, expected_tree: "tree-b2" }], 8), true);
  assert.equal(store.mergeQueue.batches.closeEmpty(batch.id, 9), false);
  assert.deepEqual(store.mergeQueue.batches.listOpen().map(x => x.id), [batch.id]);
  assert.equal(store.mergeQueue.batches.removeMember(batch.id, b.id, 10), true);
  assert.equal(store.mergeQueue.batches.closeEmpty(batch.id, 11), true);
  store.close();
});

test("all-bounced close records timestamps and duration", () => {
  const store = openStore(join(tempDir("batch-close-"), "store.db"));
  const a = store.mergeQueue.insert({ pr: 1, branch: "a", worktree: "/w/a", report_to: "o", enqueued_at: 1, state: "queued", updated_at: 1 });
  const batch = store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id], at: 100 });
  store.mergeQueue.batches.removeMember(batch.id, a.id, 125);
  assert.equal(store.mergeQueue.batches.closeEmpty(batch.id, 140), true);
  const closed = store.mergeQueue.batches.readOpen({ id: batch.id });
  assert.equal(closed, undefined);
  store.close();
});

test("batch accessors reject mismatched base and invalid expected-tree replacement without changing trees", () => {
  const path = join(tempDir("batch-validation-"), "store.db");
  const store = openStore(path);
  const a = store.mergeQueue.insert({ pr: 1, branch: "a", worktree: "/w/a", report_to: "o", enqueued_at: 1, state: "queued", updated_at: 1 });
  const b = store.mergeQueue.insert({ pr: 2, branch: "b", worktree: "/w/b", report_to: "o", enqueued_at: 2, state: "queued", updated_at: 2 });
  const outsider = store.mergeQueue.insert({ pr: 3, branch: "c", worktree: "/w/c", report_to: "o", enqueued_at: 3, state: "queued", updated_at: 3 });
  const batch = store.mergeQueue.batches.open({ base_tree: "claimed-base", entry_ids: [a.id, b.id], at: 4 });
  assert.equal(store.mergeQueue.batches.setStack(batch.id, { stack_worktree: "/repo/.maestro/worktrees/merge-queue-stack-1", base_tree: "claimed-base", updated_at: 5 }), true);
  assert.equal(store.mergeQueue.batches.setExpectedTrees(batch.id, [{ entry_id: a.id, expected_tree: "tree-a" }, { entry_id: b.id, expected_tree: "tree-b" }], 6), true);

  const db = new DatabaseSync(path);
  const trees = () => db.prepare("SELECT entry_id, expected_tree FROM merge_queue_batch_members WHERE batch_id = ? ORDER BY position").all(batch.id);
  const before = trees();
  assert.equal(store.mergeQueue.batches.setStack(batch.id, { stack_worktree: "/repo/.maestro/worktrees/merge-queue-stack-1", base_tree: "different-base", updated_at: 7 }), false);
  assert.deepEqual(trees(), before);
  for (const invalid of [
    [{ entry_id: a.id, expected_tree: "" }, { entry_id: b.id, expected_tree: "tree-b" }],
    [{ entry_id: a.id, expected_tree: "tree-a" }, { entry_id: a.id, expected_tree: "tree-a-again" }],
    [{ entry_id: a.id, expected_tree: "tree-a" }],
    [{ entry_id: a.id, expected_tree: "tree-a" }, { entry_id: outsider.id, expected_tree: "tree-c" }],
  ]) {
    assert.equal(store.mergeQueue.batches.setExpectedTrees(batch.id, invalid, 8), false);
    assert.deepEqual(trees(), before);
  }
  db.close();
  store.close();
});

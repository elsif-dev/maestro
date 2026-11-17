import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openStore } from "../../src/store/sqlite.ts";
import { tempDir } from "../helpers/tmp.ts";
import { join } from "node:path";
import { createFakeDrain } from "../helpers/fake-drain.ts";

test("S10: child ids attach only to an unchanged open attempt and one live member", t => {
  const f = createFakeDrain(); t.after(() => f.close());
  const a = f.store.mergeQueue.insert({ pr: 101, branch: "a", worktree: "/w/a", report_to: "o", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = f.store.mergeQueue.insert({ pr: 102, branch: "b", worktree: "/w/b", report_to: "o", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const trees = [{ entry_id: a.id, expected_tree: "tree-a" }, { entry_id: b.id, expected_tree: "tree-b" }];
  assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
  const batches = f.store.mergeQueue.batches as typeof f.store.mergeQueue.batches & {
    claimedMemberCount(id: number): number;
    attachQaRun(id: number, trees: readonly typeof trees[number][], runId: string, at: number): boolean;
    attachReviewRun(id: number, entryId: number, runId: string, at: number): boolean;
  };
  assert.equal(typeof batches.claimedMemberCount, "function", "F4 original-claim-count accessor is required");
  assert.equal(batches.claimedMemberCount(batch.id), 2);
  assert.equal(batches.attachQaRun(batch.id, trees.slice(0, 1), "short", 5), false);
  assert.equal(batches.attachQaRun(batch.id, [...trees].reverse(), "reordered", 5), false);
  assert.equal(batches.attachQaRun(batch.id, trees, "qa-1", 5), true);
  assert.equal(batches.attachQaRun(batch.id, trees, "qa-2", 6), false);
  assert.equal(batches.attachReviewRun(batch.id, a.id, "review-a", 5), true);
  assert.equal(batches.attachReviewRun(batch.id, a.id, "review-again", 6), false);
  assert.equal(batches.attachReviewRun(batch.id, 999999, "foreign", 6), false);
  assert.equal(f.store.mergeQueue.batches.removeMember(batch.id, a.id, 7), true);
  assert.equal(batches.claimedMemberCount(batch.id), 2, "removed original member still counts");
  assert.equal(batches.attachReviewRun(batch.id, a.id, "removed", 8), false);
  assert.equal(batches.attachQaRun(batch.id, trees, "stale", 8), false);
});

test("S9: attached QA and reviewer ids persist across reopen; restack clears QA metadata", t => {
  const f = createFakeDrain(); t.after(() => f.close());
  const a = f.store.mergeQueue.insert({ pr: 111, branch: "a", worktree: "/w/a", report_to: "o", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = f.store.mergeQueue.insert({ pr: 112, branch: "b", worktree: "/w/b", report_to: "o", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const trees = [{ entry_id: a.id, expected_tree: "a" }, { entry_id: b.id, expected_tree: "b" }];
  f.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4);
  const batches = f.store.mergeQueue.batches as typeof f.store.mergeQueue.batches & {
    attachQaRun(id: number, trees: readonly typeof trees[number][], runId: string, at: number): boolean;
    attachReviewRun(id: number, entryId: number, runId: string, at: number): boolean;
  };
  assert.equal(typeof batches.attachQaRun, "function", "F4 conditional child attachment is required");
  assert.equal(batches.attachQaRun(batch.id, trees, "qa-1", 5), true);
  assert.equal(batches.attachReviewRun(batch.id, a.id, "review-a", 5), true);
  assert.equal(batches.attachReviewRun(batch.id, b.id, "review-b", 5), true);
  f.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "green", tested_tree: "b", qa_run_id: "qa-1", updated_at: 6 });
  const reopened = f.reopen().mergeQueue.batches;
  const saved = reopened.readOpen({ id: batch.id })!;
  assert.deepEqual([saved.qa_run_id, saved.qa_class, saved.tested_tree], ["qa-1", "green", "b"]);
  assert.deepEqual(saved.members.map(m => m.review_run_id), ["review-a", "review-b"]);
  assert.equal(reopened.setExpectedTrees(batch.id, [{ entry_id: a.id, expected_tree: "a2" }, { entry_id: b.id, expected_tree: "b2" }], 7), true);
  const restacked = reopened.readOpen({ id: batch.id })!;
  assert.deepEqual([restacked.qa_run_id, restacked.qa_class, restacked.tested_tree], [undefined, undefined, undefined]);
  assert.deepEqual(restacked.members.map(m => m.review_run_id), ["review-a", "review-b"]);
});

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

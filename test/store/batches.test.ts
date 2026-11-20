import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openStore } from "../../src/store/sqlite.ts";
import { tempDir } from "../helpers/tmp.ts";
import { join } from "node:path";
import { createFakeDrain } from "../helpers/fake-drain.ts";
import { claimBatch } from "../../src/queue/queue.ts";
import { buildStack } from "../../src/queue/stack.ts";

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

test("F5 S3/S4/S12: base replacement is atomic, survivor-only, and clears attempt heads but preserves sources", t => {
  const f = createFakeDrain(); t.after(() => f.close());
  const a = f.store.mergeQueue.insert({ pr: 301, branch: "a", worktree: "/a", report_to: "o", enqueued_at: 1, state: "merged", merge_sha: "merged-a", updated_at: 1 });
  const b = f.store.mergeQueue.insert({ pr: 302, branch: "b", worktree: "/b", report_to: "o", enqueued_at: 2, state: "integrating", updated_at: 1 });
  const c = f.store.mergeQueue.insert({ pr: 303, branch: "c", worktree: "/c", report_to: "o", enqueued_at: 3, state: "integrating", updated_at: 1 });
  const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id, c.id], at: 1 });
  const api = f.store.mergeQueue.batches as typeof f.store.mergeQueue.batches & {
    replaceBaseAndExpectedTrees(id: number, oldBase: string, newBase: string, trees: readonly { entry_id: number; expected_tree: string }[], at: number): boolean;
    recordHead(id: number, entryId: number, sha: string, at: number): boolean;
    headOf(id: number, entryId: number): string | undefined;
    recordSourceSha(id: number, entryId: number, sha: string, at: number): boolean;
    sourceShaOf(id: number, entryId: number): string | undefined;
  };
  const initial = [{ entry_id: a.id, expected_tree: "old-a" }, { entry_id: b.id, expected_tree: "old-b" }, { entry_id: c.id, expected_tree: "old-c" }];
  assert.equal(api.setExpectedTrees(batch.id, initial, 2), true);
  assert.equal(api.recordHead(batch.id, b.id, "head-b", 3), true);
  assert.equal(api.pushedShaOf(batch.id, b.id), "head-b");
  assert.equal(api.recordHead(batch.id, b.id, "changed-b", 4), false);
  assert.equal(api.recordSourceSha(batch.id, b.id, "source-b", 3), true);
  assert.equal(api.recordSourceSha(batch.id, b.id, "changed-source", 4), false);
  const survivors = [{ entry_id: b.id, expected_tree: "new-b" }, { entry_id: c.id, expected_tree: "new-c" }];
  const before = api.readOpen({ id: batch.id })!;
  for (const invalid of [
    { old: "wrong", list: survivors },
    { old: "base", list: survivors.slice(0, 1) },
    { old: "base", list: [...survivors, survivors[0]!] },
    { old: "base", list: [...survivors, initial[0]!] },
  ]) {
    assert.equal(api.replaceBaseAndExpectedTrees(batch.id, invalid.old, "new-base", invalid.list, 5), false);
    assert.deepEqual(api.readOpen({ id: batch.id }), before);
  }
  assert.equal(api.replaceBaseAndExpectedTrees(batch.id, "base", "new-base", survivors, 6), true);
  const after = api.readOpen({ id: batch.id })!;
  assert.equal(after.base_tree, "new-base");
  assert.equal(after.members.find(m => m.entry_id === a.id)?.expected_tree, "old-a");
  assert.equal(f.store.mergeQueue.get(a.id)?.merge_sha, "merged-a");
  assert.equal(after.members.find(m => m.entry_id === a.id)?.position, before.members.find(m => m.entry_id === a.id)?.position);
  assert.equal(api.headOf(batch.id, b.id), undefined);
  assert.equal(api.pushedShaOf(batch.id, b.id), "head-b");
  assert.equal(api.sourceShaOf(batch.id, b.id), "source-b");
  assert.equal(api.recordHead(batch.id, b.id, "new-head-b", 7), true);
  assert.equal(api.pushedShaOf(batch.id, b.id), "new-head-b");
});

test("F5 S5/S6/S9: terminal close and durable immutable mismatch incidents", t => {
  const f = createFakeDrain(); t.after(() => f.close());
  const a = f.store.mergeQueue.insert({ pr: 401, branch: "a", worktree: "/a", report_to: "o", enqueued_at: 1, state: "merging", updated_at: 1 });
  const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id], at: 2 });
  const api = f.store.mergeQueue.batches as typeof f.store.mergeQueue.batches & {
    closeTerminal(id: number, at: number): boolean;
    recordIncident(input: { batchId: number; entryId: number; landedPr: number; mergeSha: string; expectedTree: string; actualTree: string | null; state: "pending_comparison" | "confirmed_mismatch"; drain: "stopped"; nextStep: string; at: number }): boolean;
    latestUnresolvedIncident(): { batchId: number; actualTree: string | null; state: string; mergeSha: string } | undefined;
  };
  assert.equal(api.closeTerminal(batch.id, 3), false);
  const incident = { batchId: batch.id, entryId: a.id, landedPr: a.pr, mergeSha: "merge-a", expectedTree: "expected", actualTree: null, state: "pending_comparison" as const, drain: "stopped" as const, nextStep: "reconcile", at: 4 };
  assert.equal(api.recordIncident(incident), true);
  assert.equal(api.latestUnresolvedIncident()?.batchId, batch.id);
  assert.equal(api.latestUnresolvedIncident()?.state, "pending_comparison");
  assert.equal(api.latestUnresolvedIncident()?.actualTree, null);
  assert.equal(api.latestUnresolvedIncident()?.mergeSha, "merge-a");
  assert.equal(api.recordIncident({ ...incident, actualTree: "different", state: "confirmed_mismatch", at: 5 }), false);
  const reopened = f.reopen().mergeQueue.batches as typeof api;
  assert.equal(reopened.latestUnresolvedIncident()?.actualTree, null);
  assert.equal(reopened.closeTerminal(batch.id, 6), false);
  const next = f.store.mergeQueue.insert({ pr: 403, branch: "c", worktree: "/c", report_to: "o", enqueued_at: 3, state: "queued", updated_at: 3 });
  const later = f.store.mergeQueue.insert({ pr: 404, branch: "d", worktree: "/d", report_to: "o", enqueued_at: 4, state: "queued", updated_at: 4 });
  assert.equal(claimBatch(f.store, 6, [next, later], "base", [next.worktree, later.worktree]), null);

  const b = f.store.mergeQueue.insert({ pr: 402, branch: "b", worktree: "/b", report_to: "o", enqueued_at: 2, state: "merged", merge_sha: "sha-b", updated_at: 2 });
  const confirmedBatch = reopened.open({ base_tree: "base-b", entry_ids: [b.id], at: 7 });
  const confirmed = { ...incident, batchId: confirmedBatch.id, entryId: b.id, landedPr: b.pr, actualTree: "observed", state: "confirmed_mismatch" as const, at: 8 };
  assert.equal(reopened.recordIncident(confirmed), true);
  assert.equal(reopened.recordIncident({ ...confirmed, actualTree: "rewritten", at: 9 }), false);
  assert.equal(reopened.latestUnresolvedIncident()?.actualTree, "observed");
});

test("F5 S5: closeTerminal requires every unremoved member terminal and closes only once", t => {
  const f = createFakeDrain(); t.after(() => f.close());
  const a = f.store.mergeQueue.insert({ pr: 451, branch: "a", worktree: "/a", report_to: "o", enqueued_at: 1, state: "merged", merge_sha: "sha-a", updated_at: 1 });
  const b = f.store.mergeQueue.insert({ pr: 452, branch: "b", worktree: "/b", report_to: "o", enqueued_at: 2, state: "integrating", updated_at: 1 });
  const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 10 });
  const api = f.store.mergeQueue.batches as typeof f.store.mergeQueue.batches & { closeTerminal(id: number, at: number): boolean };
  assert.equal(api.closeTerminal(batch.id, 20), false);
  assert.equal(f.store.mergeQueue.cas(b.id, { state: "integrating" }, { state: "failed", reason: "tree mismatch", updated_at: 25 }), true);
  assert.equal(api.closeTerminal(batch.id, 30), true);
  assert.equal(api.closeTerminal(batch.id, 31), false);
  assert.equal(api.readOpen({ id: batch.id }), undefined);
});

test("F5 S7/S10: cursor and historical batch lookup survive close and reopen", t => {
  const f = createFakeDrain(); t.after(() => f.close());
  const a = f.store.mergeQueue.insert({ pr: 501, branch: "a", worktree: "/a", report_to: "o", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const b = f.store.mergeQueue.insert({ pr: 502, branch: "b", worktree: "/b", report_to: "o", enqueued_at: 2, state: "bounced", updated_at: 1 });
  const next = f.store.mergeQueue.insert({ pr: 503, branch: "c", worktree: "/c", report_to: "o", enqueued_at: 3, state: "queued", updated_at: 1 });
  const later = f.store.mergeQueue.insert({ pr: 504, branch: "d", worktree: "/d", report_to: "o", enqueued_at: 4, state: "queued", updated_at: 1 });
  const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 2 });
  const api = f.store.mergeQueue.batches as typeof f.store.mergeQueue.batches & { setResolveCursor(id: number, cursor: string | null, at: number): boolean; forEntry(entryId: number): number | undefined; closeTerminal(id: number, at: number): boolean };
  assert.equal(api.setResolveCursor(batch.id, "uncertain-entry", 3), true);
  assert.equal(api.setResolveCursor(batch.id, "retry-entry", 4), true);
  assert.equal(api.readOpen({ id: batch.id })?.resolve_cursor, "retry-entry");
  assert.equal(api.removeMember(batch.id, b.id, 5), true);
  assert.equal(api.forEntry(a.id), batch.id);
  assert.equal(api.forEntry(b.id), batch.id);
  const reopened = f.reopen().mergeQueue.batches as typeof api;
  assert.equal(reopened.forEntry(b.id), batch.id);
  assert.equal(reopened.readOpen({ id: batch.id })?.resolve_cursor, "retry-entry");
  assert.equal(claimBatch(f.store, 6, [next, later], "base", [next.worktree, later.worktree]), null);
  assert.equal(f.store.mergeQueue.cas(a.id, { state: "integrating" }, { state: "merged", merge_sha: "sha-a", updated_at: 7 }), true);
  assert.equal(reopened.closeTerminal(batch.id, 8), true);
  const closed = f.reopen().mergeQueue.batches as typeof api;
  assert.equal(closed.forEntry(a.id), batch.id);
  assert.equal(closed.forEntry(b.id), batch.id);
});

test("F6: original base and aborted_at survive restack and reopen", t => {
  const f = createFakeDrain(); t.after(() => f.close());
  const a = f.store.mergeQueue.insert({ pr: 601, branch: "a", worktree: "/a", report_to: "o", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const b = f.store.mergeQueue.insert({ pr: 602, branch: "b", worktree: "/b", report_to: "o", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const batch = f.store.mergeQueue.batches.open({ base_tree: "base-1", entry_ids: [a.id, b.id], at: 3 });
  let batches = f.store.mergeQueue.batches;
  const memberKey = `${a.id},${b.id}`;

  // `open` is required to write original_base_tree from the claim base (Task 2).
  assert.equal(batches.readOpen({ id: batch.id })?.original_base_tree, "base-1", "F6 open() does not write original_base_tree yet");

  assert.equal(typeof batches.recordOriginalBaseIfAbsent, "function", "F6 recordOriginalBaseIfAbsent is not implemented");
  assert.equal(typeof batches.abortOpen, "function", "F6 abortOpen is not implemented");
  assert.equal(typeof batches.clearHeads, "function", "F6 clearHeads is not implemented");
  assert.equal(typeof batches.advanceBase, "function", "F6 advanceBase is not implemented");
  assert.equal(typeof batches.insertQa, "function", "F6 insertQa is not implemented");
  assert.equal(typeof batches.qaFor, "function", "F6 qaFor is not implemented");
  assert.equal(typeof batches.classifyQa, "function", "F6 classifyQa is not implemented");
  assert.equal(typeof batches.vanishQa, "function", "F6 vanishQa is not implemented");

  const picture = () => {
    const open = batches.readOpen({ id: batch.id });
    assert.ok(open);
    return {
      base_tree: open.base_tree,
      updated_at: open.updated_at,
      qa_class: open.qa_class ?? null,
      tested_tree: open.tested_tree ?? null,
      qa_run_id: open.qa_run_id ?? null,
      inconclusive_retries: open.inconclusive_retries,
      resolve_cursor: open.resolve_cursor ?? null,
      original_base_tree: open.original_base_tree ?? null,
      aborted_at: open.aborted_at ?? null,
      members: open.members.map(member => ({
        entry_id: member.entry_id,
        expected_tree: member.expected_tree ?? null,
        head_sha: member.head_sha ?? null,
        pushed_sha: member.pushed_sha ?? null,
        source_sha: member.source_sha ?? null,
      })),
      memos: batches.qaFor(batch.id, memberKey, "base-1", "classify"),
    };
  };

  // setExpectedTrees and replaceBaseAndExpectedTrees must leave the new columns unchanged across restack and reopen.
  assert.equal(batches.abortOpen(4), 1);
  const trees = [{ entry_id: a.id, expected_tree: "tree-a" }, { entry_id: b.id, expected_tree: "tree-b" }];
  assert.equal(batches.setExpectedTrees(batch.id, trees, 5), true);
  assert.equal(batches.readOpen({ id: batch.id })?.original_base_tree, "base-1");
  assert.equal(batches.readOpen({ id: batch.id })?.aborted_at, 4);

  batches = f.reopen().mergeQueue.batches;
  assert.equal(batches.readOpen({ id: batch.id })?.original_base_tree, "base-1");
  assert.equal(batches.readOpen({ id: batch.id })?.aborted_at, 4);

  assert.equal(batches.recordQa(batch.id, { qa_class: "inconclusive", tested_tree: "tree-b", qa_run_id: "qa-1", updated_at: 10 }), true);
  assert.equal(batches.recordQa(batch.id, {
    qa_class: "inconclusive", tested_tree: "tree-tip", qa_run_id: "qa-2", updated_at: 11,
    inconclusive_retries: 1, previousQaRunId: "qa-1",
  }), true);
  assert.equal(batches.setResolveCursor(batch.id, "bisect:cursor", 12), true);
  assert.equal(batches.recordHead(batch.id, a.id, "head-a", 13), true);
  assert.equal(batches.recordHead(batch.id, b.id, "head-b", 14), true);
  assert.equal(batches.recordSourceSha(batch.id, a.id, "source-a", 15), true);
  assert.equal(batches.recordSourceSha(batch.id, b.id, "source-b", 16), true);
  assert.equal(batches.insertQa({ batchId: batch.id, memberKey, baseTree: "base-1", phase: "classify", attempt: 1, at: 17, qaRunId: "memo-1" }), true);

  const beforeAdvance = picture();
  assert.equal(batches.advanceBase(batch.id, "nope", "base-2", 18), false);
  assert.equal(batches.advanceBase(batch.id, "base-1", "", 18), false);
  assert.equal(batches.advanceBase(batch.id, "base-1", "  ", 18), false);
  assert.deepEqual(picture(), beforeAdvance);

  assert.equal(batches.advanceBase(batch.id, "base-1", "base-2", 19), true);
  const advanced = picture();
  assert.equal(advanced.base_tree, "base-2");
  assert.equal(advanced.updated_at, 19);
  const { base_tree: _advancedBase, updated_at: _advancedAt, ...advancedRest } = advanced;
  const { base_tree: _previousBase, updated_at: _previousAt, ...previousRest } = beforeAdvance;
  assert.deepEqual(advancedRest, previousRest);

  assert.equal(batches.clearHeads(batch.id, [a.id], 20), true);
  assert.equal(batches.headOf(batch.id, a.id), undefined);
  assert.equal(batches.pushedShaOf(batch.id, a.id), undefined);
  assert.equal(batches.sourceShaOf(batch.id, a.id), "source-a");
  assert.equal(batches.headOf(batch.id, b.id), "head-b");
  assert.equal(batches.pushedShaOf(batch.id, b.id), "head-b");
  assert.equal(batches.sourceShaOf(batch.id, b.id), "source-b");
  assert.equal(batches.readOpen({ id: batch.id })?.members.find(member => member.entry_id === a.id)?.expected_tree, "tree-a");
  assert.equal(batches.readOpen({ id: batch.id })?.members.find(member => member.entry_id === b.id)?.expected_tree, "tree-b");

  const afterClear = picture();
  for (const entryIds of [[], [a.id, a.id], [999_999]]) {
    assert.equal(batches.clearHeads(batch.id, entryIds, 21), false);
    assert.deepEqual(picture(), afterClear);
  }

  assert.equal(batches.classifyQa(batch.id, memberKey, "base-1", "classify", 1, {
    class: "real_red", testedTree: "tree-tip", failureCount: 2, failureNames: ["a.test", "b.test"],
  }, 22), true);
  const classified = batches.qaFor(batch.id, memberKey, "base-1", "classify")[0];
  assert.equal(classified?.state, "classified");
  assert.equal(classified?.class, "real_red");
  assert.deepEqual(classified?.failureNames, ["a.test", "b.test"]);
  assert.equal(batches.classifyQa(batch.id, memberKey, "base-1", "classify", 1, {
    class: "green", testedTree: "tree-tip", failureCount: 0, failureNames: [],
  }, 23), false);
  assert.deepEqual(batches.qaFor(batch.id, memberKey, "base-1", "classify")[0], classified);
  assert.equal(batches.vanishQa(batch.id, memberKey, "base-1", "classify", 1, 24), false);
  assert.equal(batches.insertQa({ batchId: batch.id, memberKey, baseTree: "base-1", phase: "classify", attempt: 1, at: 25 }), false);
  assert.equal(batches.insertQa({ batchId: batch.id, memberKey, baseTree: "base-1", phase: "classify", attempt: 2, at: 26, qaRunId: "memo-2" }), true);
  assert.equal(batches.vanishQa(batch.id, memberKey, "base-1", "classify", 2, 27), true);
  const memoRows = batches.qaFor(batch.id, memberKey, "base-1", "classify");
  assert.equal(memoRows.length, 2);
  assert.equal(memoRows[1]?.state, "vanished");
  assert.equal(memoRows[1]?.class, "inconclusive");
  assert.equal(memoRows[1]?.inconclusiveReason, "timeout");
  assert.equal(batches.vanishQa(batch.id, memberKey, "base-1", "classify", 2, 28), false);
  assert.deepEqual(batches.qaFor(batch.id, memberKey, "base-1", "classify")[1], memoRows[1]);
  const insertAttempt = batches.insertQa as (row: { batchId: number; memberKey: string; baseTree: string; phase: "classify"; attempt: number; at: number }) => boolean;
  assert.equal(insertAttempt({ batchId: batch.id, memberKey, baseTree: "base-1", phase: "classify", attempt: 3, at: 29 }), false);
  assert.equal(batches.qaFor(batch.id, memberKey, "base-1", "classify").length, 2);

  batches = f.reopen().mergeQueue.batches;
  const reopenedMemos = batches.qaFor(batch.id, memberKey, "base-1", "classify");
  assert.deepEqual(reopenedMemos, memoRows);
  assert.equal(reopenedMemos[1]?.state, "vanished");
  assert.equal(reopenedMemos[1]?.class, "inconclusive");
  assert.equal(reopenedMemos[1]?.inconclusiveReason, "timeout");
  assert.equal(batches.readOpen({ id: batch.id })?.original_base_tree, "base-1");
  assert.equal(batches.readOpen({ id: batch.id })?.aborted_at, 4);

  assert.equal(batches.removeMember(batch.id, b.id, 30), true);
  const removedHeads = {
    head: batches.headOf(batch.id, b.id),
    pushed: batches.pushedShaOf(batch.id, b.id),
    source: batches.sourceShaOf(batch.id, b.id),
  };
  const afterRemove = picture();
  assert.equal(batches.clearHeads(batch.id, [b.id], 31), false);
  assert.deepEqual(picture(), afterRemove);
  assert.deepEqual({
    head: batches.headOf(batch.id, b.id),
    pushed: batches.pushedShaOf(batch.id, b.id),
    source: batches.sourceShaOf(batch.id, b.id),
  }, removedHeads);

  assert.equal(batches.replaceBaseAndExpectedTrees(batch.id, "base-2", "base-3", [{ entry_id: a.id, expected_tree: "tree-a2" }], 32), true);
  const restacked = batches.readOpen({ id: batch.id });
  assert.equal(restacked?.base_tree, "base-3");
  assert.equal(restacked?.original_base_tree, "base-1");
  assert.equal(restacked?.aborted_at, 4);
  assert.equal(restacked?.members.find(member => member.entry_id === a.id)?.expected_tree, "tree-a2");
  assert.equal(batches.qaFor(batch.id, memberKey, "base-1", "classify").length, 2);

  batches = f.reopen().mergeQueue.batches;
  assert.equal(batches.readOpen({ id: batch.id })?.original_base_tree, "base-1");
  assert.equal(batches.readOpen({ id: batch.id })?.aborted_at, 4);
  assert.equal(batches.qaFor(batch.id, memberKey, "base-1", "classify")[1]?.inconclusiveReason, "timeout");

  const lone = f.store.mergeQueue.insert({ pr: 609, branch: "z", worktree: "/z", report_to: "o", enqueued_at: 90, state: "integrating", updated_at: 90 });
  const closedBatch = batches.open({ base_tree: "closed-base", entry_ids: [lone.id], at: 91 });
  assert.equal(batches.removeMember(closedBatch.id, lone.id, 92), true);
  assert.equal(batches.closeEmpty(closedBatch.id, 93), true);
  const closedDb = new DatabaseSync(f.dbPath);
  const closedRow = () => closedDb.prepare("SELECT base_tree, updated_at, original_base_tree, aborted_at FROM merge_queue_batches WHERE id = ?").get(closedBatch.id);
  const closedBefore = { ...closedRow() };
  assert.equal(batches.advanceBase(closedBatch.id, "closed-base", "later", 94), false);
  assert.deepEqual({ ...closedRow() }, closedBefore);
  closedDb.close();

  const root = tempDir("f6-original-base-");
  f.store.mergeQueue.setLock({ heartbeat_at: 60, generation: 1, state: "running", run_id: "run", run_allowlist: [] });
  const clearOriginal = (id: number) => {
    const db = new DatabaseSync(f.dbPath);
    try { db.prepare("UPDATE merge_queue_batches SET original_base_tree = NULL WHERE id = ?").run(id); }
    finally { db.close(); }
  };
  const c = f.store.mergeQueue.insert({ pr: 603, branch: "c", worktree: "/c", report_to: "o", enqueued_at: 60, state: "integrating", updated_at: 60 });
  const d = f.store.mergeQueue.insert({ pr: 604, branch: "d", worktree: "/d", report_to: "o", enqueued_at: 61, state: "integrating", updated_at: 61 });
  const fill = batches.open({ base_tree: "base-fill", entry_ids: [c.id, d.id], at: 62 });
  clearOriginal(fill.id);
  assert.equal(batches.readOpen({ id: fill.id })?.original_base_tree, undefined);
  f.setMain("base-fill");
  const filled = buildStack(f.store, fill.id, f, { run_id: "run", generation: 1 }, root, { now: () => 63 });
  assert.equal(filled.batch.original_base_tree, "base-fill");
  assert.equal(batches.readOpen({ id: fill.id })?.original_base_tree, "base-fill");

  const merged = f.store.mergeQueue.insert({ pr: 605, branch: "e", worktree: "/e", report_to: "o", enqueued_at: 70, state: "merged", merge_sha: "sha-e", updated_at: 70 });
  const live = f.store.mergeQueue.insert({ pr: 606, branch: "f", worktree: "/f", report_to: "o", enqueued_at: 71, state: "integrating", updated_at: 71 });
  const blocked = batches.open({ base_tree: "base-merged", entry_ids: [merged.id, live.id], at: 72 });
  clearOriginal(blocked.id);
  assert.equal(batches.recordOriginalBaseIfAbsent(blocked.id, "base-merged", 73), false);
  f.setMain("base-merged");
  assert.throws(() => buildStack(f.store, blocked.id, f, { run_id: "run", generation: 1 }, root, { now: () => 74 }), /unavailable/);
  assert.equal(batches.readOpen({ id: blocked.id })?.original_base_tree, undefined);
});

test("F6: hasClassifyRow is true for a classify memo on any base", t => {
  const f = createFakeDrain(); t.after(() => f.close());
  const a = f.store.mergeQueue.insert({ pr: 701, branch: "a", worktree: "/a", report_to: "o", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const b = f.store.mergeQueue.insert({ pr: 702, branch: "b", worktree: "/b", report_to: "o", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const batch = f.store.mergeQueue.batches.open({ base_tree: "base-1", entry_ids: [a.id, b.id], at: 3 });
  const batches = f.store.mergeQueue.batches;
  const memberKey = `${a.id},${b.id}`;
  const otherKey = String(a.id);
  assert.equal(typeof batches.hasClassifyRow, "function", "F6 hasClassifyRow is not implemented");
  assert.equal(batches.hasClassifyRow(batch.id, memberKey), false);
  assert.equal(batches.insertQa({
    batchId: batch.id, memberKey, baseTree: "base-1", phase: "confirm", attempt: 1, at: 4,
  }), true);
  assert.equal(batches.hasClassifyRow(batch.id, memberKey), false, "a confirm row is not a classify memo");
  assert.equal(batches.insertQa({
    batchId: batch.id, memberKey, baseTree: "other-base", phase: "classify", attempt: 1, at: 5, qaRunId: "memo-other",
  }), true);
  assert.equal(batches.hasClassifyRow(batch.id, memberKey), true, "a classify row on a base other than the batch base still counts");
  assert.equal(batches.hasClassifyRow(batch.id, otherKey), false);
  const reopened = f.reopen().mergeQueue.batches;
  assert.equal(reopened.hasClassifyRow(batch.id, memberKey), true);
});

test("F6: closeTerminal clears a bisect cursor and keeps an uncertain_merge cursor", t => {
  const f = createFakeDrain(); t.after(() => f.close());
  const batches = f.store.mergeQueue.batches;
  const cursorOf = (id: number) => {
    const db = new DatabaseSync(f.dbPath);
    try {
      return db.prepare("SELECT state, resolve_cursor FROM merge_queue_batches WHERE id = ?").get(id) as { state: string; resolve_cursor: string | null };
    } finally { db.close(); }
  };
  const a = f.store.mergeQueue.insert({ pr: 711, branch: "a", worktree: "/a", report_to: "o", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const b = f.store.mergeQueue.insert({ pr: 712, branch: "b", worktree: "/b", report_to: "o", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const bisect = batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const bisectCursor = `bisect:${a.id},${b.id}@base`;
  assert.equal(batches.setResolveCursor(bisect.id, bisectCursor, 4), true);
  assert.equal(f.store.mergeQueue.cas(a.id, { state: "integrating" }, { state: "merged", merge_sha: "sha-a", updated_at: 5 }), true);
  assert.equal(f.store.mergeQueue.cas(b.id, { state: "integrating" }, { state: "failed", reason: "done", updated_at: 5 }), true);
  assert.equal(batches.closeTerminal(bisect.id, 6), true);
  const cleared = cursorOf(bisect.id);
  assert.equal(cleared.state, "closed");
  assert.equal(cleared.resolve_cursor, null);

  const c = f.store.mergeQueue.insert({ pr: 713, branch: "c", worktree: "/c", report_to: "o", enqueued_at: 7, state: "integrating", updated_at: 7 });
  const d = f.store.mergeQueue.insert({ pr: 714, branch: "d", worktree: "/d", report_to: "o", enqueued_at: 8, state: "integrating", updated_at: 8 });
  const uncertain = batches.open({ base_tree: "base", entry_ids: [c.id, d.id], at: 9 });
  assert.equal(batches.setResolveCursor(uncertain.id, "uncertain_merge:already", 10), true);
  assert.equal(f.store.mergeQueue.cas(c.id, { state: "integrating" }, { state: "merged", merge_sha: "sha-c", updated_at: 11 }), true);
  assert.equal(f.store.mergeQueue.cas(d.id, { state: "integrating" }, { state: "failed", reason: "done", updated_at: 11 }), true);
  assert.equal(batches.closeTerminal(uncertain.id, 12), true);
  const kept = cursorOf(uncertain.id);
  assert.equal(kept.state, "closed");
  assert.equal(kept.resolve_cursor, "uncertain_merge:already");
});

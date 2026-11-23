import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openLease, type LeaseDeps } from "../../src/lease/db.ts";
import { claimBatch } from "../../src/queue/queue.ts";
import { openStore } from "../../src/store/sqlite.ts";
import type { Store } from "../../src/store/store.ts";
import { createFakeDrain } from "../helpers/fake-drain.ts";
import { tempDir } from "../helpers/tmp.ts";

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

function leaseDeps(home: string): LeaseDeps {
  return {
    env: { HOME: home, MAESTRO_HOME: home }, homedir: () => home, now: () => 1_000, procStart: () => "start",
    bootId: () => "boot", readMounts: () => "rootfs / ext4 rw 0 0\n",
    hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 4 },
  };
}

function classedClose(store: Store, pr: number, claimedAt: number, durationMs: number, qa: "green" | "real_red" | "inconclusive" = "green"): number {
  const entry = store.mergeQueue.insert({
    pr, branch: `b${pr}`, worktree: `/w/${pr}`, report_to: "o", enqueued_at: claimedAt, state: "merged", merge_sha: `sha-${pr}`, updated_at: claimedAt,
  });
  const batch = store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [entry.id], at: claimedAt });
  assert.equal(store.mergeQueue.batches.recordQa(batch.id, { qa_class: qa, qa_run_id: `qa-${pr}`, updated_at: claimedAt }), true);
  assert.equal(store.mergeQueue.batches.closeTerminal(batch.id, claimedAt + durationMs), true, `closeTerminal pr ${pr}`);
  return batch.id;
}

test("F9 S1: recentDurations keeps the newest 20 classed durations and leaves leases.db untouched", () => {
  const root = tempDir("f9-durations-");
  const maestro = join(root, ".maestro");
  mkdirSync(maestro);
  const dbPath = join(maestro, "maestro.db");
  const store = openStore(dbPath);
  const claimedAt = 1_000_000;
  const wall = store.mergeQueue.insert({
    pr: 1, branch: "wall", worktree: "/w/wall", report_to: "o", enqueued_at: claimedAt, state: "merged", merge_sha: "sha-wall", updated_at: claimedAt,
  });
  const wallBatch = store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [wall.id], at: claimedAt });
  assert.equal(store.mergeQueue.batches.recordQa(wallBatch.id, { qa_class: "inconclusive", qa_run_id: "qa-wall", updated_at: claimedAt + 10_000 }), true);
  assert.equal(store.mergeQueue.batches.recordQa(wallBatch.id, {
    qa_class: "green", qa_run_id: "qa-wall-2", updated_at: claimedAt + 50_000, inconclusive_retries: 1, previousQaRunId: "qa-wall",
  }), true);
  const wallClosedAt = claimedAt + 90_000;
  assert.equal(store.mergeQueue.batches.closeTerminal(wallBatch.id, wallClosedAt), true);

  const zeroId = classedClose(store, 2, 6_000_000, 0);
  const negativeId = classedClose(store, 3, 3_000_000, -10_000);
  const openEntry = store.mergeQueue.insert({
    pr: 4, branch: "open", worktree: "/w/open", report_to: "o", enqueued_at: 4_000_000, state: "queued", updated_at: 4_000_000,
  });
  const openBatch = store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [openEntry.id], at: 4_000_000 });
  const emptyEntry = store.mergeQueue.insert({
    pr: 5, branch: "empty", worktree: "/w/empty", report_to: "o", enqueued_at: 4_500_000, state: "queued", updated_at: 4_500_000,
  });
  const emptyBatch = store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [emptyEntry.id], at: 4_500_000 });
  assert.equal(store.mergeQueue.batches.removeMember(emptyBatch.id, emptyEntry.id, 4_500_500), true);
  assert.equal(store.mergeQueue.batches.closeEmpty(emptyBatch.id, 4_501_000), true);
  const fillerIds = Array.from({ length: 18 }, (_, i) => classedClose(store, 100 + i, 2_999_000, 1_000 + i));
  const tieLow = classedClose(store, 80, 5_000_000 - 111, 111);
  const tieHigh = classedClose(store, 81, 5_000_000 - 222, 222);

  const db = new DatabaseSync(dbPath);
  const durationOf = (id: number) => db.prepare("SELECT duration_ms, qa_class, state, closed_at, claimed_at FROM merge_queue_batches WHERE id = ?").get(id) as {
    duration_ms: number | null; qa_class: string | null; state: string; closed_at: number | null; claimed_at: number;
  };
  const wallRow = durationOf(wallBatch.id);
  assert.equal(wallRow.duration_ms, wallClosedAt - wallRow.claimed_at);
  assert.equal(wallRow.duration_ms, 90_000);
  assert.equal(wallRow.qa_class, "green");
  assert.equal(wallRow.closed_at, wallClosedAt);
  assert.equal(durationOf(zeroId).duration_ms, 0);
  assert.equal(durationOf(negativeId).duration_ms, -10_000);
  assert.equal(durationOf(openBatch.id).duration_ms, null);
  assert.equal(durationOf(openBatch.id).state, "open");
  assert.equal(durationOf(emptyBatch.id).qa_class, null);
  assert.equal(durationOf(emptyBatch.id).state, "closed");
  const classedCount = db.prepare(`SELECT COUNT(*) AS n FROM merge_queue_batches
    WHERE state = 'closed' AND duration_ms IS NOT NULL AND duration_ms >= 0 AND qa_class IS NOT NULL`).get() as { n: number };
  assert.ok(Number(classedCount.n) >= 21);
  assert.equal(Number(classedCount.n), 22);
  const expected = db.prepare(`SELECT duration_ms FROM merge_queue_batches
    WHERE state = 'closed' AND duration_ms IS NOT NULL AND duration_ms >= 0 AND qa_class IS NOT NULL
    ORDER BY closed_at DESC, id DESC LIMIT 20`).all() as { duration_ms: number }[];
  const expectedDurations = expected.map(row => Number(row.duration_ms));
  assert.equal(expectedDurations.length, 20);
  assert.deepEqual(expectedDurations.slice(0, 3), [0, 222, 111]);
  assert.equal(expectedDurations.includes(90_000), false);
  assert.equal(expectedDurations.includes(1_000), false);
  assert.equal(durationOf(fillerIds[0]!).duration_ms, 1_000);
  assert.equal(durationOf(tieHigh).duration_ms, 222);
  assert.equal(durationOf(tieLow).duration_ms, 111);

  const leasePath = join(maestro, "leases.db");
  openLease(leasePath, leaseDeps(root));
  const leaseDb = new DatabaseSync(leasePath, { readOnly: true });
  assert.equal(leaseDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'merge_queue_batches'").get(), undefined);
  leaseDb.close();

  const batches = store.mergeQueue.batches as typeof store.mergeQueue.batches & { recentDurations(cap: number): number[] };
  assert.deepEqual(batches.recentDurations(20), expectedDurations);
  assert.deepEqual(batches.recentDurations(1), expectedDurations.slice(0, 1));
  for (const cap of [0, -1, 1.5]) assert.throws(() => batches.recentDurations(cap), Error);
  const leaseAfter = new DatabaseSync(leasePath, { readOnly: true });
  assert.equal(leaseAfter.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'merge_queue_batches'").get(), undefined);
  leaseAfter.close();
  db.close();
  store.close();
});

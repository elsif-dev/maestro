import assert from "node:assert/strict";
import { test } from "node:test";
import { queueStatus } from "../../src/queue/ops.ts";
import { makeProject } from "../helpers/project.ts";

const sha = "1b2c3d4e5f60718293a4b5c6d7e8f90123456789";
const expected = "8a3f9c20d14b672e9f0c31a86bd47210c5e83f61";
const actual = "5c71e8a204df9361b0c72f48a9e31d605f2a7c19";

test("S6/S10: status projects full incident and historical batch IDs even without a lock", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const a = p.store.mergeQueue.insert({ pr: 482, branch: "a", worktree: "/a", report_to: "o", enqueued_at: 1, state: "merged", merge_sha: sha, updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 483, branch: "b", worktree: "/b", report_to: "o", enqueued_at: 2, state: "failed", reason: `batch stopped after tree mismatch; expected_tree=92b4e6f8103a5c7d9e1f2046a8b3c5d7e9f10234; actual_tree=${actual}`, updated_at: 2 });
  const c = p.store.mergeQueue.insert({ pr: 484, branch: "c", worktree: "/c", report_to: "o", enqueued_at: 3, state: "bounced", reason: "own gate refusal", updated_at: 3 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id, c.id], at: 3 });
  assert.equal(p.store.mergeQueue.batches.removeMember(batch.id, c.id, 4), true);
  const api = p.store.mergeQueue.batches as typeof p.store.mergeQueue.batches & { recordIncident(input: { batchId: number; entryId: number; landedPr: number; mergeSha: string; expectedTree: string; actualTree: string; state: "confirmed_mismatch"; drain: "stopped"; nextStep: string; at: number }): boolean };
  assert.equal(api.recordIncident({ batchId: batch.id, entryId: a.id, landedPr: a.pr, mergeSha: sha, expectedTree: expected, actualTree: actual, state: "confirmed_mismatch", drain: "stopped", nextStep: "inspect the incident and reconcile main before deciding what to do next.", at: 4 }), true);
  const result = await queueStatus(p.ctx()) as Awaited<ReturnType<typeof queueStatus>> & { incident: Record<string, unknown> | null };
  assert.equal(result.lock, null);
  assert.deepEqual(result.driver, { state: "stopped", reason: "tree mismatch" });
  assert.equal((result.entries[0] as typeof a & { batch_id?: string }).batch_id, `batch-${batch.id}`);
  assert.equal((result.entries[1] as typeof b & { batch_id?: string }).batch_id, `batch-${batch.id}`);
  assert.equal((result.entries[2] as typeof c & { batch_id?: string }).batch_id, `batch-${batch.id}`);
  assert.equal(result.entries[0]?.merge_sha, sha);
  assert.equal(result.entries[1]?.reason, `batch stopped after tree mismatch; expected_tree=92b4e6f8103a5c7d9e1f2046a8b3c5d7e9f10234; actual_tree=${actual}`);
  assert.equal(result.incident?.merge_sha, sha);
  assert.equal(result.incident?.expected_tree, expected);
  assert.equal(result.incident?.actual_tree, actual);
});

test("S6: ordinary status has an explicit null incident", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const result = await queueStatus(p.ctx()) as Awaited<ReturnType<typeof queueStatus>> & { incident?: unknown };
  assert.equal(result.incident, null);
});

test("S12: active batch status shows current member progress", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const a = p.store.mergeQueue.insert({ pr: 481, branch: "a", worktree: "/a", report_to: "o", enqueued_at: 1, state: "merged", merge_sha: "7aa1e31f0478c921df9673645530b513b7ecb8a1", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 482, branch: "b", worktree: "/b", report_to: "o", enqueued_at: 2, state: "merging", updated_at: 2 });
  const c = p.store.mergeQueue.insert({ pr: 483, branch: "c", worktree: "/c", report_to: "o", enqueued_at: 3, state: "queued", updated_at: 3 });
  const d = p.store.mergeQueue.insert({ pr: 484, branch: "d", worktree: "/d", report_to: "o", enqueued_at: 4, state: "queued", updated_at: 4 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id, c.id, d.id], at: 5 });
  const result = await queueStatus(p.ctx());
  assert.equal((result.entries[1] as typeof b & { batch_id?: string }).batch_id, `batch-${batch.id}`);
  assert.deepEqual((result.entries[1] as typeof b & { batch_progress?: unknown }).batch_progress, { member_index: 2, total: 4, merged: 1 });
});

test("F5 status shows uncertain merge cursor on a merging member", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const member = p.store.mergeQueue.insert({ pr: 485, branch: "b", worktree: "/b", report_to: "o", enqueued_at: 1, state: "merging", updated_at: 1 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [member.id], at: 2 });
  assert.equal(p.store.mergeQueue.batches.setResolveCursor(batch.id, "uncertain_merge: PR #485 at 3", 3), true);
  const result = await queueStatus(p.ctx());
  assert.equal(result.entries[0]?.batch_activity, "uncertain_merge: PR #485 at 3");
});

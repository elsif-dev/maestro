import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { buildStack as buildStackWithDependencies, addStackToRunAllowlist as addStackWithDependencies, type Clock } from "../../src/queue/stack.ts";
import { claimBatch } from "../../src/queue/queue.ts";
import { createFakeDrain } from "../helpers/fake-drain.ts";
import { isAbsolute, join } from "node:path";
import { tempDir } from "../helpers/tmp.ts";
import { mkdirSync } from "node:fs";

const checkoutRoot = tempDir("f4-stack-checkout-");
const fixedClock: Clock = { now: () => 8_888 };

function buildStack(store: Parameters<typeof buildStackWithDependencies>[0], batchId: number, boundary: Parameters<typeof buildStackWithDependencies>[2], identity: Parameters<typeof buildStackWithDependencies>[3], root = checkoutRoot, clock = fixedClock) {
  return buildStackWithDependencies(store, batchId, boundary, identity, root, clock);
}

function addStackToRunAllowlist(store: Parameters<typeof addStackWithDependencies>[0], batchId: number, path: string, identity: Parameters<typeof addStackWithDependencies>[3], root = checkoutRoot, clock = fixedClock) {
  return addStackWithDependencies(store, batchId, path, identity, root, clock);
}

test("S8: buildStack uses the checkout root for an absolute allowlisted path and injected timestamps", t => {
  const f = createFakeDrain(); t.after(() => f.close());
  const root = tempDir("f4-stack-root-");
  const a = f.store.mergeQueue.insert({ pr: 801, branch: "a", worktree: "/w/a", report_to: "o", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const batch = f.store.mergeQueue.batches.open({ base_tree: "main-tree", entry_ids: [a.id], at: 3 });
  f.store.mergeQueue.setLock({ heartbeat_at: 3, generation: 1, state: "running", run_id: "run", run_allowlist: [] });
  const expected = join(root, ".maestro", "worktrees", `merge-queue-stack-${batch.id}`);
  const clock: Clock = { now: () => 8_888 };
  const result = buildStackWithDependencies(f.store, batch.id, f, { run_id: "run", generation: 1 }, root, clock);
  assert.equal(isAbsolute(result.path), true);
  assert.equal(result.path, expected);
  assert.equal(f.stackCalls.find(c => c.op === "prepare")?.path, expected);
  assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id })?.stack_worktree, expected);
  assert.deepEqual(f.store.mergeQueue.lock()?.run_allowlist, [expected]);
  assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id })?.updated_at, 8_888);
});

test("S8: a suffix-shaped path outside the checkout cannot gain stack authority", t => {
  const f = createFakeDrain(); t.after(() => f.close());
  const checkout = tempDir("f4-owned-checkout-");
  const a = f.store.mergeQueue.insert({ pr: 802, branch: "a", worktree: "/w/a", report_to: "o", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const batch = f.store.mergeQueue.batches.open({ base_tree: "main-tree", entry_ids: [a.id], at: 3 });
  const foreign = join(tempDir("f4-foreign-checkout-"), ".maestro", "worktrees", `merge-queue-stack-${batch.id}`);
  mkdirSync(foreign, { recursive: true });
  f.store.mergeQueue.batches.setStack(batch.id, { stack_worktree: foreign, base_tree: "main-tree", updated_at: 4 });
  f.store.mergeQueue.setLock({ heartbeat_at: 4, generation: 1, state: "running", run_id: "run", run_allowlist: [] });
  assert.equal(addStackWithDependencies(f.store, batch.id, foreign, { run_id: "run", generation: 1 }, checkout, fixedClock), false);
  assert.deepEqual(f.store.mergeQueue.lock()?.run_allowlist, []);
});

test("S3 stacks in FIFO order and persists the complete expected tree set", () => {
  const f = createFakeDrain();
  const a = f.store.mergeQueue.insert({ pr: 1, branch: "a", worktree: "/w/a", report_to: "o", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const b = f.store.mergeQueue.insert({ pr: 2, branch: "b", worktree: "/w/b", report_to: "o", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const batch = f.store.mergeQueue.batches.open({ base_tree: "main-tree", entry_ids: [a.id, b.id], at: 3 });
  f.store.mergeQueue.setLock({ heartbeat_at: 3, generation: 4, state: "running", run_id: "run-1", run_allowlist: ["/repo/w"] });
  const result = buildStack(f.store, batch.id, f, { run_id: "run-1", generation: 4 });
  assert.deepEqual(result.expectedTrees, [{ entry_id: a.id, expected_tree: `tree-${a.id}` }, { entry_id: b.id, expected_tree: `tree-${b.id}` }]);
  assert.deepEqual(f.stackCalls.filter(c => c.op === "apply").map(c => c.entryId), [a.id, b.id]);
  assert.deepEqual(f.store.mergeQueue.lock()?.run_allowlist, ["/repo/w", result.path]);
  assert.equal(f.calls.some(c => c.role === "qa" || c.role === "reviewer"), false);
  assert.deepEqual(f.merges, []);
  assert.equal(f.store.mergeQueue.list({ all: true }).some(e => e.state === "merged"), false);
  f.close();
});

test("S4 stale run identity and generation reject allowlist insertion", () => {
  const f = createFakeDrain();
  f.store.mergeQueue.setLock({ heartbeat_at: 1, generation: 2, state: "running", run_id: "current", run_allowlist: [] });
  const stackPath = join(checkoutRoot, ".maestro", "worktrees", "merge-queue-stack-7");
  assert.equal(addStackToRunAllowlist(f.store, 7, stackPath, { run_id: "stale", generation: 2 }), false);
  assert.equal(addStackToRunAllowlist(f.store, 7, stackPath, { run_id: "current", generation: 1 }), false);
  f.close();
});

test("S5 bounces one dirty member using sorted unique paths then restacks survivor", () => {
  const f = createFakeDrain();
  const a = f.store.mergeQueue.insert({ pr: 1, branch: "a", worktree: "/w/a", report_to: "o", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const b = f.store.mergeQueue.insert({ pr: 2, branch: "b", worktree: "/w/b", report_to: "o", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const batch = f.store.mergeQueue.batches.open({ base_tree: "main-tree", entry_ids: [a.id, b.id], at: 3 });
  f.scriptOwnerDirty(a.id, ["z.ts", "a.ts", "z.ts"]);
  f.store.mergeQueue.setLock({ heartbeat_at: 3, generation: 4, state: "running", run_id: "run-1", run_allowlist: [] });
  buildStack(f.store, batch.id, f, { run_id: "run-1", generation: 4 });
  assert.equal(f.store.mergeQueue.get(a.id)?.reason, "dirty-worktree: a.ts, z.ts; commit or discard changes, then merge_queue_enqueue again");
  assert.equal(f.store.mergeQueue.get(b.id)?.state, "integrating");
  assert.deepEqual(f.stackCalls.filter(c => c.op === "reset").length, 1);
  f.close();
});

test("S5 conflict bounces only its member, removes membership, and stores survivor replacement trees", () => {
  const f = createFakeDrain();
  const a = f.store.mergeQueue.insert({ pr: 10, branch: "a", worktree: "/w/a", report_to: "o", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const b = f.store.mergeQueue.insert({ pr: 11, branch: "b", worktree: "/w/b", report_to: "o", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const batch = f.store.mergeQueue.batches.open({ base_tree: "main-tree", entry_ids: [a.id, b.id], at: 3 });
  f.store.mergeQueue.batches.setStack(batch.id, { stack_worktree: join(checkoutRoot, ".maestro", "worktrees", `merge-queue-stack-${batch.id}`), base_tree: "main-tree", updated_at: 3 });
  f.store.mergeQueue.batches.setExpectedTrees(batch.id, [{ entry_id: a.id, expected_tree: "old-a" }, { entry_id: b.id, expected_tree: "old-b" }], 4);
  f.scriptStack({ apply: { class: "non_trivial", paths: ["b.ts", "a.ts", "a.ts"] } });
  f.scriptStack({ apply: { class: "clean", paths: [], tree: "new-b" } });
  f.store.mergeQueue.setLock({ heartbeat_at: 3, generation: 4, state: "running", run_id: "run-1", run_allowlist: [] });
  buildStack(f.store, batch.id, f, { run_id: "run-1", generation: 4 });
  assert.equal(f.store.mergeQueue.get(a.id)?.state, "bounced");
  assert.equal(f.store.mergeQueue.get(a.id)?.reason, "conflict: a.ts, b.ts; resolve the conflict, then merge_queue_enqueue again");
  const persisted = f.store.mergeQueue.batches.readOpen({ id: batch.id })!;
  assert.equal(persisted.members.some(m => m.entry_id === a.id), false);
  assert.equal(persisted.members.find(m => m.entry_id === b.id)?.expected_tree, "new-b");
  f.close();
});

test("S5 injected trivial result retains its tree; missing trivial tree fails without a complete set", () => {
  const f = createFakeDrain();
  const a = f.store.mergeQueue.insert({ pr: 20, branch: "a", worktree: "/w/a", report_to: "o", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const b = f.store.mergeQueue.insert({ pr: 21, branch: "b", worktree: "/w/b", report_to: "o", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const batch = f.store.mergeQueue.batches.open({ base_tree: "main-tree", entry_ids: [a.id, b.id], at: 3 });
  f.store.mergeQueue.setLock({ heartbeat_at: 3, generation: 1, state: "running", run_id: "run", run_allowlist: [] });
  f.scriptStack({ apply: { class: "trivial", paths: ["resolved.ts"], tree: "trivial-tree" } });
  f.scriptStack({ apply: { class: "clean", paths: [], tree: "clean-tree" } });
  const result = buildStack(f.store, batch.id, f, { run_id: "run", generation: 1 });
  assert.deepEqual(result.expectedTrees, [{ entry_id: a.id, expected_tree: "trivial-tree" }, { entry_id: b.id, expected_tree: "clean-tree" }]);

  const c = f.store.mergeQueue.insert({ pr: 22, branch: "c", worktree: "/w/c", report_to: "o", enqueued_at: 5, state: "integrating", updated_at: 5 });
  const d = f.store.mergeQueue.insert({ pr: 23, branch: "d", worktree: "/w/d", report_to: "o", enqueued_at: 6, state: "integrating", updated_at: 6 });
  const next = f.store.mergeQueue.batches.open({ base_tree: "main-tree", entry_ids: [c.id, d.id], at: 7 });
  f.scriptStack({ apply: { class: "trivial", paths: ["broken.ts"] } });
  assert.throws(() => buildStack(f.store, next.id, f, { run_id: "run", generation: 1 }));
  assert.equal(f.store.mergeQueue.batches.readOpen({ id: next.id })?.members.some(m => m.expected_tree !== undefined), false);
  f.close();
});

test("S4 main movement and boundary failure stop before a complete expected tree set", () => {
  const f = createFakeDrain();
  const a = f.store.mergeQueue.insert({ pr: 30, branch: "a", worktree: "/w/a", report_to: "o", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const b = f.store.mergeQueue.insert({ pr: 31, branch: "b", worktree: "/w/b", report_to: "o", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const batch = f.store.mergeQueue.batches.open({ base_tree: "claimed-base", entry_ids: [a.id, b.id], at: 3 });
  f.setMain("moved-main");
  f.store.mergeQueue.setLock({ heartbeat_at: 3, generation: 1, state: "running", run_id: "run", run_allowlist: [] });
  assert.throws(() => buildStack(f.store, batch.id, f, { run_id: "run", generation: 1 }));
  assert.equal(f.stackCalls.some(c => c.op === "apply"), false);
  assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id })?.members.some(m => m.expected_tree !== undefined), false);
  f.setMain("claimed-base");
  f.scriptStack({ error: new Error("adapter failed") });
  assert.throws(() => buildStack(f.store, batch.id, f, { run_id: "run", generation: 1 }), /adapter failed/);
  assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id })?.members.some(m => m.expected_tree !== undefined), false);
  f.close();
});

test("S3 canonical stack path is persisted and allowlist insertion deduplicates it", () => {
  const f = createFakeDrain();
  const a = f.store.mergeQueue.insert({ pr: 40, branch: "a", worktree: "/w/a", report_to: "o", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const b = f.store.mergeQueue.insert({ pr: 41, branch: "b", worktree: "/w/b", report_to: "o", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const batch = f.store.mergeQueue.batches.open({ base_tree: "main-tree", entry_ids: [a.id, b.id], at: 3 });
  f.store.mergeQueue.setLock({ heartbeat_at: 3, generation: 1, state: "running", run_id: "run", run_allowlist: ["/repo/base", "/repo/base"] });
  const result = buildStack(f.store, batch.id, f, { run_id: "run", generation: 1 });
  assert.equal(result.path, join(checkoutRoot, ".maestro", "worktrees", `merge-queue-stack-${batch.id}`));
  assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id })?.stack_worktree, result.path);
  assert.deepEqual(f.store.mergeQueue.lock()?.run_allowlist, ["/repo/base", result.path]);
  assert.equal(addStackToRunAllowlist(f.store, batch.id, result.path, { run_id: "run", generation: 1 }), true);
  assert.equal(f.store.mergeQueue.lock()?.run_allowlist?.filter(path => path === result.path).length, 1);
  f.close();
});

test("S4 a non-running lock rejects stack allowlist insertion", () => {
  const f = createFakeDrain();
  f.store.mergeQueue.setLock({ heartbeat_at: 1, generation: 1, state: "launching", run_id: "run", run_allowlist: [] });
  assert.equal(addStackToRunAllowlist(f.store, 5, join(checkoutRoot, ".maestro", "worktrees", "merge-queue-stack-5"), { run_id: "run", generation: 1 }), false);
  f.close();
});

test("S6 all members bounce, close the batch and clean the stack worktree", () => {
  const f = createFakeDrain();
  const a = f.store.mergeQueue.insert({ pr: 50, branch: "a", worktree: "/w/a", report_to: "o", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const b = f.store.mergeQueue.insert({ pr: 51, branch: "b", worktree: "/w/b", report_to: "o", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const batch = f.store.mergeQueue.batches.open({ base_tree: "main-tree", entry_ids: [a.id, b.id], at: 3 });
  f.scriptOwnerDirty(a.id, ["a.ts"]); f.scriptOwnerDirty(b.id, ["b.ts"]);
  f.store.mergeQueue.setLock({ heartbeat_at: 3, generation: 1, state: "running", run_id: "run", run_allowlist: [] });
  buildStack(f.store, batch.id, f, { run_id: "run", generation: 1 });
  const closed = f.store.mergeQueue.batches.readOpen({ id: batch.id });
  assert.equal(closed, undefined);
  const db = new DatabaseSync(f.dbPath);
  const closedRow = db.prepare("SELECT closed_at, duration_ms, stack_worktree FROM merge_queue_batches WHERE id = ?").get(batch.id) as { closed_at: number | null; duration_ms: number | null; stack_worktree: string | null };
  assert.ok(closedRow.closed_at !== null); assert.ok(closedRow.duration_ms !== null);
  assert.equal(f.stackCalls.filter(c => c.op === "remove" && c.path === closedRow.stack_worktree).length, 1);
  db.close();
  const c = f.store.mergeQueue.insert({ pr: 52, branch: "c", worktree: "/w/c", report_to: "o", enqueued_at: 4, state: "queued", updated_at: 4 });
  const d = f.store.mergeQueue.insert({ pr: 53, branch: "d", worktree: "/w/d", report_to: "o", enqueued_at: 5, state: "queued", updated_at: 5 });
  assert.ok(claimBatch(f.store, 6, [c, d], "later-base", [c.worktree, d.worktree]));
  f.close();
});

test("S7 buildStack does not dispatch qa or reviewers, call prMerge, or merge entries", () => {
  const f = createFakeDrain();
  const entries = [1, 2].map(n => f.store.mergeQueue.insert({ pr: 60 + n, branch: `b${n}`, worktree: `/w/${n}`, report_to: "o", enqueued_at: n, state: "integrating" as const, updated_at: n }));
  const batch = f.store.mergeQueue.batches.open({ base_tree: "main-tree", entry_ids: entries.map(e => e.id), at: 3 });
  f.store.mergeQueue.setLock({ heartbeat_at: 3, generation: 1, state: "running", run_id: "run", run_allowlist: [] });
  buildStack(f.store, batch.id, f, { run_id: "run", generation: 1 });
  assert.equal(f.dispatchCount("qa"), 0); assert.equal(f.dispatchCount("reviewer"), 0);
  assert.equal(f.merges.length, 0);
  assert.equal(f.store.mergeQueue.list({ all: true }).some(e => e.state === "merged"), false);
  f.close();
});

test("S5 bounded passes stop after at most the original member count", () => {
  const f = createFakeDrain();
  const entries = [1, 2, 3].map(n => f.store.mergeQueue.insert({ pr: 70 + n, branch: `b${n}`, worktree: `/w/${n}`, report_to: "o", enqueued_at: n, state: "integrating" as const, updated_at: n }));
  const batch = f.store.mergeQueue.batches.open({ base_tree: "main-tree", entry_ids: entries.map(e => e.id), at: 4 });
  for (const entry of entries) f.scriptStack({ apply: { class: "non_trivial", paths: [`${entry.pr}.ts`] } });
  f.store.mergeQueue.setLock({ heartbeat_at: 4, generation: 1, state: "running", run_id: "run", run_allowlist: [] });
  buildStack(f.store, batch.id, f, { run_id: "run", generation: 1 });
  assert.ok(f.stackCalls.filter(c => c.op === "apply").length <= entries.length);
  assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id }), undefined);
  f.close();
});

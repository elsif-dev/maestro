import { test } from "node:test";
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createFakeDrain, mergedDiffFromScripts, type MergedDiffPhase, type MergedDiffPort } from "../helpers/fake-drain.ts";
import { canonicalPath } from "../../src/queue/stack.ts";
import { tempDir } from "../helpers/tmp.ts";
import type { MergeQueueBatch } from "../../src/store/store.ts";
import type { BatchMergeDeps, MergeBoundary } from "../../src/queue/boundaries.ts";
import { mergeStack } from "../../src/queue/batch-merge.ts";
import { batchAttemptFingerprint, reviewerBriefWithFallbackScope } from "../../src/queue/retest-dispatch.ts";

type F7Batch = MergeQueueBatch & { needs_retest?: number; removal_entry_id?: number };
function f7Batch(batch: MergeQueueBatch | undefined): F7Batch {
  return batch as F7Batch;
}

/**
 * F7's `member-removal.ts` interfaces are not pinned by the plan beyond the Result contract, so
 * this file assumes (and Task 5/7 must implement to) this `RemovalDeps` shape:
 *
 *   type RemovalDeps = {
 *     store: Store;
 *     clock: { now(): number };
 *     stack: StackBoundary<QueueEntry & { sourceSha?: string }> & {
 *       checkoutTree(batchId: number, path: string, tree: string): void;
 *     };
 *     diff: MergedDiffPort;
 *     lockIdentity: { run_id: string; generation: number };
 *     checkoutRoot: string;
 *     stop?(ids: readonly string[]): unknown;
 *   };
 *   removeMemberAndRetest(batch: MergeQueueBatch, entryId: number, outcome: RemovalOutcome, deps: RemovalDeps): Promise<RemovalResult>;
 *   reviewerRejection(store: Store, batch: MergeQueueBatch, entry: QueueEntry): string | undefined;
 *
 * `RemovalOutcome` and `RemovalResult` are the plan's Global constraints union.
 */

async function f7Module() {
  return (await import("../../src/queue/member-removal.ts").catch(() => ({}))) as Record<string, unknown>;
}

async function removeMemberAndRetest(...args: unknown[]): Promise<any> {
  const mod = await f7Module();
  assert.equal(typeof mod.removeMemberAndRetest, "function", "F7 removeMemberAndRetest is not implemented");
  return (mod.removeMemberAndRetest as (...a: unknown[]) => unknown)(...args);
}

async function reviewerRejection(...args: unknown[]): Promise<any> {
  const mod = await f7Module();
  assert.equal(typeof mod.reviewerRejection, "function", "F7 reviewerRejection is not implemented");
  return (mod.reviewerRejection as (...a: unknown[]) => unknown)(...args);
}

/**
 * Per the plan's "Retest dispatch" global constraint, `removeMemberAndRetest` only commits
 * transaction 2 and sets `needs_retest`; it never dispatches qa or a reviewer itself. The driver
 * calls `dispatchRetest` (Task 7, `src/queue/retest-dispatch.ts`) separately once `needs_retest`
 * is 1. Its assumed shape, documented because the plan does not pin it:
 *
 *   type RetestDeps = {
 *     store: Store; clock: { now(): number };
 *     dispatch(req: DispatchRequest): DispatchReturn;
 *     stackCwd: string; generationRunId: string; setup: boolean;
 *     qaBrief: string; reviewerBrief(entryId: number): string;
 *   };
 *   dispatchRetest(batch: MergeQueueBatch, deps: RetestDeps): Promise<unknown>;
 */
async function loadDispatchRetest(): Promise<(...args: unknown[]) => unknown> {
  const mod = await import("../../src/queue/retest-dispatch.ts").catch(() => ({})) as Record<string, unknown>;
  assert.equal(typeof mod.dispatchRetest, "function", "F7 dispatchRetest is not implemented");
  return mod.dispatchRetest as (...args: unknown[]) => unknown;
}

function retestDeps(x: Fixture) {
  return {
    store: x.f.store, clock: { now: () => 30 },
    dispatch: (req: unknown) => x.f.dispatch(req as never),
    stackCwd: x.stackPath, generationRunId: x.lockIdentity.run_id, setup: false,
    qaBrief: "retest", reviewerBrief: () => "retest review",
  };
}

/** F6's mergeStack deps, built over the same fake drain, to prove a half merge is blocked or unblocked. */
function mergeBoundaryDepsFor(x: Fixture): MergeBoundary & BatchMergeDeps {
  return {
    store: x.f.store, clock: { now: () => 40 }, approvalOf: () => true,
    stack: x.f, checkoutRoot: x.checkoutRoot, lockIdentity: x.lockIdentity,
    headManifest: {
      async pushAndRecord() { /* not reached: these assertions stop before or right at the first merge */ },
      validateHead() { /* no-op: this fixture does not model head drift */ },
      headOf: () => undefined,
    },
    mainTree: () => x.f.mainTree(),
    prMerge: async member => x.f.prMerge(member.pr),
  };
}

type Fixture = ReturnType<typeof fixture>;

function fixture(t: { after(fn: () => void): void }, count = 2, opts: { skipReviewIndex?: readonly number[] } = {}) {
  const f = createFakeDrain();
  t.after(() => f.close());
  const checkoutRoot = realpathSync(tempDir("f7-removal-root-"));
  const entries = Array.from({ length: count }, (_, i) => f.store.mergeQueue.insert({
    pr: 701 + i, branch: `branch-${i}`, worktree: `/owner/${i}`, report_to: "controller",
    enqueued_at: i + 1, state: "integrating", updated_at: 1,
  }));
  const batch = f.store.mergeQueue.batches.open({ base_tree: "base-tree", entry_ids: entries.map(e => e.id), at: 2 });
  const stackPath = canonicalPath(batch.id, checkoutRoot);
  assert.equal(f.store.mergeQueue.batches.setStack(batch.id, { stack_worktree: stackPath, base_tree: "base-tree", updated_at: 2 }), true);
  const trees = entries.map((entry, i) => ({ entry_id: entry.id, expected_tree: `prefix-${i + 1}` }));
  assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 3), true);
  assert.equal(f.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-1", 4), true);
  const skip = new Set(opts.skipReviewIndex ?? []);
  for (const [i, entry] of entries.entries()) {
    if (skip.has(i)) continue;
    const runId = `review-${entry.id}`;
    assert.equal(f.store.mergeQueue.batches.attachReviewRun(batch.id, entry.id, runId, 4), true);
    f.store.insertRun({
      id: runId, role: "reviewer", requested_tier: "t", label: "", tags: {}, brief_path: "b",
      checkout: entry.worktree, cwd: entry.worktree, timeout_s: 60, created_at: 1,
      status: "done", concluded_at: 7, report: { result: "verdict: approve" },
    });
  }
  assert.equal(f.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "green", tested_tree: trees.at(-1)!.expected_tree, qa_run_id: "qa-1", updated_at: 5 }), true);
  f.store.mergeQueue.setLock({ generation: 1, state: "running", driver_id: "driver-1", run_id: "run-1", heartbeat_at: 5, run_allowlist: [] });
  const lockIdentity = { run_id: "run-1", generation: 1 };
  return { f, entries, batch, trees, checkoutRoot, stackPath, lockIdentity };
}

/**
 * A deterministic diff port for tests that do not care about the own-diff approve-retention rule
 * (most removal-mechanics scenarios): the id is a pure function of the (parent, result) pair, so
 * it never throws `unscripted`. Scenarios that pin the approve-retention rule (S1, S5, S6, S8, S9)
 * pass `mergedDiffFromScripts` with explicit phases instead.
 */
function autoDiffPort(): MergedDiffPort {
  return { patchId: (parentTree, resultTree) => `patch:${parentTree}>${resultTree}` };
}

function deps(x: Fixture, diff: MergedDiffPort = autoDiffPort()) {
  return {
    store: x.f.store, clock: { now: () => 20 },
    stack: x.f, diff,
    lockIdentity: x.lockIdentity, checkoutRoot: x.checkoutRoot,
    stop: (ids: readonly string[]) => x.f.stop({ ids: [...ids] }),
  };
}

function scriptSurvivorApplies(x: Fixture, survivors: Fixture["entries"], trees: readonly string[]) {
  for (const tree of trees) x.f.scriptStack({ apply: { class: "clean", paths: [], tree } });
  void survivors;
}

test("S1: a concluded not-approve bounces only its member across the F4, F6 and merge boundaries", async t => {
  const x = fixture(t, 2);
  const rejected = x.entries[0]!;
  const survivor = x.entries[1]!;
  const after = "after-1";
  scriptSurvivorApplies(x, [survivor], [after]);
  const phases: MergedDiffPhase[] = [{
    pr: survivor.pr,
    before: { parent: "base-tree", result: x.trees[1]!.expected_tree },
    after: { parent: "base-tree", result: after },
  }];
  x.f.scriptRestackDiff({ pr: survivor.pr, before: "d-before", after: "d-before" });
  const result = await removeMemberAndRetest(x.batch, rejected.id, { kind: "bounced", reason: "changes requested" }, deps(x, mergedDiffFromScripts(x.f, phases)));
  assert.deepEqual(result, { kind: "retest" });
  assert.equal(x.f.store.mergeQueue.get(rejected.id)?.state, "bounced");
  assert.match(x.f.store.mergeQueue.get(rejected.id)?.reason ?? "", /changes requested/);
  assert.equal(x.f.store.mergeQueue.get(survivor.id)?.state, "integrating");
  assert.ok(x.f.stackCalls.some(c => c.op === "checkout"));
});

test("S2: survivors restack on the derived base and require one new F4 qa before merging", async t => {
  const x = fixture(t, 3);
  const rejected = x.entries[0]!;
  const survivors = x.entries.slice(1);
  const after = ["after-2a", "after-2b"];
  scriptSurvivorApplies(x, survivors, after);
  const result = await removeMemberAndRetest(x.batch, rejected.id, { kind: "bounced", reason: "changes requested" }, deps(x));
  assert.deepEqual(result, { kind: "retest" });
  const saved = f7Batch(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id }));
  assert.equal(saved.needs_retest, 1);
  assert.equal(saved.removal_entry_id, undefined);
  assert.equal(saved.qa_class, undefined);
  assert.equal(saved.qa_run_id, undefined);
  const expectedByEntry = new Map(saved.members.map(m => [m.entry_id, m.expected_tree]));
  assert.equal(expectedByEntry.get(survivors[0]!.id), after[0]);
  assert.equal(expectedByEntry.get(survivors[1]!.id), after[1]);
});

test("S3: removing the final member closes the batch and dispatches no qa", async t => {
  const x = fixture(t, 1);
  const only = x.entries[0]!;
  const result = await removeMemberAndRetest(x.batch, only.id, { kind: "bounced", reason: "changes requested" }, deps(x));
  assert.deepEqual(result, { kind: "closed" });
  assert.equal(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id }), undefined);
  assert.equal(x.f.dispatchCount("qa"), 0);
});

test("S4: a batch-member dequeue restacks and retests like a reviewer bounce", async t => {
  const x = fixture(t, 2);
  const dequeued = x.entries[0]!;
  const survivor = x.entries[1]!;
  scriptSurvivorApplies(x, [survivor], ["after-4"]);
  const result = await removeMemberAndRetest(x.batch, dequeued.id, { kind: "dequeued" }, deps(x));
  assert.deepEqual(result, { kind: "retest" });
  assert.equal(x.f.store.mergeQueue.get(dequeued.id)?.state, "dequeued");
  assert.equal(x.f.store.mergeQueue.get(dequeued.id)?.reason, undefined);
  assert.equal(x.f.store.mergeQueue.batches.forEntry(dequeued.id), x.batch.id);
  assert.equal(x.f.store.mergeQueue.get(survivor.id)?.reason, `restacked after PR #${dequeued.pr} removal; new QA required`);
});

test("S5: an unchanged diff keeps the approve and only missing reviewers are dispatched", async t => {
  const x = fixture(t, 3, { skipReviewIndex: [2] });
  const rejected = x.entries[0]!;
  const kept = x.entries[1]!;
  const noReview = x.entries[2]!;
  const after = ["after-kept", "after-noreview"];
  scriptSurvivorApplies(x, [kept, noReview], after);
  const phases: MergedDiffPhase[] = [
    { pr: kept.pr, before: { parent: "base-tree", result: x.trees[1]!.expected_tree }, after: { parent: "base-tree", result: after[0]! } },
    { pr: noReview.pr, before: { parent: x.trees[1]!.expected_tree, result: x.trees[2]!.expected_tree }, after: { parent: after[0]!, result: after[1]! } },
  ];
  x.f.scriptRestackDiff({ pr: kept.pr, before: "same", after: "same" });
  x.f.scriptRestackDiff({ pr: noReview.pr, before: "same2", after: "same2" });
  const result = await removeMemberAndRetest(x.batch, rejected.id, { kind: "bounced", reason: "changes requested" }, deps(x, mergedDiffFromScripts(x.f, phases)));
  assert.deepEqual(result, { kind: "retest" });
  assert.equal(x.f.dispatchCount("reviewer"), 0, "removal itself must not dispatch; the driver calls dispatchRetest separately");
  assert.equal(x.f.dispatchCount("qa"), 0);
  const afterRemoval = f7Batch(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id }));
  assert.equal(afterRemoval.needs_retest, 1);

  const dispatchRetest = await loadDispatchRetest();
  x.f.scriptQa({ tests_run: 1, failures: 0 });
  x.f.scriptReviewer("approve");
  await dispatchRetest(afterRemoval, retestDeps(x));
  assert.equal(x.f.dispatchCount("reviewer"), 1);
  assert.equal(x.f.calls.find(c => c.role === "reviewer")?.cwd, noReview.worktree);
  assert.equal(x.f.dispatchCount("qa"), 1);
  const saved = x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })!;
  const keptMember = saved.members.find(m => m.entry_id === kept.id);
  assert.equal(keptMember?.review_run_id, `review-${kept.id}`);
});

test("S6: a changed diff voids the approve and dispatches one fresh reviewer", async t => {
  const x = fixture(t, 2);
  const rejected = x.entries[0]!;
  const changed = x.entries[1]!;
  scriptSurvivorApplies(x, [changed], ["after-6"]);
  const phases: MergedDiffPhase[] = [
    { pr: changed.pr, before: { parent: "base-tree", result: x.trees[1]!.expected_tree }, after: { parent: "base-tree", result: "after-6" } },
  ];
  x.f.scriptRestackDiff({ pr: changed.pr, before: "d-before", after: "d-after" });
  const result = await removeMemberAndRetest(x.batch, rejected.id, { kind: "bounced", reason: "changes requested" }, deps(x, mergedDiffFromScripts(x.f, phases)));
  assert.deepEqual(result, { kind: "retest" });
  assert.equal(x.f.dispatchCount("reviewer"), 0, "removal itself must not dispatch; voiding the approve is not a dispatch");
  const afterRemoval = f7Batch(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id }));
  const member = afterRemoval.members.find(m => m.entry_id === changed.id);
  assert.equal(member?.review_run_id, undefined);
  assert.ok(x.f.store.getRun(`review-${changed.id}`), "the voided review run row stays for audit");

  const dispatchRetest = await loadDispatchRetest();
  x.f.scriptQa({ tests_run: 1, failures: 0 });
  x.f.scriptReviewer("approve");
  await dispatchRetest(afterRemoval, retestDeps(x));
  assert.equal(x.f.dispatchCount("reviewer"), 1, "dispatchRetest must dispatch exactly one fresh reviewer for the voided member");
  assert.equal(x.f.calls.find(c => c.role === "reviewer")?.cwd, changed.worktree);
});

test("#400: dispatchRetest scopes the automatic retest reviewer brief to the member's own stack commit", async t => {
  const x = fixture(t, 3, { skipReviewIndex: [2] });
  const rejected = x.entries[0]!;
  const kept = x.entries[1]!;
  const noReview = x.entries[2]!;
  const after = ["after-kept-400", "after-noreview-400"];
  scriptSurvivorApplies(x, [kept, noReview], after);
  const phases: MergedDiffPhase[] = [
    { pr: kept.pr, before: { parent: "base-tree", result: x.trees[1]!.expected_tree }, after: { parent: "base-tree", result: after[0]! } },
    { pr: noReview.pr, before: { parent: x.trees[1]!.expected_tree, result: x.trees[2]!.expected_tree }, after: { parent: after[0]!, result: after[1]! } },
  ];
  x.f.scriptRestackDiff({ pr: kept.pr, before: "same-400a", after: "same-400a" });
  x.f.scriptRestackDiff({ pr: noReview.pr, before: "same-400b", after: "same-400b" });
  const result = await removeMemberAndRetest(x.batch, rejected.id, { kind: "bounced", reason: "changes requested" }, deps(x, mergedDiffFromScripts(x.f, phases)));
  assert.deepEqual(result, { kind: "retest" });
  const afterRemoval = f7Batch(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id }));

  const dispatchRetest = await loadDispatchRetest();
  x.f.scriptQa({ tests_run: 1, failures: 0 });
  x.f.scriptReviewer("approve");
  const seen: { index: number; count: number }[] = [];
  await dispatchRetest(afterRemoval, {
    ...retestDeps(x),
    memberStackCommit: (survivorIndex: number, survivorCount: number) => {
      seen.push({ index: survivorIndex, count: survivorCount });
      return survivorIndex === 2 ? "stack-commit-noreview-400" : undefined;
    },
    stackFirstParent: (commit: string) => (commit === "stack-commit-noreview-400" ? "stack-parent-noreview-400" : undefined),
  });
  assert.deepEqual(seen, [{ index: 2, count: 2 }], "the missing reviewer is the 2nd of 2 survivors the restacked stack holds");
  assert.equal(x.f.dispatchCount("reviewer"), 1);
  const reviewerCall = x.f.calls.find(c => c.role === "reviewer");
  assert.equal(reviewerCall?.cwd, noReview.worktree);
  assert.match(reviewerCall?.brief ?? "", /## Review scope/);
  assert.ok(reviewerCall?.brief.includes("stack-commit-noreview-400"), reviewerCall?.brief);
  assert.ok(reviewerCall?.brief.includes("stack-parent-noreview-400"), reviewerCall?.brief);
});

test("#400: dispatchRetest falls back to a generic scope sentence when the stack commit cannot be resolved", async t => {
  const x = fixture(t, 2);
  const rejected = x.entries[0]!;
  const changed = x.entries[1]!;
  scriptSurvivorApplies(x, [changed], ["after-400-fallback"]);
  const phases: MergedDiffPhase[] = [
    { pr: changed.pr, before: { parent: "base-tree", result: x.trees[1]!.expected_tree }, after: { parent: "base-tree", result: "after-400-fallback" } },
  ];
  x.f.scriptRestackDiff({ pr: changed.pr, before: "d-before-400", after: "d-after-400" });
  const result = await removeMemberAndRetest(x.batch, rejected.id, { kind: "bounced", reason: "changes requested" }, deps(x, mergedDiffFromScripts(x.f, phases)));
  assert.deepEqual(result, { kind: "retest" });
  const afterRemoval = f7Batch(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id }));

  const dispatchRetest = await loadDispatchRetest();
  x.f.scriptQa({ tests_run: 1, failures: 0 });
  x.f.scriptReviewer("approve");
  const source = x.f.store.mergeQueue.batches.sourceShaOf(afterRemoval.id, changed.id) ?? "source-sha-400-fallback";
  if (source === "source-sha-400-fallback") assert.equal(x.f.store.mergeQueue.batches.recordSourceSha(afterRemoval.id, changed.id, source, 7), true);
  await dispatchRetest(afterRemoval, { ...retestDeps(x), memberStackCommit: () => undefined });
  assert.equal(x.f.dispatchCount("reviewer"), 1);
  const reviewerCall = x.f.calls.find(c => c.role === "reviewer");
  assert.equal(reviewerCall?.cwd, changed.worktree);
  const brief = reviewerCall?.brief ?? "";
  assert.match(brief, /## Review scope/);
  assert.ok(brief.includes(`git -C ${changed.worktree} diff origin/main...${source}`), brief);
  assert.doesNotMatch(brief, /git log origin\/main\.\.HEAD/);
});

test("#400: the fallback scope reviews origin/main...HEAD only when no stacked head was ever pushed", () => {
  const brief = reviewerBriefWithFallbackScope("base", { cwd: "/wt" });
  assert.match(brief, /git -C \/wt diff origin\/main\.\.\.HEAD/);
  assert.doesNotMatch(brief, /other batch members/);
  assert.match(reviewerBriefWithFallbackScope("base", { cwd: "/wt", sourceSha: "abc" }), /git -C \/wt diff origin\/main\.\.\.abc/);
});

test("S7: F13-only assertions for a bounced member and unmerged survivors", async t => {
  const x = fixture(t, 2);
  const rejected = x.entries[0]!;
  const survivor = x.entries[1]!;
  scriptSurvivorApplies(x, [survivor], ["after-7"]);
  const result = await removeMemberAndRetest(x.batch, rejected.id, { kind: "bounced", reason: "changes requested" }, deps(x));
  assert.deepEqual(result, { kind: "retest" });
  assert.equal(x.f.merges.length, 0);
  assert.equal(x.f.store.mergeQueue.get(rejected.id)?.state, "bounced");
  assert.equal(x.f.store.mergeQueue.get(survivor.id)?.state, "integrating");
  assert.ok(x.f.calls.every(c => c.role === "qa" || c.role === "reviewer"));
});

test("S8: equal restack diff ids keep the approve with zero reviewer dispatches", async t => {
  const x = fixture(t, 2);
  const rejected = x.entries[0]!;
  const survivor = x.entries[1]!;
  scriptSurvivorApplies(x, [survivor], ["after-8"]);
  const phases: MergedDiffPhase[] = [
    { pr: survivor.pr, before: { parent: "base-tree", result: x.trees[1]!.expected_tree }, after: { parent: "base-tree", result: "after-8" } },
  ];
  x.f.scriptRestackDiff({ pr: survivor.pr, before: "equal-id", after: "equal-id" });
  const result = await removeMemberAndRetest(x.batch, rejected.id, { kind: "bounced", reason: "changes requested" }, deps(x, mergedDiffFromScripts(x.f, phases)));
  assert.deepEqual(result, { kind: "retest" });
  assert.equal(x.f.dispatchCount("reviewer"), 0, "removal itself must not dispatch");
  assert.equal(x.f.dispatchCount("qa"), 0);
  const afterRemoval = f7Batch(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id }));
  assert.equal(afterRemoval.members.find(m => m.entry_id === survivor.id)?.review_run_id, `review-${survivor.id}`);

  const dispatchRetest = await loadDispatchRetest();
  x.f.scriptQa({ tests_run: 1, failures: 0 });
  await dispatchRetest(afterRemoval, retestDeps(x));
  assert.equal(x.f.dispatchCount("reviewer"), 0, "an equal before/after id must not get a new reviewer dispatch");
  assert.equal(x.f.dispatchCount("qa"), 1, "the one retest qa is still dispatched");
  const saved = x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })!;
  assert.equal(saved.members.find(m => m.entry_id === survivor.id)?.review_run_id, `review-${survivor.id}`);
});

test("S9: different restack diff ids void the approve and dispatch one reviewer before the wait", async t => {
  const x = fixture(t, 2);
  const rejected = x.entries[0]!;
  const survivor = x.entries[1]!;
  scriptSurvivorApplies(x, [survivor], ["after-9"]);
  const phases: MergedDiffPhase[] = [
    { pr: survivor.pr, before: { parent: "base-tree", result: x.trees[1]!.expected_tree }, after: { parent: "base-tree", result: "after-9" } },
  ];
  x.f.scriptRestackDiff({ pr: survivor.pr, before: "d-before-9", after: "d-after-9" });
  const result = await removeMemberAndRetest(x.batch, rejected.id, { kind: "bounced", reason: "changes requested" }, deps(x, mergedDiffFromScripts(x.f, phases)));
  assert.deepEqual(result, { kind: "retest" });
  assert.equal(x.f.dispatchCount("reviewer"), 0, "removal itself must not dispatch");
  const afterRemoval = f7Batch(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id }));
  assert.equal(afterRemoval.members.find(m => m.entry_id === survivor.id)?.review_run_id, undefined);

  const dispatchRetest = await loadDispatchRetest();
  x.f.scriptQa({ tests_run: 1, failures: 0 });
  x.f.scriptReviewer("approve");
  await dispatchRetest(afterRemoval, retestDeps(x));
  assert.equal(x.f.dispatchCount("reviewer"), 1);
  assert.equal(x.f.calls.find(c => c.role === "reviewer")?.cwd, survivor.worktree);
  assert.equal(x.f.dispatchCount("qa"), 1);
  // Both calls are issued through the same fake dispatch log before this helper waits on either
  // run; the reviewer call for the voided survivor appears in that log alongside the retest qa.
  assert.deepEqual(x.f.calls.filter(c => c.role === "reviewer" || c.role === "qa").map(c => c.role).sort(), ["qa", "reviewer"]);
});

test("S10: transaction 1 invalidates QA before checkout and a git throw stays pending", async t => {
  const x = fixture(t, 2);
  const rejected = x.entries[0]!;
  const survivor = x.entries[1]!;
  x.f.scriptCheckout(new Error("checkout failed"));
  const result = await removeMemberAndRetest(x.batch, rejected.id, { kind: "bounced", reason: "changes requested" }, deps(x));
  assert.equal(result.kind, "pending");
  assert.match(result.error, /checkout failed/);
  assert.equal(x.f.store.mergeQueue.get(rejected.id)?.state, "bounced");
  const saved = f7Batch(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id }));
  assert.equal(saved.members.some(m => m.entry_id === rejected.id), false, "readOpen hides removed members");
  assert.equal(saved.qa_class, undefined);
  assert.equal(saved.qa_run_id, undefined);
  assert.equal(saved.removal_entry_id, rejected.id);
  assert.equal(saved.needs_retest, 0);
  assert.equal(x.f.merges.length, 0);
  assert.equal(saved.members.some(m => m.entry_id === survivor.id), true);
});

test("S11: removal checks out the derived k-prefix base without fetching main and fails closed when that commit is gone", async t => {
  await t.test("the derived k-prefix base is used, with no fetch", async t2 => {
    const x = fixture(t2, 3);
    const merged = x.entries[0]!;
    const rejected = x.entries[1]!;
    const survivor = x.entries[2]!;
    assert.equal(x.f.store.mergeQueue.cas(merged.id, { state: "integrating" }, { state: "merged", merge_sha: "landed", updated_at: 6 }), true);
    x.f.moveMain("external-tree");
    scriptSurvivorApplies(x, [survivor], ["after-11"]);
    const good = await removeMemberAndRetest(x.batch, rejected.id, { kind: "dequeued" }, deps(x));
    assert.deepEqual(good, { kind: "retest" });
    const checkoutCall = x.f.stackCalls.find(c => c.op === "checkout");
    assert.equal(checkoutCall && "baseTree" in checkoutCall ? (checkoutCall as { baseTree?: string }).baseTree : undefined, x.trees[0]!.expected_tree);
    assert.equal(x.f.stackCalls.some(c => c.op === "fetch"), false);
  });

  await t.test("a missing k-prefix commit fails closed as pending with no merge", async t2 => {
    const x = fixture(t2, 3);
    const merged = x.entries[0]!;
    assert.equal(x.f.store.mergeQueue.cas(merged.id, { state: "integrating" }, { state: "merged", merge_sha: "landed", updated_at: 6 }), true);
    x.f.scriptCheckout(new Error("no commit at that tree"));
    const rejected = x.entries[1]!;
    const result = await removeMemberAndRetest(x.batch, rejected.id, { kind: "bounced", reason: "changes requested" }, deps(x));
    assert.equal(result.kind, "pending");
    assert.match(result.error, /no commit at that tree/);
    const saved = x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })!;
    assert.equal(saved.qa_class, undefined);
    assert.equal(x.f.merges.length, 0);
  });
});

test("S12: removal deletes stale memo rows and blocks half merges until the retest", async t => {
  const x = fixture(t, 4);
  const api = x.f.store.mergeQueue.batches as unknown as {
    insertQa(input: { batchId: number; memberKey: string; baseTree: string; phase: "classify" | "confirm"; attempt: 1 | 2; at: number; qaRunId?: string; class?: "green" | "real_red" | "inconclusive"; testedTree?: string }): boolean;
    qaFor(batchId: number, key: string, base: string, phase: "classify" | "confirm"): unknown[];
  };
  const laterPair = [x.entries[2]!.id, x.entries[3]!.id].join(",");
  assert.equal(api.insertQa({
    batchId: x.batch.id, memberKey: laterPair, baseTree: "base-tree", phase: "classify", attempt: 1, at: 6,
    qaRunId: "memo-qa", class: "green", testedTree: x.trees[3]!.expected_tree,
  }), true);
  assert.equal(api.qaFor(x.batch.id, laterPair, "base-tree", "classify").length, 1);
  const rejected = x.entries[0]!;
  scriptSurvivorApplies(x, x.entries.slice(1), ["after-a", "after-b", "after-c"]);
  const result = await removeMemberAndRetest(x.batch, rejected.id, { kind: "bounced", reason: "changes requested" }, deps(x));
  assert.deepEqual(result, { kind: "retest" });
  assert.equal(api.qaFor(x.batch.id, laterPair, "base-tree", "classify").length, 0);

  x.f.setMain("base-tree");
  const afterRemoval = x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })!;
  const laterIds = [x.entries[2]!.id, x.entries[3]!.id];
  const staleAttempt = await mergeStack(afterRemoval, laterIds, afterRemoval.base_tree, x.trees[3]!.expected_tree, mergeBoundaryDepsFor(x));
  assert.deepEqual(staleAttempt, { kind: "handoff", reason: "precondition" }, "the deleted memo's tested tree no longer matches the restacked prefix, so the half must not merge");
  assert.equal(x.f.merges.length, 0, "no prMerge call happens on the stale memo's say-so");

  // Once a new qa is scripted green for the current (post-removal) prefix, the same mechanism
  // that would classify it lets a real merge proceed; this is what the deleted memo could not
  // do. Record that green class through the real store path the retest dispatch would use —
  // attachQaRun then recordQa (the F5/F6 fixture pattern) — against the actual post-removal
  // survivor trees, not the deleted memo's.
  const survivorTrees = afterRemoval.members.map(member => ({ entry_id: member.entry_id, expected_tree: member.expected_tree! }));
  assert.equal(x.f.store.mergeQueue.batches.attachQaRun(x.batch.id, survivorTrees, "qa-fresh", 7), true);
  assert.equal(x.f.store.mergeQueue.batches.recordQa(x.batch.id, {
    qa_class: "green", tested_tree: survivorTrees.at(-1)!.expected_tree, qa_run_id: "qa-fresh", updated_at: 8,
  }), true);
  const freshBatch = x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })!;
  assert.equal(freshBatch.qa_class, "green");
  assert.equal(freshBatch.qa_run_id, "qa-fresh");

  // The fresh half needs its own apply result: the stale attempt above consumed the removal's
  // apply scripts, and a reviewer must exist again for the survivor whose approve was voided.
  const freshTree = "after-a";
  x.f.scriptStack({ apply: { class: "clean", paths: [], tree: freshTree } });
  assert.equal(x.f.store.mergeQueue.batches.attachReviewRun(x.batch.id, x.entries[1]!.id, "review-fresh", 8), true);
  insertReviewerRun(x, "review-fresh", x.entries[1]!.worktree, "verdict: approve");
  x.f.scriptPrMerge({
    result: { pr: x.entries[1]!.pr, kind: "backend", url: "", head: "head", mergeable: true, merged: true, gates: [], merge_sha: "merge-survivor-1" },
    tree: freshTree,
  });
  const freshAttempt = await mergeStack(freshBatch, [x.entries[1]!.id], freshBatch.base_tree, freshTree, mergeBoundaryDepsFor(x));
  assert.deepEqual(freshAttempt, { kind: "merged" });
  assert.equal(x.f.merges.length, 1, "a merge only proceeds once a correct, current tested tree replaces the deleted memo");
  assert.equal(x.f.merges[0]!.pr, x.entries[1]!.pr);
});

test("S15: a merging dequeue is refused with no write", async t => {
  const x = fixture(t, 2);
  const merging = x.entries[0]!;
  assert.equal(x.f.store.mergeQueue.cas(merging.id, { state: "integrating" }, { state: "merging", updated_at: 6 }), true);
  const result = await removeMemberAndRetest(x.batch, merging.id, { kind: "dequeued" }, deps(x));
  assert.deepEqual(result, { kind: "refused", reason: "merging" });
  assert.equal(x.f.store.mergeQueue.get(merging.id)?.state, "merging");
  assert.equal(x.f.stackCalls.some(c => c.op === "checkout"), false);
  assert.equal(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })?.members.some(m => m.entry_id === merging.id), true);
});

test("S16: incidents and an uncertain_merge cursor refuse removal without a write", async t => {
  const x = fixture(t, 2);
  const api = x.f.store.mergeQueue.batches as unknown as {
    recordIncident(input: { batchId: number; entryId: number; landedPr: number; mergeSha: string; expectedTree: string; actualTree: string; state: "confirmed_mismatch"; drain: "stopped"; nextStep: string; at: number }): boolean;
  };
  assert.equal(api.recordIncident({
    batchId: x.batch.id, entryId: x.entries[0]!.id, landedPr: x.entries[0]!.pr, mergeSha: "sha",
    expectedTree: "tree", actualTree: "other", state: "confirmed_mismatch", drain: "stopped",
    nextStep: "inspect the incident and reconcile main before deciding what to do next", at: 6,
  }), true);
  const incidentResult = await removeMemberAndRetest(x.batch, x.entries[1]!.id, { kind: "bounced", reason: "r" }, deps(x));
  assert.deepEqual(incidentResult, { kind: "refused", reason: "incident" });

  const y = fixture(t, 2);
  assert.equal(y.f.store.mergeQueue.batches.setResolveCursor(y.batch.id, `uncertain_merge:${y.entries[0]!.id}:5`, 6), true);
  const cursorResult = await removeMemberAndRetest(y.batch, y.entries[1]!.id, { kind: "bounced", reason: "r" }, deps(y));
  assert.deepEqual(cursorResult, { kind: "refused", reason: "uncertain_merge" });
  assert.equal(y.f.store.mergeQueue.batches.readOpen({ id: y.batch.id })?.resolve_cursor, `uncertain_merge:${y.entries[0]!.id}:5`);
});

test("S17: an aborted batch can still close on the last removal", async t => {
  const x = fixture(t, 1);
  assert.equal(x.f.store.mergeQueue.batches.abortOpen(6) >= 1, true);
  assert.equal(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })?.aborted_at, 6);
  const only = x.entries[0]!;
  const result = await removeMemberAndRetest(x.batch, only.id, { kind: "bounced", reason: "r" }, deps(x));
  assert.deepEqual(result, { kind: "closed" });
  assert.equal(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id }), undefined);
});

test("S18: resume finishes the pending removal without merging", async t => {
  const x = fixture(t, 2);
  const rejected = x.entries[0]!;
  const survivor = x.entries[1]!;
  x.f.scriptCheckout(new Error("first throw"));
  const first = await removeMemberAndRetest(x.batch, rejected.id, { kind: "bounced", reason: "r" }, deps(x));
  assert.equal(first.kind, "pending");
  assert.match(first.error, /first throw/);
  x.f.reopen();
  const reopened = f7Batch(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id }));
  assert.equal(reopened.removal_entry_id, rejected.id);
  assert.equal(reopened.qa_class, undefined);
  scriptSurvivorApplies(x, [survivor], ["after-18"]);
  const resumed = await removeMemberAndRetest(reopened, rejected.id, { kind: "bounced", reason: "r" }, deps(x));
  assert.deepEqual(resumed, { kind: "retest" });
  assert.equal(x.f.merges.length, 0);
  const finalBatch = f7Batch(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id }));
  assert.equal(finalBatch.removal_entry_id, undefined);
});

function insertReviewerRun(x: Fixture, runId: string, cwd: string, result: string, concluded = true) {
  x.f.store.insertRun({
    id: runId, role: "reviewer", requested_tier: "t", label: "", tags: {}, brief_path: "b",
    checkout: cwd, cwd, timeout_s: 60, created_at: 1, status: concluded ? "done" : "running",
    ...(concluded ? { concluded_at: 7, report: { result } } : {}),
  });
}

test("S21: reviewerRejection findings, default reason and multi-rejection draining", async t => {
  const x = fixture(t, 1, { skipReviewIndex: [0] });
  const entry = x.entries[0]!;
  assert.equal(await reviewerRejection(x.f.store, x.batch, entry), undefined, "no review_run_id");
  assert.equal(x.f.store.mergeQueue.batches.attachReviewRun(x.batch.id, entry.id, "rr-1", 6), true);
  insertReviewerRun(x, "rr-1", entry.worktree, "", false);
  assert.equal(await reviewerRejection(x.f.store, x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })!, x.f.store.mergeQueue.get(entry.id)!), undefined, "run not concluded");
  x.f.store.insertRun({ id: "rr-2", role: "reviewer", requested_tier: "t", label: "", tags: {}, brief_path: "b",
    checkout: entry.worktree, cwd: entry.worktree, timeout_s: 60, created_at: 1, status: "done", concluded_at: 7, report: { result: "" } });
  assert.equal(x.f.store.mergeQueue.batches.attachReviewRun(x.batch.id, entry.id, "rr-2", 8), false, "attachReviewRun only fills NULL");

  const y = fixture(t, 1, { skipReviewIndex: [0] });
  const yEntry = y.entries[0]!;
  const yBatch = y.f.store.mergeQueue.batches.readOpen({ id: y.batch.id })!;
  const yTags = { queue_batch_id: String(yBatch.id), queue_attempt: batchAttemptFingerprint(yBatch) };
  assert.equal(y.f.store.mergeQueue.batches.attachReviewRun(y.batch.id, yEntry.id, "rr-empty", 6), true);
  y.f.store.insertRun({ id: "rr-empty", role: "reviewer", requested_tier: "t", label: "", tags: yTags, brief_path: "b",
    checkout: yEntry.worktree, cwd: yEntry.worktree, timeout_s: 60, created_at: 1, status: "done", concluded_at: 7, report: { result: "" } });
  y.f.store.insertRun({ id: "rr-empty-2", role: "reviewer", requested_tier: "t", label: "", tags: yTags, brief_path: "b",
    checkout: yEntry.worktree, cwd: yEntry.worktree, timeout_s: 60, created_at: 2, status: "done", concluded_at: 8, report: { result: "verdict: changes\nsome finding" } });
  const defaultReason = await reviewerRejection(y.f.store, yBatch, yEntry);
  assert.equal(defaultReason, "reviewer inconclusive: reviewer verdict is not approve");

  const z = fixture(t, 1, { skipReviewIndex: [0] });
  const zEntry = z.entries[0]!;
  assert.equal(z.f.store.mergeQueue.batches.attachReviewRun(z.batch.id, zEntry.id, "rr-multiline", 6), true);
  insertReviewerRun(z, "rr-multiline", zEntry.worktree, "verdict: changes\nline one\nline two");
  const multiline = await reviewerRejection(z.f.store, z.f.store.mergeQueue.batches.readOpen({ id: z.batch.id })!, z.f.store.mergeQueue.get(zEntry.id)!);
  assert.equal(typeof multiline, "string");
  assert.equal(multiline!.includes("\n"), false);
  assert.ok(multiline!.length <= 500);

  const w = fixture(t, 2, { skipReviewIndex: [0, 1] });
  const first = w.entries[0]!, second = w.entries[1]!;
  assert.equal(w.f.store.mergeQueue.batches.attachReviewRun(w.batch.id, first.id, "rr-first", 6), true);
  assert.equal(w.f.store.mergeQueue.batches.attachReviewRun(w.batch.id, second.id, "rr-second", 6), true);
  insertReviewerRun(w, "rr-first", first.worktree, "verdict: changes\nnope-1");
  insertReviewerRun(w, "rr-second", second.worktree, "verdict: changes\nnope-2");
  const findingsFirst = await reviewerRejection(w.f.store, w.batch, first);
  const findingsSecond = await reviewerRejection(w.f.store, w.batch, second);
  assert.equal(typeof findingsFirst, "string");
  assert.equal(typeof findingsSecond, "string");
  const removedFirst = await removeMemberAndRetest(w.batch, first.id, { kind: "bounced", reason: findingsFirst! }, deps(w));
  assert.notEqual(removedFirst.kind, "refused");
  const reopenedW = w.f.store.mergeQueue.batches.readOpen({ id: w.batch.id });
  assert.ok(reopenedW === undefined || reopenedW.members.some(m => m.entry_id === second.id));
});

test("S22: a thrown checkout leaves a pending removal instead of the old class", async t => {
  const x = fixture(t, 2);
  const rejected = x.entries[0]!;
  x.f.scriptCheckout(new Error("checkout threw"));
  const result = await removeMemberAndRetest(x.batch, rejected.id, { kind: "bounced", reason: "r" }, deps(x));
  assert.equal(result.kind, "pending");
  assert.match(result.error, /checkout threw/);
  const saved = f7Batch(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id }));
  assert.equal(saved.qa_class, undefined);
  assert.equal(saved.removal_entry_id, rejected.id);
});

function removedAt(x: Fixture, entryId: number): number | null {
  const db = new DatabaseSync(x.f.dbPath, { readOnly: true });
  try {
    const row = db.prepare("SELECT removed_at FROM merge_queue_batch_members WHERE batch_id = ? AND entry_id = ?").get(x.batch.id, entryId) as { removed_at: number | null } | undefined;
    return row?.removed_at ?? null;
  } finally { db.close(); }
}

/** Checkout keeps failing until `release` is called. The fake drain's script is one-shot. */
function holdingCheckout(x: Fixture, message: string) {
  let hold = true;
  const base = deps(x);
  return {
    ...base,
    stack: {
      ...x.f,
      checkoutTree(batchId: number, path: string, tree: string) {
        if (hold) {
          const error = new Error(message);
          (error as Error & { stderr?: string }).stderr = "fatal: checkout kept failing\n";
          throw error;
        }
        x.f.checkoutTree(batchId, path, tree);
      },
    },
    release() { hold = false; },
  };
}

test("#426: a pending removal whose checkout keeps throwing still dequeues another member", async t => {
  const x = fixture(t, 3);
  const [first, second, survivor] = x.entries;
  const held = holdingCheckout(x, "checkout keeps failing");
  const started = await removeMemberAndRetest(x.batch, first!.id, { kind: "bounced", reason: "changes requested" }, held);
  assert.equal(started.kind, "pending");
  assert.match(started.error, /checkout keeps failing/);
  assert.match(started.error, /fatal: checkout kept failing/);
  const result = await removeMemberAndRetest(x.batch, second!.id, { kind: "dequeued" }, held);
  assert.equal(result.kind, "pending");
  assert.match(result.error, /checkout keeps failing/);
  assert.equal(x.f.store.mergeQueue.get(second!.id)?.state, "dequeued");
  assert.equal(typeof removedAt(x, second!.id), "number");
  const open = f7Batch(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id }));
  assert.equal(open.removal_entry_id, second!.id);
  assert.equal(open.members.some(member => member.entry_id === survivor!.id), true);
  assert.equal(open.members.some(member => member.entry_id === second!.id), false);
});

test("#426: dequeuing every remaining survivor while a removal is pending closes the batch", async t => {
  const x = fixture(t, 3);
  const [first, second, third] = x.entries;
  const held = holdingCheckout(x, "checkout keeps failing");
  const started = await removeMemberAndRetest(x.batch, first!.id, { kind: "bounced", reason: "r" }, held);
  assert.equal(started.kind, "pending");
  const middle = await removeMemberAndRetest(x.batch, second!.id, { kind: "dequeued" }, held);
  assert.equal(middle.kind, "pending");
  assert.match(middle.error, /checkout keeps failing/);
  const closed = await removeMemberAndRetest(x.batch, third!.id, { kind: "dequeued" }, held);
  assert.deepEqual(closed, { kind: "closed" });
  assert.equal(x.f.store.mergeQueue.get(second!.id)?.state, "dequeued");
  assert.equal(x.f.store.mergeQueue.get(third!.id)?.state, "dequeued");
  assert.equal(typeof removedAt(x, second!.id), "number");
  assert.equal(typeof removedAt(x, third!.id), "number");
  assert.equal(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id }), undefined);
});

test("#426: once checkout succeeds, the pending removal restacks only the remaining survivors", async t => {
  const x = fixture(t, 3);
  const [first, second, survivor] = x.entries;
  const held = holdingCheckout(x, "checkout keeps failing");
  await removeMemberAndRetest(x.batch, first!.id, { kind: "bounced", reason: "changes requested" }, held);
  const pending = await removeMemberAndRetest(x.batch, second!.id, { kind: "dequeued" }, held);
  assert.equal(pending.kind, "pending");
  assert.equal(x.f.store.mergeQueue.get(second!.id)?.state, "dequeued");
  held.release();
  scriptSurvivorApplies(x, [survivor!], ["after-remaining"]);
  const resumed = f7Batch(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id }));
  const result = await removeMemberAndRetest(resumed, second!.id, { kind: "dequeued" }, held);
  assert.deepEqual(result, { kind: "retest" });
  const open = f7Batch(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id }));
  assert.equal(open.removal_entry_id, undefined);
  assert.deepEqual(open.members.map(member => member.entry_id), [survivor!.id]);
  assert.equal(open.members[0]?.expected_tree, "after-remaining");
  assert.deepEqual(x.f.stackCalls.filter(call => call.op === "apply").map(call => call.entryId), [survivor!.id]);
});

test("F7 fake merged-diff adapter requires a scripted phase", () => {
  const drain = createFakeDrain();
  try {
    assert.throws(() => mergedDiffFromScripts(drain, []).patchId("base", "tip"), { code: "unscripted" });
  } finally { drain.close(); }
});

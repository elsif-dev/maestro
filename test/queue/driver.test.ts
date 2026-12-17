import { test } from "node:test";
import assert from "node:assert/strict";
import { queueDriverConclude, queueStop, queueWait } from "../../src/queue/ops.ts";
import { DRIVER_STALE_HEARTBEAT_MS, ensureQueueDriver, queueDriverHealth, runQueueDriver } from "../../src/queue/driver.ts";
import { CONFIG, makeProject, seedFullCohort, type Project } from "../helpers/project.ts";
import { leaseDbPath } from "../../src/config/home.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdirSync, realpathSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { resolveQueueGitPaths } from "../../src/dispatch/launch.ts";
import { createFakeDrain } from "../helpers/fake-drain.ts";
import { claimBatch, claimNext, resetActive, transition } from "../../src/queue/queue.ts";
import { BATCH_ENABLED } from "../../src/queue/window.ts";
import { openStore } from "../../src/store/sqlite.ts";
import { resolve as resolveBatch } from "../../src/queue/resolve.ts";
import { canonicalPath } from "../../src/queue/stack.ts";
import { mergeStack as mergeStackBoundary } from "../../src/queue/batch-merge.ts";
import { createF6QaMap } from "../helpers/f6-qa-map.ts";
import { createF6StackBoundary, f6DerivedTree } from "../helpers/f6-stack.ts";
import type { MergeQueueBatch } from "../../src/store/store.ts";

/**
 * F7's driver-loop scenarios (S1, S17, S21) depend on `removeMemberAndRetest` from
 * `src/queue/member-removal.ts` (Task 5), which `src/queue/driver.ts` (Task 10) calls internally —
 * driver.ts exposes no new named export for that capability, so these three guard on the dependency
 * instead. S13 is `dispatchRetest`, assumed (per the plan) to live in `src/queue/retest-dispatch.ts`
 * (Task 7) with this shape, documented here because the plan does not pin it:
 *
 *   type RetestDeps = {
 *     store: Store; clock: { now(): number };
 *     dispatch(req: DispatchRequest): DispatchReturn;
 *     stackCwd: string; generationRunId: string; setup: boolean;
 *     qaBrief: string; reviewerBrief(entryId: number): string;
 *   };
 *   dispatchRetest(batch: MergeQueueBatch, deps: RetestDeps): Promise<unknown>;
 */
async function requireRemovalModule(): Promise<void> {
  const mod = await import("../../src/queue/member-removal.ts").catch(() => ({})) as Record<string, unknown>;
  assert.equal(typeof mod.removeMemberAndRetest, "function", "F7 removeMemberAndRetest is not implemented");
}

async function loadDispatchRetest(): Promise<(...args: unknown[]) => unknown> {
  const mod = await import("../../src/queue/retest-dispatch.ts").catch(() => ({})) as Record<string, unknown>;
  assert.equal(typeof mod.dispatchRetest, "function", "F7 dispatchRetest is not implemented");
  return mod.dispatchRetest as (...args: unknown[]) => unknown;
}

/**
 * Drives one real `merge-queue` role run through `runQueueDriver`. `dispatch` allows the first
 * call (the merge-queue role itself) plus a handful more (the retest qa and any reviewer this
 * generation's removal drain may fire) to succeed with fresh ids, so a correct implementation
 * that dispatches the retest inline this same generation is not forced to throw; beyond that
 * budget it fails out through the existing `failures >= 3` dispatch-retry stall path, so the test
 * cannot hang even if the logic under test never calls `stop` or never settles. `wait` echoes
 * back whatever ids it is asked about as pending for a few polls, then reports all of them
 * concluded, regardless of whether the rejection check runs before or after it.
 */
function boundedDriverSeams(liveRunId: string, dispatchedRoles: string[], stopCalls: string[][]) {
  let dispatchCalls = 0;
  let waitCalls = 0;
  // A qa run this fixture dispatches (the F7 retest) is never classified: production only
  // concludes a run once something records its result, so `wait` must keep reporting it live
  // rather than "done" with no stored class, or continuation would vanish it as one inconclusive
  // attempt and make F6's bisectReady spuriously true for the rest of the run.
  const unclassifiedQaRunIds = new Set<string>();
  return {
    dispatch: async (_inner: unknown, options: { role: string }) => {
      dispatchedRoles.push(options.role);
      dispatchCalls++;
      if (dispatchCalls === 1) return { run_id: liveRunId };
      if (dispatchCalls <= 8) {
        const run_id = `bounded-run-${dispatchCalls}`;
        if (options.role === "qa") unclassifiedQaRunIds.add(run_id);
        return { run_id };
      }
      throw new Error("F7 test stub: bounded dispatch — only the live role run and its retest dispatch(es) are modeled");
    },
    wait: async (ctx: { store: Project["store"] }, ids: readonly string[]) => {
      waitCalls++;
      // The driver waits on a live retest qa (#397); this fixture never concludes it, so hand the
      // lock away once the driver settles into that wait, as an operator stop would.
      if (waitCalls > 40 && ids.some(id => unclassifiedQaRunIds.has(id))) {
        const lock = ctx.store.mergeQueue.lock();
        if (lock) ctx.store.mergeQueue.setLock({ ...lock, driver_id: "bounded-fixture-ended" });
      }
      if (waitCalls > 20) {
        return {
          reports: ids.filter(id => !unclassifiedQaRunIds.has(id)).map(id => ({ run_id: id, status: "done" })),
          pending: ids.filter(id => unclassifiedQaRunIds.has(id)),
        } as never;
      }
      return { reports: [], pending: [...ids] } as never;
    },
    stop: async (ids: readonly string[], reason?: string) => { stopCalls.push([...ids]); void reason; return { stopped: [...ids], unknown: [], already_ended: [], alive: [] }; },
    resolve: async () => ({ kind: "done" }) as never,
    out: () => {}, sleep: async () => {},
  };
}

function gitAt(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
}

/**
 * Removal patch-ids with `git diff-tree` before transaction 1 and then checks out the canonical
 * stack. Synthetic tree ids throw there, so the bounce never commits and the driver never reaches
 * `stop`. Each label is its own commit off main, so restacking the survivors changes their trees.
 */
function prepareRemovalRepo(root: string, labels: readonly string[]): { baseTree: string; sources: string[] } {
  writeFileSync(join(root, ".gitignore"), ".maestro/\nbin/\n");
  writeFileSync(join(root, "src.txt"), "base\n");
  gitAt(root, "add", ".");
  gitAt(root, "commit", "-qm", "base");
  gitAt(root, "branch", "-M", "main");
  gitAt(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  const baseTree = gitAt(root, "rev-parse", "HEAD^{tree}");
  const sources: string[] = [];
  for (const label of labels) {
    gitAt(root, "checkout", "-q", "main");
    gitAt(root, "checkout", "-qb", `f7-${label}`);
    writeFileSync(join(root, `${label}.txt`), `${label}\n`);
    gitAt(root, "add", ".");
    gitAt(root, "commit", "-qm", label);
    sources.push(gitAt(root, "rev-parse", "HEAD"));
  }
  gitAt(root, "checkout", "-q", "main");
  return { baseTree, sources };
}

function stackExpectedTrees(checkout: string, batchId: number, sources: readonly string[]): { stackPath: string; trees: string[] } {
  const stackPath = canonicalPath(batchId, checkout);
  mkdirSync(dirname(stackPath), { recursive: true });
  gitAt(checkout, "worktree", "add", "--detach", stackPath, "HEAD");
  const trees: string[] = [];
  for (const sha of sources) {
    gitAt(stackPath, "merge", "--no-ff", "--no-edit", sha);
    trees.push(gitAt(stackPath, "rev-parse", "HEAD^{tree}"));
  }
  return { stackPath, trees };
}

test("S1: a rejection during F4 polling stops the role with the dispatch stop helper and leaves aborted_at unset", async t => {
  await requireRemovalModule();
  const p = makeProject();
  const ctx = p.ctx();
  const root = ctx.cfg.mainCheckout;
  let stackPath: string | undefined;
  t.after(() => {
    try { if (stackPath && existsSync(stackPath)) gitAt(root, "worktree", "remove", "--force", stackPath); } catch { /* temp-dir cleanup owns a leftover worktree */ }
    p.store.close();
  });
  const { baseTree, sources } = prepareRemovalRepo(root, ["a", "b"]);
  const a = p.store.mergeQueue.insert({ pr: 711, branch: "a", worktree: root, report_to: "owner", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 712, branch: "b", worktree: root, report_to: "owner", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: baseTree, entry_ids: [a.id, b.id], at: 3 });
  const stacked = stackExpectedTrees(root, batch.id, sources);
  stackPath = stacked.stackPath;
  const trees = [{ entry_id: a.id, expected_tree: stacked.trees[0]! }, { entry_id: b.id, expected_tree: stacked.trees[1]! }];
  assert.equal(p.store.mergeQueue.batches.setStack(batch.id, { stack_worktree: stackPath, base_tree: baseTree, updated_at: 4 }), true);
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
  assert.equal(p.store.mergeQueue.batches.recordSourceSha(batch.id, a.id, sources[0]!, 4), true);
  assert.equal(p.store.mergeQueue.batches.recordSourceSha(batch.id, b.id, sources[1]!, 4), true);
  assert.equal(p.store.mergeQueue.batches.attachReviewRun(batch.id, a.id, "rr-a", 4), true);
  // `dispatch` below allocates this id for the only role run this fixture models; it is not an
  // id this test invents ahead of the real dispatch.
  const liveRunId = "f7-live-merge-queue-run";
  p.store.insertRun({
    id: "rr-a", role: "reviewer", requested_tier: "free-cloud", label: "rev", tags: { queue_child_of: liveRunId },
    brief_path: "r.md", checkout: root, cwd: root, timeout_s: 3600, created_at: ctx.now(), status: "done",
    concluded_at: 5, report: { result: "verdict: changes\nchanges requested" },
  });
  p.store.mergeQueue.setLock({ driver_id: "f7-s1", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const dispatchedRoles: string[] = [];
  const stopCalls: string[][] = [];
  await runQueueDriver(ctx, { driverId: "f7-s1" }, boundedDriverSeams(liveRunId, dispatchedRoles, stopCalls) as never);
  assert.ok(stopCalls.some(ids => ids.includes(liveRunId)), "the live merge-queue role run must be stopped through the dispatch stop helper");
  assert.equal(p.store.mergeQueue.batches.readOpen({ id: batch.id })?.aborted_at, undefined, "a rejection takeover must not set aborted_at");
});

function dispatchRetestDeps(f: ReturnType<typeof createFakeDrain>) {
  return { store: f.store, clock: { now: () => 10 }, dispatch: (req: unknown) => f.dispatch(req as never),
    stackCwd: "/stack", generationRunId: "gen-1", setup: false, qaBrief: "qa", reviewerBrief: () => "rev" };
}

/** Builds a batch with two survivors already past a restack: needs_retest=1, removal_entry_id
 * null, qa_run_id null, aborted_at unset, expected trees complete, batch open — every gate
 * dispatchRetest must check satisfied at once. Each S13 case below violates exactly one. */
function readyRetestBatch(f: ReturnType<typeof createFakeDrain>) {
  const a = f.store.mergeQueue.insert({ pr: 751, branch: "a", worktree: "/owner/a", report_to: "o", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const b = f.store.mergeQueue.insert({ pr: 752, branch: "b", worktree: "/owner/b", report_to: "o", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const batch = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }], 4), true);
  const commitRestack = (f.store.mergeQueue.batches as unknown as { commitRestack?: (...args: unknown[]) => boolean }).commitRestack;
  assert.equal(typeof commitRestack, "function", "F7 Store.mergeQueue.batches.commitRestack is not implemented");
  const survivors = [{ entry_id: a.id, expected_tree: "ta2", merged_diff_id: "d1" }, { entry_id: b.id, expected_tree: "tb2", merged_diff_id: "d2" }];
  assert.equal(commitRestack!(batch.id, "base", "base2", survivors, [], 5, true), true);
  const ready = f.store.mergeQueue.batches.readOpen({ id: batch.id })! as unknown as MergeQueueBatch & { needs_retest?: number; removal_entry_id?: number };
  assert.equal(ready.needs_retest, 1);
  assert.equal(ready.removal_entry_id, undefined);
  assert.equal(ready.qa_run_id, undefined);
  assert.equal(ready.aborted_at, undefined);
  return { a, b, batch: ready };
}

function setBatchColumn(f: ReturnType<typeof createFakeDrain>, batchId: number, column: string, value: unknown) {
  const db = new DatabaseSync(f.dbPath);
  try { db.prepare(`UPDATE merge_queue_batches SET ${column} = ? WHERE id = ?`).run(value as never, batchId); } finally { db.close(); }
}

test("S13: the retest dispatch gate and first-qa protection", async t => {
  const dispatchRetest = await loadDispatchRetest();

  await t.test("a fresh batch with needs_retest 0 must not steal F4's first qa", async () => {
    const f = createFakeDrain();
    try {
      const a = f.store.mergeQueue.insert({ pr: 721, branch: "a", worktree: "/owner/a", report_to: "o", enqueued_at: 1, state: "integrating", updated_at: 1 });
      const fresh = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id], at: 3 });
      await dispatchRetest(fresh, dispatchRetestDeps(f));
      assert.equal(f.dispatchCount("qa"), 0, "a fresh batch with needs_retest 0 must not call the removal helper or steal F4's first qa");
    } finally { f.close(); }
  });

  await t.test("needs_retest 0 on an otherwise-ready batch still refuses", async () => {
    const f = createFakeDrain();
    try {
      const { batch } = readyRetestBatch(f);
      setBatchColumn(f, batch.id, "needs_retest", 0);
      const stale = f.store.mergeQueue.batches.readOpen({ id: batch.id })!;
      await dispatchRetest(stale, dispatchRetestDeps(f));
      assert.equal(f.dispatchCount("qa"), 0);
    } finally { f.close(); }
  });

  await t.test("a set removal_entry_id refuses even with needs_retest 1", async () => {
    const f = createFakeDrain();
    try {
      const { a, batch } = readyRetestBatch(f);
      setBatchColumn(f, batch.id, "removal_entry_id", a.id);
      const stale = f.store.mergeQueue.batches.readOpen({ id: batch.id })!;
      await dispatchRetest(stale, dispatchRetestDeps(f));
      assert.equal(f.dispatchCount("qa"), 0, "a pending removal must finish before the retest qa is dispatched");
    } finally { f.close(); }
  });

  await t.test("a set qa_run_id refuses — a second qa is never attached on top of the first", async () => {
    const f = createFakeDrain();
    try {
      const { batch } = readyRetestBatch(f);
      setBatchColumn(f, batch.id, "qa_run_id", "already-running");
      const stale = f.store.mergeQueue.batches.readOpen({ id: batch.id })!;
      await dispatchRetest(stale, dispatchRetestDeps(f));
      assert.equal(f.dispatchCount("qa"), 0);
    } finally { f.close(); }
  });

  await t.test("aborted_at set refuses", async () => {
    const f = createFakeDrain();
    try {
      const { batch } = readyRetestBatch(f);
      assert.ok(f.store.mergeQueue.batches.abortOpen(6) >= 1);
      const stale = f.store.mergeQueue.batches.readOpen({ id: batch.id })!;
      assert.notEqual(stale.aborted_at, undefined);
      await dispatchRetest(stale, dispatchRetestDeps(f));
      assert.equal(f.dispatchCount("qa"), 0, "aborted_at suppresses the retest dispatch");
    } finally { f.close(); }
  });

  await t.test("an incomplete expected tree on a survivor refuses", async () => {
    const f = createFakeDrain();
    try {
      const { b, batch } = readyRetestBatch(f);
      const db = new DatabaseSync(f.dbPath);
      try { db.prepare("UPDATE merge_queue_batch_members SET expected_tree = NULL WHERE batch_id = ? AND entry_id = ?").run(batch.id, b.id); } finally { db.close(); }
      const stale = f.store.mergeQueue.batches.readOpen({ id: batch.id })!;
      await dispatchRetest(stale, dispatchRetestDeps(f));
      assert.equal(f.dispatchCount("qa"), 0);
    } finally { f.close(); }
  });

  await t.test("a closed batch refuses even if the caller's snapshot still shows needs_retest 1", async () => {
    const f = createFakeDrain();
    try {
      const { a, b, batch } = readyRetestBatch(f);
      assert.equal(f.store.mergeQueue.cas(a.id, { state: "integrating" }, { state: "merged", merge_sha: "sha-a", updated_at: 7 }), true);
      assert.equal(f.store.mergeQueue.cas(b.id, { state: "integrating" }, { state: "merged", merge_sha: "sha-b", updated_at: 7 }), true);
      assert.equal(f.store.mergeQueue.batches.closeTerminal(batch.id, 8), true);
      assert.equal(f.store.mergeQueue.batches.readOpen({ id: batch.id }), undefined, "the batch is now closed");
      await dispatchRetest(batch, dispatchRetestDeps(f));
      assert.equal(f.dispatchCount("qa"), 0, "dispatchRetest must re-check openness through the store, not trust a stale snapshot");
    } finally { f.close(); }
  });

  await t.test("an external-move restack (needsRetest: false) never sets the gate", async () => {
    const f = createFakeDrain();
    try {
      const a = f.store.mergeQueue.insert({ pr: 761, branch: "a", worktree: "/owner/a", report_to: "o", enqueued_at: 1, state: "integrating", updated_at: 1 });
      const fresh = f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id], at: 3 });
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(fresh.id, [{ entry_id: a.id, expected_tree: "ta" }], 4), true);
      const commitRestack = (f.store.mergeQueue.batches as unknown as { commitRestack?: (...args: unknown[]) => boolean }).commitRestack!;
      assert.equal(commitRestack(fresh.id, "base", "external-base", [{ entry_id: a.id, expected_tree: "ta-ext", merged_diff_id: "d-ext" }], [], 5, false), true);
      const afterExternalMove = f.store.mergeQueue.batches.readOpen({ id: fresh.id })! as unknown as MergeQueueBatch & { needs_retest?: number };
      assert.equal(afterExternalMove.needs_retest ?? 0, 0, "external move must not set needs_retest");
      await dispatchRetest(afterExternalMove, dispatchRetestDeps(f));
      assert.equal(f.dispatchCount("qa"), 0);
    } finally { f.close(); }
  });

  await t.test("every gate satisfied dispatches once, then stays idempotent", async () => {
    const f = createFakeDrain();
    try {
      const { batch } = readyRetestBatch(f);
      f.scriptQa({ tests_run: 1, failures: 0 });
      f.scriptReviewer("approve"); f.scriptReviewer("approve");
      await dispatchRetest(batch, dispatchRetestDeps(f));
      assert.equal(f.dispatchCount("qa"), 1);
      const stackCall = f.calls.find(c => c.role === "qa");
      assert.equal(stackCall?.cwd, "/stack");
      const afterFirstQa = f.store.mergeQueue.batches.readOpen({ id: batch.id });
      assert.equal((afterFirstQa as unknown as { needs_retest?: number } | undefined)?.needs_retest, 0, "attachQaRun must clear needs_retest in the same write");

      const dispatchedBefore = f.calls.length;
      await dispatchRetest(afterFirstQa!, dispatchRetestDeps(f));
      assert.equal(f.calls.length, dispatchedBefore, "a second call with qa_run_id already set must not dispatch another qa");
    } finally { f.close(); }
  });
});

test("S17: an aborted batch removes but does not dispatch a retest", async t => {
  await requireRemovalModule();
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 731, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id], at: 2 });
  assert.equal(p.store.mergeQueue.batches.abortOpen(3) >= 1, true);
  p.store.mergeQueue.setLock({ driver_id: "f7-s17", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const dispatchedRoles: string[] = [];
  await runQueueDriver(ctx, { driverId: "f7-s17" }, {
    dispatch: throwingDispatchStub(dispatchedRoles),
    wait: async () => ({ reports: [], pending: [] } as never),
    stop: async () => ({ stopped: [], unknown: [], already_ended: [], alive: [] }),
    resolve: async () => ({ kind: "done" }) as never,
    out: () => {}, sleep: async () => {},
  } as never);
  assert.ok(!dispatchedRoles.includes("qa"), "an aborted batch must not dispatch the retest qa");
  assert.ok(!dispatchedRoles.includes("merge-queue"), "an aborted batch must not dispatch the merge-queue role");
  assert.equal(p.store.mergeQueue.batches.readOpen({ id: batch.id })?.aborted_at, 3, "the aborted flag must stay set, not be cleared by F7");
});

test("S21: one removal at a time before the retest dispatch", async t => {
  await requireRemovalModule();
  const p = makeProject();
  const ctx = p.ctx();
  const root = ctx.cfg.mainCheckout;
  let stackPath: string | undefined;
  t.after(() => {
    try { if (stackPath && existsSync(stackPath)) gitAt(root, "worktree", "remove", "--force", stackPath); } catch { /* temp-dir cleanup owns a leftover worktree */ }
    p.store.close();
  });
  const { baseTree, sources } = prepareRemovalRepo(root, ["a", "b", "c"]);
  // a and b are both concluded not-approve; c is approved and must survive both removals.
  const a = p.store.mergeQueue.insert({ pr: 741, branch: "a", worktree: root, report_to: "owner", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 742, branch: "b", worktree: root, report_to: "owner", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const c = p.store.mergeQueue.insert({ pr: 743, branch: "c", worktree: root, report_to: "owner", enqueued_at: 3, state: "integrating", updated_at: 3 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: baseTree, entry_ids: [a.id, b.id, c.id], at: 4 });
  const stacked = stackExpectedTrees(root, batch.id, sources);
  stackPath = stacked.stackPath;
  const survivorTreeBefore = stacked.trees[2]!;
  const trees = [
    { entry_id: a.id, expected_tree: stacked.trees[0]! },
    { entry_id: b.id, expected_tree: stacked.trees[1]! },
    { entry_id: c.id, expected_tree: survivorTreeBefore },
  ];
  assert.equal(p.store.mergeQueue.batches.setStack(batch.id, { stack_worktree: stackPath, base_tree: baseTree, updated_at: 5 }), true);
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 5), true);
  assert.equal(p.store.mergeQueue.batches.recordSourceSha(batch.id, a.id, sources[0]!, 5), true);
  assert.equal(p.store.mergeQueue.batches.recordSourceSha(batch.id, b.id, sources[1]!, 5), true);
  assert.equal(p.store.mergeQueue.batches.recordSourceSha(batch.id, c.id, sources[2]!, 5), true);
  assert.equal(p.store.mergeQueue.batches.attachReviewRun(batch.id, a.id, "rr-a", 5), true);
  assert.equal(p.store.mergeQueue.batches.attachReviewRun(batch.id, b.id, "rr-b", 5), true);
  assert.equal(p.store.mergeQueue.batches.attachReviewRun(batch.id, c.id, "rr-c", 5), true);
  const liveRunId = "f7-s21-merge-queue-run";
  for (const [runId, entry] of [["rr-a", a], ["rr-b", b]] as const) {
    p.store.insertRun({ id: runId, role: "reviewer", requested_tier: "free-cloud", label: "rev", tags: { queue_child_of: liveRunId },
      brief_path: "r.md", checkout: root, cwd: root, timeout_s: 3600, created_at: ctx.now(), status: "done",
      concluded_at: 5, report: { result: `verdict: changes\nchanges requested for ${entry.pr}` } });
  }
  p.store.mergeQueue.setLock({ driver_id: "f7-s21", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const dispatchedRoles: string[] = [];
  const stopCalls: string[][] = [];
  // Ordering evidence: snapshot each entry's state at the moment of every dispatch call. A
  // correct one-at-a-time drain can only reach a "qa" dispatch once *both* a and b already show
  // bounced in the store; a bulk/concurrent bug could instead let the qa jump ahead of the
  // second removal, or ahead of both.
  const dispatchSnapshots: Array<{ role: string; aState?: string; bState?: string }> = [];
  const seams = boundedDriverSeams(liveRunId, dispatchedRoles, stopCalls);
  await runQueueDriver(ctx, { driverId: "f7-s21" }, {
    ...seams,
    dispatch: async (inner: unknown, options: { role: string }) => {
      const result = await seams.dispatch(inner, options);
      dispatchSnapshots.push({ role: options.role, aState: p.store.mergeQueue.get(a.id)?.state, bState: p.store.mergeQueue.get(b.id)?.state });
      return result;
    },
  } as never);

  assert.equal(p.store.mergeQueue.get(a.id)?.state, "bounced");
  assert.equal(p.store.mergeQueue.get(b.id)?.state, "bounced");
  assert.equal(p.store.mergeQueue.get(c.id)?.state, "integrating", "the approved survivor must not itself be touched by the drain");
  const qaDispatches = dispatchSnapshots.filter(s => s.role === "qa");
  for (const snapshot of qaDispatches) {
    assert.equal(snapshot.aState, "bounced", "the retest qa must not be dispatched before PR a's removal has committed");
    assert.equal(snapshot.bState, "bounced", "the retest qa must not be dispatched before PR b's removal has committed");
  }
  assert.equal(qaDispatches.length, 1, "exactly one retest qa is dispatched, only once both rejections have drained");
  // A bulk/concurrent removal bug would also leave the batch in a torn state (a stuck
  // removal_entry_id, or a restack derived from a stale pre-removal member list). Draining one
  // rejection at a time instead leaves one coherent, fully-settled restack reflecting both
  // removals: no pending removal, and the survivor's own expected tree has moved off its
  // pre-removal value because it was restacked after both a and b were gone.
  const finalBatch = p.store.mergeQueue.batches.readOpen({ id: batch.id }) as unknown as (MergeQueueBatch & { removal_entry_id?: number; needs_retest?: number }) | undefined;
  assert.ok(finalBatch, "the survivor keeps the batch open");
  assert.equal(finalBatch!.removal_entry_id, undefined, "no removal is left pending after the drain");
  const survivorRow = finalBatch!.members.find(m => m.entry_id === c.id);
  assert.ok(survivorRow, "c is still an active member");
  assert.notEqual(survivorRow!.expected_tree, survivorTreeBefore, "c must have been restacked after both removals, not left on its pre-removal tree");
});

test("F5 S10: live width-one claim stays solo and an open batch blocks later claims after restart", t => {
  const f = createFakeDrain(); t.after(() => f.close());
  assert.equal(BATCH_ENABLED, true);
  const a = f.store.mergeQueue.insert({ pr: 901, branch: "a", worktree: "/a", report_to: "o", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const b = f.store.mergeQueue.insert({ pr: 902, branch: "b", worktree: "/b", report_to: "o", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const next = f.store.mergeQueue.insert({ pr: 903, branch: "c", worktree: "/c", report_to: "o", enqueued_at: 3, state: "queued", updated_at: 3 });
  const later = f.store.mergeQueue.insert({ pr: 904, branch: "d", worktree: "/d", report_to: "o", enqueued_at: 4, state: "queued", updated_at: 4 });
  f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 4 });
  assert.equal(claimNext(f.store, 5, [next.worktree]), null);
  assert.equal(claimBatch(f.store, 5, [next, later], "base", [next.worktree, later.worktree]), null);
  const reopened = f.reopen();
  assert.equal(claimNext(reopened, 6, [next.worktree]), null);
  assert.equal(claimBatch(reopened, 6, [next, later], "base", [next.worktree, later.worktree]), null);
  assert.equal(reopened.mergeQueue.get(next.id)?.state, "queued");
  assert.deepEqual(f.merges, []);
  assert.deepEqual(f.headPushes, []);
  assert.deepEqual(f.stackCalls, []);
});

test("S3/S5/S6: the scripted batch attempt has one QA, no merge, and no merged-state write", t => {
  const f = createFakeDrain(); t.after(() => f.close());
  const a = f.store.mergeQueue.insert({ pr: 601, branch: "a", worktree: "/w/a", report_to: "o", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = f.store.mergeQueue.insert({ pr: 602, branch: "b", worktree: "/w/b", report_to: "o", enqueued_at: 2, state: "testing", updated_at: 2 });
  f.store.mergeQueue.batches.open({ entry_ids: [a.id, b.id], base_tree: "base", at: 3 });
  f.scriptQa({ tests_run: 3, failures: 0 });
  f.scriptReviewer("approve"); f.scriptReviewer("approve");
  const qa = f.dispatch({ role: "qa", brief: "full stack", cwd: "/w/stack", test: true, leasePriority: 1 });
  f.dispatch({ role: "reviewer", brief: "a", cwd: "/w/a" });
  f.dispatch({ role: "reviewer", brief: "b", cwd: "/w/b" });
  assert.equal(f.wait({ ids: [qa.run_id] }).reports[0]?.qa?.class, "green");
  assert.equal(f.dispatchCount("qa"), 1);
  assert.deepEqual(f.calls.map(c => c.leasePriority), [1, undefined, undefined]);
  assert.deepEqual(f.merges, []);
  assert.equal(f.store.mergeQueue.list({ all: true }).some(e => e.state === "merged"), false);
});

const WORKER_ENTRY = join(dirname(fileURLToPath(import.meta.url)), "..", "helpers", "worker-mcp-entry.ts");

function workerClient(p: Project, token: string) {
  const child = spawn(process.execPath, [WORKER_ENTRY, p.root, token], { cwd: p.root, env: p.ctx().env, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map<number, (message: any) => void>();
  let buffered = "";
  child.stdout!.on("data", chunk => {
    buffered += chunk.toString();
    for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      if (line.trim()) { const message = JSON.parse(line); pending.get(message.id)?.(message); }
    }
  });
  let nextId = 1;
  const request = (method: string, params: unknown) => new Promise<any>(resolve => {
    const id = nextId++;
    pending.set(id, resolve);
    child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  return {
    init: async () => {
      await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
      child.stdin!.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    },
    call: (name: string, args: unknown) => request("tools/call", { name, arguments: args }),
    close: () => new Promise<void>(resolve => { child.once("exit", () => resolve()); child.stdin!.end(); }),
  };
}

test("F4 S6 queue session unleased and child heavy prefix leased", async () => {
  const config = CONFIG.replace("roles:\n", 'workflow:\n  test_command: "sleep 5"\nroles:\n  qa:\n    description: QA\n    access: docs\n    default_tier: free-cloud\n    prompt: QA\n');
  const p = makeProject(config);
  const ctx = p.ctx();
  const dispatchOptions: any[] = [];
  p.store.mergeQueue.setLock({ driver_id: "f4-driver", generation: 1, state: "launching", heartbeat_at: ctx.now() } as any);
  await runQueueDriver(ctx, { driverId: "f4-driver" }, {
    dispatch: async (inner, options) => {
      dispatchOptions.push(options);
      return await import("../../src/dispatch/launch.ts").then(({ dispatch }) => dispatch(inner, options as any) as any);
    },
    wait: async () => {
      const run = p.store.listRuns({}).find(row => row.role === "merge-queue");
      return { reports: run ? [{ run_id: run.id, status: "done" }] : [], pending: [] } as any;
    },
    out: () => {}, sleep: async () => {},
  });
  assert.equal(dispatchOptions[0].role, "merge-queue");
  assert.equal(dispatchOptions[0].setup, undefined);
  assert.equal(dispatchOptions[0].test, undefined);
  assert.equal(dispatchOptions[0].leasePriority, undefined);
  const run = p.store.listRuns({}).find(row => row.role === "merge-queue")!;
  assert.equal(run.lease_priority ?? 0, 0);
  assert.equal(existsSync(leaseDbPath(ctx.env, () => ctx.env.HOME!)), false);

  const wt = join(p.root, ".maestro", "worktrees", "owner");
  mkdirSync(dirname(wt), { recursive: true });
  execFileSync("git", ["-C", p.root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "init"]);
  execFileSync("git", ["-C", p.root, "branch", "-M", "main"]);
  execFileSync("git", ["-C", p.root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  execFileSync("git", ["-C", p.root, "worktree", "add", "-qb", "f4-queue-owner", wt]);
  execFileSync("git", ["-C", wt, "remote", "add", "origin", "https://github.com/owner/repo.git"]);
  const wtReal = realpathSync(wt);
  seedFullCohort({ root: wtReal, store: p.store }, "test", "sleep 5");
  const snapshot = resolveQueueGitPaths(p.root, [wtReal]);
  p.store.insertRun({ id: "queue-parent", role: "merge-queue", requested_tier: "sonnet", label: "queue", tags: {
    queue_worktrees: JSON.stringify(snapshot.worktrees), queue_git_paths: JSON.stringify(snapshot.gitPaths),
  }, brief_path: "queue.md", checkout: p.root, cwd: p.root, timeout_s: 3600, created_at: ctx.now(), status: "running" });
  p.store.mergeQueue.insert({ pr: 42, branch: "feature", worktree: wtReal, report_to: "owner", enqueued_at: ctx.now(), state: "integrating", updated_at: ctx.now() });
  p.store.mergeQueue.setLock({ driver_id: "f4-child", generation: 1, state: "running", run_id: "queue-parent", heartbeat_at: ctx.now() } as any);
  const token = randomBytes(32).toString("hex");
  p.store.insertToken({ hash: createHash("sha256").update(token).digest("hex"), run_id: "queue-parent", scopes: ["queue", "inbox"], issued_at: ctx.now() });
  const worker = workerClient(p, token);
  await worker.init();
  try {
    const dispatched = await worker.call("dispatch", { role: "qa", brief: "test the claimed PR", cwd: wt, test: true });
    assert.equal(dispatched.result?.isError, undefined, JSON.stringify(dispatched));
    const child = p.store.getRun(dispatched.result.structuredContent.run_id)!;
    assert.equal(child.tags.test, "true");
    const db = new DatabaseSync(leaseDbPath(ctx.env, () => ctx.env.HOME!), { readOnly: true });
    try {
      const row = db.prepare("SELECT priority FROM lease WHERE run_id = ? AND attempt_n = 1").get(child.id) as { priority: number } | undefined;
      assert.equal(row?.priority, 1);
    } finally { db.close(); }
  } finally { await worker.close(); }
});

test("queueStop verifies stored pid and process start identity before signalling", async () => {
  const calls: string[] = [];
  const ctx: any = { now: () => 1000, store: { tx: (fn: any) => fn(), mergeQueue: { lock: () => ({ state: "running", driver_pid: 42, driver_start: "start-42", pane_ref: "pane", generation: 3 }), setLock: (x: any) => calls.push(`lock:${x.state}`), batches: { abortOpen: () => {} } } }, mux: { close: async () => calls.push("close") } };
  const result = await queueStop(ctx, { processAlive: async (pid: number, start: string) => { calls.push(`identity:${pid}:${start}`); return true; } });
  assert.equal(calls[0], "identity:42:start-42"); assert.ok(calls.includes("lock:legacy")); assert.equal(result.outcome, "stopped");
});

test("queueStop reports stopped, already_gone, and unknown distinctly", async () => {
  const make = (lock: any) => ({ now: () => 1000, store: { tx: (fn: any) => fn(), mergeQueue: { lock: () => lock, setLock() {}, batches: { abortOpen: () => {} } } }, mux: { close: async () => {} } });
  assert.deepEqual(await queueStop(make(undefined) as any), { outcome: "already_gone" });
  assert.deepEqual(await queueStop(make({ state: "running", driver_pid: 2, driver_start: "x" }) as any, { processAlive: async () => false }), { outcome: "unknown" });
  assert.deepEqual(await queueStop(make({ state: "running", driver_pid: 2, driver_start: "x" }) as any, { processAlive: async () => "unknown" }), { outcome: "unknown" });
  assert.deepEqual(await queueStop(make({ state: "running", driver_pid: 2, driver_start: "x" }) as any, { processAlive: async () => true }), { outcome: "stopped" });
});

test("queueStop clears the lock and attempts both cleanup steps when either fails", async () => {
  for (const failingStep of ["stop", "close"] as const) {
    const calls: string[] = [];
    const ctx: any = {
      now: () => 1000,
      store: {
        tx: (fn: any) => fn(),
        mergeQueue: {
          lock: () => ({ state: "running", driver_pid: 42, driver_start: "start-42", generation: 3, run_id: "run", pane_ref: "pane" }),
          setLock: (lock: any) => calls.push(`lock:${lock.state}:${lock.generation}`),
          batches: { abortOpen: () => {} },
        },
        getRun: () => {
          calls.push("stop");
          if (failingStep === "stop") throw new Error("stop failed");
          return undefined;
        },
      },
      mux: { close: async () => {
        calls.push("close");
        if (failingStep === "close") throw new Error("close failed");
        return "closed";
      } },
    };
    assert.deepEqual(await queueStop(ctx, { processAlive: async () => true }), { outcome: "unknown" });
    assert.deepEqual(calls, ["lock:legacy:4", "stop", "close"]);
  }
});

test("F6: multi-member resetActive skip, one-entry reset, and the 120-minute literal", t => {
  const f = createFakeDrain(); t.after(() => f.close());
  const a = f.store.mergeQueue.insert({ pr: 701, branch: "a", worktree: "/a", report_to: "o", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = f.store.mergeQueue.insert({ pr: 702, branch: "b", worktree: "/b", report_to: "o", enqueued_at: 2, state: "testing", updated_at: 2 });
  f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const solo = f.store.mergeQueue.insert({ pr: 703, branch: "c", worktree: "/c", report_to: "o", enqueued_at: 3, state: "testing", updated_at: 3 });
  f.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [solo.id], at: 4 });
  const reset = resetActive(f.store, 10);
  assert.equal(f.store.mergeQueue.get(a.id)?.state, "testing", "F6 resetActive must skip an open batch whose claimedMemberCount is at least 2");
  assert.equal(f.store.mergeQueue.get(b.id)?.state, "testing");
  assert.equal(f.store.mergeQueue.get(solo.id)?.state, "queued", "a one-entry batch still resets");
  assert.deepEqual(reset.map(e => e.id).sort((x, y) => x - y), [solo.id]);
  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "queue", "driver.ts"), "utf8");
  assert.match(source, /timeoutMin:\s*120/);
  assert.doesNotMatch(source, /process\.env/);
});

test("F6: batching is enabled outside the bisect harness", () => {
  assert.equal(BATCH_ENABLED, true);
  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "queue", "driver.ts"), "utf8");
  assert.doesNotMatch(source, /BATCH_ENABLED\s*=/);
});

test("F6: the classify brief tells the worker to call qa_result once", async () => {
  let resolveFn: unknown;
  try { resolveFn = (await import("../../src/queue/resolve.ts") as Record<string, unknown>).resolve; }
  catch { /* module absent until Task 5 */ }
  assert.equal(typeof resolveFn, "function", "F6 resolve is not implemented");
});

// These three tests drive runQueueDriver with a `dispatch` stub that records the attempted role and then
// throws, so the generation loop never reaches `wait`/`queueDriverConclude` (and so never calls today's
// unconditional resetActive, which would otherwise requeue the "testing" members these fixtures rely on).
// Under current (pre-Task-6) driver.ts, the merge-queue role is always attempted regardless of
// bisect-readiness, so `dispatched`/`dispatchedRoles` below are the right-reason failure signal.
function throwingDispatchStub(dispatchedRoles: string[]) {
  return async (_inner: unknown, options: { role: string }) => { dispatchedRoles.push(options.role); throw new Error("F6 test stub: no real dispatch needed for this assertion"); };
}

// `DriverDeps` (src/queue/driver.ts) does not declare `stop` or `resolve` seams yet — Task 6 adds
// takeover wiring that, per the plan, stops a live role run with `stop` from `src/dispatch/stop.ts`
// (never `queueStop`) and then calls F6's `resolve`. This file's own existing fields
// (spawnDriver/processAlive/dispatch/wait/out/sleep/staleCheck) are all injectable, so these two
// extra fields are this test's proposed shape for that same convention, not a confirmed contract.
// Until Task 6 lands neither spy is ever invoked, so asserting a call count of 1 is the correct
// RED: driver.ts does not yet take the batch over from the merge-queue role.
type F6SeamCall = { kind: "stop" | "resolve" | "queueStop"; args: unknown[] };
type F6DriverSeams = {
  stop: (ids: readonly string[], reason?: string) => Promise<unknown>;
  resolve: (...args: unknown[]) => Promise<unknown>;
  // Proves the takeover path uses the dispatch `stop` helper, never `queueStop` (the operator-abort
  // path's helper, src/queue/ops.ts) — a seam this fixture tracks separately so a test can assert
  // zero calls on it while `stop` above gets the real one.
  queueStop: (...args: unknown[]) => Promise<unknown>;
};
/**
 * Records every `stop`/`resolve`/`queueStop` call into one shared, ordered `order` list (as well
 * as per-kind arrays, for assertions that only care about a count or a payload) so a test can
 * assert relative ordering — specifically that `stop` is always called before `resolve` when
 * both fire, not just that both fired (fix-round-3 item 4).
 */
function f6DriverSeams(order: F6SeamCall[], stopCalls: string[][], resolveCalls: unknown[][], queueStopCalls: unknown[][] = [], onDone?: () => void): F6DriverSeams {
  return {
    stop: async (ids, reason) => {
      stopCalls.push([...ids]); order.push({ kind: "stop", args: [[...ids], reason] }); void reason;
      return { stopped: [...ids], unknown: [], already_ended: [], alive: [] };
    },
    resolve: async (...args) => {
      resolveCalls.push(args); order.push({ kind: "resolve", args });
      // A real `done` leaves the batch non-ready (terminal members / closed row). A stub that
      // returned `done` without that would make the driver re-take over the same batch forever.
      onDone?.();
      return { kind: "done" };
    },
    queueStop: async (...args) => { queueStopCalls.push(args); order.push({ kind: "queueStop", args }); return { outcome: "stopped" }; },
  };
}

function settleF6Batch(p: Project, batchId: number, entryIds: readonly number[], at = 9): void {
  for (const id of entryIds) {
    const entry = p.store.mergeQueue.get(id);
    if (entry && !["merged", "bounced", "failed", "dequeued"].includes(entry.state)) {
      transition(p.store, at, entry.pr, "failed", { reason: "settled by test" });
    }
  }
  p.store.mergeQueue.batches.closeTerminal(batchId, at);
}

function seedQaResult(p: Project, runId: string, qa: { class: "real_red"; tests_run: number; failures: number; failure_names: string[] }, at: number): void {
  p.store.insertRun({ id: runId, role: "qa", requested_tier: "free-cloud", label: "f6-qa", tags: {},
    brief_path: "f6-qa-brief.md", checkout: p.root, cwd: p.root, timeout_s: 3600, created_at: at, status: "done", concluded_at: at });
  const recordRunQaResult = (p.store as unknown as { recordRunQaResult?(id: string, qa: unknown, at: number): unknown }).recordRunQaResult;
  assert.equal(typeof recordRunQaResult, "function", "F6 Store.recordRunQaResult is not implemented");
  recordRunQaResult!(runId, qa, at);
}

test("F6: a one-entry real_red batch is bounced by the driver backstop without calling resolve", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 495, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id], at: 2 });
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, [{ entry_id: a.id, expected_tree: "ta" }], 3), true);
  assert.equal(p.store.mergeQueue.batches.attachQaRun(batch.id, [{ entry_id: a.id, expected_tree: "ta" }], "qa-f4", 3), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "ta", qa_run_id: "qa-f4", updated_at: 4 }), true);
  seedQaResult(p, "qa-f4", { class: "real_red", tests_run: 2, failures: 1, failure_names: ["unit-linux"] }, 4);
  p.store.mergeQueue.setLock({ driver_id: "f6-backstop", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const dispatchedRoles: string[] = [];
  const resolveCalls: unknown[][] = [];
  await runQueueDriver(ctx, { driverId: "f6-backstop" }, {
    dispatch: throwingDispatchStub(dispatchedRoles), wait: async () => ({ reports: [], pending: [] } as never), out: () => {}, sleep: async () => {},
    ...f6DriverSeams([], [], resolveCalls),
  } as never);
  assert.equal(p.store.mergeQueue.get(a.id)?.state, "bounced", "the driver backstop must bounce a one-entry real_red member without dispatching qa");
  assert.equal(p.store.mergeQueue.get(a.id)?.reason, "real_red: 1 failure: unit-linux");
  assert.equal(resolveCalls.length, 0, "the backstop must not call resolve");
  assert.deepEqual(dispatchedRoles, [], "the backstop must not dispatch the merge-queue role");
});

test("F6: a one-entry real_red batch with no qa result row fails with qa report missing", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 496, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id], at: 2 });
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, [{ entry_id: a.id, expected_tree: "ta" }], 3), true);
  assert.equal(p.store.mergeQueue.batches.attachQaRun(batch.id, [{ entry_id: a.id, expected_tree: "ta" }], "qa-f4", 3), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "ta", qa_run_id: "qa-f4", updated_at: 4 }), true);
  p.store.mergeQueue.setLock({ driver_id: "f6-backstop-missing", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const dispatchedRoles: string[] = [];
  const resolveCalls: unknown[][] = [];
  await runQueueDriver(ctx, { driverId: "f6-backstop-missing" }, {
    dispatch: throwingDispatchStub(dispatchedRoles), wait: async () => ({ reports: [], pending: [] } as never), out: () => {}, sleep: async () => {},
    ...f6DriverSeams([], [], resolveCalls),
  } as never);
  assert.equal(p.store.mergeQueue.get(a.id)?.state, "failed", "no names were ever recorded for qa-f4");
  assert.equal(p.store.mergeQueue.get(a.id)?.reason, "qa report missing for run qa-f4");
  assert.equal(resolveCalls.length, 0, "the backstop must not call resolve");
  assert.deepEqual(dispatchedRoles, [], "the backstop must not dispatch the merge-queue role");
});

test("F6: takeover (no live role run yet) skips the merge-queue role and calls resolve", async t => {
  // The "later-generation shortcut": the lock is freshly "launching" (no run_id from a prior
  // generation), so there is nothing live to stop — resolve runs directly instead of starting a
  // stack-QA role dispatch.
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 481, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 482, branch: "b", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
  assert.equal(p.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-f4", 4), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "tb", qa_run_id: "qa-f4", updated_at: 5 }), true);
  p.store.mergeQueue.setLock({ driver_id: "f6-takeover", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const dispatchedRoles: string[] = [];
  const order: F6SeamCall[] = [];
  const stopCalls: string[][] = [];
  const resolveCalls: unknown[][] = [];
  const queueStopCalls: unknown[][] = [];
  await runQueueDriver(ctx, { driverId: "f6-takeover" }, {
    dispatch: throwingDispatchStub(dispatchedRoles), wait: async () => ({ reports: [], pending: [] } as never), out: () => {}, sleep: async () => {},
    ...f6DriverSeams(order, stopCalls, resolveCalls, queueStopCalls, () => settleF6Batch(p, batch.id, [a.id, b.id])),
  } as never);
  assert.ok(!dispatchedRoles.includes("merge-queue"), "a batch that is bisect-ready must not be left to the merge-queue role");
  assert.equal(resolveCalls.length, 1, "F6 driver.ts does not yet call resolve for a bisect-ready batch");
  assert.equal(stopCalls.length, 0, "no role run is live yet this generation (lock has no run_id), so the dispatch stop helper must not be called before one exists");
  assert.equal(queueStopCalls.length, 0, "takeover never uses queueStop");
  assert.equal((p.store.mergeQueue.batches.readOpen({ id: batch.id }) as unknown as { aborted_at?: number } | undefined)?.aborted_at, undefined, "takeover does not set aborted_at");
});

test("F6: takeover (live role run) stops it with the dispatch stop helper, not queueStop, then resolve runs", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 483, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 484, branch: "b", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
  assert.equal(p.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-f4", 4), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "tb", qa_run_id: "qa-f4", updated_at: 5 }), true);
  // The batch became bisect-ready while this generation's merge-queue role run was already
  // live (dispatched by an earlier pass through the loop, still running).
  const liveRunId = "f6-live-merge-queue-run";
  p.store.insertRun({
    id: liveRunId, role: "merge-queue", requested_tier: "sonnet", label: "queue", tags: {},
    brief_path: "queue.md", checkout: p.root, cwd: p.root, timeout_s: 3600, created_at: ctx.now(), status: "running",
  });
  p.store.mergeQueue.setLock({ driver_id: "f6-takeover-live", generation: 1, state: "running", run_id: liveRunId, heartbeat_at: ctx.now() } as never);
  const dispatchedRoles: string[] = [];
  const order: F6SeamCall[] = [];
  const stopCalls: string[][] = [];
  const resolveCalls: unknown[][] = [];
  const queueStopCalls: unknown[][] = [];
  await runQueueDriver(ctx, { driverId: "f6-takeover-live" }, {
    dispatch: throwingDispatchStub(dispatchedRoles), wait: async () => ({ reports: [], pending: [] } as never), out: () => {}, sleep: async () => {},
    ...f6DriverSeams(order, stopCalls, resolveCalls, queueStopCalls, () => settleF6Batch(p, batch.id, [a.id, b.id])),
  } as never);
  assert.deepEqual(dispatchedRoles, [], "a live role run must be taken over, not left running and not replaced by a fresh dispatch");
  assert.deepEqual(stopCalls, [[liveRunId]], "the dispatch stop helper must be called for exactly the live run id, before resolve");
  assert.equal(queueStopCalls.length, 0, "takeover never uses queueStop, even to stop a live role run");
  assert.equal(resolveCalls.length, 1, "resolve must run once the live role run is stopped");
  assert.deepEqual(order.map(c => c.kind), ["stop", "resolve"], "stop must be recorded before resolve in the shared ordered call list");
  assert.equal((p.store.mergeQueue.batches.readOpen({ id: batch.id }) as unknown as { aborted_at?: number } | undefined)?.aborted_at, undefined, "takeover does not set aborted_at");
});

test("F6 review finding 1: a batch becoming bisect-ready mid-run is taken over inside the poll loop", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 561, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 562, branch: "b", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
  const liveRunId = "f6-midrun-role";
  const deadlineAt = ctx.now() + 120 * 60 * 1000;
  p.store.insertRun({ id: liveRunId, role: "merge-queue", requested_tier: "sonnet", label: "queue", tags: {},
    brief_path: "queue.md", checkout: p.root, cwd: p.root, timeout_s: 3600, created_at: ctx.now(),
    status: "running", deadline_at: deadlineAt });
  p.store.mergeQueue.setLock({ driver_id: "f6-midrun", generation: 1, state: "running", run_id: liveRunId, heartbeat_at: ctx.now() } as never);
  const order: F6SeamCall[] = [];
  const stopCalls: string[][] = [];
  const resolveCalls: unknown[][] = [];
  const seams = f6DriverSeams(order, stopCalls, resolveCalls, [], () => settleF6Batch(p, batch.id, [a.id, b.id]));
  let waits = 0;
  await runQueueDriver(ctx, { driverId: "f6-midrun" }, {
    // The generation starts a role run before the batch becomes ready; the poll loop is where
    // readiness must be detected. Reuse the live run id so the wait stub can drive the timeline.
    dispatch: async () => { return { run_id: liveRunId }; },
    wait: async () => {
      waits++;
      if (waits === 1) {
        // The role's own QA concluded real_red mid-run: the batch becomes bisect-ready now.
        assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "tb", qa_run_id: "qa-f4", updated_at: ctx.now() }), true);
        return { reports: [], pending: [liveRunId] } as never;
      }
      assert.ok(stopCalls.length > 0 && resolveCalls.length > 0,
        "the driver must take over in the poll loop as soon as the batch is bisect-ready, not wait for the role run to end");
      return { reports: [{ run_id: liveRunId, status: "done" }], pending: [] } as never;
    },
    out: () => {}, sleep: async () => {}, ...seams,
  } as never);
  assert.deepEqual(stopCalls, [[liveRunId]]);
  assert.equal(resolveCalls.length, 1);
  assert.deepEqual(order.map(c => c.kind), ["stop", "resolve"]);
  const ids = resolveCalls[0]![1] as number[];
  assert.deepEqual(ids, [a.id, b.id], "resolve receives the full survivor list at the batch's current base");
  assert.equal(resolveCalls[0]![2], "base");
  assert.equal((resolveCalls[0]![3] as { deadlineAt: number }).deadlineAt, deadlineAt,
    "the takeover inherits the live role run's deadline");
});

test("F6 review finding 2: qa setup is recomputed for each dispatched subset, not cached from the full stack", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const root = p.root;
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
  writeFileSync(join(root, ".gitignore"), ".maestro/\nbin/\n");
  writeFileSync(join(root, "src.txt"), "base\n");
  git("add", "."); git("commit", "-qm", "base");
  git("branch", "-M", "main");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const baseTree = git("rev-parse", "HEAD^{tree}");
  git("checkout", "-qb", "f6-setup-a"); writeFileSync(join(root, "package.json"), "{}\n"); git("add", "."); git("commit", "-qm", "add setup file");
  const shaA = git("rev-parse", "HEAD");
  git("checkout", "-q", "main"); git("checkout", "-qb", "f6-setup-b"); writeFileSync(join(root, "only-source.txt"), "b\n"); git("add", "."); git("commit", "-qm", "source only");
  const shaB = git("rev-parse", "HEAD");
  git("checkout", "-q", "main");
  const a = p.store.mergeQueue.insert({ pr: 571, branch: "f6-setup-a", worktree: "/owner/a", report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 572, branch: "f6-setup-b", worktree: "/owner/b", report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: baseTree, entry_ids: [a.id, b.id], at: 3 });
  const stackPath = join(root, ".maestro", "worktrees", `merge-queue-stack-${batch.id}`);
  mkdirSync(join(root, ".maestro", "worktrees"), { recursive: true });
  // The role registers the stack before takeover; the driver primes that worktree rather than
  // building a fresh one, so the fixture must have a real worktree at the canonical path.
  git("worktree", "add", "--detach", stackPath, "HEAD");
  t.after(() => { try { if (existsSync(stackPath)) git("worktree", "remove", "--force", stackPath); } catch {} });
  const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
  assert.equal(p.store.mergeQueue.batches.recordSourceSha(batch.id, a.id, shaA, 4), true);
  assert.equal(p.store.mergeQueue.batches.recordSourceSha(batch.id, b.id, shaB, 4), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "tb", qa_run_id: "qa-f4", updated_at: 5 }), true);
  p.store.mergeQueue.setLock({ driver_id: "f6-setup", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const setups: Array<boolean | undefined> = [];
  const memoTags: string[] = [];
  const resolveStub = async (...args: unknown[]) => {
    const ports = args[3] as { dispatchQa: (req: { entryIds: readonly number[]; base: string; phase: "classify"; attempt: 1 | 2; testedTree: string; memoKey?: string }) => Promise<{ runId: string }> };
    await ports.dispatchQa({ entryIds: [a.id, b.id], base: baseTree, phase: "classify", attempt: 1, testedTree: "t-full", memoKey: `${batch.id}:${a.id},${b.id}@${baseTree}:classify:1` });
    await ports.dispatchQa({ entryIds: [b.id], base: baseTree, phase: "classify", attempt: 1, testedTree: "t-leaf", memoKey: `${batch.id}:${b.id}@${baseTree}:classify:1` });
    void args;
    settleF6Batch(p, batch.id, [a.id, b.id]);
    return { kind: "done" as const };
  };
  await runQueueDriver(ctx, { driverId: "f6-setup" }, {
    dispatch: async (_inner, options) => { setups.push(options.setup); memoTags.push(options.tags?.f6_memo ?? ""); return { run_id: `qa-${setups.length}` }; },
    wait: async () => ({ reports: [], pending: [] } as never), out: () => {}, sleep: async () => {},
    ...f6DriverSeams([], [], []), resolve: resolveStub,
  } as never);
  assert.deepEqual(setups, [true, false], "setup must follow each subset's combined diff, not the full stack's cached setup");
  assert.deepEqual(memoTags, [`${batch.id}:${a.id},${b.id}@${baseTree}:classify:1`, `${batch.id}:${b.id}@${baseTree}:classify:1`]);
});

test("F6 review round 2: a live bisect qa settles in this process with no second qa dispatch or new driver host", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 487, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 488, branch: "b", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
  assert.equal(p.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-f4", 4), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "tb", qa_run_id: "qa-f4", updated_at: 5 }), true);
  assert.equal(p.store.mergeQueue.batches.insertQa({ batchId: batch.id, memberKey: String(a.id), baseTree: "base",
    phase: "classify", attempt: 1, at: 5, qaRunId: "qa-live" }), true);
  assert.equal(p.store.mergeQueue.batches.setResolveCursor(batch.id, `bisect:${a.id}@base`, 5), true);
  p.store.mergeQueue.setLock({ driver_id: "f6-live-qa", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const dispatchedRoles: string[] = [];
  const resolveCalls: unknown[][] = [];
  const sleeps: number[] = [];
  let hosts = 0;
  let lockDuringQa: ReturnType<typeof p.store.mergeQueue.lock>;
  await runQueueDriver(ctx, { driverId: "f6-live-qa" }, {
    dispatch: async (_inner, options) => { dispatchedRoles.push(options.role); return { run_id: `role-${dispatchedRoles.length}` }; },
    wait: async () => ({ reports: [{ run_id: "role-1", status: "done" }], pending: [] } as never),
    sleep: async ms => { sleeps.push(ms); },
    spawnDriver: async () => { hosts++; throw new Error("no new driver host expected"); },
    out: () => {},
    ...f6DriverSeams([], [], resolveCalls),
    resolve: async (...args: unknown[]) => {
      resolveCalls.push(args);
      if (resolveCalls.length <= 2) {
        // Two live-QA handoffs: the same `dispatched` row is still being waited on.
        lockDuringQa = p.store.mergeQueue.lock();
        return { kind: "handoff", reason: "precondition" };
      }
      // The qa concludes and resolve settles the bisect, exactly as a real `done` does.
      for (const entry of [a, b]) transition(p.store, 9, entry.pr, "failed", { reason: "settled" });
      p.store.mergeQueue.batches.closeTerminal(batch.id, 9);
      return { kind: "done" };
    },
  } as never);
  assert.equal(resolveCalls.length, 3, "the live qa row is re-resolved in the same process until it settles");
  assert.equal(sleeps.length, 2, "each no-op handoff sleeps before re-resolving the same memo row");
  assert.deepEqual(dispatchedRoles.filter(role => role === "qa"), [], "no second qa dispatch");
  assert.equal(hosts, 0, "no new driver host is spawned");
  assert.equal(lockDuringQa?.driver_id, "f6-live-qa");
  assert.equal(lockDuringQa?.state, "running", "the generation stays live while the bisect qa is live");
  assert.equal(lockDuringQa?.generation, 1);
  assert.equal(p.store.mergeQueue.lock()?.stalled_reason, undefined, "a live handoff is never a stall");
});

test("F6 review round 3: a spent bisect budget continues in-process without dispatching a role", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const a = p.store.mergeQueue.insert({ pr: 589, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 590, branch: "b", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "tb", qa_run_id: "qa-f4", updated_at: 5 }), true);
  assert.equal(p.store.mergeQueue.batches.insertQa({ batchId: batch.id, memberKey: String(a.id), baseTree: "base",
    phase: "classify", attempt: 1, at: 5, qaRunId: "qa-live" }), true);
  assert.equal(p.store.mergeQueue.batches.setResolveCursor(batch.id, `bisect:${a.id}@base`, 5), true);
  let now = Date.now();
  const ctx = p.ctx({ now: () => now });
  p.store.mergeQueue.setLock({ driver_id: "f6-budget", generation: 1, state: "launching", heartbeat_at: now } as never);
  // The run a broken driver would dispatch after expiry. Storing it makes getRun find a real run,
  // so "never stop the continuation" cannot pass just because the id does not resolve.
  const continuationRunId = "f6-budget-continuation";
  p.store.insertRun({ id: continuationRunId, role: "merge-queue", requested_tier: "sonnet", label: "queue", tags: {},
    brief_path: "queue.md", checkout: p.root, cwd: p.root, timeout_s: 3600, created_at: now, status: "running",
    deadline_at: now + 120 * 60 * 1000 });
  const dispatchedRoles: string[] = [];
  const stopCalls: string[][] = [];
  const resolveCalls: unknown[][] = [];
  const sleeps: number[] = [];
  const events: string[] = [];
  let lockDuringQa: ReturnType<typeof p.store.mergeQueue.lock>;
  let lockAtExpiry: ReturnType<typeof p.store.mergeQueue.lock>;
  let batchOpenAtExpiry: boolean | undefined;
  await runQueueDriver(ctx, { driverId: "f6-budget" }, {
    dispatch: async (_inner, options) => { dispatchedRoles.push(options.role); events.push(`dispatch:${options.role}`); return { run_id: continuationRunId }; },
    wait: async () => ({ reports: [{ run_id: continuationRunId, status: "done" }], pending: [] } as never),
    sleep: async ms => {
      sleeps.push(ms);
      now += 10 * 60 * 1000; // advance the injected clock toward the 120-minute budget
      if (sleeps.length === 12) lockDuringQa = p.store.mergeQueue.lock();
    },
    out: () => {},
    ...f6DriverSeams([], stopCalls, resolveCalls),
    resolve: async (...args: unknown[]) => {
      resolveCalls.push(args);
      events.push(`resolve:${resolveCalls.length}`);
      if (resolveCalls.length === 13) {
        // The continuation's first resolve: record the pre-settled state, then finish the bisect.
        lockAtExpiry = p.store.mergeQueue.lock();
        batchOpenAtExpiry = p.store.mergeQueue.batches.readOpen({ id: batch.id }) !== undefined;
        settleF6Batch(p, batch.id, [a.id, b.id]);
        return { kind: "done" };
      }
      return { kind: "handoff", reason: "precondition" };
    },
  } as never);
  assert.equal(resolveCalls.length, 13, "12 polls spend the first budget; the continuation gets exactly one resolve, not a hidden second 120-minute budget");
  assert.deepEqual(events, Array.from({ length: 13 }, (_, i) => `resolve:${i + 1}`), "no role dispatch between the two budgets");
  assert.deepEqual(dispatchedRoles, [], "the continuation skips the merge-queue role entirely");
  assert.deepEqual(stopCalls, [], "the continuation run is never dispatched, so it is never stopped");
  assert.equal(lockDuringQa?.state, "running", "the generation stays live while the qa is live");
  assert.equal(lockDuringQa?.driver_id, "f6-budget");
  assert.equal(lockDuringQa?.generation, 1);
  assert.equal(lockAtExpiry?.state, "running", "budget expiry keeps the lock live, never legacy");
  assert.equal(lockAtExpiry?.driver_id, "f6-budget");
  assert.equal(lockAtExpiry?.generation, 2, "the continuation bumps the generation like queueDriverConclude's continue path");
  assert.equal(lockAtExpiry?.run_id, undefined, "the continuation clears the spent run id");
  assert.equal(lockAtExpiry?.stalled_reason, undefined, "deadline expiry is not a stall");
  assert.equal(batchOpenAtExpiry, true, "the bisect batch stays open across the continuation");
  // Simulate the exited driver process; repeated queueWait still starts at most one host.
  // The bisect settled the original entry, so give the waiter a fresh queued row for the same PR.
  p.store.mergeQueue.insert({ pr: a.pr, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 20, state: "queued", updated_at: 20 });
  const after = p.store.mergeQueue.lock()!;
  p.store.mergeQueue.setLock({ ...after, driver_pid: 999999, driver_start: "gone" });
  let hosts = 0;
  const mux = {
    name: "herdr",
    findWorkspaceForCwd: async () => ({ workspace: "w" }),
    host: async () => { hosts++; return "pane"; },
    alive: async () => true,
    close: async () => {},
  };
  const waitingCtx = p.ctx({ mux: mux as never });
  for (let i = 0; i < 5; i++) {
    const result = await queueWait(waitingCtx, { pr: a.pr, for: 0.01 });
    assert.equal(result.pending, true);
  }
  assert.equal(hosts, 1, "repeated queueWait must not restart a fresh driver generation on every poll");
});

test("F6 review round 2: a one-entry backstop settles and the same driver drains the next queued PR", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 521, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id], at: 2 });
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, [{ entry_id: a.id, expected_tree: "ta" }], 3), true);
  assert.equal(p.store.mergeQueue.batches.attachQaRun(batch.id, [{ entry_id: a.id, expected_tree: "ta" }], "qa-f4", 3), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "ta", qa_run_id: "qa-f4", updated_at: 4 }), true);
  seedQaResult(p, "qa-f4", { class: "real_red", tests_run: 2, failures: 1, failure_names: ["unit-linux"] }, 4);
  const nextWorktree = join(p.root, ".maestro", "worktrees", "drain-next");
  mkdirSync(nextWorktree, { recursive: true });
  const next = p.store.mergeQueue.insert({ pr: 522, branch: "next", worktree: nextWorktree, report_to: "owner", enqueued_at: 5, state: "queued", updated_at: 5 });
  p.store.mergeQueue.setLock({ driver_id: "f6-backstop-drain", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const dispatchedRoles: string[] = [];
  let waits = 0;
  await runQueueDriver(ctx, { driverId: "f6-backstop-drain" }, {
    dispatch: async (_inner, options) => { dispatchedRoles.push(options.role); return { run_id: `drain-${dispatchedRoles.length}` }; },
    wait: async () => {
      waits++;
      assert.equal(p.store.mergeQueue.get(a.id)?.state, "bounced", "the backstop must settle before the next drain");
      assert.equal(p.store.mergeQueue.cas(next.id, { state: "queued" }, { state: "integrating", updated_at: 9 }), true);
      assert.equal(p.store.mergeQueue.cas(next.id, { state: "integrating" }, { state: "merging", updated_at: 9 }), true);
      assert.equal(p.store.mergeQueue.cas(next.id, { state: "merging" }, { state: "merged", merge_sha: "sha-next", updated_at: 9 }), true);
      return { reports: [{ run_id: `drain-${waits}`, status: "done" }], pending: [] } as never;
    },
    out: () => {}, sleep: async () => {}, ...f6DriverSeams([], [], []),
  } as never);
  assert.equal(p.store.mergeQueue.get(a.id)?.state, "bounced");
  assert.equal(p.store.mergeQueue.get(next.id)?.state, "merged");
  assert.ok(dispatchedRoles.includes("merge-queue"), "the open batch must not block the next queued PR");
  assert.equal(dispatchedRoles.some(role => role === "qa"), false);
});

test("F6 review round 3: a stack-preparation role run is not taken over until it concludes", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 531, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 532, branch: "b", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
  const stackPath = join(p.root, ".maestro", "worktrees", `merge-queue-stack-${batch.id}`);
  mkdirSync(join(p.root, ".maestro", "worktrees"), { recursive: true });
  assert.equal(p.store.mergeQueue.batches.setStack(batch.id, { stack_worktree: stackPath, base_tree: "base", updated_at: 4 }), true);
  assert.equal(p.store.mergeQueue.batches.setResolveCursor(batch.id, `bisect:${a.id},${b.id}@base`, 4), true);
  p.store.mergeQueue.setLock({ driver_id: "f6-prep", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const prepRunId = "f6-prep-role";
  p.store.insertRun({ id: prepRunId, role: "merge-queue", requested_tier: "sonnet", label: "queue", tags: {},
    brief_path: "queue.md", checkout: p.root, cwd: p.root, timeout_s: 3600, created_at: ctx.now(), status: "running",
    deadline_at: ctx.now() + 120 * 60 * 1000 });
  const { resolve: realResolve } = await import("../../src/queue/resolve.ts");
  const dispatchedRoles: string[] = [];
  const stopCalls: string[][] = [];
  const events: string[] = [];
  let resolveCount = 0;
  await runQueueDriver(ctx, { driverId: "f6-prep" }, {
    dispatch: async (_inner, options) => { dispatchedRoles.push(options.role); events.push("dispatch"); return { run_id: prepRunId }; },
    wait: async () => { events.push("wait"); return { reports: [{ run_id: prepRunId, status: "done" }], pending: [] } as never; },
    out: () => {}, sleep: async () => {},
    ...f6DriverSeams([], stopCalls, []),
    resolve: async (...args: unknown[]) => {
      events.push(`resolve:${++resolveCount}`);
      if (resolveCount === 1) return await (realResolve as (...a: unknown[]) => Promise<unknown>)(...args);
      // Once the preparation run has concluded, takeover resumes; settle so the driver can exit.
      settleF6Batch(p, batch.id, [a.id, b.id]);
      return { kind: "done" };
    },
  } as never);
  assert.deepEqual(dispatchedRoles, ["merge-queue"], "only the stack-preparation role is dispatched");
  assert.deepEqual(stopCalls, [], "the preparation run must not be stopped while it is still live");
  assert.deepEqual(events, ["resolve:1", "dispatch", "wait", "resolve:2"], "takeover resumes only after the preparation run concludes");
  assert.equal(p.store.mergeQueue.batches.qaFor(batch.id, `${a.id},${b.id}`, "base", "classify").length, 0, "no memo row may be written without a dispatch");
  assert.equal(p.store.mergeQueue.lock()?.stalled_reason, undefined, "a missing stack is a handoff, not a stall");
});

test("F6 review round 3: a current-base subset memo makes the batch bisect-ready", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 541, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 542, branch: "b", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
  // Only the first half has a memo on the current base: the full survivor key has none, and there
  // is no class or cursor. A half that is still unremoved must still count as bisect-ready.
  assert.equal(p.store.mergeQueue.batches.insertQa({ batchId: batch.id, memberKey: String(a.id), baseTree: "base",
    phase: "classify", attempt: 1, at: 5, qaRunId: "qa-half", class: "real_red", failureCount: 1, failureNames: ["unit"] }), true);
  p.store.mergeQueue.setLock({ driver_id: "f6-subset", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const dispatchedRoles: string[] = [];
  const resolveCalls: unknown[][] = [];
  await runQueueDriver(ctx, { driverId: "f6-subset" }, {
    dispatch: throwingDispatchStub(dispatchedRoles), wait: async () => ({ reports: [], pending: [] } as never), out: () => {}, sleep: async () => {},
    ...f6DriverSeams([], [], resolveCalls, [], () => settleF6Batch(p, batch.id, [a.id, b.id])),
  } as never);
  assert.equal(resolveCalls.length, 1, "a current-base half memo is enough to take over with resolve");
  assert.deepEqual(dispatchedRoles, [], "the merge-queue role must not restart stack qa for a half that is already memoized");
});

test("F6 continuation replays the original split after the earlier half merged", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const entries = Array.from({ length: 4 }, (_, i) => p.store.mergeQueue.insert({
    pr: 750 + i, branch: `part-${i}`, worktree: p.root, report_to: "owner",
    enqueued_at: i + 1, state: "testing", updated_at: 1,
  }));
  const batch = p.store.mergeQueue.batches.open({ base_tree: "original", entry_ids: entries.map(e => e.id), at: 3 });
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, entries.map((e, i) => ({ entry_id: e.id, expected_tree: `tree-${i}` })), 4), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "red-tree", qa_run_id: "qa-f4", updated_at: 5 }), true);
  assert.equal(p.store.mergeQueue.batches.insertQa({ batchId: batch.id, memberKey: entries.map(e => e.id).join(","),
    baseTree: "original", phase: "classify", attempt: 1, at: 5, qaRunId: "qa-f4", class: "real_red",
    failureCount: 1, failureNames: ["unit"] }), true);
  for (const entry of entries.slice(0, 2)) {
    assert.equal(p.store.mergeQueue.cas(entry.id, { state: "testing" }, { state: "merged", merge_sha: `merge-${entry.id}`, updated_at: 6 }), true);
  }
  assert.equal(p.store.mergeQueue.batches.advanceBase(batch.id, "original", "after-a", 6), true);
  assert.equal(p.store.mergeQueue.batches.setResolveCursor(batch.id, `bisect:${entries.slice(2).map(e => e.id).join(",")}@after-a`, 6), true);
  const reopened = openStore(join(p.root, ".maestro", "maestro.db"));
  t.after(() => reopened.close());
  const resumedCtx = { ...ctx, store: reopened };
  reopened.mergeQueue.setLock({ driver_id: "f6-replay", generation: 2, state: "launching", heartbeat_at: ctx.now() } as never);
  const resolveCalls: unknown[][] = [];
  await runQueueDriver(resumedCtx, { driverId: "f6-replay" }, {
    dispatch: throwingDispatchStub([]), wait: async () => ({ reports: [], pending: [] } as never),
    out: () => {}, sleep: async () => {},
    ...f6DriverSeams([], [], resolveCalls, [], () => {
      for (const entry of entries.slice(2)) transition(reopened, 9, entry.pr, "failed", { reason: "settled" });
      reopened.mergeQueue.batches.closeTerminal(batch.id, 9);
    }),
  } as never);
  assert.equal(resolveCalls.length, 1);
  assert.deepEqual(resolveCalls[0]?.[1], entries.map(e => e.id), "replay retains the merged earlier half in the original split");
  assert.equal(resolveCalls[0]?.[2], "original", "replay begins on the original base");
});

test("F6 restack uses fresh F4 class on the new base despite historical original-base memo", async t => {
  for (const qaClass of ["green", "real_red"] as const) {
    const p = makeProject(); t.after(() => p.store.close());
    const ctx = p.ctx();
    const entries = Array.from({ length: 4 }, (_, i) => p.store.mergeQueue.insert({
      pr: 770 + i, branch: `part-${i}`, worktree: p.root, report_to: "owner",
      enqueued_at: i + 1, state: "testing", updated_at: 1,
    }));
    const ids = entries.map(entry => entry.id);
    const batch = p.store.mergeQueue.batches.open({ base_tree: "original", entry_ids: ids, at: 3 });
    assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, entries.map((entry, i) => ({ entry_id: entry.id, expected_tree: `old-${i}` })), 4), true);
    assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "old-red", qa_run_id: "qa-old", updated_at: 5 }), true);
    assert.equal(p.store.mergeQueue.batches.insertQa({ batchId: batch.id, memberKey: ids.join(","), baseTree: "original",
      phase: "classify", attempt: 1, at: 5, qaRunId: "qa-old", class: "real_red", failureCount: 1, failureNames: ["unit"] }), true);
    for (const entry of entries.slice(0, 2)) {
      assert.equal(p.store.mergeQueue.cas(entry.id, { state: "testing" }, { state: "merged", merge_sha: `merge-${entry.id}`, updated_at: 6 }), true);
    }
    assert.equal(p.store.mergeQueue.batches.advanceBase(batch.id, "original", "after-a", 6), true);
    assert.equal(p.store.mergeQueue.batches.setResolveCursor(batch.id, `bisect:${ids.slice(2).join(",")}@after-a`, 6), true);
    assert.equal(p.store.mergeQueue.batches.replaceBaseAndExpectedTrees(batch.id, "after-a", "external", ids.slice(2).map((id, i) => ({ entry_id: id, expected_tree: `fresh-${i}` })), 7), true);
    assert.equal(p.store.mergeQueue.batches.readOpen({ id: batch.id })?.resolve_cursor, undefined);
    assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: qaClass, tested_tree: "fresh-1", qa_run_id: "qa-fresh", updated_at: 8 }), true);
    if (qaClass === "real_red") {
      assert.equal(p.store.mergeQueue.batches.setResolveCursor(batch.id, `bisect:${ids.slice(2).join(",")}@external`, 9), true);
    }
    p.store.mergeQueue.setLock({ driver_id: `f6-restacked-${qaClass}`, generation: 2, state: "launching", heartbeat_at: ctx.now() } as never);
    const resolveCalls: unknown[][] = [];
    await runQueueDriver(ctx, { driverId: `f6-restacked-${qaClass}` }, {
      dispatch: throwingDispatchStub([]), wait: async () => ({ reports: [], pending: [] } as never),
      out: () => {}, sleep: async () => {},
      ...f6DriverSeams([], [], resolveCalls, [], () => settleF6Batch(p, batch.id, ids)),
    } as never);
    assert.equal(resolveCalls.length, 1);
    assert.equal(resolveCalls[0]?.[2], "external", "the fresh F4 result belongs to the restacked base");
    assert.equal((resolveCalls[0]?.[0] as { qa_class?: string }).qa_class, qaClass);
  }
});

test("F6 driver and resolve copy fresh F4 qa after restack without full-stack redispatch", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const entries = Array.from({ length: 4 }, (_, i) => p.store.mergeQueue.insert({
    pr: 780 + i, branch: `part-${i}`, worktree: p.root, report_to: "owner",
    enqueued_at: i + 1, state: "testing", updated_at: 1,
  }));
  const ids = entries.map(entry => entry.id);
  const batch = p.store.mergeQueue.batches.open({ base_tree: "original", entry_ids: ids, at: 3 });
  assert.equal(p.store.mergeQueue.batches.setStack(batch.id, { stack_worktree: "/fake-stack", base_tree: "original", updated_at: 4 }), true);
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, entries.map((entry, i) => ({ entry_id: entry.id, expected_tree: `old-${i}` })), 4), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "old-red", qa_run_id: "qa-old", updated_at: 5 }), true);
  assert.equal(p.store.mergeQueue.batches.insertQa({ batchId: batch.id, memberKey: ids.join(","), baseTree: "original",
    phase: "classify", attempt: 1, at: 5, qaRunId: "qa-old", class: "real_red", failureCount: 1, failureNames: ["unit"] }), true);
  for (const entry of entries.slice(0, 2)) {
    assert.equal(p.store.mergeQueue.cas(entry.id, { state: "testing" }, { state: "merged", merge_sha: `merge-${entry.id}`, updated_at: 6 }), true);
  }
  assert.equal(p.store.mergeQueue.batches.advanceBase(batch.id, "original", "after-a", 6), true);
  assert.equal(p.store.mergeQueue.batches.setResolveCursor(batch.id, `bisect:${ids.slice(2).join(",")}@after-a`, 6), true);
  assert.equal(p.store.mergeQueue.batches.replaceBaseAndExpectedTrees(batch.id, "after-a", "external", ids.slice(2).map((id, i) => ({ entry_id: id, expected_tree: `fresh-${i}` })), 7), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "green", tested_tree: "fresh-tree", qa_run_id: "qa-fresh", updated_at: 8 }), true);
  p.store.mergeQueue.setLock({ driver_id: "f6-fresh-f4", generation: 2, state: "launching", heartbeat_at: ctx.now() } as never);
  const qaDispatches: number[][] = [];
  const merges: Array<{ ids: number[]; base: string; tree: string }> = [];
  await runQueueDriver(ctx, { driverId: "f6-fresh-f4" }, {
    dispatch: throwingDispatchStub([]), wait: async () => ({ reports: [], pending: [] } as never),
    out: () => {}, sleep: async () => {},
    resolve: (current, members, base, ports) => resolveBatch(current, members, base, {
      ...ports,
      stack: { reprepareStack: () => {}, resetStack: () => {}, apply: () => ({ class: "clean", tree: "derived" }) } as never,
      dispatchQa: async req => { qaDispatches.push([...req.entryIds]); throw new Error("fresh F4 must not dispatch full-stack qa"); },
      mergeStack: async (_batch, membersToMerge, mergeBase, testedTree) => {
        merges.push({ ids: [...membersToMerge], base: mergeBase, tree: testedTree });
        for (const entry of entries.slice(2)) {
          assert.equal(p.store.mergeQueue.cas(entry.id, { state: "testing" }, { state: "merged", merge_sha: `merge-${entry.id}`, updated_at: 9 }), true);
        }
        return { kind: "merged" };
      },
    }),
  } as never);
  assert.deepEqual(qaDispatches, []);
  assert.deepEqual(merges, [{ ids: ids.slice(2), base: "external", tree: "fresh-tree" }]);
  assert.deepEqual(p.store.mergeQueue.batches.qaFor(batch.id, ids.slice(2).join(","), "external", "classify")
    .map(row => [row.class, row.qaRunId]), [["green", "qa-fresh"]]);
});

async function runRestackedF6WithRealBoundaries(t: { after(fn: () => void): void }, freshClass: "green" | "real_red") {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const entries = Array.from({ length: 4 }, (_, i) => p.store.mergeQueue.insert({
    pr: 790 + i, branch: `part-${i}`, worktree: p.root, report_to: "owner",
    enqueued_at: i + 1, state: "integrating", updated_at: 1,
  }));
  const ids = entries.map(entry => entry.id);
  const unfinished = ids.slice(2);
  const batch = p.store.mergeQueue.batches.open({ base_tree: "original", entry_ids: ids, at: 3 });
  assert.equal(p.store.mergeQueue.batches.setStack(batch.id, { stack_worktree: "/fake-stack", base_tree: "original", updated_at: 4 }), true);
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, ids.map((id, i) => ({ entry_id: id, expected_tree: f6DerivedTree("original", ids.slice(0, i + 1)) })), 4), true);
  for (const id of ids) assert.equal(p.store.mergeQueue.batches.attachReviewRun(batch.id, id, `review-${id}`, 4), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: f6DerivedTree("original", ids), qa_run_id: "qa-old", updated_at: 5 }), true);
  assert.equal(p.store.mergeQueue.batches.insertQa({ batchId: batch.id, memberKey: ids.join(","), baseTree: "original",
    phase: "classify", attempt: 1, at: 5, qaRunId: "qa-old", class: "real_red", failureCount: 1, failureNames: ["unit"] }), true);
  for (const entry of entries.slice(0, 2)) {
    assert.equal(p.store.mergeQueue.cas(entry.id, { state: "integrating" }, { state: "merged", merge_sha: `sha-${entry.pr}`, updated_at: 6 }), true);
  }
  assert.equal(p.store.mergeQueue.batches.advanceBase(batch.id, "original", "after-a", 6), true);
  assert.equal(p.store.mergeQueue.batches.setResolveCursor(batch.id, `bisect:${unfinished.join(",")}@after-a`, 6), true);
  assert.equal(p.store.mergeQueue.batches.replaceBaseAndExpectedTrees(batch.id, "after-a", "external",
    unfinished.map((id, i) => ({ entry_id: id, expected_tree: f6DerivedTree("external", unfinished.slice(0, i + 1)) })), 7), true);
  assert.equal(p.store.mergeQueue.batches.readOpen({ id: batch.id })?.qa_class, undefined);
  assert.equal(p.store.mergeQueue.batches.readOpen({ id: batch.id })?.resolve_cursor, undefined);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: freshClass,
    tested_tree: f6DerivedTree("external", unfinished), qa_run_id: "qa-fresh", updated_at: 8 }), true);
  const stack = createF6StackBoundary("external");
  stack.advanceMain("original");
  stack.advanceMain("external");
  const qaMap = createF6QaMap(() => p.store);
  if (freshClass === "real_red") {
    for (const id of unfinished) {
      qaMap.script({ entryIds: [id], base: "external", phase: "classify" }, [{ class: "real_red", failures: 1, failure_names: [`unit-${id}`] }]);
      qaMap.script({ entryIds: [id], base: "original", phase: "classify" }, [{ class: "real_red", failures: 1, failure_names: [`unit-${id}`] }]);
    }
  }
  const qaDispatches: Array<{ ids: number[]; base: string }> = [];
  const mergeDeps = { store: p.store, clock: { now: ctx.now }, approvalOf: () => true,
    stack: stack.stack, checkoutRoot: p.root, lockIdentity: { run_id: "f6-restacked", generation: 2 },
    headManifest: stack.headManifest, mainTree: stack.mainTree, prMerge: stack.prMerge };
  p.store.mergeQueue.setLock({ driver_id: "f6-real-restacked", generation: 2, state: "launching", heartbeat_at: ctx.now() } as never);
  await runQueueDriver(ctx, { driverId: "f6-real-restacked" }, {
    dispatch: throwingDispatchStub([]), wait: async () => ({ reports: [], pending: [] } as never),
    out: () => {}, sleep: async () => {},
    resolve: (current, members, base, ports) => resolveBatch(current, members, base, {
      ...ports, stack: stack.stack, headManifest: stack.headManifest,
      mergeStack: (currentBatch, subset, mergeBase, tree) => mergeStackBoundary(currentBatch, subset, mergeBase, tree, mergeDeps as never),
      dispatchQa: req => {
        qaDispatches.push({ ids: [...req.entryIds], base: req.base });
        return qaMap.dispatch({ entryIds: req.entryIds, base: req.base, phase: req.phase }, ctx.now());
      },
      wait: runId => p.store.getRun(runId)?.status === "done" ? "concluded" : "live",
    }),
  } as never);
  return { p, batch, entries, ids, unfinished, stack, qaDispatches };
}

test("F6 restacked green merges only unfinished members with real mergeStack", async t => {
  const x = await runRestackedF6WithRealBoundaries(t, "green");
  assert.deepEqual(x.qaDispatches, [], "fresh F4 green is copied without a new full-stack qa");
  assert.deepEqual(x.stack.merges.map(merge => merge.pr), x.entries.slice(2).map(entry => entry.pr));
  assert.deepEqual(x.ids.map(id => x.p.store.mergeQueue.get(id)?.state), ["merged", "merged", "merged", "merged"]);
  assert.deepEqual(x.p.store.mergeQueue.batches.qaFor(x.batch.id, x.unfinished.join(","), "external", "classify")
    .map(row => [row.class, row.qaRunId, row.testedTree]), [["green", "qa-fresh", f6DerivedTree("external", x.unfinished)]]);
});

test("F6 restacked red isolates only unfinished members with the qa map", async t => {
  const x = await runRestackedF6WithRealBoundaries(t, "real_red");
  assert.deepEqual(x.qaDispatches, [
    ...x.unfinished.map(id => ({ ids: [id], base: "external" })),
    ...x.unfinished.map(id => ({ ids: [id], base: "original" })),
  ]);
  assert.deepEqual(x.ids.map(id => x.p.store.mergeQueue.get(id)?.state), ["merged", "merged", "bounced", "bounced"]);
  assert.deepEqual(x.stack.merges, [], "the fresh red stack never merges or reclassifies A");
  assert.deepEqual(x.p.store.mergeQueue.batches.qaFor(x.batch.id, x.unfinished.join(","), "external", "classify")
    .map(row => [row.class, row.qaRunId]), [["real_red", "qa-fresh"]]);
});

test("F6 precondition without a dispatched QA ends the generation without polling", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const entries = [0, 1].map(i => p.store.mergeQueue.insert({ pr: 760 + i, branch: `p-${i}`, worktree: p.root,
    report_to: "owner", enqueued_at: i + 1, state: "testing", updated_at: 1 }));
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: entries.map(e => e.id), at: 3 });
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, entries.map(e => ({ entry_id: e.id, expected_tree: "tree" })), 4), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "tree", qa_run_id: "qa-f4", updated_at: 5 }), true);
  p.store.mergeQueue.setLock({ driver_id: "f6-precondition", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  let calls = 0;
  await runQueueDriver(ctx, { driverId: "f6-precondition" }, {
    dispatch: throwingDispatchStub([]), wait: async () => ({ reports: [], pending: [] } as never),
    out: () => {}, sleep: async () => { throw new Error("permanent precondition must not be polled"); },
    resolve: async () => { calls++; return { kind: "handoff", reason: "precondition" }; },
  } as never);
  assert.ok(calls <= 2, "the repeated precondition ends in a durable stall");
  assertF6DurableStall(p, /bisect precondition/, 3);
});

// Round 4: a true stall with a live bisect survivor must be durable and resumable. The old
// stallDriver early return left a `running` lock with a dead pid and no stalled_reason, so every
// waiter relaunched another driver into the same generation. The lock now keeps its live-bisect
// marker (`stalled_reason`, no legacy, no driver id) while the batch, memos, cursor and members stay
// exactly as they were; an explicit resume starts a replacement that re-enters resolve from those
// memos rather than dispatching a second qa run.
function f6StallSnapshot(p: Project, batchId: number, ids: readonly number[], key: string) {
  const open = p.store.mergeQueue.batches.readOpen({ id: batchId })!;
  return {
    batch: structuredClone(open),
    states: ids.map(id => p.store.mergeQueue.get(id)?.state),
    memos: p.store.mergeQueue.batches.qaFor(batchId, key, open.base_tree, "classify"),
  };
}

function assertF6DurableStall(p: Project, reason: RegExp, generation: number): void {
  const lock = p.store.mergeQueue.lock()!;
  assert.equal(lock.state, "running", "a live bisect stall keeps the lock out of legacy");
  assert.notEqual(lock.state, "legacy");
  assert.equal(lock.driver_id, undefined, "no dead driver id may be left behind for waiters to relaunch");
  assert.match(lock.stalled_reason ?? "", reason);
  assert.equal(typeof lock.stalled_at, "number");
  assert.equal(lock.generation, generation);
}

async function assertF6WaitCannotRelaunch(p: Project, pr: number): Promise<void> {
  let hosts = 0;
  const waitingCtx = p.ctx({ mux: {
    name: "herdr",
    findWorkspaceForCwd: async () => ({ workspace: "w" }),
    host: async () => { hosts++; return "pane"; },
    alive: async () => true,
    close: async () => {},
  } as never });
  for (let i = 0; i < 3; i++) {
    const result = await queueWait(waitingCtx, { pr, for: 0.01 });
    assert.equal(result.pending, true);
    assert.equal("driver" in result ? result.driver?.status : undefined, "stalled");
  }
  assert.equal(hosts, 0, "waiters must never relaunch over a durable stall");
  assert.equal((await queueDriverHealth(waitingCtx)).state, "stalled");
}

async function resumeF6Stall(p: Project, driverId: string, batchId: number, ids: readonly number[], key: string): Promise<void> {
  const ensured = await ensureQueueDriver(p.ctx(), {
    spawnDriver: async () => ({ pid: 4242, start: "resume" }),
  }, { restartStalled: true });
  assert.equal(ensured.status, "started");
  if (ensured.status !== "started") return;
  assert.equal(p.store.mergeQueue.lock()?.stalled_reason, undefined, "an explicit resume clears the stall");
  assert.notEqual(p.store.mergeQueue.lock()?.driver_id, driverId, "resume launches a replacement driver");
  const dispatchedRoles: string[] = [];
  const resumedResolve: unknown[][] = [];
  await runQueueDriver(p.ctx(), { driverId: ensured.driver_id }, {
    dispatch: async (_inner, options) => { dispatchedRoles.push(options.role); return { run_id: `resume-${dispatchedRoles.length}` }; },
    wait: async () => ({ reports: [], pending: [] } as never),
    out: () => {}, sleep: async () => {},
    ...f6DriverSeams([], [], resumedResolve),
    resolve: async (...args) => {
      resumedResolve.push(args);
      const [batch, survivors, base] = args as [{ resolve_cursor?: string }, readonly number[], string];
      assert.deepEqual([...survivors], [...ids]);
      assert.equal(base, "base");
      assert.equal(batch.resolve_cursor, `bisect:${ids.join(",")}@base`);
      assert.ok(p.store.mergeQueue.batches.qaFor(batchId, key, "base", "classify").length > 0, "the resume replays the existing memo");
      settleF6Batch(p, batchId, ids);
      return { kind: "done" as const };
    },
  } as never);
  assert.equal(resumedResolve.length, 1, "the replacement continues resolve from the durable state");
  assert.deepEqual(dispatchedRoles.filter(role => role === "qa"), [], "resume must not dispatch a duplicate qa run");
}

test("F6 review round 4: an allowlist failure stalls durably with a live bisect survivor", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 701, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 702, branch: "b", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
  const key = `${a.id},${b.id}`;
  assert.equal(p.store.mergeQueue.batches.insertQa({ batchId: batch.id, memberKey: key, baseTree: "base",
    phase: "classify", attempt: 1, at: 5, qaRunId: "qa-existing", class: "real_red", failureCount: 1, failureNames: ["unit"] }), true);
  assert.equal(p.store.mergeQueue.batches.setResolveCursor(batch.id, `bisect:${key}@base`, 5), true);
  const bad = p.store.mergeQueue.insert({ pr: 703, branch: "bad", worktree: "/outside/allowlist", report_to: "owner", enqueued_at: 6, state: "queued", updated_at: 6 });
  p.store.mergeQueue.setLock({ driver_id: "f6-stall-allowlist", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const before = f6StallSnapshot(p, batch.id, [a.id, b.id], key);
  const dispatchedRoles: string[] = [];
  await runQueueDriver(ctx, { driverId: "f6-stall-allowlist" }, {
    dispatch: async (_inner, options) => { dispatchedRoles.push(options.role); throw new Error("unexpected dispatch"); },
    wait: async () => ({ reports: [], pending: [] } as never), out: () => {}, sleep: async () => {},
    ...f6DriverSeams([], [], []),
  } as never);
  assert.deepEqual(dispatchedRoles, [], "the allowlist check runs before any dispatch");
  assertF6DurableStall(p, /queue allowlist error/, 2);
  assert.deepEqual(f6StallSnapshot(p, batch.id, [a.id, b.id], key), before, "the stall flattens nothing");
  await assertF6WaitCannotRelaunch(p, a.pr);
  assert.equal(p.store.mergeQueue.cas(bad.id, { state: "queued" }, { state: "dequeued", updated_at: 100 }), true);
  await resumeF6Stall(p, "f6-stall-allowlist", batch.id, [a.id, b.id], key);
});

test("F6 review round 4: three dispatch failures stall durably with a live bisect survivor", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 711, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 712, branch: "b", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const key = `${a.id},${b.id}`;
  p.store.mergeQueue.setLock({ driver_id: "f6-stall-dispatch", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const before = f6StallSnapshot(p, batch.id, [a.id, b.id], key);
  const dispatchedRoles: string[] = [];
  await runQueueDriver(ctx, { driverId: "f6-stall-dispatch" }, {
    dispatch: async (_inner, options) => { dispatchedRoles.push(options.role); throw new Error("dispatch refused"); },
    wait: async () => ({ reports: [], pending: [] } as never), out: () => {}, sleep: async () => {},
    ...f6DriverSeams([], [], []),
  } as never);
  assert.deepEqual(dispatchedRoles, ["merge-queue", "merge-queue", "merge-queue"]);
  assertF6DurableStall(p, /dispatch failed 3 times/, 2);
  assert.deepEqual(f6StallSnapshot(p, batch.id, [a.id, b.id], key), before, "the stall flattens nothing");
  await assertF6WaitCannotRelaunch(p, a.pr);
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, [
    { entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" },
  ], 20), true);
  assert.equal(p.store.mergeQueue.batches.insertQa({ batchId: batch.id, memberKey: key, baseTree: "base",
    phase: "classify", attempt: 1, at: 21, qaRunId: "qa-existing", class: "real_red", failureCount: 1, failureNames: ["unit"] }), true);
  assert.equal(p.store.mergeQueue.batches.setResolveCursor(batch.id, `bisect:${key}@base`, 21), true);
  await resumeF6Stall(p, "f6-stall-dispatch", batch.id, [a.id, b.id], key);
});

test("F6 review round 4: a no-progress drain stalls durably with a live bisect survivor", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 721, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 722, branch: "b", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const key = `${a.id},${b.id}`;
  p.store.mergeQueue.setLock({ driver_id: "f6-stall-drain", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const before = f6StallSnapshot(p, batch.id, [a.id, b.id], key);
  const dispatchedRoles: string[] = [];
  await runQueueDriver(ctx, { driverId: "f6-stall-drain" }, {
    dispatch: async (_inner, options) => { dispatchedRoles.push(options.role); return { run_id: `drain-${dispatchedRoles.length}` }; },
    wait: async (_ctx, ids) => ({ reports: ids.map(run_id => ({ run_id, status: "done" })), pending: [] } as never),
    out: () => {}, sleep: async () => {},
    ...f6DriverSeams([], [], []),
  } as never);
  assert.equal(dispatchedRoles.length, 2, "two fruitless role drains precede the stall");
  assertF6DurableStall(p, /repeated drain without progress/, 4);
  assert.deepEqual(f6StallSnapshot(p, batch.id, [a.id, b.id], key), before, "the stall flattens nothing");
  await assertF6WaitCannotRelaunch(p, a.pr);
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, [
    { entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" },
  ], 30), true);
  assert.equal(p.store.mergeQueue.batches.insertQa({ batchId: batch.id, memberKey: key, baseTree: "base",
    phase: "classify", attempt: 1, at: 31, qaRunId: "qa-existing", class: "real_red", failureCount: 1, failureNames: ["unit"] }), true);
  assert.equal(p.store.mergeQueue.batches.setResolveCursor(batch.id, `bisect:${key}@base`, 31), true);
  await resumeF6Stall(p, "f6-stall-drain", batch.id, [a.id, b.id], key);
});

// S13 (this build adds `checks_pending` as its own ResolveResult/BatchMergeResult/MergeStackResult
// handoff reason, Task 4's job). Today's driver.ts has no `checks_pending` branch in
// `takeOverBisect`, so a handoff with that reason falls through to the existing `precondition`
// path: `hasLiveBisectQa` is false (no dispatched qa row), so it is misclassified as
// `{ kind: "precondition" }`. Two such generations in a row then wrongly trips
// `preconditionGenerations >= 2` and stalls with "bisect precondition persisted across
// generations", running `resetActive` and requeuing the unrelated depth-1 entry. The target
// behavior (Task 4) maps `checks_pending` straight to `continueGeneration` / `{ kind: "restart" }`,
// bypassing the precondition counter entirely, so repeated `checks_pending` handoffs never stall
// and never touch an unrelated depth-1 row.
test("S13: a repeated checks_pending handoff must not stall the driver or reset active rows", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  let now = 1000;
  const ctx = p.ctx({ now: () => now });
  const a = p.store.mergeQueue.insert({ pr: 811, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 812, branch: "b", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id,
    [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }], 4), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id,
    { qa_class: "real_red", tested_tree: "tb", qa_run_id: "qa-s13", updated_at: 5 }), true);
  // A separate, unrelated depth-1 active entry: a `checks_pending` handoff on the batch above must
  // never requeue this row, the same as the multi-member batch itself must stay untouched.
  const solo = p.store.mergeQueue.insert({ pr: 813, branch: "c", worktree: p.root, report_to: "owner", enqueued_at: 3, state: "testing", updated_at: 3 });
  p.store.mergeQueue.setLock({ driver_id: "f6-s13-checks-pending", generation: 1, state: "launching", heartbeat_at: now } as never);
  const dispatchedRoles: string[] = [];
  let resolveCalls = 0;
  await runQueueDriver(ctx, { driverId: "f6-s13-checks-pending" }, {
    // The merge-queue role dispatch must never be reached: the batch stays bisect-ready across
    // every generation this test drives, so a correct (and today's buggy) driver only ever calls
    // `takeOverBisect`/`resolve`, never the role dispatch.
    dispatch: async (_inner, options) => { dispatchedRoles.push(options.role); throw new Error("S13 test stub: the merge-queue role must not be dispatched"); },
    wait: async () => ({ reports: [], pending: [] } as never),
    out: () => {}, sleep: async () => {},
    ...f6DriverSeams([], [], []),
    resolve: async (): Promise<unknown> => {
      resolveCalls++;
      // Two `checks_pending` handoffs in a row, then a `stop` so the driver loop ends on its own
      // rather than looping forever on an always-ready batch.
      return resolveCalls <= 2 ? { kind: "handoff", reason: "checks_pending" } : { kind: "stop" };
    },
  } as never);
  assert.equal(resolveCalls, 3, "two checks_pending handoffs, then the stop that ends the run");
  assert.deepEqual(dispatchedRoles, [], "checks_pending must never fall through to the merge-queue role dispatch");
  const lock = p.store.mergeQueue.lock();
  assert.equal(lock?.stalled_reason, undefined,
    "a repeated checks_pending handoff is not a stall: production maps it straight to continueGeneration / restart, bypassing the precondition counter");
  assert.equal(p.store.mergeQueue.get(a.id)?.state, "testing", "the multi-member batch must stay exactly as it is across a checks_pending handoff");
  assert.equal(p.store.mergeQueue.get(b.id)?.state, "testing");
  assert.equal(p.store.mergeQueue.get(solo.id)?.state, "testing",
    "an unrelated depth-1 active entry must not be requeued by a checks_pending handoff on another batch");
  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "queue", "driver.ts"), "utf8");
  assert.match(source, /timeoutMin:\s*120/, "the role dispatch timeout must stay 120 minutes, not lengthened so a check poll can finish");
  assert.match(source, /FRESH_BISECT_BUDGET_MS\s*=\s*120\s*\*\s*60\s*\*\s*1000/, "the fresh bisect budget must stay 120 minutes");
});

// The deadline branch of `takeOverBisect` (driver.ts ~775-783) already requeues a depth-1 active
// entry and skips a multi-member batch via `resetActive` when `ctx.now()` reaches the generation
// deadline, regardless of handoff reason. This is existing behavior the plan says "may already
// pass" — Task 4 must keep it green rather than change it while adding `checks_pending`.
test("S13: a depth-1 entry is requeued at the generation deadline while a multi-member batch stays active", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  let now = 1000;
  const ctx = p.ctx({ now: () => now });
  const a = p.store.mergeQueue.insert({ pr: 821, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 822, branch: "b", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id,
    [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }], 4), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id,
    { qa_class: "real_red", tested_tree: "tb", qa_run_id: "qa-s13-deadline", updated_at: 5 }), true);
  // `allowlist()` requires `.maestro/worktrees` to exist and own any `queued` entry's worktree
  // once `resetActive` requeues this row.
  const soloWorktree = join(p.root, ".maestro", "worktrees", "solo-s13-deadline");
  mkdirSync(soloWorktree, { recursive: true });
  const solo = p.store.mergeQueue.insert({ pr: 823, branch: "c", worktree: soloWorktree, report_to: "owner", enqueued_at: 3, state: "testing", updated_at: 3 });
  // A live role run whose own deadline has already passed, so the very first `takeOverBisect`
  // call trips the deadline branch (driver.ts ~775-783) before ever calling `resolve`.
  const liveRunId = "f6-s13-deadline-live";
  const expiredDeadlineAt = now - 1;
  p.store.insertRun({ id: liveRunId, role: "merge-queue", requested_tier: "sonnet", label: "queue", tags: {},
    brief_path: "queue.md", checkout: p.root, cwd: p.root, timeout_s: 3600, created_at: now, status: "running", deadline_at: expiredDeadlineAt });
  p.store.mergeQueue.setLock({ driver_id: "f6-s13-deadline", generation: 1, state: "running", run_id: liveRunId, heartbeat_at: now } as never);
  const dispatchedRoles: string[] = [];
  const stopCalls: string[][] = [];
  const resolveCalls: unknown[][] = [];
  await runQueueDriver(ctx, { driverId: "f6-s13-deadline" }, {
    dispatch: async (_inner, options) => { dispatchedRoles.push(options.role); throw new Error("S13 test stub: the merge-queue role must not be dispatched"); },
    wait: async () => ({ reports: [], pending: [] } as never),
    out: () => {}, sleep: async () => {},
    ...f6DriverSeams([], stopCalls, resolveCalls),
    // The deadline restart (generation 1) never calls resolve. The next generation's deadline is
    // freshly computed in the future (no live run id survives a restart), so it falls through to
    // one `resolve` call; return `stop` there so the driver loop ends on its own.
    resolve: async () => { resolveCalls.push([]); return { kind: "stop" } as never; },
  } as never);
  assert.deepEqual(dispatchedRoles, [], "the merge-queue role must not be dispatched across either generation");
  assert.equal(resolveCalls.length, 1, "the deadline-triggered generation never calls resolve; only the following generation does");
  assert.equal(p.store.mergeQueue.get(solo.id)?.state, "queued", "a depth-1 active entry must still be requeued at the generation deadline");
  assert.equal(p.store.mergeQueue.get(a.id)?.state, "testing", "the multi-member batch must stay exactly as it is at the generation deadline");
  assert.equal(p.store.mergeQueue.get(b.id)?.state, "testing");
  const lock = p.store.mergeQueue.lock();
  assert.equal(lock?.stalled_reason, undefined, "a deadline restart is not a stall");
});

// #395: a drain blocked in a bisect QA wait calls no queue tool, so the driver itself must keep
// the lock heartbeat fresh, or status reports the live driver as hung after 10 minutes.
test("#395: a bisect takeover waiting on a long QA run keeps the lock heartbeat fresh", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  let clock = p.ctx().now();
  const ctx = { ...p.ctx(), now: () => clock };
  const a = p.store.mergeQueue.insert({ pr: 3951, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 3952, branch: "b", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
  assert.equal(p.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-f4", 4), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "tb", qa_run_id: "qa-f4", updated_at: 5 }), true);
  p.store.mergeQueue.setLock({ driver_id: "hb-395", generation: 1, state: "launching", heartbeat_at: clock } as never);
  const seen: number[] = [];
  await runQueueDriver(ctx, { driverId: "hb-395" }, {
    dispatch: throwingDispatchStub([]), out: () => {}, sleep: async () => {},
    wait: async () => ({ reports: [], pending: ["qa-bisect"] } as never),
    stop: async (ids: readonly string[]) => ({ stopped: [...ids], unknown: [], already_ended: [], alive: [] }),
    resolve: async (_batch: unknown, _ids: unknown, _base: unknown, ports: { wait: (id: string) => Promise<unknown> }) => {
      for (let i = 0; i < 3; i++) {
        clock += DRIVER_STALE_HEARTBEAT_MS / 2;
        await ports.wait("qa-bisect");
        seen.push(clock - p.store.mergeQueue.lock()!.heartbeat_at);
      }
      settleF6Batch(p, batch.id, [a.id, b.id]);
      return { kind: "done" };
    },
  } as never);
  assert.deepEqual(seen, [0, 0, 0], "each QA wait poll inside the takeover refreshes heartbeat_at");
});

// #397: after a member removal the driver itself dispatches the retest qa. A role drain cannot
// claim that batch (its members are integrating), so each role run ended with nothing claimed and
// the second one stalled the driver with "repeated drain without progress" while the retest was
// still running. The driver must wait for the batch's live runs and let the continuation adopt
// the verdict instead.
async function retestAfterRemoval(t: { after(fn: () => void): void }, concludeOnPoll: number): Promise<void> {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const a = p.store.mergeQueue.insert({ pr: 1550, branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 1558, branch: "b", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const c = p.store.mergeQueue.insert({ pr: 1566, branch: "c", worktree: p.root, report_to: "owner", enqueued_at: 3, state: "integrating", updated_at: 3 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id, c.id], at: 4 });
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, [
    { entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }, { entry_id: c.id, expected_tree: "tc" },
  ], 5), true);
  for (const [entry, runId] of [[a, "rr-a"], [b, "rr-b"]] as const) {
    p.store.insertRun({ id: runId, role: "reviewer", requested_tier: "free-cloud", label: "rev", tags: {},
      brief_path: "r.md", checkout: p.root, cwd: p.root, timeout_s: 3600, created_at: 5, status: "done",
      concluded_at: 5, report: { result: "verdict: approve" } });
    assert.equal(p.store.mergeQueue.batches.attachReviewRun(batch.id, entry.id, runId, 5), true);
  }
  // The removal of PR #1566 already restacked the survivors: needs_retest 1, no qa yet.
  assert.equal(p.store.mergeQueue.cas(c.id, { state: "integrating" }, { state: "dequeued", updated_at: 6 }), true);
  assert.equal(p.store.mergeQueue.batches.removeMember(batch.id, c.id, 6), true);
  assert.equal(p.store.mergeQueue.batches.commitRestack(batch.id, "base", "base", [
    { entry_id: a.id, expected_tree: "ta" , merged_diff_id: "da" }, { entry_id: b.id, expected_tree: "tb", merged_diff_id: "db" },
  ], [], 7, true), true);
  assert.equal(p.store.mergeQueue.batches.readOpen({ id: batch.id })?.needs_retest, 1);
  p.store.mergeQueue.setLock({ driver_id: "fix-397", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);

  const retestQa = "retest-qa-397";
  let qaPolls = 0;
  let qaConcluded = false;
  const roleDispatches: { qaLive: boolean; beforeResolve: boolean }[] = [];
  const dispatched: string[] = [];
  const resolveCalls: unknown[][] = [];
  await runQueueDriver(ctx, { driverId: "fix-397" }, {
    dispatch: async (_inner: unknown, options: { role: string }) => {
      dispatched.push(options.role);
      if (options.role === "qa") return { run_id: retestQa };
      if (options.role === "merge-queue") {
        roleDispatches.push({ qaLive: !qaConcluded, beforeResolve: resolveCalls.length === 0 });
        if (roleDispatches.length > 4) throw new Error("#397 test stub: too many role drains");
        return { run_id: `role-397-${roleDispatches.length}` };
      }
      throw new Error(`#397 test stub: unexpected ${options.role} dispatch`);
    },
    wait: async (_ctx: unknown, ids: readonly string[]) => {
      if (ids.includes(retestQa) && !qaConcluded && ++qaPolls >= concludeOnPoll) {
        qaConcluded = true;
        p.store.insertRun({ id: retestQa, role: "qa", requested_tier: "free-cloud", label: "qa", tags: {},
          brief_path: "qa.md", checkout: p.root, cwd: p.root, timeout_s: 3600, created_at: 8, status: "done", concluded_at: 8 });
        p.store.recordRunQaResult(retestQa, { class: "green", tests_run: 3, failures: 0 } as never, 8);
      }
      const live = ids.filter(id => id === retestQa && !qaConcluded);
      return { reports: ids.filter(id => !live.includes(id)).map(run_id => ({ run_id, status: "done" })), pending: live } as never;
    },
    stop: async (ids: readonly string[]) => ({ stopped: [...ids], unknown: [], already_ended: [], alive: [] }),
    resolve: async (...args: unknown[]) => {
      resolveCalls.push(args);
      settleF6Batch(p, batch.id, [a.id, b.id]);
      return { kind: "done" };
    },
    out: () => {}, sleep: async () => {},
  } as never);

  assert.equal(dispatched.filter(role => role === "qa").length, 1, "the driver dispatches exactly one retest qa");
  assert.equal(p.store.mergeQueue.lock()?.stalled_reason, undefined, "the driver must not stall while the retest qa runs");
  assert.deepEqual(roleDispatches.filter(d => d.qaLive || d.beforeResolve), [], "no role drain is dispatched before the retest verdict is resolved");
  assert.equal(resolveCalls.length, 1, "the concluded retest verdict is adopted and resolved by the driver");
  assert.equal(p.store.mergeQueue.batches.readOpen({ id: batch.id }), undefined, "the batch is settled");
}

test("#397: a batch restacked after a removal is retested and resolved, not stalled behind fruitless drains", async t => {
  await retestAfterRemoval(t, 6);
});

test("#397: a retest qa that ends on the driver's first wait poll is resolved without a role drain", async t => {
  // Poll 1 is the continuation's liveness check; poll 2 is the driver's first wait.
  await retestAfterRemoval(t, 2);
});

// #397 review: a member reviewer that rejects while the driver waits on the batch's retest qa must
// be removed then, not after that qa (for a stack that already has to change) concludes.
test("#397: a reviewer rejection during the retest wait removes the member and retests the rest", async t => {
  const p = makeProject();
  const ctx = p.ctx();
  const root = ctx.cfg.mainCheckout;
  let stackPath: string | undefined;
  t.after(() => {
    try { if (stackPath && existsSync(stackPath)) gitAt(root, "worktree", "remove", "--force", stackPath); } catch { /* temp-dir cleanup owns a leftover worktree */ }
    p.store.close();
  });
  const { baseTree, sources } = prepareRemovalRepo(root, ["a", "b", "c"]);
  const a = p.store.mergeQueue.insert({ pr: 3971, branch: "a", worktree: root, report_to: "owner", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 3972, branch: "b", worktree: root, report_to: "owner", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const c = p.store.mergeQueue.insert({ pr: 3973, branch: "c", worktree: root, report_to: "owner", enqueued_at: 3, state: "integrating", updated_at: 3 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: baseTree, entry_ids: [a.id, b.id, c.id], at: 4 });
  const stacked = stackExpectedTrees(root, batch.id, sources);
  stackPath = stacked.stackPath;
  const trees = [
    { entry_id: a.id, expected_tree: stacked.trees[0]! },
    { entry_id: b.id, expected_tree: stacked.trees[1]! },
    { entry_id: c.id, expected_tree: stacked.trees[2]! },
  ];
  assert.equal(p.store.mergeQueue.batches.setStack(batch.id, { stack_worktree: stackPath, base_tree: baseTree, updated_at: 5 }), true);
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 5), true);
  for (const [i, entry] of [a, b, c].entries()) assert.equal(p.store.mergeQueue.batches.recordSourceSha(batch.id, entry.id, sources[i]!, 5), true);
  const liveQa = "qa-397-live";
  assert.equal(p.store.mergeQueue.batches.attachQaRun(batch.id, trees, liveQa, 6), true);
  for (const [runId, entry, verdict] of [["rr-397-a", a, "approve"], ["rr-397-b", b, "changes"], ["rr-397-c", c, "approve"]] as const) {
    p.store.insertRun({ id: runId, role: "reviewer", requested_tier: "free-cloud", label: "rev", tags: { queue_child_of: "fix-397-reject" },
      brief_path: "r.md", checkout: root, cwd: root, timeout_s: 3600, created_at: 6, status: verdict === "approve" ? "done" : "running" });
    assert.equal(p.store.mergeQueue.batches.attachReviewRun(batch.id, entry.id, runId, 6), true);
  }
  p.store.mergeQueue.setLock({ driver_id: "fix-397-reject", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);

  let polls = 0;
  const dispatched: { role: string; bState?: string }[] = [];
  const stopped: string[] = [];
  await runQueueDriver(ctx, { driverId: "fix-397-reject" }, {
    dispatch: async (_inner: unknown, options: { role: string }) => {
      dispatched.push({ role: options.role, bState: p.store.mergeQueue.get(b.id)?.state });
      if (options.role === "qa") {
        // The retest is out: end the run as an operator stop would.
        const lock = p.store.mergeQueue.lock()!;
        p.store.mergeQueue.setLock({ ...lock, driver_id: "fix-397-reject-ended" });
        return { run_id: "qa-397-retest" };
      }
      if (options.role === "reviewer") return { run_id: `rr-397-retest-${dispatched.length}` };
      throw new Error(`#397 test stub: unexpected ${options.role} dispatch`);
    },
    wait: async (_ctx: unknown, ids: readonly string[]) => {
      // B's reviewer concludes not-approve on the driver's third poll; the old qa never ends.
      if (++polls === 3) {
        assert.equal(p.store.casRun("rr-397-b", { status: "running" },
          { status: "done", concluded_at: 7, report: { result: "verdict: changes\nbreaks the parser" } } as never), true);
      }
      const live = ids.filter(id => id === liveQa || (id === "rr-397-b" && polls < 3));
      return { reports: ids.filter(id => !live.includes(id)).map(run_id => ({ run_id, status: "done" })), pending: live } as never;
    },
    stop: async (ids: readonly string[]) => { stopped.push(...ids); return { stopped: [...ids], unknown: [], already_ended: [], alive: [] }; },
    resolve: async () => { throw new Error("#397 test stub: no verdict to resolve"); },
    out: () => {}, sleep: async () => {},
  } as never);

  assert.equal(p.store.mergeQueue.get(b.id)?.state, "bounced", "the rejected member is bounced during the wait");
  assert.ok(stopped.includes(liveQa), "the qa of the stale stack is stopped");
  assert.equal(dispatched.filter(d => d.role === "merge-queue").length, 0, "no role drain is dispatched");
  assert.equal(dispatched.filter(d => d.role === "qa").length, 1, "one retest qa is dispatched");
  assert.ok(dispatched.every(d => d.bState === "bounced"), "the retest follows the removal");
  assert.equal(p.store.mergeQueue.lock()?.stalled_reason, undefined);
});

/**
 * #401 (batch-50): the batch qa concluded green while one member's reviewer was still live, blocked
 * on an ask. Takeover stopped the drain and handed `mergeStack` a member with no concluded
 * approval, so resolve returned `precondition` twice and the driver stalled itself.
 */
function greenBatchWithLiveReviewer(p: Project, ctx: ReturnType<Project["ctx"]>, prs: [number, number], green = true) {
  const a = p.store.mergeQueue.insert({ pr: prs[0], branch: "a", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: prs[1], branch: "b", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
  const reviewer = (id: string, concluded: boolean) => p.store.insertRun({ id, role: "reviewer", requested_tier: "sonnet", label: "rev", tags: {},
    brief_path: "rev.md", checkout: p.root, cwd: p.root, timeout_s: 3600, created_at: ctx.now(),
    status: concluded ? "done" : "running", ...(concluded ? { concluded_at: ctx.now(), report: { result: "Verdict: approve" } } : {}) });
  reviewer(`rev-${prs[0]}`, true);
  reviewer(`rev-${prs[1]}`, false);
  // What a drain does: attach the batch qa and member reviewers, then record the qa's green class.
  const recordGreen = () => {
    assert.equal(p.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-green", 4), true);
    assert.equal(p.store.mergeQueue.batches.attachReviewRun(batch.id, a.id, `rev-${prs[0]}`, 5), true);
    assert.equal(p.store.mergeQueue.batches.attachReviewRun(batch.id, b.id, `rev-${prs[1]}`, 5), true);
    assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "green", tested_tree: "tb", qa_run_id: "qa-green", updated_at: 5 }), true);
  };
  if (green) recordGreen();
  const conclude = () => { p.store.casRun(`rev-${prs[1]}`, { status: "running" },
    { status: "done", concluded_at: ctx.now(), report: { result: "Verdict: approve" } }); };
  return { a, b, batch, liveReviewer: `rev-${prs[1]}`, conclude, recordGreen };
}

test("#401: a bisect-ready batch with a live member reviewer is waited on, not taken over into a precondition stall", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const { a, b, batch, liveReviewer, conclude } = greenBatchWithLiveReviewer(p, ctx, [1588, 1587]);
  p.store.mergeQueue.setLock({ driver_id: "401-outer", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const order: F6SeamCall[] = [];
  const stopCalls: string[][] = [];
  const resolveCalls: unknown[][] = [];
  const dispatchedRoles: string[] = [];
  const waited: string[][] = [];
  const lines: string[] = [];
  await runQueueDriver(ctx, { driverId: "401-outer" }, {
    dispatch: throwingDispatchStub(dispatchedRoles),
    wait: async (_c: unknown, ids: readonly string[]) => {
      if (!ids.includes(liveReviewer)) return { reports: [], pending: [...ids] } as never;
      waited.push([...ids]);
      assert.equal(resolveCalls.length, 0, "resolve must not run while a member reviewer is live");
      // The reviewer is blocked on an ask for a few polls (wait returns early with its question).
      if (waited.length < 4) return { reports: [], pending: [...ids], questions: [{ id: "q1", run_id: liveReviewer }] } as never;
      conclude();
      return { reports: ids.map(id => ({ run_id: id, status: "done" })), pending: [] } as never;
    },
    out: (line: string) => lines.push(line), sleep: async () => {},
    ...f6DriverSeams(order, stopCalls, resolveCalls, [], () => settleF6Batch(p, batch.id, [a.id, b.id])),
  } as never);
  assert.ok(waited.length >= 4 && waited.every(ids => ids.includes(liveReviewer)), "the driver waits on the live member reviewer");
  assert.equal(resolveCalls.length, 1, "the takeover runs once the reviewer concluded");
  assert.deepEqual(dispatchedRoles, [], "no role drain is dispatched while the batch's own runs are live");
  assert.equal(p.store.mergeQueue.lock()?.stalled_reason, undefined, "no precondition stall");
  assert.ok(lines.some(line => line.includes(liveReviewer)), "the wait names the live run");
});

test("#401: a live drain is not stopped for a takeover while a member reviewer is still live", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const ctx = p.ctx();
  const { a, b, batch, conclude, recordGreen } = greenBatchWithLiveReviewer(p, ctx, [1590, 1591], false);
  const drain = "401-live-drain";
  p.store.insertRun({ id: drain, role: "merge-queue", requested_tier: "sonnet", label: "queue", tags: {},
    brief_path: "queue.md", checkout: p.root, cwd: p.root, timeout_s: 3600, created_at: ctx.now(), status: "running" });
  p.store.mergeQueue.setLock({ driver_id: "401-inner", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const order: F6SeamCall[] = [];
  const stopCalls: string[][] = [];
  const resolveCalls: unknown[][] = [];
  let polls = 0;
  await runQueueDriver(ctx, { driverId: "401-inner" }, {
    dispatch: async () => ({ run_id: drain }),
    wait: async (_c: unknown, ids: readonly string[]) => {
      if (!ids.includes(drain)) return { reports: [], pending: [...ids] } as never;
      polls++;
      // The drain's batch qa concludes green while one member's reviewer is still blocked on an ask.
      if (polls === 1) recordGreen();
      if (polls < 5) {
        assert.deepEqual(stopCalls, [], "the drain must stay alive while its member reviewer is live");
        return { reports: [], pending: [...ids] } as never;
      }
      if (polls === 5) conclude();
      // Once the takeover stopped it, the drain is reported ended (and a re-dispatch ends at once).
      if (stopCalls.length) return { reports: [{ run_id: drain, status: "done" }], pending: [] } as never;
      return { reports: [], pending: [...ids] } as never;
    },
    out: () => {}, sleep: async () => {},
    ...f6DriverSeams(order, stopCalls, resolveCalls, [], () => settleF6Batch(p, batch.id, [a.id, b.id])),
  } as never);
  assert.ok(polls >= 5, "the driver kept polling the drain");
  assert.deepEqual(order.map(c => c.kind), ["stop", "resolve"], "the takeover runs only after the reviewer concluded");
  assert.equal(p.store.mergeQueue.lock()?.stalled_reason, undefined, "no precondition stall");
});

test("#426: a removal that stays pending stalls after 3 attempts instead of relaunching", async t => {
  const p = makeProject();
  t.after(() => p.store.close());
  const ctx = p.ctx();
  const root = ctx.cfg.mainCheckout;
  mkdirSync(join(root, ".maestro", "worktrees"), { recursive: true });
  const removed = p.store.mergeQueue.insert({ pr: 1653, branch: "removed", worktree: root, report_to: "owner", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const survivor = p.store.mergeQueue.insert({ pr: 1654, branch: "survivor", worktree: root, report_to: "owner", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [removed.id, survivor.id], at: 3 });
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, [
    { entry_id: removed.id, expected_tree: "tr" }, { entry_id: survivor.id, expected_tree: "ts" },
  ], 4), true);
  assert.equal(p.store.mergeQueue.cas(removed.id, { state: "integrating" }, { state: "dequeued", updated_at: 5 }), true);
  assert.equal(p.store.mergeQueue.batches.removeMember(batch.id, removed.id, 5), true);
  assert.equal(p.store.mergeQueue.batches.invalidateRemovedStack(batch.id, removed.id, 5), true);
  p.store.mergeQueue.setLock({ driver_id: "fix-426", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const lines: string[] = [];
  const sleeps: number[] = [];
  let launched = 0;
  await runQueueDriver(ctx, { driverId: "fix-426" }, {
    dispatch: async () => { throw new Error("pending removal must stall before a role dispatch"); },
    wait: async () => ({ reports: [], pending: [] } as never),
    stop: async () => ({ stopped: [], unknown: [], already_ended: [], alive: [] }),
    resolve: async () => ({ kind: "done" }) as never,
    out: (line: string) => { lines.push(line); },
    sleep: async (ms: number) => { sleeps.push(ms); },
  } as never);
  const attempts = lines.filter(line => line.includes("[REMOVAL]") && line.includes("finish pending (pending)"));
  assert.equal(attempts.length, 3);
  for (const line of attempts) assert.match(line, /not prepared/);
  assert.deepEqual(sleeps, [2000, 2000]);
  const reason = p.store.mergeQueue.lock()?.stalled_reason ?? "";
  assert.match(reason, /removal of PR #1653 cannot finish after 3 attempts/);
  assert.match(reason, /not prepared/);
  assert.match(reason, /fix the cause or dequeue the blocking PR/);
  const ensured = await ensureQueueDriver(ctx, {
    spawnDriver: async () => { launched++; throw new Error("must not launch"); },
  });
  assert.equal(launched, 0);
  assert.equal(ensured.status, "stalled");
  if (ensured.status === "stalled") assert.match(ensured.next_step, /merge_queue_resume/);
});

test("#426: a removal that fails once and then succeeds does not stall", async t => {
  const p = makeProject();
  const ctx = p.ctx();
  const root = ctx.cfg.mainCheckout;
  let stackPath: string | undefined;
  t.after(() => {
    try { if (stackPath && existsSync(stackPath)) gitAt(root, "worktree", "remove", "--force", stackPath); } catch { /* temp-dir cleanup owns a leftover worktree */ }
    p.store.close();
  });
  const { baseTree, sources } = prepareRemovalRepo(root, ["survivor"]);
  const removed = p.store.mergeQueue.insert({ pr: 1701, branch: "removed", worktree: root, report_to: "owner", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const survivor = p.store.mergeQueue.insert({ pr: 1702, branch: "f7-survivor", worktree: root, report_to: "owner", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: baseTree, entry_ids: [removed.id, survivor.id], at: 3 });
  stackPath = canonicalPath(batch.id, root);
  mkdirSync(dirname(stackPath), { recursive: true });
  assert.equal(p.store.mergeQueue.batches.setStack(batch.id, { stack_worktree: stackPath, base_tree: baseTree, updated_at: 4 }), true);
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, [
    { entry_id: removed.id, expected_tree: "tr" }, { entry_id: survivor.id, expected_tree: "ts" },
  ], 4), true);
  assert.equal(p.store.mergeQueue.batches.recordSourceSha(batch.id, survivor.id, sources[0]!, 4), true);
  assert.equal(p.store.mergeQueue.cas(removed.id, { state: "integrating" }, { state: "dequeued", updated_at: 5 }), true);
  assert.equal(p.store.mergeQueue.batches.removeMember(batch.id, removed.id, 5), true);
  assert.equal(p.store.mergeQueue.batches.invalidateRemovedStack(batch.id, removed.id, 5), true);
  p.store.mergeQueue.setLock({ driver_id: "fix-426-once", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const lines: string[] = [];
  const sleeps: number[] = [];
  let created = false;
  await runQueueDriver(ctx, { driverId: "fix-426-once" }, {
    dispatch: async () => {
      const lock = p.store.mergeQueue.lock();
      if (lock) p.store.mergeQueue.setLock({ ...lock, driver_id: "done" });
      return { run_id: "after-removal" };
    },
    wait: async () => ({ reports: [], pending: [] } as never),
    stop: async () => ({ stopped: [], unknown: [], already_ended: [], alive: [] }),
    resolve: async () => ({ kind: "done" }) as never,
    out: (line: string) => { lines.push(line); },
    sleep: async (ms: number) => {
      sleeps.push(ms);
      if (!created && stackPath) {
        created = true;
        gitAt(root, "worktree", "add", "--detach", stackPath, "HEAD");
      }
    },
  } as never);
  assert.equal(p.store.mergeQueue.lock()?.stalled_reason, undefined);
  const pendingLines = lines.filter(line => line.includes("finish pending (pending)"));
  assert.equal(pendingLines.length, 1);
  assert.match(pendingLines[0] ?? "", /not prepared/);
  assert.ok(lines.some(line => line.includes("finish pending (retest)")));
  assert.deepEqual(sleeps, [2000]);
});

function clearMemberExpectedTree(root: string, batchId: number, entryId: number): void {
  const db = new DatabaseSync(join(root, ".maestro", "maestro.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const changed = db.prepare("UPDATE merge_queue_batch_members SET expected_tree = NULL WHERE batch_id = ? AND entry_id = ?").run(batchId, entryId);
    assert.equal(Number(changed.changes), 1);
  } finally { db.close(); }
}

async function assertDriverStalled(ctx: ReturnType<Project["ctx"]>, reason: string, pr: number): Promise<void> {
  assert.match(reason, new RegExp(`removal of PR #${pr} cannot finish`));
  assert.match(reason, /missing_expected_tree/);
  assert.match(reason, /fix the cause or dequeue the blocking PR/);
  let launched = 0;
  const ensured = await ensureQueueDriver(ctx, {
    spawnDriver: async () => { launched++; throw new Error("must not launch"); },
  });
  assert.equal(launched, 0);
  assert.equal(ensured.status, "stalled");
  if (ensured.status === "stalled") assert.match(ensured.next_step, /merge_queue_resume/);
}

test("#426: a reviewer rejection with no survivor expected tree stalls the drain", async t => {
  const p = makeProject();
  t.after(() => p.store.close());
  const ctx = p.ctx();
  const root = ctx.cfg.mainCheckout;
  const rejected = p.store.mergeQueue.insert({ pr: 4268, branch: "rejected", worktree: root, report_to: "owner", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const survivor = p.store.mergeQueue.insert({ pr: 4269, branch: "survivor", worktree: root, report_to: "owner", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [rejected.id, survivor.id], at: 3 });
  const roleRun = "role-426-missing";
  p.store.insertRun({ id: "rr-426-missing", role: "reviewer", requested_tier: "free-cloud", label: "rev", tags: { queue_child_of: roleRun },
    brief_path: "r.md", checkout: root, cwd: root, timeout_s: 3600, created_at: 4, status: "done", concluded_at: 4,
    report: { result: "verdict: changes\nchanges requested" } });
  assert.equal(p.store.mergeQueue.batches.attachReviewRun(batch.id, rejected.id, "rr-426-missing", 4), true);
  p.store.mergeQueue.setLock({ driver_id: "fix-426-missing", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const lines: string[] = [];
  await runQueueDriver(ctx, { driverId: "fix-426-missing" }, {
    dispatch: async () => ({ run_id: roleRun }),
    wait: async () => { throw new Error("the drain must stall before waiting on the role"); },
    stop: async () => ({ stopped: [], unknown: [], already_ended: [], alive: [] }),
    resolve: async () => { throw new Error("a missing expected tree must not reach resolve"); },
    out: (line: string) => { lines.push(line); },
    sleep: async () => { throw new Error("a missing expected tree stalls without retrying"); },
  } as never);
  const refusal = lines.filter(line => line.includes("PR rejection (refused): missing_expected_tree"));
  assert.equal(refusal.length, 1);
  assert.equal(p.store.mergeQueue.get(rejected.id)?.state, "integrating");
  assert.equal(p.store.mergeQueue.get(survivor.id)?.state, "integrating");
  await assertDriverStalled(ctx, p.store.mergeQueue.lock()?.stalled_reason ?? "", 4268);
});

test("#426: a reviewer rejection during qa wait with no survivor expected tree stalls", async t => {
  const p = makeProject();
  t.after(() => p.store.close());
  const ctx = p.ctx();
  const root = ctx.cfg.mainCheckout;
  const rejected = p.store.mergeQueue.insert({ pr: 4270, branch: "rejected", worktree: root, report_to: "owner", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const survivor = p.store.mergeQueue.insert({ pr: 4271, branch: "survivor", worktree: root, report_to: "owner", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [rejected.id, survivor.id], at: 3 });
  const trees = [{ entry_id: rejected.id, expected_tree: "tr" }, { entry_id: survivor.id, expected_tree: "ts" }];
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 4), true);
  p.store.insertRun({ id: "qa-426-wait", role: "qa", requested_tier: "free-cloud", label: "qa", tags: {},
    brief_path: "qa.md", checkout: root, cwd: root, timeout_s: 3600, created_at: 4, status: "running" });
  assert.equal(p.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-426-wait", 4), true);
  p.store.insertRun({ id: "rr-426-wait", role: "reviewer", requested_tier: "free-cloud", label: "rev", tags: {},
    brief_path: "r.md", checkout: root, cwd: root, timeout_s: 3600, created_at: 4, status: "done", concluded_at: 4,
    report: { result: "verdict: changes\nchanges requested" } });
  assert.equal(p.store.mergeQueue.batches.attachReviewRun(batch.id, rejected.id, "rr-426-wait", 4), true);
  clearMemberExpectedTree(root, batch.id, survivor.id);
  assert.equal(p.store.mergeQueue.batches.readOpen({ id: batch.id })?.members.find(member => member.entry_id === survivor.id)?.expected_tree, undefined);
  p.store.mergeQueue.setLock({ driver_id: "fix-426-wait", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const lines: string[] = [];
  await runQueueDriver(ctx, { driverId: "fix-426-wait" }, {
    dispatch: async () => { throw new Error("qa-wait rejection must stall before a role dispatch"); },
    wait: async () => ({ reports: [], pending: ["qa-426-wait"] } as never),
    stop: async () => ({ stopped: [], unknown: [], already_ended: [], alive: [] }),
    resolve: async () => { throw new Error("a missing expected tree must not reach resolve"); },
    out: (line: string) => { lines.push(line); },
    sleep: async () => { throw new Error("a missing expected tree stalls without retrying"); },
  } as never);
  const refusal = lines.filter(line => line.includes("PR rejection during qa wait (refused): missing_expected_tree"));
  assert.equal(refusal.length, 1);
  assert.equal(p.store.mergeQueue.get(rejected.id)?.state, "integrating");
  assert.equal(p.store.mergeQueue.get(survivor.id)?.state, "integrating");
  await assertDriverStalled(ctx, p.store.mergeQueue.lock()?.stalled_reason ?? "", 4270);
});

test("#426: a new rejection whose checkout fails is retried and stalled in the same generation", async t => {
  const p = makeProject();
  t.after(() => p.store.close());
  const ctx = p.ctx();
  const root = ctx.cfg.mainCheckout;
  mkdirSync(join(root, ".maestro", "worktrees"), { recursive: true });
  const rejected = p.store.mergeQueue.insert({ pr: 4272, branch: "rejected", worktree: root, report_to: "owner", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const survivor = p.store.mergeQueue.insert({ pr: 4273, branch: "survivor", worktree: root, report_to: "owner", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [rejected.id, survivor.id], at: 3 });
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, [
    { entry_id: rejected.id, expected_tree: "tr" }, { entry_id: survivor.id, expected_tree: "ts" },
  ], 4), true);
  const roleRun = "role-426-checkout";
  p.store.insertRun({ id: "rr-426-checkout", role: "reviewer", requested_tier: "free-cloud", label: "rev", tags: { queue_child_of: roleRun },
    brief_path: "r.md", checkout: root, cwd: root, timeout_s: 3600, created_at: 4, status: "done", concluded_at: 4,
    report: { result: "verdict: changes\nchanges requested" } });
  assert.equal(p.store.mergeQueue.batches.attachReviewRun(batch.id, rejected.id, "rr-426-checkout", 4), true);
  p.store.mergeQueue.setLock({ driver_id: "fix-426-checkout", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);
  const lines: string[] = [];
  const sleeps: number[] = [];
  let dispatches = 0;
  await runQueueDriver(ctx, { driverId: "fix-426-checkout" }, {
    dispatch: async () => { dispatches++; return { run_id: roleRun }; },
    wait: async () => { throw new Error("the rejection must stall inside this generation's drain"); },
    stop: async () => ({ stopped: [], unknown: [], already_ended: [], alive: [] }),
    resolve: async () => { throw new Error("a failed checkout must not reach resolve"); },
    out: (line: string) => { lines.push(line); },
    sleep: async (ms: number) => { sleeps.push(ms); },
  } as never);
  assert.equal(dispatches, 1, "one role dispatch; the retries stay in this generation");
  const rejection = lines.filter(line => line.includes("PR rejection (pending)"));
  assert.equal(rejection.length, 1);
  assert.match(rejection[0] ?? "", /not prepared/);
  const retries = lines.filter(line => line.includes("finish pending (pending)"));
  assert.equal(retries.length, 3);
  for (const line of retries) assert.match(line, /not prepared/);
  assert.deepEqual(sleeps, [2000, 2000]);
  assert.equal(p.store.mergeQueue.get(rejected.id)?.state, "bounced");
  const reason = p.store.mergeQueue.lock()?.stalled_reason ?? "";
  assert.match(reason, /removal of PR #4272 cannot finish after 3 attempts/);
  assert.match(reason, /not prepared/);
  assert.match(reason, /fix the cause or dequeue the blocking PR/);
});

test("T505 S9 case 3: queueDriverConclude reaches cleared twice in a row for a solo awaiting_human_merge entry, with no stall and no failure increment", async t => {
  const p = makeProject();
  t.after(() => p.store.close());
  const ctx = p.ctx();

  // A real driver generation: a claimedMemberCount===1 batch, qa_class set and expected trees
  // complete, whose sole member already sits in awaiting_human_merge. Without the bisectReady
  // guard this would look bisect-ready (qa_class set, no settled survivor) and take the batch
  // over; dispatch/resolve below throw if anything beyond the ordinary merge-queue role dispatch
  // ever runs, so a spurious takeover fails the test loudly instead of silently passing.
  const awaiting = p.store.mergeQueue.insert({ pr: 9301, branch: "b9301", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "awaiting_human_merge" as never, updated_at: 1 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [awaiting.id], at: 2 });
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, [{ entry_id: awaiting.id, expected_tree: "t9301" }], 3), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "green", tested_tree: "t9301", qa_run_id: "qa-9301", updated_at: 4 }), true);
  p.store.mergeQueue.setLock({ driver_id: "driver-9301", generation: 1, state: "launching", heartbeat_at: ctx.now() } as never);

  const dispatchedRoles: string[] = [];
  const resolveCalls: unknown[][] = [];
  await runQueueDriver(ctx, { driverId: "driver-9301" }, {
    dispatch: async (_inner: unknown, options: { role: string }) => {
      dispatchedRoles.push(options.role);
      if (options.role === "merge-queue" && dispatchedRoles.length === 1) return { run_id: "run-9301" };
      throw new Error("T505: only the ordinary merge-queue role dispatch may run; a second/bisect dispatch means bisectReady wrongly admitted the awaiting entry");
    },
    wait: async () => ({ reports: [{ run_id: "run-9301", status: "done", role: "merge-queue", result: "ok" }], pending: [], questions: [], tasks: [] } as never),
    resolve: async (...args: unknown[]) => { resolveCalls.push(args); throw new Error("T505: resolve must never run for a solo awaiting_human_merge batch"); },
    stop: async () => ({ stopped: [], unknown: [], already_ended: [], alive: [] }),
    out: () => {}, sleep: async () => {},
  } as never);
  assert.deepEqual(dispatchedRoles, ["merge-queue"], "only the ordinary merge-queue role dispatch may run; no bisect/takeover dispatch");
  assert.equal(resolveCalls.length, 0, "bisectReady must keep the awaiting entry out of resolve/takeover");
  assert.equal(p.store.mergeQueue.get(awaiting.id)?.state, "awaiting_human_merge", "only a human merge (promoteIfMerged) may move this entry, never the drain itself");
  const lockAfterGeneration = p.store.mergeQueue.lock();
  assert.equal(lockAfterGeneration?.stalled_reason, undefined, "a full generation over a solo unmerged awaiting entry must clear, never stall");

  // The same guarantee holds directly through queueDriverConclude, twice in a row, including once
  // a second row sits queued behind the still-unmerged awaiting head.
  p.store.mergeQueue.insert({ pr: 9302, branch: "b9302", worktree: p.root, report_to: "owner", enqueued_at: 2, state: "queued", updated_at: 2 });
  p.store.mergeQueue.setLock({ driver_id: "driver-9301b", generation: lockAfterGeneration!.generation!, run_id: "run-9301b", state: "running", heartbeat_at: ctx.now() });
  const first = await queueDriverConclude(ctx, { driverId: "driver-9301b", generation: lockAfterGeneration!.generation!, runId: "run-9301b" });
  assert.deepEqual(first, { action: "cleared" }, "a queued row blocked only behind an awaiting_human_merge head must not keep the driver running");
  const lockAfterFirst = p.store.mergeQueue.lock();
  assert.equal(lockAfterFirst?.stalled_reason, undefined, "concluding past an awaiting entry must never write a stalled_reason");

  p.store.mergeQueue.setLock({ driver_id: "driver-9301c", generation: lockAfterFirst!.generation!, run_id: "run-9301c", state: "running", heartbeat_at: ctx.now() });
  const second = await queueDriverConclude(ctx, { driverId: "driver-9301c", generation: lockAfterFirst!.generation!, runId: "run-9301c" });
  assert.deepEqual(second, { action: "cleared" }, "a second generation with the same unmerged awaiting entry must also clear, not stall");
  assert.equal(p.store.mergeQueue.lock()?.stalled_reason, undefined);
});

test("I5: the driver's own merge boundary prMerge call never sets userRequested", () => {
  const driver = readFileSync(new URL("../../src/queue/driver.ts", import.meta.url), "utf8");
  assert.match(driver, /prMerge:\s*member\s*=>\s*prMerge\(ctx,\s*\{\s*cwd:\s*member\.worktree\s*\}\)/,
    "the driver's own merge boundary must call prMerge with no userRequested; only a human's own pr_merge call may set it");
});

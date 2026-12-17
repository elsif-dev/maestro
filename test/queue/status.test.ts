import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { queueStatus, queueWait } from "../../src/queue/ops.ts";
import { renderQueueStatus } from "../../src/queue/render.ts";
import { makeProject } from "../helpers/project.ts";
import { createF6QaMap, type F6QaPhase } from "../helpers/f6-qa-map.ts";
import { createF6StackBoundary, f6DerivedTree, type F6MergeOutcome } from "../helpers/f6-stack.ts";
import { transition } from "../../src/queue/queue.ts";

test("S24: removal reuses the F5 status projection without new keys", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const topLevel = await queueStatus(p.ctx());
  assert.equal(Object.hasOwn(topLevel as object, "needs_retest"), false);

  const dequeued = p.store.mergeQueue.insert({ pr: 491, branch: "a", worktree: "/a", report_to: "o", enqueued_at: 1, state: "dequeued", updated_at: 1 });
  const survivor = p.store.mergeQueue.insert({ pr: 492, branch: "b", worktree: "/b", report_to: "o", enqueued_at: 2, state: "testing", updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [dequeued.id, survivor.id], at: 3 });
  assert.equal(p.store.mergeQueue.batches.removeMember(batch.id, dequeued.id, 4), true);
  const reason = `restacked after PR #${dequeued.pr} removal; new QA required`;
  assert.equal(p.store.mergeQueue.cas(survivor.id, { state: "testing" }, { state: "testing", reason, updated_at: 4 }), true);

  const result = await queueStatus(p.ctx());
  for (const row of result.entries) assert.equal(Object.hasOwn(row as object, "needs_retest"), false);
  const dequeuedRow = result.entries.find(e => e.id === dequeued.id);
  const survivorRow = result.entries.find(e => e.id === survivor.id) as (typeof survivor & { batch_id?: string; batch_activity?: string }) | undefined;
  assert.equal((dequeuedRow as typeof dequeued & { batch_id?: string } | undefined)?.batch_id, `batch-${batch.id}`, "forEntry still supplies batch_id on a dequeued row");
  assert.equal(survivorRow?.batch_activity, reason, "the removal reason projects through the existing batch_activity rule");

  assert.equal(p.store.mergeQueue.batches.setResolveCursor(batch.id, `bisect:${survivor.id}@base`, 5), true);
  const withCursor = await queueStatus(p.ctx());
  const withCursorRow = withCursor.entries.find(e => e.id === survivor.id) as typeof survivorRow;
  assert.match(withCursorRow?.batch_activity ?? "", /^bisect PRs /, "a live bisect cursor projects its own line");
  assert.equal(p.store.mergeQueue.batches.setResolveCursor(batch.id, null, 6), true);
  const afterClear = await queueStatus(p.ctx());
  const afterClearRow = afterClear.entries.find(e => e.id === survivor.id) as typeof survivorRow;
  assert.equal(afterClearRow?.batch_activity, reason, "clearing the bisect cursor must stop the bisect line and fall back to the removal reason");
});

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

// -- F6 sign-off frames and status/driver-reason additions ------------------------------------

const F6_BASE = "8a3f9c20d14b672e9f0c31a86bd47210c5e83f61";

function seedBatch204(
  p: ReturnType<typeof makeProject>,
  states: readonly [
    { state: string; reason?: string; merge_sha?: string },
    { state: string; reason?: string; merge_sha?: string },
    { state: string; reason?: string; merge_sha?: string },
    { state: string; reason?: string; merge_sha?: string },
  ],
) {
  const entries = [481, 482, 483, 484].map((pr, i) => p.store.mergeQueue.insert({
    pr, branch: `pr-${pr}`, worktree: `/work/pr-${pr}`, report_to: "signoff", enqueued_at: i + 1,
    state: states[i]!.state as never, reason: states[i]!.reason, merge_sha: states[i]!.merge_sha, updated_at: i + 1,
  }));
  const batch = p.store.mergeQueue.batches.open({ base_tree: F6_BASE, entry_ids: entries.map(e => e.id), at: 10 });
  return { entries, batch, base: F6_BASE };
}

function seedDriver(p: ReturnType<typeof makeProject>) {
  p.store.mergeQueue.setLock({ driver_id: "signoff-driver", generation: 1, state: "running", run_id: "signoff-run", heartbeat_at: p.ctx().now() });
}

/*
 * Sign-off frames (S33-S41) must each script the F6 qa map and drive the batch to its frame
 * states through `resolve`, per the plan, rather than hand-seeding terminal entry rows. `resolve`
 * and `mergeStack` do not exist yet (Tasks 3 and 5), so `f6ResolveOrThrow` fails every frame with
 * "F6 resolve is not implemented" today — the correct RED reason for this task. The scripted qa
 * map entries and merge fixture below are this file's best-effort replay of each frame's
 * architecture steps so that, once Tasks 2/3/5 land, the same frame tests exercise the real
 * recursion instead of needing a rewrite. `combination-not-bounced` and `tree-mismatch-during-half`
 * script the deepest recursion (multiple splits across the four members) and are the least
 * certain to match Task 5's exact dispatch order on the first try; they are flagged again at
 * their call sites.
 */
async function f6ResolveOrThrow(): Promise<(batch: unknown, entryIds: readonly number[], base: string, ports: unknown) => Promise<unknown>> {
  try {
    const mod = await import("../../src/queue/resolve.ts") as Record<string, unknown>;
    if (typeof mod.resolve !== "function") throw new Error("missing export");
    return mod.resolve as never;
  } catch {
    throw new Error("F6 resolve is not implemented");
  }
}

/** This file's proposed `ResolvePorts.dispatchQa` shape (controller fix-round-2 decision A); see the matching type/comment in test/queue/resolve.test.ts. */
type F6DispatchQaReq = { entryIds: readonly number[]; base: string; phase: F6QaPhase; attempt: 1 | 2; testedTree: string };

function f6Ports(
  p: ReturnType<typeof makeProject>,
  qaMap: ReturnType<typeof createF6QaMap>,
  base: string,
  batchId: number,
  mergeOverrides: Map<number, F6MergeOutcome> = new Map(),
  entryTreeOverrides: Map<number, string> = new Map(),
) {
  // Decision B: the stack boundary's derived prefix trees, the memo's tested tree, and the
  // post-merge main tree all come from the same `f6DerivedTree(base, idsSoFar)` formula, so a
  // frame's merges only mismatch when it deliberately overrides one via `mergeOverrides`.
  // `entryTreeOverrides` pins a specific entry's derived tree to the mockup's literal instead
  // (fix-round-3 item 3), and `base` seeds the fake main tree so green frames don't see a false
  // external-move before their first merge (fix-round-3 item 1).
  const stack = createF6StackBoundary(base, mergeOverrides, entryTreeOverrides);
  const deps = {
    store: p.store,
    clock: { now: () => p.ctx().now() },
    approvalOf: () => true,
    stack: stack.stack,
    checkoutRoot: "/checkout",
    lockIdentity: { run_id: "signoff", generation: 1 },
    headManifest: stack.headManifest,
    restackSurvivors(batchId: number, newBaseTree: string) {
      const current = p.store.mergeQueue.batches.readOpen({ id: batchId })!;
      const survivors = current.members.map(m => p.store.mergeQueue.get(m.entry_id)!).filter(e => !["merged", "failed", "bounced", "dequeued"].includes(e.state));
      return { expectedTrees: survivors.map((e, i) => ({ entry_id: e.id, expected_tree: f6DerivedTree(newBaseTree, survivors.slice(0, i + 1).map(s => s.id)) })) };
    },
    mainTree: () => stack.mainTree(),
    prMerge: async (member: { id: number; pr: number }) => stack.prMerge(member),
  };
  const qaDispatchLog: F6DispatchQaReq[] = [];
  const ports = {
    store: p.store,
    clock: deps.clock,
    deadlineAt: undefined as number | undefined,
    dispatchQa: (req: F6DispatchQaReq) => {
      qaDispatchLog.push(req);
      return qaMap.dispatch({ entryIds: req.entryIds, base: req.base, phase: req.phase }, deps.clock.now());
    },
    wait: (runId: string) => {
      const run = p.store.getRun(runId);
      if (!run) return "gone" as const;
      return run.status === "done" ? "concluded" as const : "live" as const;
    },
    readRunQaResult: (runId: string) => (p.store as unknown as { readRunQaResult?(id: string): { qa_result: string } | undefined }).readRunQaResult?.(runId),
    f4Evidence: (qaRunId?: string | null) => {
      if (!qaRunId) return undefined;
      const row = (p.store as unknown as { readRunQaResult?(id: string): { qa_result: string } | undefined }).readRunQaResult?.(qaRunId);
      if (!row) return undefined;
      const parsed = JSON.parse(row.qa_result) as { class: string; failures?: number; failure_names?: string[] };
      return parsed.class === "real_red" ? { failures: parsed.failures!, failure_names: parsed.failure_names! } : undefined;
    },
    mergeBatch: async (batch: unknown) => {
      const mod = await import("../../src/queue/batch-merge.ts") as Record<string, unknown>;
      return (mod.mergeBatch as (b: unknown, d: unknown) => Promise<unknown>)(batch, deps);
    },
    mergeStack: async (batch: unknown, entryIds: readonly number[], base: string, testedTree: string) => {
      const mod = await import("../../src/queue/batch-merge.ts") as Record<string, unknown>;
      if (typeof mod.mergeStack !== "function") throw new Error("F6 mergeStack is not implemented");
      return (mod.mergeStack as (b: unknown, ids: readonly number[], base: string, tested: string, d: unknown) => Promise<unknown>)(batch, entryIds, base, testedTree, deps);
    },
    stack: deps.stack,
    headManifest: deps.headManifest,
    isAborted: () => (p.store.mergeQueue.batches.readOpen({ id: batchId }) as unknown as { aborted_at?: number } | undefined)?.aborted_at !== undefined,
    originalBaseTreeOf: (batchId: number) => (p.store.mergeQueue.batches.readOpen({ id: batchId }) as unknown as { original_base_tree?: string } | undefined)?.original_base_tree,
    bounce: (entryId: number, reason: string, at: number) => transition(p.store, at, p.store.mergeQueue.get(entryId)!.pr, "bounced", { reason }),
    fail: (entryId: number, reason: string, at: number) => transition(p.store, at, p.store.mergeQueue.get(entryId)!.pr, "failed", { reason }),
  };
  return { ports, deps, stack, qaDispatchLog };
}

const SIGNOFF_ROOT = "/tmp/maestro-f6-bisect-signoff";

/** Writes this frame's artifacts under `F6_SIGNOFF_DIR` when it is set (Task 4's setup script); writes nothing otherwise. */
function writeSignoffArtifacts(frame: string, statusText: string, status: unknown, waits: Record<number, unknown>): void {
  const dir = process.env.F6_SIGNOFF_DIR;
  if (!dir) return;
  const resolved = resolvePath(dir);
  if (resolved !== SIGNOFF_ROOT && !resolved.startsWith(`${SIGNOFF_ROOT}/`)) {
    throw new Error(`F6_SIGNOFF_DIR must be ${SIGNOFF_ROOT} or a child of it, got ${dir}`);
  }
  const frameDir = join(resolved, frame);
  mkdirSync(frameDir, { recursive: true });
  writeFileSync(join(frameDir, "status.txt"), statusText);
  writeFileSync(join(frameDir, "status.json"), JSON.stringify(status, null, 2));
  for (const [pr, wait] of Object.entries(waits)) writeFileSync(join(frameDir, `wait-${pr}.json`), JSON.stringify(wait, null, 2));
}

test("F6: bisect activity and driver reason", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const { entries, batch, base } = seedBatch204(p, [{ state: "testing" }, { state: "testing" }, { state: "testing" }, { state: "testing" }]);
  assert.equal(p.store.mergeQueue.batches.setResolveCursor(batch.id, `bisect:${entries[0]!.id},${entries[1]!.id}@${base}`, 11), true);
  seedDriver(p);
  const status = await queueStatus(p.ctx());
  assert.equal(status.driver.state, "running");
  assert.equal((status.driver as { reason?: string }).reason, "bisect");
  for (const entry of status.entries) assert.equal(entry.batch_activity, `bisect PRs #481 #482 on ${base}`);
});

test("F6: incident beats abort beats bisect", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const { batch } = seedBatch204(p, [
    { state: "merged", merge_sha: "7aa1e31f0478c921df9673645530b513b7ecb8a1" },
    { state: "merged", merge_sha: "1b2c3d4e5f60718293a4b5c6d7e8f90123456789" },
    { state: "failed", reason: "batch stopped after tree mismatch; expected_tree=92b4e6f8103a5c7d9e1f2046a8b3c5d7e9f10234; actual_tree=5c71e8a204df9361b0c72f48a9e31d605f2a7c19" },
    { state: "failed", reason: "batch stopped after tree mismatch; expected_tree=a3c5e7f9012b4d6f8a0c1e3b5d7f9024a6c8e013; actual_tree=5c71e8a204df9361b0c72f48a9e31d605f2a7c19" },
  ]);
  const api = p.store.mergeQueue.batches as typeof p.store.mergeQueue.batches & {
    recordIncident(input: { batchId: number; entryId: number; landedPr: number; mergeSha: string; expectedTree: string; actualTree: string; state: "confirmed_mismatch"; drain: "stopped"; nextStep: string; at: number }): boolean;
    abortOpen?(at: number): number;
  };
  assert.equal(api.recordIncident({
    batchId: batch.id, entryId: batch.members[1]!.entry_id, landedPr: 482, mergeSha: "1b2c3d4e5f60718293a4b5c6d7e8f90123456789",
    expectedTree: F6_BASE, actualTree: "5c71e8a204df9361b0c72f48a9e31d605f2a7c19", state: "confirmed_mismatch", drain: "stopped",
    nextStep: "inspect the incident and reconcile main before deciding what to do next", at: 12,
  }), true);
  assert.equal(typeof api.abortOpen, "function", "F6 abortOpen is not implemented");
  api.abortOpen!(13);
  const status = await queueStatus(p.ctx());
  assert.deepEqual(status.driver, { state: "stopped", reason: "tree mismatch" }, "an unresolved incident must outrank an abort");
});

function openBatch204(p: ReturnType<typeof makeProject>, initialState: "testing" | "integrating" = "testing") {
  const entries = [481, 482, 483, 484].map((pr, i) => p.store.mergeQueue.insert({
    pr, branch: `pr-${pr}`, worktree: `/work/pr-${pr}`, report_to: "signoff", enqueued_at: i + 1, state: initialState, updated_at: i + 1,
  }));
  const batch = p.store.mergeQueue.batches.open({ base_tree: F6_BASE, entry_ids: entries.map(e => e.id), at: 10,
    stack_worktree: "/checkout/.maestro/worktrees/merge-queue-stack-204" });
  for (const entry of entries) {
    assert.equal(p.store.mergeQueue.batches.attachReviewRun(batch.id, entry.id, `review-${entry.id}`, 10), true);
  }
  return { entries, batch, base: F6_BASE, entryIds: entries.map(e => e.id) };
}

test("F6 sign-off frame: bisect-in-progress", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const resolve = await f6ResolveOrThrow();
  const { entries, batch, base, entryIds } = openBatch204(p);
  const [a, b] = entryIds;
  const trees = entries.map((e, i) => ({ entry_id: e.id, expected_tree: `prefix-${i + 1}` }));
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 9), true);
  assert.equal(p.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-f4-bisect-in-progress", 9), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: trees.at(-1)!.expected_tree, qa_run_id: "qa-f4-bisect-in-progress", updated_at: 9 }), true);
  const qaMap = createF6QaMap(() => p.store);
  // The earlier half's classify qa is still live when this frame is captured; that is what
  // leaves the `bisect:` cursor on screen.
  qaMap.script({ entryIds: [a!, b!], base, phase: "classify" }, [{ live: true }]);
  const { ports } = f6Ports(p, qaMap, base, batch.id);
  await resolve(batch, entryIds, base, ports);
  seedDriver(p);
  const status = await queueStatus(p.ctx());
  const text = renderQueueStatus(status);
  assert.match(text, /driver: running \(bisect\)/);
  assert.match(text, new RegExp(`#481 testing: bisect PRs #481 #482 on ${base}`));
  assert.match(text, new RegExp(`#484 testing: bisect PRs #481 #482 on ${base}`));
  assert.equal(status.incident, null);
  const wait = await queueWait(p.ctx(), { pr: 481, for: 0 });
  assert.equal("batch_activity" in wait ? wait.batch_activity : undefined, `bisect PRs #481 #482 on ${base}`);
  writeSignoffArtifacts("bisect-in-progress", text, status, { 481: wait });
});

test("F6 sign-off frame: red-isolated", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const resolve = await f6ResolveOrThrow();
  const { batch, base, entryIds } = openBatch204(p);
  const qaMap = createF6QaMap(() => p.store);
  // Every non-empty prefix of the stack is real_red, so resolve bisects all the way to single
  // PRs; each leaf's own classify qa carries that PR's own failure names (architecture: leaf
  // bounces use the leaf qa's own names, never a parent split's names).
  const leafFailures = new Map<number, { failures: number; names: string[] }>([
    [entryIds[0]!, { failures: 1, names: ["unit-linux"] }],
    [entryIds[1]!, { failures: 2, names: ["unit-linux", "lint"] }],
    [entryIds[2]!, { failures: 1, names: ["unit-macos"] }],
    [entryIds[3]!, { failures: 3, names: ["unit-linux", "unit-macos", "lint"] }],
  ]);
  function scriptRecursiveRealRed(ids: readonly number[]): void {
    if (ids.length === 1) {
      const leaf = leafFailures.get(ids[0]!)!;
      qaMap.script({ entryIds: ids, base, phase: "classify" }, [{ class: "real_red", failures: leaf.failures, failure_names: leaf.names }]);
      return;
    }
    qaMap.script({ entryIds: ids, base, phase: "classify" }, [{ class: "real_red", failures: 1, failure_names: ["aggregate"] }]);
    const half = Math.ceil(ids.length / 2);
    scriptRecursiveRealRed(ids.slice(0, half));
    scriptRecursiveRealRed(ids.slice(half));
  }
  scriptRecursiveRealRed(entryIds);
  const { ports } = f6Ports(p, qaMap, base, batch.id);
  await resolve(batch, entryIds, base, ports);
  const status = await queueStatus(p.ctx());
  assert.deepEqual(status.driver, { state: "idle" });
  const text = renderQueueStatus(status);
  assert.match(text, /#481 bounced: real_red: 1 failure: unit-linux/);
  const wait = await queueWait(p.ctx(), { pr: 481, for: 0 });
  assert.equal("next_step" in wait ? wait.next_step : undefined, "fix, then merge_queue_enqueue again");
  assert.equal(status.entries.some(e => e.state === "merged"), false);
  writeSignoffArtifacts("red-isolated", text, status, { 481: wait });
});

test("F6 sign-off frame: red-did-not-isolate", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const resolve = await f6ResolveOrThrow();
  const { batch, base, entryIds } = openBatch204(p);
  const [a, b, c, d] = entryIds;
  // The approved mockup's exact tested tree for the full stack (red-did-not-isolate.txt). The
  // confirming qa's tested tree is resolve's own derived prefix for the full S on this base
  // (decision B), not a qa-reported value, so pinning it is an `entryTreeOverride` on the last
  // entry in the ordered list, not a scripted qa field.
  const testedTree = "b7d1e4f0a2c39b5867d0e1f2a3b4c5d6e7f80912";
  const reason = `red did not isolate; base=${base}; tested_tree=${testedTree}`;
  const qaMap = createF6QaMap(() => p.store);
  qaMap.script({ entryIds, base, phase: "classify" }, [{ class: "real_red", failures: 1, failure_names: ["unit"] }]);
  qaMap.script({ entryIds: [a!, b!], base, phase: "classify" }, [{ class: "green" }]);
  qaMap.script({ entryIds: [c!, d!], base, phase: "classify" }, [{ class: "green" }]);
  qaMap.script({ entryIds, base, phase: "confirm" }, [{ class: "real_red", failures: 1, failure_names: ["unit"] }]);
  const { ports } = f6Ports(p, qaMap, base, batch.id, new Map(), new Map([[d!, testedTree]]));
  await resolve(batch, entryIds, base, ports);
  const status = await queueStatus(p.ctx());
  assert.deepEqual(status.driver, { state: "idle" });
  assert.equal(status.entries.every(e => e.state === "failed" && e.reason === reason), true);
  assert.equal(status.entries.some(e => e.state === "bounced"), false);
  const wait = await queueWait(p.ctx(), { pr: 483, for: 0 });
  assert.equal("reason" in wait ? wait.reason : undefined, reason);
  writeSignoffArtifacts("red-did-not-isolate", renderQueueStatus(status), status, { 483: wait });
});

function confirmingGreenMerges(): Map<number, F6MergeOutcome> {
  return new Map([
    [481, { merge_sha: "7aa1e31f0478c921df9673645530b513b7ecb8a1" }],
    [482, { merge_sha: "1b2c3d4e5f60718293a4b5c6d7e8f90123456789" }],
    [483, { merge_sha: "2c3d4e5f60718293a4b5c6d7e8f90123456789a1" }],
    [484, { merge_sha: "3d4e5f60718293a4b5c6d7e8f90123456789a1b2" }],
  ]);
}

test("F6 sign-off frame: confirming-green", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const resolve = await f6ResolveOrThrow();
  // A green merge needs the ready/integrating state that F5 hands to the driver; the final
  // assertions below still check the mockup's terminal states.
  const { batch, base, entryIds } = openBatch204(p, "integrating");
  const [a, b, c, d] = entryIds;
  const qaMap = createF6QaMap(() => p.store);
  qaMap.script({ entryIds, base, phase: "classify" }, [{ class: "real_red", failures: 1, failure_names: ["unit"] }]);
  qaMap.script({ entryIds: [a!, b!], base, phase: "classify" }, [{ class: "green" }]);
  qaMap.script({ entryIds: [c!, d!], base, phase: "classify" }, [{ class: "green" }]);
  qaMap.script({ entryIds, base, phase: "confirm" }, [{ class: "green" }]);
  const { ports } = f6Ports(p, qaMap, base, batch.id, confirmingGreenMerges());
  await resolve(batch, entryIds, base, ports);
  const status = await queueStatus(p.ctx());
  assert.deepEqual(status.driver, { state: "idle" });
  assert.equal(status.incident, null);
  assert.equal(status.entries.some(e => e.batch_activity !== undefined), false, "the bisect line must be gone once every member merged");
  // The mockup's exact merge_sha per PR (confirming-green.txt).
  const expectedShas = confirmingGreenMerges();
  for (const entry of status.entries) {
    assert.equal(entry.state, "merged");
    assert.equal(entry.merge_sha, expectedShas.get(entry.pr)?.merge_sha);
  }
  const wait = await queueWait(p.ctx(), { pr: 484, for: 0 });
  assert.equal("merge_sha" in wait ? wait.merge_sha : undefined, "3d4e5f60718293a4b5c6d7e8f90123456789a1b2");
  writeSignoffArtifacts("confirming-green", renderQueueStatus(status), status, { 484: wait });
});

test("F6 sign-off frame: infra-fail-earlier-half", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const resolve = await f6ResolveOrThrow();
  const { batch, base, entryIds } = openBatch204(p, "integrating");
  const [a, b, c, d] = entryIds;
  const qaMap = createF6QaMap(() => p.store);
  qaMap.script({ entryIds, base, phase: "classify" }, [{ class: "real_red", failures: 1, failure_names: ["unit"] }]);
  qaMap.script({ entryIds: [a!, b!], base, phase: "classify" }, [{ class: "inconclusive", reason: "timeout" }, { class: "inconclusive", reason: "timeout" }]);
  qaMap.script({ entryIds: [c!, d!], base, phase: "classify" }, [{ class: "green" }]);
  const laterMerges: Map<number, F6MergeOutcome> = new Map([
    [483, { merge_sha: "2c3d4e5f60718293a4b5c6d7e8f90123456789a1" }],
    [484, { merge_sha: "3d4e5f60718293a4b5c6d7e8f90123456789a1b2" }],
  ]);
  const { ports } = f6Ports(p, qaMap, base, batch.id, laterMerges);
  await resolve(batch, entryIds, base, ports);
  const status = await queueStatus(p.ctx());
  // The mockup's exact per-PR states and reasons (infra-fail-earlier-half.txt).
  assert.equal(status.entries.find(e => e.pr === 481)?.state, "failed");
  assert.equal(status.entries.find(e => e.pr === 481)?.reason, "timeout");
  assert.equal(status.entries.find(e => e.pr === 482)?.state, "failed");
  assert.equal(status.entries.find(e => e.pr === 482)?.reason, "timeout");
  assert.equal(status.entries.find(e => e.pr === 483)?.state, "merged");
  assert.equal(status.entries.find(e => e.pr === 483)?.merge_sha, "2c3d4e5f60718293a4b5c6d7e8f90123456789a1");
  assert.equal(status.entries.find(e => e.pr === 484)?.state, "merged");
  assert.equal(status.entries.find(e => e.pr === 484)?.merge_sha, "3d4e5f60718293a4b5c6d7e8f90123456789a1b2");
  const waitEarlier = await queueWait(p.ctx(), { pr: 481, for: 0 });
  assert.equal("reason" in waitEarlier ? waitEarlier.reason : undefined, "timeout");
  const waitLater = await queueWait(p.ctx(), { pr: 483, for: 0 });
  assert.equal("merge_sha" in waitLater ? waitLater.merge_sha : undefined, "2c3d4e5f60718293a4b5c6d7e8f90123456789a1");
  writeSignoffArtifacts("infra-fail-earlier-half", renderQueueStatus(status), status, { 481: waitEarlier, 483: waitLater });
});

test("F6 sign-off frame: combination-not-bounced", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const resolve = await f6ResolveOrThrow();
  const { batch, base, entryIds } = openBatch204(p, "integrating");
  const [a, b, c, d] = entryIds;
  const laterBase = "4f2a9c81b3d6e0a75c1f8429d6b03e7a91c5f2d8";
  const reason = `combination: real_red on ${laterBase}; green on original base ${base}`;
  const qaMap = createF6QaMap(() => p.store);
  // Best-effort replay of a nested split: A=(481,482) classifies green and merges as its own
  // pair-stack; 482's own derived/expected tree is pinned to `laterBase` via `entryTreeOverrides`
  // (NOT `mergeOverrides.treeOverride`, which deliberately disagrees with the derived tree to
  // force a confirmed_mismatch — 482 merges cleanly here, so its actual tree must equal what was
  // expected of it, or the helper treats this as that same kind of mismatch and mergeStack stops
  // before 483 is ever reached). `laterBase` then becomes the durable batch base (decision B:
  // the stack's derived prefix, the memo's tested tree, and the post-merge main tree must agree,
  // so pinning one pins all three). B=(483,484) was classified real_red on the original base,
  // but by the time `resolve` gets to it the base has moved, so its memo is discarded and it is
  // re-qa'd fresh on `laterBase`, splits into single PRs, and 483 (real_red there, green back on
  // the original base) takes the "later base" combination-fail path while 484 merges. This is
  // the least certain of the nine frames to match Task 5's exact dispatch order on the first try
  // (see the block comment above `f6ResolveOrThrow`).
  qaMap.script({ entryIds, base, phase: "classify" }, [{ class: "real_red", failures: 1, failure_names: ["unit"] }]);
  qaMap.script({ entryIds: [a!, b!], base, phase: "classify" }, [{ class: "green" }]);
  qaMap.script({ entryIds: [c!, d!], base, phase: "classify" }, [{ class: "real_red", failures: 1, failure_names: ["unit"] }]);
  qaMap.script({ entryIds: [c!, d!], base: laterBase, phase: "classify" }, [{ class: "real_red", failures: 1, failure_names: ["unit"] }]);
  qaMap.script({ entryIds: [c!], base: laterBase, phase: "classify" }, [{ class: "real_red", failures: 1, failure_names: ["unit"] }]);
  qaMap.script({ entryIds: [d!], base: laterBase, phase: "classify" }, [{ class: "green" }]);
  qaMap.script({ entryIds: [c!], base, phase: "classify" }, [{ class: "green" }]);
  const merges: Map<number, F6MergeOutcome> = new Map([
    [481, { merge_sha: "7aa1e31f0478c921df9673645530b513b7ecb8a1" }],
    [482, { merge_sha: "1b2c3d4e5f60718293a4b5c6d7e8f90123456789" }],
    [484, { merge_sha: "3d4e5f60718293a4b5c6d7e8f90123456789a1b2" }],
  ]);
  const entryTreeOverrides = new Map<number, string>([[b!, laterBase]]);
  const { ports } = f6Ports(p, qaMap, base, batch.id, merges, entryTreeOverrides);
  await resolve(batch, entryIds, base, ports);
  const status = await queueStatus(p.ctx());
  // The mockup's exact per-PR states, merge_sha, and reason (combination-not-bounced.txt).
  assert.equal(status.entries.find(e => e.pr === 481)?.state, "merged");
  assert.equal(status.entries.find(e => e.pr === 481)?.merge_sha, "7aa1e31f0478c921df9673645530b513b7ecb8a1");
  assert.equal(status.entries.find(e => e.pr === 482)?.state, "merged");
  assert.equal(status.entries.find(e => e.pr === 482)?.merge_sha, "1b2c3d4e5f60718293a4b5c6d7e8f90123456789");
  assert.equal(status.entries.find(e => e.pr === 483)?.reason, reason);
  assert.equal(status.entries.find(e => e.pr === 483)?.state, "failed");
  assert.equal(status.entries.find(e => e.pr === 484)?.state, "merged");
  assert.equal(status.entries.find(e => e.pr === 484)?.merge_sha, "3d4e5f60718293a4b5c6d7e8f90123456789a1b2");
  const wait = await queueWait(p.ctx(), { pr: 483, for: 0 });
  assert.equal("reason" in wait ? wait.reason : undefined, reason);
  writeSignoffArtifacts("combination-not-bounced", renderQueueStatus(status), status, { 483: wait });
});

test("F6 sign-off frame: tree-mismatch-during-half", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const resolve = await f6ResolveOrThrow();
  const { batch, base, entryIds } = openBatch204(p, "integrating");
  const [a, b, c, d] = entryIds;
  const qaMap = createF6QaMap(() => p.store);
  qaMap.script({ entryIds, base, phase: "classify" }, [{ class: "real_red", failures: 1, failure_names: ["unit"] }]);
  qaMap.script({ entryIds: [a!, b!], base, phase: "classify" }, [{ class: "green" }]);
  // B's own class never surfaces in the assertions below: the mismatch on A's merge fails every
  // not-yet-merged member of the batch, including B, before B is ever examined (architecture
  // S32/"On confirmed_mismatch... fails every not-yet-merged batch member, including a later half
  // resolve has not started").
  qaMap.script({ entryIds: [c!, d!], base, phase: "classify" }, [{ class: "real_red", failures: 1, failure_names: ["unit"] }]);
  const mismatchMerges: Map<number, F6MergeOutcome> = new Map([
    [481, { merge_sha: "7aa1e31f0478c921df9673645530b513b7ecb8a1" }],
    // 482's own derived/expected tree is pinned to `base` below via `entryTreeOverrides`, and
    // its actual post-merge tree is forced to a different literal here — that mismatch between
    // the two is what the mockup's incident (expected_tree=base, actual_tree=this literal) and
    // TREE MISMATCH line are built from.
    [482, { merge_sha: "1b2c3d4e5f60718293a4b5c6d7e8f90123456789", treeOverride: "5c71e8a204df9361b0c72f48a9e31d605f2a7c19" }],
  ]);
  // The mockup's exact per-survivor expected trees (tree-mismatch-during-half.txt): 482's own
  // (landing) expected tree is `base` itself, 483's and 484's are the literals their own failed
  // reasons carry.
  const entryTreeOverrides = new Map<number, string>([
    [b!, base],
    [c!, "92b4e6f8103a5c7d9e1f2046a8b3c5d7e9f10234"],
    [d!, "a3c5e7f9012b4d6f8a0c1e3b5d7f9024a6c8e013"],
  ]);
  // Persist those trees on the members so the mismatch reason uses the mockup's expected_tree
  // rather than an unset column (buildStack does this before the driver takes over).
  const expectedTrees = entryIds.map((id, i) => ({ entry_id: id,
    expected_tree: entryTreeOverrides.get(id) ?? f6DerivedTree(base, entryIds.slice(0, i + 1)) }));
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, expectedTrees, 11), true);
  const { ports } = f6Ports(p, qaMap, base, batch.id, mismatchMerges, entryTreeOverrides);
  await resolve(batch, entryIds, base, ports);
  const status = await queueStatus(p.ctx());
  assert.deepEqual(status.driver, { state: "stopped", reason: "tree mismatch" });
  const text = renderQueueStatus(status);
  assert.match(text, /driver: stopped \(tree mismatch\)/);
  assert.match(text, /TREE MISMATCH: batch=.*landed_pr=482 merge_sha=1b2c3d4e5f60718293a4b5c6d7e8f90123456789/);
  assert.match(text, /DRAIN STOPPED: no further merges or automatic restack\./);
  assert.match(text, /NEXT STEP: inspect the incident and reconcile main before deciding what to do next\./);
  const incident = status.incident as Record<string, unknown> | null;
  assert.equal(incident?.landed_pr, 482);
  assert.equal(incident?.merge_sha, "1b2c3d4e5f60718293a4b5c6d7e8f90123456789");
  assert.equal(incident?.expected_tree, base);
  assert.equal(incident?.actual_tree, "5c71e8a204df9361b0c72f48a9e31d605f2a7c19");
  const reason483 = "batch stopped after tree mismatch; expected_tree=92b4e6f8103a5c7d9e1f2046a8b3c5d7e9f10234; actual_tree=5c71e8a204df9361b0c72f48a9e31d605f2a7c19";
  const reason484 = "batch stopped after tree mismatch; expected_tree=a3c5e7f9012b4d6f8a0c1e3b5d7f9024a6c8e013; actual_tree=5c71e8a204df9361b0c72f48a9e31d605f2a7c19";
  assert.equal(status.entries.find(e => e.pr === 483)?.reason, reason483);
  assert.equal(status.entries.find(e => e.pr === 484)?.reason, reason484);
  const waitLanded = await queueWait(p.ctx(), { pr: 482, for: 0 });
  assert.equal("merge_sha" in waitLanded ? waitLanded.merge_sha : undefined, "1b2c3d4e5f60718293a4b5c6d7e8f90123456789");
  const waitLater = await queueWait(p.ctx(), { pr: 483, for: 0 });
  assert.equal(waitLater.state, "failed");
  writeSignoffArtifacts("tree-mismatch-during-half", text, status, { 482: waitLanded, 483: waitLater });
});

test("F6 sign-off frame: operator-abort", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const resolve = await f6ResolveOrThrow();
  const { entries, batch, base, entryIds } = openBatch204(p);
  const [a, b] = entryIds;
  const trees = entries.map((e, i) => ({ entry_id: e.id, expected_tree: `prefix-${i + 1}` }));
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 9), true);
  assert.equal(p.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-f4-operator-abort", 9), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: trees.at(-1)!.expected_tree, qa_run_id: "qa-f4-operator-abort", updated_at: 9 }), true);
  const qaMap = createF6QaMap(() => p.store);
  qaMap.script({ entryIds: [a!, b!], base, phase: "classify" }, [{ live: true }]);
  const { ports } = f6Ports(p, qaMap, base, batch.id);
  await resolve(batch, entryIds, base, ports);
  const api = p.store.mergeQueue.batches as unknown as { abortOpen?(at: number): number };
  assert.equal(typeof api.abortOpen, "function", "F6 abortOpen is not implemented");
  api.abortOpen!(12);
  p.store.mergeQueue.setLock({ state: "legacy", generation: 2, heartbeat_at: p.ctx().now() });
  const status = await queueStatus(p.ctx());
  assert.deepEqual(status.driver, { state: "stopped", reason: "aborted" });
  assert.equal(status.lock?.state, "legacy");
  assert.equal(status.incident, null);
  for (const entry of status.entries) {
    assert.equal(entry.state, "testing");
    assert.equal(entry.batch_activity, `bisect PRs #481 #482 on ${base}`);
    assert.equal(entry.reason, undefined);
  }
  const wait = await queueWait(p.ctx(), { pr: 483, for: 0 });
  assert.equal(wait.state, "testing");
  assert.equal("batch_activity" in wait ? wait.batch_activity : undefined, `bisect PRs #481 #482 on ${base}`);
  writeSignoffArtifacts("operator-abort", renderQueueStatus(status), status, { 483: wait });
});

test("F6 sign-off frame: one-pr-real-red", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const resolve = await f6ResolveOrThrow();
  const entry = p.store.mergeQueue.insert({ pr: 485, branch: "pr-485", worktree: "/work/pr-485", report_to: "signoff", enqueued_at: 1, state: "testing", updated_at: 1 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: F6_BASE, entry_ids: [entry.id], at: 2 });
  const trees = [{ entry_id: entry.id, expected_tree: "solo-tree" }];
  assert.equal(p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 3), true);
  assert.equal(p.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-f4-one-pr", 3), true);
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "real_red", tested_tree: "solo-tree", qa_run_id: "qa-f4-one-pr", updated_at: 4 }), true);
  const run = { id: "qa-f4-one-pr", role: "qa", requested_tier: "free-cloud", label: "f6-qa", tags: {}, brief_path: "f6-qa-brief.md", checkout: "f6-checkout", cwd: "f6-cwd", timeout_s: 3600, created_at: 4, status: "done" as const, concluded_at: 4 };
  p.store.insertRun(run);
  const recordRunQaResult = (p.store as unknown as { recordRunQaResult?(id: string, qa: unknown, at: number): unknown }).recordRunQaResult;
  assert.equal(typeof recordRunQaResult, "function", "F6 Store.recordRunQaResult is not implemented");
  recordRunQaResult!("qa-f4-one-pr", { class: "real_red", tests_run: 2, failures: 1, failure_names: ["unit-linux"] }, 4);
  const qaMap = createF6QaMap(() => p.store);
  const { ports } = f6Ports(p, qaMap, F6_BASE, batch.id);
  await resolve(batch, [entry.id], F6_BASE, ports);
  const status = await queueStatus(p.ctx());
  assert.deepEqual(status.driver, { state: "idle" });
  assert.equal(status.entries[0]?.reason, "real_red: 1 failure: unit-linux");
  const wait = await queueWait(p.ctx(), { pr: 485, for: 0 });
  assert.equal("next_step" in wait ? wait.next_step : undefined, "fix, then merge_queue_enqueue again");
  writeSignoffArtifacts("one-pr-real-red", renderQueueStatus(status), status, { 485: wait });
});

type EtaRow = { id: number; pr: number; state: string; position?: number; batch_id?: string; eta_s?: number };

test("F9 S5: entries and queue are the same array", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const merged = p.store.mergeQueue.insert({ pr: 1, branch: "m", worktree: "/m", report_to: "o", enqueued_at: 1, state: "merged", merge_sha: sha, updated_at: 1 });
  const queued = p.store.mergeQueue.insert({ pr: 2, branch: "q", worktree: "/q", report_to: "o", enqueued_at: 2, state: "queued", updated_at: 2 });
  p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [merged.id], at: 3 });
  const result = await queueStatus(p.ctx());
  assert.equal(result.entries, result.queue);
  const rows = result.entries as EtaRow[];
  const live = rows.find(row => row.pr === 2);
  const terminal = rows.find(row => row.pr === 1);
  assert.ok(live && terminal);
  assert.equal("position" in terminal, false);
  assert.equal("eta_s" in terminal, false);
  assert.equal(terminal.batch_id, `batch-${p.store.mergeQueue.batches.forEntry(merged.id)}`);
  assert.equal(live.position, 1);
  assert.equal(live.batch_id, `projected-${queued.id}`);
  assert.equal(live.eta_s, 1080);
  assert.equal(Number.isInteger(live.eta_s), true);
});

test("T505 S5: status reports the driver disabled when features.merge_queue is false, even with a stale lock row", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  p.store.mergeQueue.setLock({ heartbeat_at: p.ctx().now(), state: "legacy", generation: 2, stalled_reason: "repeated drain without progress", stalled_at: p.ctx().now() });
  const ctx = p.ctx();
  (ctx.cfg as unknown as { featureFlags: Record<string, boolean> }).featureFlags = { merge_queue: false, auto_merge: true };
  const result = await queueStatus(ctx);
  assert.equal(result.driver.state, "disabled");
  assert.equal(typeof (result.driver as unknown as { next_step?: string }).next_step, "string");
});

test("F9 S8: bounced status position is -1 and its eta_s follows the live sequence", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const live = p.store.mergeQueue.insert({ pr: 40, branch: "live", worktree: "/live", report_to: "o", enqueued_at: 1, state: "queued", updated_at: 1 });
  const openBounced = p.store.mergeQueue.insert({ pr: 41, branch: "open-bounced", worktree: "/ob", report_to: "o", enqueued_at: 2, state: "bounced", reason: "still in the open batch", updated_at: 2 });
  const openBatch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [live.id, openBounced.id], at: 3 });
  const survivor = p.store.mergeQueue.insert({ pr: 42, branch: "survivor", worktree: "/sv", report_to: "o", enqueued_at: 4, state: "merged", merge_sha: sha, updated_at: 4 });
  const closedBounced = p.store.mergeQueue.insert({ pr: 43, branch: "closed-bounced", worktree: "/cb", report_to: "o", enqueued_at: 5, state: "bounced", reason: "closed batch", updated_at: 5 });
  const closedBatch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [survivor.id, closedBounced.id], at: 1_000 });
  assert.equal(p.store.mergeQueue.batches.removeMember(closedBatch.id, closedBounced.id, 1_001), true);
  assert.equal(p.store.mergeQueue.batches.closeTerminal(closedBatch.id, 6_000), true);
  assert.equal(p.store.mergeQueue.batches.forEntry(closedBounced.id), closedBatch.id);
  const alone = p.store.mergeQueue.insert({ pr: 44, branch: "alone", worktree: "/alone", report_to: "o", enqueued_at: 7, state: "bounced", reason: "no membership", updated_at: 7 });
  const rows = (await queueStatus(p.ctx())).entries as EtaRow[];
  const row = (pr: number) => {
    const found = rows.find(entry => entry.pr === pr);
    assert.ok(found, `status row for pr ${pr}`);
    return found;
  };
  assert.equal(row(40).position, 1);
  assert.equal(row(40).batch_id, `batch-${openBatch.id}`);
  assert.equal(row(40).eta_s, 1080);
  assert.equal(row(41).position, -1);
  assert.equal(row(41).batch_id, `batch-${openBatch.id}`);
  assert.equal(row(41).eta_s, row(40).eta_s);
  assert.equal(row(43).position, -1);
  assert.equal(row(43).batch_id, `batch-${closedBatch.id}`);
  assert.equal(row(43).eta_s, 0);
  assert.equal(row(44).position, -1);
  assert.equal(row(44).batch_id, `projected-${alone.id}`);
  assert.equal(row(44).eta_s, 0);
  assert.equal("position" in row(42), false);
  assert.equal("eta_s" in row(42), false);
});

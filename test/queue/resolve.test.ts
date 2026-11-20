import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { BatchMergeDeps, MergeBoundary } from "../../src/queue/boundaries.ts";
import { transition } from "../../src/queue/queue.ts";
import { createFakeDrain } from "../helpers/fake-drain.ts";
import { createF6QaMap, type F6QaPhase } from "../helpers/f6-qa-map.ts";
import { createF6StackBoundary, f6DerivedTree, type F6MergeOutcome } from "../helpers/f6-stack.ts";

/*
 * F6 "Bisect only a real red" resolve() tests.
 *
 * `resolve.ts` does not exist yet (Task 5). Every test here loads it with a dynamic import
 * through `loadResolve()`, which throws "F6 resolve is not implemented" when the export is
 * missing, so each scenario fails on its own clear assertion instead of a module-load crash.
 * The scenario setup (qa map scripting, batch/member state) is written to the shape Task 5's
 * `resolve(batch, entryIds, base, ports)` is specified to need, so it stays meaningful once
 * that task lands; the exact `ports` shape here is this test file's proposed contract, since
 * no production code defines one yet.
 */

/**
 * This test file's proposed shape for Task 5's `ResolvePorts` dispatch member (controller
 * fix-round-2 decision A). It is a `resolve`-level port, not the driver's generic
 * `DispatchRequest`: it names the qa by what it classifies (`entryIds`, `base`, `phase`,
 * `attempt`), carrying `testedTree` as the tree `resolve` already derived from the stack before
 * dispatch (decision B) — never a value the qa worker reports back. Task 6's driver adapter is
 * the one that turns this into a real dispatch under F4's rules (stack cwd, `test: true`, setup,
 * lease priority 1, `queueChildOf`); this fixture instead routes it straight to the F6 qa map.
 */
type F6DispatchQaReq = { entryIds: readonly number[]; base: string; phase: F6QaPhase; attempt: 1 | 2; testedTree: string };

type Fixture = ReturnType<typeof fixture>;

function fixture(t: { after(fn: () => void): void }, count: number, base = "base-tree", mergeOverrides: Map<number, F6MergeOutcome> = new Map()) {
  const f = createFakeDrain();
  t.after(() => f.close());
  const entries = Array.from({ length: count }, (_, i) => f.store.mergeQueue.insert({
    pr: 481 + i, branch: `branch-${i}`, worktree: `/owner/${i}`, report_to: "controller",
    enqueued_at: i + 1, state: "testing", updated_at: 1,
  }));
  const batch = f.store.mergeQueue.batches.open({ base_tree: base, entry_ids: entries.map(e => e.id), at: 2 });
  const qaMap = createF6QaMap(() => f.store);
  const approval = new Set(entries.map(e => e.id));
  // The derived-tree stack boundary keeps the stack's derived prefix trees, the memo's tested
  // tree, and the post-merge main tree in step (controller fix-round-2 decision B): a merge
  // only mismatches when a test deliberately overrides it via `mergeOverrides`. It starts the
  // fake main tree at `base` (fix-round-3 item 1), since the shared merge loop's external-move
  // check compares `mainTree()` to the batch base before the first member ever merges, and it
  // supplies a real (git/GitHub-free) head recorder+validator (fix-round-3 item 2) instead of
  // one that throws on every push.
  const stack = createF6StackBoundary(base, mergeOverrides);
  const deps: MergeBoundary & BatchMergeDeps = {
    store: f.store, clock: { now: () => 1000 }, approvalOf: e => approval.has(e.id),
    stack: stack.stack, checkoutRoot: "/checkout", lockIdentity: { run_id: "queue", generation: 1 },
    headManifest: stack.headManifest,
    restackSurvivors(batchId, newBaseTree) {
      const current = f.store.mergeQueue.batches.readOpen({ id: batchId })!;
      const survivors = current.members.map(m => f.store.mergeQueue.get(m.entry_id)!).filter(e => !["merged", "failed", "bounced", "dequeued"].includes(e.state));
      const replacement = survivors.map((e, i) => ({ entry_id: e.id, expected_tree: f6DerivedTree(newBaseTree, survivors.slice(0, i + 1).map(s => s.id)) }));
      return { expectedTrees: replacement };
    },
    mainTree: () => stack.mainTree(),
    prMerge: async member => stack.prMerge(member),
  };
  // Every `ports.dispatchQa` call lands here, in order, so a test can assert both the count
  // (replacing `f.dispatchCount("qa")`, which the F4/F5 fixture's own dispatch no longer sees
  // once qa dispatch is routed straight to the F6 qa map) and each call's `phase`/`entryIds`.
  const qaDispatchLog: F6DispatchQaReq[] = [];
  return { f, entries, batch, qaMap, deps, approval, stack, mergeOverrides, qaDispatchLog };
}

async function loadResolve(): Promise<(batch: unknown, entryIds: readonly number[], base: string, ports: unknown) => Promise<unknown>> {
  try {
    const mod = await import("../../src/queue/resolve.ts") as Record<string, unknown>;
    if (typeof mod.resolve !== "function") throw new Error("missing export");
    return mod.resolve as never;
  } catch {
    throw new Error("F6 resolve is not implemented");
  }
}

function makePorts(x: Fixture, overrides: Record<string, unknown> = {}) {
  const base = {
    clock: x.deps.clock,
    deadlineAt: undefined as number | undefined,
    dispatchQa: (req: F6DispatchQaReq) => {
      x.qaDispatchLog.push(req);
      return x.qaMap.dispatch({ entryIds: req.entryIds, base: req.base, phase: req.phase }, x.deps.clock.now());
    },
    wait: (runId: string) => {
      const run = x.f.store.getRun(runId);
      if (!run) return "gone" as const;
      return run.status === "done" ? "concluded" as const : "live" as const;
    },
    readRunQaResult: (runId: string) => (x.f.store as unknown as { readRunQaResult?(id: string): { qa_result: string } | undefined }).readRunQaResult?.(runId),
    f4Evidence: (qaRunId?: string | null) => {
      if (!qaRunId) return undefined;
      const row = (x.f.store as unknown as { readRunQaResult?(id: string): { qa_result: string } | undefined }).readRunQaResult?.(qaRunId);
      if (!row) return undefined;
      const parsed = JSON.parse(row.qa_result) as { class: string; failures?: number; failure_names?: string[] };
      return parsed.class === "real_red" ? { failures: parsed.failures!, failure_names: parsed.failure_names! } : undefined;
    },
    mergeBatch: async (batch: unknown) => {
      const mod = await import("../../src/queue/batch-merge.ts") as Record<string, unknown>;
      return (mod.mergeBatch as (b: unknown, d: unknown) => Promise<unknown>)(batch, x.deps);
    },
    mergeStack: async (batch: unknown, entryIds: readonly number[], base: string, testedTree: string) => {
      const mod = await import("../../src/queue/batch-merge.ts") as Record<string, unknown>;
      if (typeof mod.mergeStack !== "function") throw new Error("F6 mergeStack is not implemented");
      return (mod.mergeStack as (b: unknown, ids: readonly number[], base: string, tested: string, d: unknown) => Promise<unknown>)(batch, entryIds, base, testedTree, x.deps);
    },
    stack: x.stack.stack,
    headManifest: x.deps.headManifest,
    isAborted: () => (x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id }) as unknown as { aborted_at?: number } | undefined)?.aborted_at !== undefined,
    originalBaseTreeOf: (batchId: number) => (x.f.store.mergeQueue.batches.readOpen({ id: batchId }) as unknown as { original_base_tree?: string } | undefined)?.original_base_tree,
    bounce: (entryId: number, reason: string, at: number) => transition(x.f.store, at, x.f.store.mergeQueue.get(entryId)!.pr, "bounced", { reason }),
    fail: (entryId: number, reason: string, at: number) => transition(x.f.store, at, x.f.store.mergeQueue.get(entryId)!.pr, "failed", { reason }),
  };
  return { ...base, ...overrides };
}

const INFRA_TOKEN = "infra: two inconclusive qa attempts";

test("F6 AC1: consumed F4 real_red does not dispatch before the halves", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 4);
  const trees = x.entries.map((e, i) => ({ entry_id: e.id, expected_tree: `prefix-${i + 1}` }));
  assert.equal(x.f.store.mergeQueue.batches.setExpectedTrees(x.batch.id, trees, 3), true);
  assert.equal(x.f.store.mergeQueue.batches.attachQaRun(x.batch.id, trees, "qa-f4", 3), true);
  assert.equal(x.f.store.mergeQueue.batches.recordQa(x.batch.id, { qa_class: "real_red", tested_tree: trees.at(-1)!.expected_tree, qa_run_id: "qa-f4", updated_at: 4 }), true);
  const entryIds = x.entries.map(e => e.id);
  const [a, b, c, d] = entryIds;
  x.qaMap.script({ entryIds: [a!, b!], base: x.batch.base_tree, phase: "classify" }, [{ class: "green" }]);
  x.qaMap.script({ entryIds: [c!, d!], base: x.batch.base_tree, phase: "classify" }, [{ class: "green" }]);
  x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "confirm" }, [{ class: "green" }]);
  await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
  assert.equal(x.qaDispatchLog.length, 3, "two half classify dispatches plus the confirming dispatch");
  assert.equal(
    x.qaDispatchLog.some(d => d.phase === "classify" && d.entryIds.length === entryIds.length),
    false,
    "the consumed F4 class means no full-stack classify qa is ever dispatched",
  );
  assert.equal(x.qaDispatchLog[2]?.phase, "confirm", "the confirming qa is the third dispatch, on phase confirm");
});

test("F6 AC2: confirming green merges the four and not the halves", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 4);
  const entryIds = x.entries.map(e => e.id);
  const [a, b, c, d] = entryIds;
  x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "classify" }, [{ class: "real_red", failures: 1, failure_names: ["unit"] }]);
  x.qaMap.script({ entryIds: [a!, b!], base: x.batch.base_tree, phase: "classify" }, [{ class: "green" }]);
  x.qaMap.script({ entryIds: [c!, d!], base: x.batch.base_tree, phase: "classify" }, [{ class: "green" }]);
  x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "confirm" }, [{ class: "green" }]);
  await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
  assert.deepEqual(x.entries.map(e => x.f.store.mergeQueue.get(e.id)?.state), ["merged", "merged", "merged", "merged"]);
  assert.equal(x.stack.merges.length, 4);
});

test("F6 AC3: confirming real_red fails all four and bounces none", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 4);
  const entryIds = x.entries.map(e => e.id);
  const [a, b, c, d] = entryIds;
  x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "classify" }, [{ class: "real_red", failures: 1, failure_names: ["unit"] }]);
  x.qaMap.script({ entryIds: [a!, b!], base: x.batch.base_tree, phase: "classify" }, [{ class: "green" }]);
  x.qaMap.script({ entryIds: [c!, d!], base: x.batch.base_tree, phase: "classify" }, [{ class: "green" }]);
  x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "confirm" }, [{ class: "real_red", failures: 1, failure_names: ["unit"] }]);
  const confirmTree = f6DerivedTree(x.batch.base_tree, entryIds);
  await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
  for (const e of x.entries) {
    assert.equal(x.f.store.mergeQueue.get(e.id)?.state, "failed");
    assert.equal(x.f.store.mergeQueue.get(e.id)?.reason, `red did not isolate; base=${x.batch.base_tree}; tested_tree=${confirmTree}`);
  }
});

test("F6 AC4: every non-empty stack real_red bounces each leaf", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 4);
  const entryIds = x.entries.map(e => e.id);
  function scriptEveryPrefixRed(ids: readonly number[]) {
    if (!ids.length) return;
    x.qaMap.script({ entryIds: ids, base: x.batch.base_tree, phase: "classify" }, [{ class: "real_red", failures: 1, failure_names: ["unit"] }]);
    const half = Math.ceil(ids.length / 2);
    scriptEveryPrefixRed(ids.slice(0, half));
    scriptEveryPrefixRed(ids.slice(half));
  }
  scriptEveryPrefixRed(entryIds);
  await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
  for (const e of x.entries) {
    assert.equal(x.f.store.mergeQueue.get(e.id)?.state, "bounced");
    assert.match(x.f.store.mergeQueue.get(e.id)?.reason ?? "", /^real_red: 1 failure: unit$/);
  }
  assert.equal(x.entries.some(e => x.f.store.mergeQueue.get(e.id)?.state === "merged"), false);
});

test("F6 AC5: double inconclusive fails the earlier half and merges the later half from its memo", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 4);
  const entryIds = x.entries.map(e => e.id);
  const [a, b, c, d] = entryIds;
  x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "classify" }, [{ class: "real_red", failures: 1, failure_names: ["unit"] }]);
  x.qaMap.script({ entryIds: [a!, b!], base: x.batch.base_tree, phase: "classify" }, [
    { class: "inconclusive", reason: "timeout" }, { class: "inconclusive", reason: "timeout" },
  ]);
  x.qaMap.script({ entryIds: [c!, d!], base: x.batch.base_tree, phase: "classify" }, [{ class: "green" }]);
  await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
  assert.equal(x.f.store.mergeQueue.get(a!)?.state, "failed");
  assert.equal(x.f.store.mergeQueue.get(b!)?.state, "failed");
  assert.equal(x.f.store.mergeQueue.get(a!)?.reason, INFRA_TOKEN);
  assert.equal(x.f.store.mergeQueue.get(c!)?.state, "merged");
  assert.equal(x.f.store.mergeQueue.get(d!)?.state, "merged");
});

test("F6 AC6: earlier-half mismatch stops and does not merge the later half", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 4);
  const entryIds = x.entries.map(e => e.id);
  const [a, b, c, d] = entryIds;
  x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "classify" }, [{ class: "real_red", failures: 1, failure_names: ["unit"] }]);
  x.qaMap.script({ entryIds: [a!, b!], base: x.batch.base_tree, phase: "classify" }, [{ class: "green" }]);
  const aPr = x.f.store.mergeQueue.get(a!)!.pr;
  x.mergeOverrides.set(aPr, { merge_sha: "known-sha", treeOverride: "wrong-tree" });
  const result = await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
  assert.deepEqual(result, { kind: "stop", reason: "confirmed_mismatch" });
  assert.equal(x.qaDispatchLog.length, 1, "the later half must not be qa'd once the earlier half mismatched");
  assert.equal(x.f.store.mergeQueue.get(c!)?.state, "testing");
  assert.equal(x.f.store.mergeQueue.get(d!)?.state, "testing");
});

function seedRunQaResult(x: Fixture, runId: string, qa: { class: "real_red"; tests_run: number; failures: number; failure_names: string[] }, at: number): void {
  x.f.store.insertRun({
    id: runId, role: "qa", requested_tier: "free-cloud", label: "f6-qa", tags: {},
    brief_path: "f6-qa-brief.md", checkout: "f6-checkout", cwd: "f6-cwd", timeout_s: 3600,
    created_at: at, status: "done", concluded_at: at,
  });
  const recordRunQaResult = (x.f.store as unknown as { recordRunQaResult?(id: string, qa: unknown, at: number): unknown }).recordRunQaResult;
  assert.equal(typeof recordRunQaResult, "function", "F6 Store.recordRunQaResult is not implemented");
  recordRunQaResult!(runId, qa, at);
}

test("F6 AC7: one-entry real_red matches the F1 bounce string", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 1);
  const trees = [{ entry_id: x.entries[0]!.id, expected_tree: "solo-tree" }];
  assert.equal(x.f.store.mergeQueue.batches.setExpectedTrees(x.batch.id, trees, 3), true);
  assert.equal(x.f.store.mergeQueue.batches.attachQaRun(x.batch.id, trees, "qa-solo", 3), true);
  assert.equal(x.f.store.mergeQueue.batches.recordQa(x.batch.id, { qa_class: "real_red", tested_tree: "solo-tree", qa_run_id: "qa-solo", updated_at: 4 }), true);
  seedRunQaResult(x, "qa-solo", { class: "real_red", tests_run: 2, failures: 1, failure_names: ["unit"] }, 4);
  const entryIds = x.entries.map(e => e.id);
  const result = await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
  assert.deepEqual(result, { kind: "done" });
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.state, "bounced");
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.reason, "real_red: 1 failure: unit");
});

test("F6 AC7: one-entry real_red with no run_qa_results row fails with qa report missing", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 1);
  const trees = [{ entry_id: x.entries[0]!.id, expected_tree: "solo-tree" }];
  assert.equal(x.f.store.mergeQueue.batches.setExpectedTrees(x.batch.id, trees, 3), true);
  assert.equal(x.f.store.mergeQueue.batches.attachQaRun(x.batch.id, trees, "qa-solo", 3), true);
  assert.equal(x.f.store.mergeQueue.batches.recordQa(x.batch.id, { qa_class: "real_red", tested_tree: "solo-tree", qa_run_id: "qa-solo", updated_at: 4 }), true);
  const entryIds = x.entries.map(e => e.id);
  const result = await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
  assert.deepEqual(result, { kind: "done" });
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.state, "failed", "not bounced: no names were ever recorded for qa-solo");
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.reason, "qa report missing for run qa-solo");
});

test("F6 AC8: qa map and fakes only, and a 4-member red may span the deadline", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 4);
  const entryIds = x.entries.map(e => e.id);
  const [a, b] = entryIds;
  x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "classify" }, [{ class: "real_red", failures: 1, failure_names: ["unit"] }]);
  x.qaMap.script({ entryIds: [a!, b!], base: x.batch.base_tree, phase: "classify" }, [{ class: "live" }]);
  const result = await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x, { deadlineAt: 0 }));
  assert.deepEqual(result, { kind: "handoff", reason: "precondition" });
  assert.equal(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })?.resolve_cursor !== undefined, true, "the cursor must remain for the next run");
});

test("F6 step 1: missing class dispatches once and a shorter list does not copy the batch class", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 2);
  const entryIds = x.entries.map(e => e.id);
  x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "classify" }, [{ class: "green" }]);
  await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
  assert.equal(x.qaDispatchLog.length, 1);
  const shorter = fixture(t, 1);
  assert.equal(shorter.f.store.mergeQueue.batches.setExpectedTrees(shorter.batch.id, [{ entry_id: shorter.entries[0]!.id, expected_tree: "t" }], 3), true);
  assert.equal(shorter.f.store.mergeQueue.batches.attachQaRun(shorter.batch.id, [{ entry_id: shorter.entries[0]!.id, expected_tree: "t" }], "qa-f4", 3), true);
  assert.equal(shorter.f.store.mergeQueue.batches.recordQa(shorter.batch.id, { qa_class: "green", tested_tree: "t", qa_run_id: "qa-f4", updated_at: 4 }), true);
  const shorterIds = [shorter.entries[0]!.id];
  shorter.qaMap.script({ entryIds: shorterIds, base: shorter.batch.base_tree, phase: "classify" }, [{ class: "green" }]);
  await resolve(shorter.batch, shorterIds, shorter.batch.base_tree, makePorts(shorter));
  assert.equal(shorter.qaDispatchLog.length, 1, "a shorter list must dispatch its own qa, not reuse the batch class");
});

test("F6 step 2: one retry, then the second result becomes R or fails the stack", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 2);
  const entryIds = x.entries.map(e => e.id);
  x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "classify" }, [{ class: "inconclusive", reason: "timeout" }, { class: "green" }]);
  await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
  assert.equal(x.qaDispatchLog.length, 2);

  const second = fixture(t, 2);
  const secondIds = second.entries.map(e => e.id);
  second.qaMap.script({ entryIds: secondIds, base: second.batch.base_tree, phase: "classify" }, [{ class: "inconclusive", reason: "timeout" }, { class: "inconclusive", reason: "timeout" }]);
  const result = await resolve(second.batch, secondIds, second.batch.base_tree, makePorts(second));
  assert.deepEqual(result, { kind: "done" });
  for (const e of second.entries) {
    assert.equal(second.f.store.mergeQueue.get(e.id)?.state, "failed");
    assert.equal(second.f.store.mergeQueue.get(e.id)?.reason, INFRA_TOKEN);
  }
});

test("F6 step 3: green merges S from the tested tree and derived prefixes", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 2);
  const entryIds = x.entries.map(e => e.id);
  x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "classify" }, [{ class: "green" }]);
  const result = await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
  assert.deepEqual(result, { kind: "done" });
  assert.ok(x.stack.stackCalls.some(c => c.op === "reset"));
  assert.ok(x.stack.stackCalls.some(c => c.op === "apply"));
  assert.deepEqual(x.entries.map(e => x.f.store.mergeQueue.get(e.id)?.state), ["merged", "merged"]);
});

test("F6 step 3: stop and precondition return without sibling marks", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 2);
  const entryIds = x.entries.map(e => e.id);
  x.mergeOverrides.set(x.entries[0]!.pr, { merge_sha: "known-sha", treeOverride: "wrong-tree" });
  x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "classify" }, [{ class: "green" }]);
  const result = await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
  assert.deepEqual(result, { kind: "stop", reason: "confirmed_mismatch" });
  assert.equal(x.f.store.mergeQueue.get(x.entries[1]!.id)?.state, "failed");
});

test("F6 step 4: a leaf on the original base bounces and stays on resolve", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 2);
  const [survivor, removed] = x.entries;
  assert.equal(x.f.store.mergeQueue.batches.removeMember(x.batch.id, removed!.id, 3), true);
  const entryIds = [survivor!.id];
  x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "classify" }, [{ class: "real_red", failures: 1, failure_names: ["unit"] }]);
  const result = await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
  assert.deepEqual(result, { kind: "done" });
  assert.equal(x.f.store.mergeQueue.get(survivor!.id)?.state, "bounced");
  assert.equal(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id }) !== undefined, true, "a two-member claim's survivor stays on resolve, not the one-entry claim path");
});

type F6QaMemoApi = {
  insertQa(row: {
    batch_id: number; member_key: string; base_tree: string; phase: "classify" | "confirm"; attempt: 1 | 2;
    state: "classified"; class: "real_red"; tested_tree: string; qa_run_id: string;
    failure_count: number; failure_names: string; created_at: number; updated_at: number;
  }): boolean;
  advanceBase(id: number, fromBase: string, toBase: string, at: number): boolean;
};

test("F6 step 4: later-base leaf re-qas on the original base, then bounces, combination-fails, or infra-fails", async t => {
  const resolve = await loadResolve();
  for (const outcome of ["bounce", "combination", "infra"] as const) {
    const x = fixture(t, 2);
    const [earlier, later] = x.entries;
    assert.equal(x.f.store.mergeQueue.cas(earlier!.id, { state: "testing" }, { state: "merged", merge_sha: "landed-earlier", updated_at: 3 }), true);
    const originalBase = x.batch.base_tree;
    const laterBase = "later-base-tree";
    const entryIds = [later!.id];
    // The leaf's own classify memo already says real_red on `laterBase` (from an earlier split
    // this test does not otherwise replay), and `earlier`'s merge already advanced the durable
    // batch base from `originalBase` to `laterBase` via `advanceBase` (architecture step 5/S16).
    // Only with both of those seeded does `resolve(later, laterBase)` recognize this as the
    // "real_red only on a later base" case and re-qa `later` alone on `originalBase`.
    const api = x.f.store.mergeQueue.batches as unknown as F6QaMemoApi;
    assert.equal(typeof api.insertQa, "function", "F6 insertQa is not implemented");
    assert.equal(typeof api.advanceBase, "function", "F6 advanceBase is not implemented");
    assert.equal(api.insertQa({
      batch_id: x.batch.id, member_key: String(later!.id), base_tree: laterBase, phase: "classify", attempt: 1,
      state: "classified", class: "real_red", tested_tree: f6DerivedTree(laterBase, [later!.id]), qa_run_id: "qa-later-leaf",
      failure_count: 1, failure_names: JSON.stringify(["unit"]), created_at: 5, updated_at: 5,
    }), true);
    assert.equal(api.advanceBase(x.batch.id, originalBase, laterBase, 6), true);
    if (outcome === "bounce") x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "classify" }, [{ class: "real_red", failures: 1, failure_names: ["unit"] }]);
    if (outcome === "combination") x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "classify" }, [{ class: "green" }]);
    if (outcome === "infra") x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "classify" }, [{ class: "inconclusive", reason: "timeout" }, { class: "inconclusive", reason: "timeout" }]);
    const result = await resolve(x.batch, entryIds, laterBase, makePorts(x));
    assert.deepEqual(result, { kind: "done" }, outcome);
    if (outcome === "bounce") assert.equal(x.f.store.mergeQueue.get(later!.id)?.state, "bounced", outcome);
    if (outcome === "combination") {
      assert.equal(x.f.store.mergeQueue.get(later!.id)?.state, "failed", outcome);
      assert.equal(x.f.store.mergeQueue.get(later!.id)?.reason, `combination: real_red on ${laterBase}; green on original base ${x.batch.base_tree}`, outcome);
    }
    if (outcome === "infra") {
      assert.equal(x.f.store.mergeQueue.get(later!.id)?.state, "failed", outcome);
      assert.equal(x.f.store.mergeQueue.get(later!.id)?.reason, INFRA_TOKEN, outcome);
    }
    assert.equal(x.f.store.mergeQueue.get(earlier!.id)?.state, "merged", "an already-merged sibling stays merged");
  }
});

test("F6: null original base fails with original base was not recorded", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 1);
  // Production has no API to clear `original_base_tree`; the QA plan has this test clear it
  // with raw SQL on the throwaway file, simulating an old-format batch (S15).
  const db = new DatabaseSync(x.f.dbPath);
  try { db.exec("UPDATE merge_queue_batches SET original_base_tree = NULL"); } catch { /* column absent until Task 2 */ }
  finally { db.close(); }
  const entryIds = x.entries.map(e => e.id);
  const laterBase = "a-later-base";
  x.qaMap.script({ entryIds, base: laterBase, phase: "classify" }, [{ class: "real_red", failures: 1, failure_names: ["unit"] }]);
  const result = await resolve(x.batch, entryIds, laterBase, makePorts(x));
  assert.deepEqual(result, { kind: "done" });
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.state, "failed");
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.reason, "original base was not recorded");
});

test("F6 step 5: B's class is reused only when the base is unchanged", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 4);
  const entryIds = x.entries.map(e => e.id);
  const [a, b, c, d] = entryIds;
  x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "classify" }, [{ class: "real_red", failures: 1, failure_names: ["unit"] }]);
  x.qaMap.script({ entryIds: [a!, b!], base: x.batch.base_tree, phase: "classify" }, [{ class: "real_red", failures: 1, failure_names: ["unit"] }]);
  x.qaMap.script({ entryIds: [c!, d!], base: x.batch.base_tree, phase: "classify" }, [{ class: "green" }]);
  await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
  assert.equal(x.f.store.mergeQueue.get(a!)?.state, "bounced");
  assert.equal(x.f.store.mergeQueue.get(b!)?.state, "bounced");
  assert.equal(x.f.store.mergeQueue.get(c!)?.state, "merged");
  assert.equal(x.f.store.mergeQueue.get(d!)?.state, "merged");
});

test("F6 step 5: a second confirming inconclusive fails the stack", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 4);
  const entryIds = x.entries.map(e => e.id);
  const [a, b, c, d] = entryIds;
  x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "classify" }, [{ class: "real_red", failures: 1, failure_names: ["unit"] }]);
  x.qaMap.script({ entryIds: [a!, b!], base: x.batch.base_tree, phase: "classify" }, [{ class: "green" }]);
  x.qaMap.script({ entryIds: [c!, d!], base: x.batch.base_tree, phase: "classify" }, [{ class: "green" }]);
  x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "confirm" }, [{ class: "inconclusive", reason: "timeout" }, { class: "inconclusive", reason: "timeout" }]);
  await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
  for (const e of x.entries) {
    assert.equal(x.f.store.mergeQueue.get(e.id)?.state, "failed");
    assert.equal(x.f.store.mergeQueue.get(e.id)?.reason, INFRA_TOKEN);
  }
});

test("F6 stop rule: stop and handoff start no sibling and add no marks", async t => {
  const resolve = await loadResolve();
  for (const bounced of [true, false]) {
    const x = fixture(t, 2);
    const entryIds = x.entries.map(e => e.id);
    if (bounced) assert.equal(x.f.store.mergeQueue.cas(x.entries[0]!.id, { state: "testing" }, { state: "bounced", reason: "own gate refusal", updated_at: 3 }), true);
    const result = await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
    if (bounced) assert.deepEqual(result, { kind: "handoff", reason: "precondition" });
    assert.equal(x.qaDispatchLog.length, 0);
  }
});

test("F6: one retry per memo key across continuations and store reopen", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 2);
  const entryIds = x.entries.map(e => e.id);
  x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "classify" }, [{ class: "inconclusive", reason: "timeout" }]);
  await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
  assert.equal(x.qaDispatchLog.length, 1);
  const reopenedStore = x.f.reopen();
  const reopenedBatch = reopenedStore.mergeQueue.batches.readOpen({ id: x.batch.id })!;
  x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "classify" }, [{ class: "inconclusive", reason: "timeout" }]);
  await resolve(reopenedBatch, entryIds, x.batch.base_tree, makePorts(x));
  assert.equal(x.qaDispatchLog.length, 2, "no attempt 3 may be inserted after reopen");
});

test("F6: a vanished qa is one timeout attempt", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 2);
  const entryIds = x.entries.map(e => e.id);
  x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "classify" }, [{ vanished: true }, { class: "green" }]);
  await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
  assert.equal(x.qaDispatchLog.length, 2, "the vanished run counts as attempt 1, so attempt 2 is the retry");
});

test("F6: a live dispatched row is not redispatched", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 2);
  const entryIds = x.entries.map(e => e.id);
  x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "classify" }, [{ live: true }]);
  const result = await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
  assert.deepEqual(result, { kind: "handoff", reason: "precondition" });
  assert.equal(x.qaDispatchLog.length, 1);
  await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
  assert.equal(x.qaDispatchLog.length, 1, "a live dispatch must not be replaced by a second one");
});

test("F6: deadline expiry is not stop", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 2);
  const entryIds = x.entries.map(e => e.id);
  x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "classify" }, [{ live: true }]);
  const result = await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x, { deadlineAt: 0 }));
  assert.deepEqual(result, { kind: "handoff", reason: "precondition" });
  assert.notDeepEqual(result, { kind: "stop", reason: "aborted" });
});

test("F6: queueStop returns aborted with no sibling and no new marks", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 2);
  const entryIds = x.entries.map(e => e.id);
  const abortOpen = (x.f.store.mergeQueue.batches as unknown as { abortOpen?(at: number): number }).abortOpen;
  assert.equal(typeof abortOpen, "function", "F6 abortOpen is not implemented");
  abortOpen!(5);
  const result = await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
  assert.deepEqual(result, { kind: "stop", reason: "aborted" });
  assert.equal(x.qaDispatchLog.length, 0);
});

test("F6: an uncertain_merge cursor is not overwritten", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 1);
  assert.equal(x.f.store.mergeQueue.batches.setResolveCursor(x.batch.id, "uncertain_merge:already-set", 3), true);
  const before = x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })?.resolve_cursor;
  const entryIds = x.entries.map(e => e.id);
  const result = await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
  assert.deepEqual(result, { kind: "stop", reason: "uncertain_merge" });
  assert.equal(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })?.resolve_cursor, before);
});

test("F6: mergeBatch on a red batch still returns not_green", async t => {
  const x = fixture(t, 1);
  const trees = [{ entry_id: x.entries[0]!.id, expected_tree: "t" }];
  assert.equal(x.f.store.mergeQueue.batches.setExpectedTrees(x.batch.id, trees, 3), true);
  assert.equal(x.f.store.mergeQueue.batches.attachQaRun(x.batch.id, trees, "qa-1", 3), true);
  assert.equal(x.f.store.mergeQueue.batches.recordQa(x.batch.id, { qa_class: "real_red", tested_tree: "t", qa_run_id: "qa-1", updated_at: 4 }), true);
  const { mergeBatch } = await import("../../src/queue/batch-merge.ts");
  const result = await mergeBatch(x.batch, x.deps);
  assert.deepEqual(result, { kind: "handoff", reason: "not_green" });
  assert.deepEqual(x.stack.merges, []);
});

test("F6: classify dispatches no reviewer, and a bounced member ends the split", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 2);
  const entryIds = x.entries.map(e => e.id);
  assert.equal(x.f.store.mergeQueue.cas(x.entries[1]!.id, { state: "testing" }, { state: "bounced", reason: "own gate refusal", updated_at: 3 }), true);
  const result = await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
  assert.deepEqual(result, { kind: "handoff", reason: "precondition" });
  // `dispatchQa` is the only dispatch member on this port contract (decision A) — resolve has no
  // way to dispatch a reviewer through it at all, so this scenario's "no reviewer" requirement
  // holds by construction once the port itself is implemented this way.
  assert.equal(x.qaDispatchLog.length, 0, "a split that ends on a precondition dispatches no qa either");
});

test("F6: restart after B is memoized does not act on B when A stopped", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 4);
  const entryIds = x.entries.map(e => e.id);
  const [a, b, c, d] = entryIds;
  x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "classify" }, [{ class: "real_red", failures: 1, failure_names: ["unit"] }]);
  x.qaMap.script({ entryIds: [c!, d!], base: x.batch.base_tree, phase: "classify" }, [{ class: "green" }]);
  const aPr = x.f.store.mergeQueue.get(a!)!.pr;
  x.mergeOverrides.set(aPr, { merge_sha: "known-sha", treeOverride: "wrong-tree" });
  x.qaMap.script({ entryIds: [a!, b!], base: x.batch.base_tree, phase: "classify" }, [{ class: "green" }]);
  const result = await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
  assert.deepEqual(result, { kind: "stop", reason: "confirmed_mismatch" });
  assert.equal(x.qaDispatchLog.length, 2, "B must not be qa'd once A's merge stopped");
  assert.equal(x.f.store.mergeQueue.get(c!)?.state, "testing");
  assert.equal(x.f.store.mergeQueue.get(d!)?.state, "testing");
});

test("F6: classify reads qa_result only after the run concludes", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 2);
  const entryIds = x.entries.map(e => e.id);
  x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "classify" }, [{ class: "real_red", failures: 2, failure_names: ["unit-linux", "lint"] }]);
  await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.state, "bounced");
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.reason, "real_red: 2 failures: unit-linux, lint");
});

test("F6: a concluded run with no qa_result is one missing_qa_result attempt", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 2);
  const entryIds = x.entries.map(e => e.id);
  x.qaMap.script({ entryIds, base: x.batch.base_tree, phase: "classify" }, [{ concluded: true }, { concluded: true }]);
  await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
  for (const e of x.entries) {
    assert.equal(x.f.store.mergeQueue.get(e.id)?.state, "failed");
    assert.equal(x.f.store.mergeQueue.get(e.id)?.reason, "missing_qa_result");
  }
});

test("F6: f4Evidence reads the qa_result row, and a missing row keeps the no-names behavior", async t => {
  const resolve = await loadResolve();
  const x = fixture(t, 1);
  const trees = [{ entry_id: x.entries[0]!.id, expected_tree: "t" }];
  assert.equal(x.f.store.mergeQueue.batches.setExpectedTrees(x.batch.id, trees, 3), true);
  assert.equal(x.f.store.mergeQueue.batches.attachQaRun(x.batch.id, trees, "qa-f4-no-row", 3), true);
  assert.equal(x.f.store.mergeQueue.batches.recordQa(x.batch.id, { qa_class: "real_red", tested_tree: "t", qa_run_id: "qa-f4-no-row", updated_at: 4 }), true);
  const entryIds = x.entries.map(e => e.id);
  const result = await resolve(x.batch, entryIds, x.batch.base_tree, makePorts(x));
  assert.deepEqual(result, { kind: "done" });
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.state, "failed");
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.reason, "qa report missing for run qa-f4-no-row");
});

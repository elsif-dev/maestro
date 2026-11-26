import assert from "node:assert/strict";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { recordQaVerdict, realRedReason } from "../../src/queue/verdict.ts";
import { QueueError, transition } from "../../src/queue/queue.ts";
import { createFakeDrain } from "../helpers/fake-drain.ts";
import { tempDir } from "../helpers/tmp.ts";

type F7Batches = ReturnType<typeof createFakeDrain>["store"]["mergeQueue"]["batches"] & {
  invalidateRemovedStack?(id: number, entryId: number, at: number): boolean;
}

test("S2: a class from the rejected stack is no longer stored", () => {
  const d = createFakeDrain();
  try {
    const batches = d.store.mergeQueue.batches as F7Batches;
    assert.equal(typeof batches.invalidateRemovedStack, "function", "F7 invalidateRemovedStack is not implemented");
    const a = entry(d, 301);
    const b = entry(d, 302);
    const batch = d.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 2 });
    const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
    assert.equal(d.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 3), true);
    assert.equal(d.store.mergeQueue.batches.attachQaRun(batch.id, trees, "rejected-qa", 4), true);
    assert.equal(d.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "green", tested_tree: "tb", qa_run_id: "rejected-qa", updated_at: 5 }), true);
    assert.equal(batches.invalidateRemovedStack!(batch.id, a.id, 6), true);
    const invalidated = d.store.mergeQueue.batches.readOpen({ id: batch.id })!;
    assert.equal(invalidated.qa_class, undefined, "the rejected stack's class is gone");
    assert.equal(invalidated.qa_run_id, undefined);
  } finally { d.close(); }
});

test("S19: a verdict from the removed stack's qa id is rejected", () => {
  const d = createFakeDrain();
  try {
    const batches = d.store.mergeQueue.batches as F7Batches;
    assert.equal(typeof batches.invalidateRemovedStack, "function", "F7 invalidateRemovedStack is not implemented");
    const a = entry(d, 311);
    const b = entry(d, 312);
    const batch = d.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 2 });
    const trees = [{ entry_id: a.id, expected_tree: "ta" }, { entry_id: b.id, expected_tree: "tb" }];
    assert.equal(d.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 3), true);
    assert.equal(d.store.mergeQueue.batches.attachQaRun(batch.id, trees, "removed-qa", 4), true);
    assert.equal(batches.invalidateRemovedStack!(batch.id, a.id, 5), true);
    const inconclusiveBefore = d.store.mergeQueue.batches.readOpen({ id: batch.id })!.inconclusive_retries;
    assert.throws(() => recordQaVerdict(
      d.store, { batchId: batch.id, entryId: b.id },
      { class: "green", tests_run: 1, failures: 0, failure_names: [] },
      6, { qaRunId: "removed-qa", testedTree: "tb" },
    ), (error: unknown) => error instanceof QueueError && error.code === "illegal_transition");
    assert.equal(d.store.mergeQueue.batches.readOpen({ id: batch.id })?.inconclusive_retries, inconclusiveBefore, "a rejected old-stack verdict does not count as the inconclusive retry");
    assert.equal(d.store.mergeQueue.batches.qaFor(batch.id, String(b.id), "base", "classify").length, 0, "F6 does not consume this as a classify attempt");
  } finally { d.close(); }
});

function entry(d: ReturnType<typeof createFakeDrain>, pr: number, state: "testing" | "queued" = "testing") {
  return d.store.mergeQueue.insert({ pr, branch: `b${pr}`, worktree: tempDir("verdict-"), report_to: "owner", enqueued_at: 1, state, updated_at: 1 });
}
function qa(d: ReturnType<typeof createFakeDrain>, input: Record<string, unknown>) {
  d.scriptQa(input);
  const run = d.dispatch({ role: "qa", brief: "qa", cwd: d.dbPath }).run_id;
  return d.wait({ ids: [run] }).reports[0]!.qa!;
}

test("S5: batch verdict records only the final expected tree for the attached QA run", t => {
  for (const [i, report, expectedClass] of [
    [0, { tests_run: 2, failures: 0 }, "green"],
    [1, { tests_run: 2, failures: 1, failure_names: ["spec"] }, "real_red"],
    [2, { error: "timeout" }, "inconclusive"],
  ] as const) {
    const d = createFakeDrain(); t.after(() => d.close());
    const a = entry(d, 500 + i * 2), b = entry(d, 501 + i * 2);
    const batch = d.store.mergeQueue.batches.open({ entry_ids: [a.id, b.id], base_tree: "base", at: 1 });
    const trees = [{ entry_id: a.id, expected_tree: "prefix" }, { entry_id: b.id, expected_tree: "tip" }];
    d.store.mergeQueue.batches.setStack(batch.id, { stack_worktree: "/repo/.maestro/worktrees/stack", base_tree: "base", updated_at: 2 });
    d.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 2);
    const attach = d.store.mergeQueue.batches as typeof d.store.mergeQueue.batches & { attachQaRun(id: number, trees: readonly { entry_id: number; expected_tree: string }[], runId: string, at: number): boolean };
    assert.equal(typeof attach.attachQaRun, "function", "F4 QA attachment is required before verdict recording");
    assert.equal(attach.attachQaRun(batch.id, trees, "qa-1", 3), true);
    const result = recordQaVerdict(d.store, { batchId: batch.id }, qa(d, report), 4, { qaRunId: "qa-1", testedTree: "tip" });
    assert.equal(result.batch.qa_class, expectedClass);
    assert.equal(result.batch.tested_tree, "tip");
    assert.equal(result.batch.qa_run_id, "qa-1");
    assert.equal(d.store.mergeQueue.get(a.id)?.state, "testing");
    assert.equal(d.store.mergeQueue.get(b.id)?.state, "testing");
    assert.deepEqual(d.merges, []);
    const repeated = recordQaVerdict(d.store, { batchId: batch.id }, qa(d, report), 5, { qaRunId: "qa-1", testedTree: "tip" });
    assert.equal(repeated.batch.updated_at, result.batch.updated_at);
  }
});

test("F5 S3/S7: a restack clears the consumed verdict and requires a fresh QA generation", t => {
  const d = createFakeDrain(); t.after(() => d.close());
  const a = entry(d, 570), b = entry(d, 571);
  const batch = d.store.mergeQueue.batches.open({ entry_ids: [a.id, b.id], base_tree: "base", at: 1 });
  const first = [{ entry_id: a.id, expected_tree: "first-a" }, { entry_id: b.id, expected_tree: "first-b" }];
  assert.equal(d.store.mergeQueue.batches.setExpectedTrees(batch.id, first, 2), true);
  assert.equal(d.store.mergeQueue.batches.attachQaRun(batch.id, first, "qa-1", 3), true);
  const verdict = recordQaVerdict(d.store, { batchId: batch.id }, qa(d, { tests_run: 2, failures: 0 }), 4, { qaRunId: "qa-1", testedTree: "first-b" });
  assert.equal(verdict.batch.qa_class, "green");
  const api = d.store.mergeQueue.batches as typeof d.store.mergeQueue.batches & {
    replaceBaseAndExpectedTrees(id: number, oldBase: string, newBase: string, trees: readonly { entry_id: number; expected_tree: string }[], at: number): boolean;
  };
  const second = [{ entry_id: a.id, expected_tree: "second-a" }, { entry_id: b.id, expected_tree: "second-b" }];
  assert.equal(api.replaceBaseAndExpectedTrees(batch.id, "base", "new-base", second, 5), true);
  const saved = api.readOpen({ id: batch.id })!;
  assert.deepEqual([saved.qa_class, saved.tested_tree, saved.qa_run_id], [undefined, undefined, undefined]);
  assert.throws(() => recordQaVerdict(d.store, { batchId: batch.id }, qa(d, { tests_run: 2, failures: 0 }), 6, { qaRunId: "qa-1", testedTree: "second-b" }), QueueError);
  assert.equal(api.attachQaRun(batch.id, second, "qa-2", 7), true);
  assert.equal(recordQaVerdict(d.store, { batchId: batch.id }, qa(d, { tests_run: 2, failures: 0 }), 8, { qaRunId: "qa-2", testedTree: "second-b" }).batch.qa_class, "green");
});

test("S5: batch verdict refuses an unrecorded run and a shorter or stale tree", t => {
  const d = createFakeDrain(); t.after(() => d.close());
  const a = entry(d, 510), b = entry(d, 511);
  const batch = d.store.mergeQueue.batches.open({ entry_ids: [a.id, b.id], base_tree: "base", at: 1 });
  d.store.mergeQueue.batches.setExpectedTrees(batch.id, [{ entry_id: a.id, expected_tree: "prefix" }, { entry_id: b.id, expected_tree: "tip" }], 2);
  const green = qa(d, { tests_run: 1, failures: 0 });
  for (const fields of [
    { qaRunId: "foreign", testedTree: "tip" },
    { qaRunId: "qa-1", testedTree: "prefix" },
    { qaRunId: "qa-1", testedTree: "stale-tip" },
  ]) {
    assert.throws(() => recordQaVerdict(d.store, { batchId: batch.id }, green, 4, fields), QueueError);
    assert.equal(d.store.mergeQueue.batches.readOpen({ id: batch.id })?.qa_class, undefined);
  }
});

test("S7: a survivor of an original multi-member claim keeps batch red semantics", t => {
  const d = createFakeDrain(); t.after(() => d.close());
  const a = entry(d, 520), b = entry(d, 521);
  const batch = d.store.mergeQueue.batches.open({ entry_ids: [a.id, b.id], base_tree: "base", at: 1 });
  d.store.mergeQueue.batches.removeMember(batch.id, a.id, 2);
  const trees = [{ entry_id: b.id, expected_tree: "survivor-tip" }];
  d.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 3);
  assert.equal(d.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-1", 3), true);
  const result = recordQaVerdict(d.store, { batchId: batch.id }, qa(d, { tests_run: 1, failures: 1, failure_names: ["spec"] }), 4, { qaRunId: "qa-1", testedTree: "survivor-tip" });
  assert.equal(result.batch.qa_class, "real_red");
  assert.equal(d.store.mergeQueue.get(b.id)?.state, "testing");
  assert.equal(d.store.mergeQueue.get(b.id)?.reason, undefined);
  assert.deepEqual(d.merges, []);
});

test("F1 S1 green verdict persists and reviewing still follows", t => {
  const d = createFakeDrain(); t.after(() => d.close());
  const e = entry(d, 1); const report = qa(d, { tests_run: 4, failures: 0 });
  assert.equal(d.dbPath.startsWith(tmpdir()), true);
  assert.match(d.dbPath, /maestro-queue-fake-[^/]+\/maestro\.db$/);
  const { batch } = recordQaVerdict(d.store, { entry: e, baseTree: "base-1" }, report, 10);
  assert.equal(d.store.mergeQueue.get(e.id)?.state, "testing");
  assert.equal(batch.qa_class, "green");
  assert.equal(batch.base_tree, "base-1");
  assert.equal(batch.inconclusive_retries, 0);
  assert.equal(batch.members[0]?.position, 0);
  transition(d.store, 11, e.pr, "reviewing");
  assert.equal(d.store.mergeQueue.get(e.id)?.state, "reviewing");
  assert.equal(d.store.mergeQueue.batches.readOpen({ entry_id: e.id })?.qa_class, "green");
});

test("F1 S1 same-run reviewing completes without a second class write", t => {
  const d = createFakeDrain(); t.after(() => d.close()); const e = entry(d, 2);
  const q = qa(d, { tests_run: 1, failures: 0 });
  const first = recordQaVerdict(d.store, { entry: e, baseTree: "base-1" }, q, 10, { qaRunId: "run-1" });
  assert.equal(first.entry.state, "testing"); assert.equal(first.batch.qa_class, "green"); assert.equal(first.batch.inconclusive_retries, 0);
  const second = recordQaVerdict(d.store, { entry: e }, q, 20, { qaRunId: "run-1", state: "reviewing" });
  assert.equal(second.batch.id, first.batch.id); assert.equal(second.batch.updated_at, 10);
  assert.equal(second.entry.updated_at, 20); assert.equal(second.batch.qa_class, "green");
  assert.equal(second.batch.qa_run_id, "run-1"); assert.equal(second.batch.tested_tree, undefined); assert.equal(second.batch.inconclusive_retries, 0);
});

test("F1 S1 illegal reviewing rolls the new batch back", t => {
  const d = createFakeDrain(); t.after(() => d.close()); const e = entry(d, 3, "queued");
  assert.throws(() => recordQaVerdict(d.store, { entry: e, baseTree: "base-1" }, qa(d, { tests_run: 1, failures: 0 }), 10, { state: "reviewing" }), (x: unknown) => x instanceof QueueError && x.code === "illegal_transition");
  assert.equal(d.store.mergeQueue.batches.readOpen({ entry_id: e.id }), undefined);
  assert.equal(d.store.mergeQueue.get(e.id)?.state, "queued");
});

test("F1 S2 real red stores class, reason, and is idempotent", t => {
  for (const [pr, failures, names, reason] of [[4, 1, ["a"], "real_red: 1 failure: a"], [5, 2, ["a", "b"], "real_red: 2 failures: a, b"]] as const) {
    const d = createFakeDrain(); t.after(() => d.close()); const e = entry(d, pr); const q = qa(d, { tests_run: 4, failures, failure_names: names });
    assert.equal(realRedReason(q), reason);
    const first = recordQaVerdict(d.store, { entry: e, baseTree: "base-1" }, q, 10, { qaRunId: "run-1" });
    const second = recordQaVerdict(d.store, { entry: e }, q, 20, { qaRunId: "run-1" });
    assert.equal(first.batch.id, second.batch.id); assert.equal(second.batch.updated_at, 10);
    assert.equal(second.entry.updated_at, 10); assert.equal(second.entry.state, "bounced"); assert.equal(second.entry.reason, reason);
    assert.equal(second.batch.qa_class, "real_red"); assert.equal(second.batch.inconclusive_retries, 0);
  }
});

test("F1 S3 inconclusive shapes fail the solo entry", t => {
  const cases: [number, Record<string, unknown>, string][] = [[6, {}, "missing_totals"], [7, { tests_run: 1.5, failures: 0 }, "invalid_totals"], [8, { tests_run: 2, failures: 2, failure_names: ["a"] }, "name_count"], ...(["dispatch", "lease", "sandbox", "timeout", "other"] as const).map((error, i) => [9 + i, { error }, error === "other" ? "invalid_totals" : error])];
  for (const [pr, input, reason] of cases) {
    const d = createFakeDrain(); t.after(() => d.close()); const e = entry(d, pr);
    const result = recordQaVerdict(d.store, { entry: e, baseTree: "base-1" }, qa(d, input), 10);
    assert.equal(result.batch.qa_class, "inconclusive"); assert.equal(result.entry.state, "failed"); assert.equal(result.entry.reason, reason);
    assert.notEqual(result.entry.state, "bounced");
  }
});

test("F1 S4 multi-member class-only application", t => {
  for (const [i, input, expected] of [[0, { tests_run: 1, failures: 0 }, "green"], [1, { tests_run: 1, failures: 1, failure_names: ["a"] }, "real_red"], [2, { error: "timeout" }, "inconclusive"]] as const) {
    const d = createFakeDrain(); t.after(() => d.close()); const a = entry(d, 20 + i * 2), b = entry(d, 21 + i * 2);
    const batch = d.store.mergeQueue.batches.open({ entry_ids: [a.id, b.id], base_tree: "base-1", at: 1 });
    const result = recordQaVerdict(d.store, { batchId: batch.id }, qa(d, input), 10);
    assert.equal(result.batch.qa_class, expected); assert.equal(d.store.mergeQueue.get(a.id)?.state, "testing"); assert.equal(d.store.mergeQueue.get(b.id)?.state, "testing");
    assert.equal(d.store.mergeQueue.get(a.id)?.reason, undefined); assert.equal(d.store.mergeQueue.get(a.id)?.tested_tree, undefined);
    assert.equal(d.store.mergeQueue.get(b.id)?.reason, undefined); assert.equal(d.store.mergeQueue.get(b.id)?.tested_tree, undefined);
    const freshA = entry(d, 60 + i * 2), freshB = entry(d, 61 + i * 2);
    const fresh = d.store.mergeQueue.batches.open({ entry_ids: [freshA.id, freshB.id], base_tree: "base-1", at: 2 });
    assert.throws(() => recordQaVerdict(d.store, { batchId: fresh.id }, qa(d, input), 11, { state: "reviewing" }), QueueError);
    assert.equal(d.store.mergeQueue.batches.readOpen({ id: fresh.id })?.qa_class, undefined);
  }
});

test("F1 S7 same-run repeat is idempotent and open is not get-or-create", t => {
  const d = createFakeDrain(); t.after(() => d.close()); const e = entry(d, 30); const q = qa(d, { tests_run: 1, failures: 0 });
  const first = recordQaVerdict(d.store, { entry: e, baseTree: "base-1" }, q, 10, { qaRunId: "run-1" });
  const again = recordQaVerdict(d.store, { entry: e }, q, 20, { qaRunId: "run-1" });
  assert.equal(again.batch.id, first.batch.id); assert.equal(again.batch.members[0]?.position, 0); assert.equal(again.batch.inconclusive_retries, 0);
  assert.throws(() => d.store.mergeQueue.batches.open({ entry_ids: [e.id], base_tree: "base-1", at: 30 }), /active membership/);
  assert.equal(d.store.mergeQueue.batches.readOpen({ entry_id: e.id })?.id, first.batch.id);
});

test("F1 S10 inconclusive retry then consumed-class rejection", t => {
  const d = createFakeDrain(); t.after(() => d.close()); const a = entry(d, 40), b = entry(d, 41);
  const opened = d.store.mergeQueue.batches.open({ entry_ids: [a.id, b.id], base_tree: "base-1", at: 1 });
  const first = recordQaVerdict(d.store, { batchId: opened.id }, qa(d, { error: "timeout" }), 10, { qaRunId: "run-1", testedTree: "tree-1" });
  assert.equal(first.batch.qa_class, "inconclusive"); assert.equal(first.batch.qa_run_id, "run-1");
  assert.equal(first.batch.tested_tree, "tree-1"); assert.equal(first.batch.inconclusive_retries, 0);
  assert.equal(d.store.mergeQueue.get(a.id)?.state, "testing"); assert.equal(d.store.mergeQueue.get(b.id)?.state, "testing");
  const same = recordQaVerdict(d.store, { batchId: opened.id }, qa(d, { error: "timeout" }), 20, { qaRunId: "run-1" });
  assert.equal(same.batch.inconclusive_retries, 0); assert.equal(same.batch.tested_tree, "tree-1");
  const green = recordQaVerdict(d.store, { batchId: opened.id }, qa(d, { tests_run: 1, failures: 0 }), 30, { qaRunId: "run-2" });
  assert.equal(green.batch.qa_class, "green"); assert.equal(green.batch.qa_run_id, "run-2"); assert.equal(green.batch.inconclusive_retries, 1); assert.equal(green.batch.tested_tree, "tree-1");
  assert.throws(() => recordQaVerdict(d.store, { batchId: opened.id }, qa(d, { tests_run: 1, failures: 1, failure_names: ["x"] }), 40, { qaRunId: "run-3" }), QueueError);
  assert.equal(d.store.mergeQueue.batches.readOpen({ id: first.batch.id })?.qa_class, "green");
  assert.equal(d.store.mergeQueue.get(a.id)?.state, "testing"); assert.equal(d.store.mergeQueue.get(b.id)?.state, "testing");

  const c = entry(d, 42), e = entry(d, 43);
  const secondBatch = d.store.mergeQueue.batches.open({ entry_ids: [c.id, e.id], base_tree: "base-1", at: 1 });
  recordQaVerdict(d.store, { batchId: secondBatch.id }, qa(d, { error: "timeout" }), 10, { qaRunId: "run-1" });
  const retry = recordQaVerdict(d.store, { batchId: secondBatch.id }, qa(d, { error: "lease" }), 20, { qaRunId: "run-2" });
  assert.equal(retry.batch.qa_class, "inconclusive"); assert.equal(retry.batch.qa_run_id, "run-2"); assert.equal(retry.batch.inconclusive_retries, 1);
});

test("F1 S11 green reviewing records the tested tree", t => {
  const d = createFakeDrain(); t.after(() => d.close()); const e = entry(d, 50);
  const result = recordQaVerdict(d.store, { entry: e, baseTree: "base-1" }, qa(d, { tests_run: 1, failures: 0 }), 10, { state: "reviewing", testedTree: "tree-9" });
  assert.equal(result.entry.state, "reviewing"); assert.equal(result.entry.tested_tree, "tree-9");
  assert.equal(result.batch.qa_class, "green"); assert.equal(result.batch.tested_tree, "tree-9");
});

test("F1 S7 base tree is required and must match an open batch", t => {
  const d = createFakeDrain(); t.after(() => d.close()); const e = entry(d, 70); const green = qa(d, { tests_run: 1, failures: 0 });
  for (const baseTree of [undefined, "", "   "]) {
    assert.throws(() => recordQaVerdict(d.store, { entry: e, ...(baseTree === undefined ? {} : { baseTree }) }, green, 10), (error: unknown) => error instanceof QueueError && error.message === "merge queue: base_tree is required");
    assert.equal(d.store.mergeQueue.batches.readOpen({ entry_id: e.id }), undefined);
  }
  const opened = d.store.mergeQueue.batches.open({ entry_ids: [e.id], base_tree: "base-1", at: 1 });
  assert.throws(() => recordQaVerdict(d.store, { entry: e, baseTree: "base-2" }, green, 20), (error: unknown) => error instanceof QueueError && error.message === "merge queue: base_tree conflicts with the open batch");
  assert.equal(d.store.mergeQueue.batches.readOpen({ id: opened.id })?.qa_class, undefined);
});

test("F1 S2 same-run conflicts and a different existing red reason leave the batch unchanged", t => {
  const d = createFakeDrain(); t.after(() => d.close()); const e = entry(d, 71);
  const green = qa(d, { tests_run: 1, failures: 0 });
  const first = recordQaVerdict(d.store, { entry: e, baseTree: "base-1" }, green, 10, { qaRunId: "run-1", testedTree: "tree-1" });
  assert.throws(() => recordQaVerdict(d.store, { entry: e }, green, 20, { qaRunId: "run-1", testedTree: "tree-2" }), QueueError);
  assert.throws(() => recordQaVerdict(d.store, { entry: e }, qa(d, { error: "timeout" }), 20, { qaRunId: "run-1", testedTree: "tree-1" }), QueueError);
  assert.equal(d.store.mergeQueue.batches.readOpen({ id: first.batch.id })?.updated_at, 10);

  const bounced = entry(d, 72);
  transition(d.store, 1, bounced.pr, "bounced", { reason: "different existing reason" });
  assert.throws(() => recordQaVerdict(d.store, { entry: bounced, baseTree: "base-1" }, qa(d, { tests_run: 1, failures: 1, failure_names: ["a"] }), 20), QueueError);
  assert.equal(d.store.mergeQueue.get(bounced.id)?.reason, "different existing reason");
  assert.equal(d.store.mergeQueue.batches.readOpen({ entry_id: bounced.id }), undefined);
});

test("#289 a legal bounce whose reason disagrees with the qa verdict names the reason conflict, not the move", t => {
  const d = createFakeDrain(); t.after(() => d.close()); const e = entry(d, 289);
  const red = qa(d, { tests_run: 2887, failures: 1, failure_names: ["cmux > rollover"] });
  const derived = realRedReason(red);
  assert.throws(
    () => recordQaVerdict(d.store, { entry: e, baseTree: "base-1" }, red, 10, { state: "bounced", reason: "long prose summary of the red QA run" }),
    (error: unknown) => error instanceof QueueError && error.code === "illegal_transition"
      && !/cannot move/.test(error.message)
      && error.message.includes("reason") && error.message.includes(JSON.stringify(derived))
      && error.message.includes("omit reason"),
  );
  assert.equal(d.store.mergeQueue.get(e.id)?.state, "testing");
  assert.equal(d.store.mergeQueue.batches.readOpen({ entry_id: e.id }), undefined);
});

test("#289 a state that disagrees with the qa verdict names the qa class and the state it implies", t => {
  const d = createFakeDrain(); t.after(() => d.close());
  const green = entry(d, 290);
  assert.throws(
    () => recordQaVerdict(d.store, { entry: green, baseTree: "base-1" }, qa(d, { tests_run: 3, failures: 0 }), 10, { state: "bounced", reason: "reviewer rejected" }),
    (error: unknown) => error instanceof QueueError && !/cannot move/.test(error.message)
      && error.message.includes("green") && error.message.includes("state bounced") && error.message.includes("omit qa"),
  );
  const red = entry(d, 291);
  assert.throws(
    () => recordQaVerdict(d.store, { entry: red, baseTree: "base-1" }, qa(d, { tests_run: 3, failures: 1, failure_names: ["x"] }), 10, { state: "failed" }),
    (error: unknown) => error instanceof QueueError && !/cannot move/.test(error.message)
      && error.message.includes("real_red") && error.message.includes("state failed") && error.message.includes("bounced"),
  );
  assert.equal(d.store.mergeQueue.get(green.id)?.state, "testing");
  assert.equal(d.store.mergeQueue.get(red.id)?.state, "testing");
});

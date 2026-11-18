import assert from "node:assert/strict";
import { test } from "node:test";
import type { BatchMergeDeps, MergeBoundary } from "../../src/queue/boundaries.ts";
import { claimBatch, claimNext } from "../../src/queue/queue.ts";
import { createFakeDrain } from "../helpers/fake-drain.ts";

const durations = { setup: 60_000, qa: 300_000, check: 100_000, merge: 10_000 };
type Schedule = "serial" | "overlap";

async function replay(width: 1 | 4, schedule: Schedule) {
  const f = createFakeDrain();
  let now = 0;
  const entries = Array.from({ length: 8 }, (_, i) => f.store.mergeQueue.insert({
    pr: 701 + i, branch: `b${i}`, worktree: `/w/${i}`, report_to: "controller",
    enqueued_at: i, state: "queued", updated_at: 0,
  }));
  const { mergeBatch } = await import("../../src/queue/batch-merge.ts");
  try {
    for (let start = 0; start < entries.length; start += width) {
      const members = entries.slice(start, start + width);
      const base = f.mainTree();
      const trees = members.map((entry, i) => ({ entry_id: entry.id, expected_tree: `tree-${start + i + 1}` }));
      f.scriptQa({ tests_run: 20, failures: 0, setup_duration_ms: durations.setup, duration_ms: durations.qa });
      const qaRun = f.dispatch({ role: "qa", brief: `replay ${start}`, cwd: members.at(-1)!.worktree, setup: true, test: true });
      const qaReport = f.wait({ ids: [qaRun.run_id] }).reports[0]?.qa;
      assert.equal(qaReport?.class, "green");
      now += (qaReport?.setup_duration_ms ?? 0) + (qaReport?.duration_ms ?? 0);
      now += schedule === "overlap" ? durations.check : durations.check * members.length;
      if (width === 1) {
        const claimed = claimNext(f.store, now, [members[0]!.worktree]);
        assert.equal(claimed?.id, members[0]!.id);
        assert.equal(f.store.mergeQueue.cas(claimed!.id, { state: "integrating" }, { state: "merged", merge_sha: `merge-${claimed!.id}`, updated_at: now }), true);
        f.setMain(trees[0]!.expected_tree);
        now += durations.merge;
        continue;
      }
      const batch = claimBatch(f.store, now, members, base, members.map(e => e.worktree));
      assert.ok(batch, `width-four batch ${start / width + 1} claimed`);
      assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, now), true);
      assert.equal(f.store.mergeQueue.batches.attachQaRun(batch.id, trees, `qa-${start}`, now), true);
      for (const [i, entry] of members.entries()) {
        assert.equal(f.store.mergeQueue.batches.attachReviewRun(batch.id, entry.id, `review-${entry.id}`, now), true);
        f.scriptHeadPush(entry.id, `head-${entry.id}`, trees[i]!.expected_tree, i + 1);
        f.scriptPrMerge({ result: { pr: entry.pr, kind: "backend", url: "", head: `head-${entry.id}`, mergeable: true, merged: true, gates: [], merge_sha: `merge-${entry.id}` }, tree: trees[i]!.expected_tree });
      }
      assert.equal(f.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "green", tested_tree: trees.at(-1)!.expected_tree, qa_run_id: `qa-${start}`, updated_at: now }), true);
      const deps: MergeBoundary & BatchMergeDeps = {
        store: f.store, clock: { now: () => now }, approvalOf: () => true,
        stack: f, checkoutRoot: "/checkout", lockIdentity: { run_id: "queue", generation: 1 },
        headManifest: { async pushAndRecord() { throw new Error("unused in replay merge"); },
          validateHead(currentBatch, member) { assert.equal(f.headOf(member.id)?.tree, currentBatch.members.find(m => m.entry_id === member.id)?.expected_tree); }, headOf: f.headOf },
        mainTree: () => f.mainTree(), prMerge: async member => f.prMerge(member.pr),
      };
      assert.deepEqual(await mergeBatch(batch, deps), { kind: "closed" });
      now += durations.merge * members.length;
    }
    assert.deepEqual(entries.map(e => f.store.mergeQueue.get(e.id)?.state), Array(8).fill("merged"));
    return { elapsedMs: now, qaDispatches: f.calls.filter(call => call.role === "qa").length, mergesPerHour: 8 * 3_600_000 / now };
  } finally { f.close(); }
}

test("S11: paired eight-entry replay proves width-four overlap throughput and QA count on a simulated clock", async () => {
  const solo = await replay(1, "serial");
  const batchSerial = await replay(4, "serial");
  const batchOverlap = await replay(4, "overlap");
  assert.equal(solo.qaDispatches, 8);
  assert.equal(batchSerial.qaDispatches, 2);
  assert.ok(batchOverlap.qaDispatches <= 2);
  assert.equal(solo.elapsedMs, 8 * (durations.setup + durations.qa + durations.check + durations.merge));
  assert.equal(batchSerial.elapsedMs, 2 * (durations.setup + durations.qa + 4 * durations.check + 4 * durations.merge));
  assert.equal(batchOverlap.elapsedMs, 2 * (durations.setup + durations.qa + durations.check + 4 * durations.merge));
  assert.ok(batchOverlap.mergesPerHour >= 3 * solo.mergesPerHour);
  assert.ok(batchSerial.mergesPerHour < 3 * solo.mergesPerHour, "serial checks cannot substitute for overlap");
});

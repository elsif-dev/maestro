import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeMergeQueue } from "./merge-queue.ts";

test("wait replays the scripted sequence for a repo+pr, then settles to pending", async () => {
  const { queue } = createFakeMergeQueue({ wait: { "o/r": { 7: [{ state: "pending" }, { state: "pending" }, { state: "merged", merge_sha: "abc123" }] } } });
  await queue.enqueue({ repo: "o/r", pr: 7, reportTo: "run-1" });
  assert.deepEqual(await queue.wait({ repo: "o/r", pr: 7 }), { state: "pending" });
  assert.deepEqual(await queue.wait({ repo: "o/r", pr: 7 }), { state: "pending" });
  assert.deepEqual(await queue.wait({ repo: "o/r", pr: 7 }), { state: "merged", merge_sha: "abc123" });
  assert.deepEqual(await queue.wait({ repo: "o/r", pr: 7 }), { state: "pending" });
});

test("repos are independent: one repo's queue order never affects another", async () => {
  const { queue } = createFakeMergeQueue({
    wait: { "o/a": { 1: [{ state: "merged", merge_sha: "a1" }] }, "o/b": { 1: [{ state: "bounced", reason: "conflict" }] } },
  });
  await queue.enqueue({ repo: "o/a", pr: 1, reportTo: "run" });
  await queue.enqueue({ repo: "o/b", pr: 1, reportTo: "run" });
  assert.deepEqual(await queue.wait({ repo: "o/b", pr: 1 }), { state: "bounced", reason: "conflict" });
  assert.deepEqual(await queue.wait({ repo: "o/a", pr: 1 }), { state: "merged", merge_sha: "a1" });
});

test("enqueue position increments per repo and a scripted manual/error response short-circuits it", async () => {
  const { queue } = createFakeMergeQueue({ enqueue: { "o/r": { manual: "needs human review" } } });
  const first = await queue.enqueue({ repo: "o/r", pr: 1, reportTo: "run" });
  assert.deepEqual(first, { manual: "needs human review" });

  const { queue: other } = createFakeMergeQueue();
  assert.deepEqual(await other.enqueue({ repo: "o/r", pr: 1, reportTo: "run" }), { state: "queued", position: 1 });
  assert.deepEqual(await other.enqueue({ repo: "o/r", pr: 2, reportTo: "run" }), { state: "queued", position: 2 });
});

test("settle() replaces the pr's remaining scripted wait sequence rather than appending after it", async () => {
  const { queue, settle } = createFakeMergeQueue({ wait: { "o/r": { 3: [{ state: "pending" }, { state: "pending" }, { state: "merged", merge_sha: "never-seen" }] } } });
  await queue.enqueue({ repo: "o/r", pr: 3, reportTo: "run" });
  assert.deepEqual(await queue.wait({ repo: "o/r", pr: 3 }), { state: "pending" });
  settle("o/r", 3, { state: "merged", merge_sha: "settled" });
  assert.deepEqual(await queue.wait({ repo: "o/r", pr: 3 }), { state: "merged", merge_sha: "settled" }, "settle replaces the remaining sequence, so the scripted pending/merged entries never run");
  assert.deepEqual(await queue.wait({ repo: "o/r", pr: 3 }), { state: "pending" }, "once consumed, wait falls back to pending again");
});

test("dequeue marks the pr dequeued and wait() keeps returning dequeued even over a scripted or settled sequence", async () => {
  const { queue, settle } = createFakeMergeQueue({ wait: { "o/r": { 4: [{ state: "merged", merge_sha: "never-seen" }] } } });
  await queue.enqueue({ repo: "o/r", pr: 4, reportTo: "run" });
  await queue.dequeue({ repo: "o/r", pr: 4 });
  assert.deepEqual(await queue.status("o/r"), [{ pr: 4, state: "dequeued" }]);
  assert.deepEqual(await queue.wait({ repo: "o/r", pr: 4 }), { state: "dequeued" });

  settle("o/r", 4, { state: "merged", merge_sha: "ignored" });
  assert.deepEqual(await queue.wait({ repo: "o/r", pr: 4 }), { state: "dequeued" }, "a dequeued pr stays dequeued even if settle() is called afterward");
});

test("calls are recorded in order", async () => {
  const { queue, calls } = createFakeMergeQueue();
  await queue.enqueue({ repo: "o/r", pr: 1, reportTo: "run" });
  await queue.wait({ repo: "o/r", pr: 1 });
  await queue.status("o/r");
  await queue.dequeue({ repo: "o/r", pr: 1 });
  assert.deepEqual(calls.map((c) => c.method), ["enqueue", "wait", "status", "dequeue"]);
});

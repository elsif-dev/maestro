import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tempDir } from "../helpers/tmp.ts";
import { openStore } from "../../src/store/sqlite.ts";
import type { Store } from "../../src/store/store.ts";
import { QueueError, claimNext, dequeueEntry, enqueueEntry, resetActive, transition } from "../../src/queue/queue.ts";

test("S14: a queued non-member dequeue stays the single-entry path", () => {
  const store = tmpStore();
  try { const row = enqueueEntry(store, 1, req(900)); assert.equal(dequeueEntry(store, 2, row.entry.pr).state, "dequeued"); assert.equal(store.mergeQueue.batches.listOpen().length, 0); }
  finally { store.close(); }
});
test("S15: queueDequeue still throws the merging QueueError", () => {
  const store = tmpStore(); const row = enqueueEntry(store, 1, req(901)); claimNext(store, 2);
  transition(store, 3, row.entry.pr, "testing"); transition(store, 4, row.entry.pr, "reviewing"); transition(store, 5, row.entry.pr, "merging");
  try { assert.throws(() => dequeueEntry(store, 6, row.entry.pr), (error: unknown) => error instanceof QueueError && error.code === "merging"); }
  finally { store.close(); }
});

function tmpStore(): Store {
  return openStore(join(tempDir("maestro-queue-"), "db.sqlite"));
}

function req(pr: number, overrides: Partial<{ branch: string; worktree: string; report_to: string }> = {}) {
  return { pr, branch: overrides.branch ?? `b${pr}`, worktree: overrides.worktree ?? `/w/${pr}`, report_to: overrides.report_to ?? "controller" };
}

test("enqueue creates a queued entry at position 1", () => {
  const store = tmpStore();
  const { entry, created, position } = enqueueEntry(store, 100, req(1));
  assert.equal(created, true);
  assert.equal(entry.pr, 1);
  assert.equal(entry.state, "queued");
  assert.equal(entry.enqueued_at, 100);
  assert.equal(position, 1);
  store.close();
});

test("enqueue of a queued pr is idempotent", () => {
  const store = tmpStore();
  const first = enqueueEntry(store, 100, req(1));
  const second = enqueueEntry(store, 200, req(1));
  assert.equal(second.created, false);
  assert.equal(second.entry.id, first.entry.id);
  assert.equal(second.entry.enqueued_at, 100);
  store.close();
});

test("re-enqueue of a bounced pr keeps enqueued_at and sorts before later entries", () => {
  const store = tmpStore();
  const first = enqueueEntry(store, 100, req(1));
  claimNext(store, 101);
  transition(store, 102, 1, "bounced", { reason: "conflict" });

  const second = enqueueEntry(store, 200, req(2));

  const reenqueued = enqueueEntry(store, 300, req(1));
  assert.equal(reenqueued.created, false);
  assert.equal(reenqueued.entry.id, first.entry.id);
  assert.equal(reenqueued.entry.state, "queued");
  assert.equal(reenqueued.entry.enqueued_at, 100);

  const claimed = claimNext(store, 400);
  assert.equal(claimed?.pr, 1);
  store.close();
});

test("re-enqueue of a bounced pr clears reason and tested_tree", () => {
  const store = tmpStore();
  enqueueEntry(store, 100, req(1));
  claimNext(store, 101);
  transition(store, 102, 1, "testing");
  transition(store, 103, 1, "reviewing", { tested_tree: "tree-abc" });
  transition(store, 104, 1, "bounced", { reason: "review findings" });

  const reenqueued = enqueueEntry(store, 300, req(1));
  assert.equal(reenqueued.entry.reason, undefined);
  assert.equal(reenqueued.entry.tested_tree, undefined);
  store.close();
});

test("enqueue of an active pr is a no-op returning the entry", () => {
  const store = tmpStore();
  const first = enqueueEntry(store, 100, req(1));
  claimNext(store, 101);

  const again = enqueueEntry(store, 200, req(1));
  assert.equal(again.created, false);
  assert.equal(again.entry.id, first.entry.id);
  assert.equal(again.entry.state, "integrating");
  assert.equal(again.entry.enqueued_at, 100);
  store.close();
});

test("transition throws when the entry changed underneath", () => {
  const store = tmpStore();
  enqueueEntry(store, 100, req(1));
  claimNext(store, 101);

  const flaky: Store = { ...store, mergeQueue: { ...store.mergeQueue, cas: () => false } };
  assert.throws(() => transition(flaky, 200, 1, "testing"), (err: unknown) => {
    assert.ok(err instanceof QueueError);
    assert.equal(err.code, "illegal_transition");
    return true;
  });
  store.close();
});

test("claimNext returns null when the claiming cas loses a race", () => {
  const store = tmpStore();
  enqueueEntry(store, 100, req(1));

  const flaky: Store = { ...store, mergeQueue: { ...store.mergeQueue, cas: () => false } };
  assert.equal(claimNext(flaky, 200), null);
  store.close();
});

test("re-enqueue updates report_to and worktree", () => {
  const store = tmpStore();
  const first = enqueueEntry(store, 100, req(1));
  claimNext(store, 101);
  transition(store, 102, 1, "bounced", { reason: "conflict" });

  const reenqueued = enqueueEntry(store, 300, req(1, { worktree: "/w/new", report_to: "new-controller" }));
  assert.equal(reenqueued.entry.id, first.entry.id);
  assert.equal(reenqueued.entry.worktree, "/w/new");
  assert.equal(reenqueued.entry.report_to, "new-controller");
  store.close();
});

test("claimNext returns the oldest queued entry as integrating", () => {
  const store = tmpStore();
  enqueueEntry(store, 200, req(2));
  enqueueEntry(store, 100, req(1));
  const claimed = claimNext(store, 300);
  assert.equal(claimed?.pr, 1);
  assert.equal(claimed?.state, "integrating");
  store.close();
});

test("claimNext returns null while another entry is active", () => {
  const store = tmpStore();
  enqueueEntry(store, 100, req(1));
  enqueueEntry(store, 200, req(2));
  claimNext(store, 300);
  const second = claimNext(store, 400);
  assert.equal(second, null);
  store.close();
});

test("transition rejects an illegal move with code illegal_transition", () => {
  const store = tmpStore();
  enqueueEntry(store, 100, req(1));
  assert.throws(() => transition(store, 200, 1, "merged"), (err: unknown) => {
    assert.ok(err instanceof QueueError);
    assert.equal(err.code, "illegal_transition");
    return true;
  });
  store.close();
});

test("transition records tested_tree and reason", () => {
  const store = tmpStore();
  enqueueEntry(store, 100, req(1));
  claimNext(store, 101);
  const tested = transition(store, 102, 1, "testing");
  assert.equal(tested.state, "testing");
  const reviewing = transition(store, 103, 1, "reviewing", { tested_tree: "tree-abc" });
  assert.equal(reviewing.tested_tree, "tree-abc");
  const bounced = transition(store, 104, 1, "bounced", { reason: "review findings" });
  assert.equal(bounced.state, "bounced");
  assert.equal(bounced.reason, "review findings");
  store.close();
});

test("dequeue refuses while merging with code merging", () => {
  const store = tmpStore();
  enqueueEntry(store, 100, req(1));
  claimNext(store, 101);
  transition(store, 102, 1, "testing");
  transition(store, 103, 1, "reviewing");
  transition(store, 104, 1, "merging");
  assert.throws(() => dequeueEntry(store, 200, 1), (err: unknown) => {
    assert.ok(err instanceof QueueError);
    assert.equal(err.code, "merging");
    return true;
  });
  store.close();
});

test("terminal transitions require their result in the same write", () => {
  const store = tmpStore();
  for (const [pr, state] of [[1, "merged"], [2, "bounced"], [3, "failed"]] as const) {
    enqueueEntry(store, 100 + pr, req(pr));
    claimNext(store, 200 + pr);
    if (state === "merged") {
      transition(store, 300, pr, "reviewing");
      transition(store, 301, pr, "merging");
    }
    assert.throws(() => transition(store, 302, pr, state), QueueError);
    assert.notEqual(store.mergeQueue.open(pr)?.state, state);
    transition(store, 303, pr, state, state === "merged" ? { merge_sha: `sha-${pr}` } : { reason: "checks" });
  }
  store.close();
});

test("resetActive returns active entries to queued with their position kept", () => {
  const store = tmpStore();
  enqueueEntry(store, 100, req(1));
  enqueueEntry(store, 200, req(2));
  claimNext(store, 300);

  const reset = resetActive(store, 400);
  assert.equal(reset.length, 1);
  assert.equal(reset[0]?.pr, 1);
  assert.equal(reset[0]?.state, "queued");
  assert.equal(reset[0]?.enqueued_at, 100);

  const claimed = claimNext(store, 500);
  assert.equal(claimed?.pr, 1);
  store.close();
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { BATCH_ENABLED, SOLO_LABEL, computeWindow, effectiveWindow, hasSoloLabel } from "../../src/queue/window.ts";

type QueuedEntry = { pr: number; state: "queued"; branch?: string; worktree?: string };

const queued = (...prs: number[]): QueuedEntry[] => prs.map(pr => ({ pr, state: "queued" }));

test("F2 S2 batch size cap keeps FIFO and does not shrink on repeat", () => {
  for (const batchSize of [1, 4, 8]) {
    const entries = queued(9, 2, 7, 5, 3, 1, 6, 4, 8);
    const original = structuredClone(entries);
    const inspected: number[] = [];
    const isSolo = (entry: QueuedEntry) => { inspected.push(entry.pr); return false; };
    const first = computeWindow(entries, batchSize, isSolo);
    assert.deepEqual(first.map(entry => entry.pr), entries.slice(0, batchSize).map(entry => entry.pr));
    assert.deepEqual(inspected, entries.slice(0, batchSize).map(entry => entry.pr));
    assert.notEqual(first, entries);
    assert.deepEqual(entries, original);

    const repeated = computeWindow(entries, batchSize, () => false);
    assert.deepEqual(repeated.map(entry => entry.pr), first.map(entry => entry.pr));
    assert.equal(repeated.length, Math.min(batchSize, entries.length));
  }
  let called = false;
  assert.deepEqual(computeWindow([], 4, () => { called = true; return false; }), []);
  assert.equal(called, false);
});

test("F2 S4 solo head is a window of one", () => {
  assert.equal(SOLO_LABEL, "merge-queue:solo");
  assert.equal(hasSoloLabel([SOLO_LABEL]), true);
  assert.equal(hasSoloLabel(["merge-queue"]), false);
  assert.equal(hasSoloLabel(["merge-queue:on-deck"]), false);
  assert.equal(hasSoloLabel(["merge-queue:solo:later"]), false);
  assert.equal(hasSoloLabel([]), false);

  const entries = queued(7, 3, 9);
  const inspected: number[] = [];
  const result = computeWindow(entries, 4, entry => { inspected.push(entry.pr); return entry.pr === 7; });
  assert.deepEqual(result.map(entry => entry.pr), [7]);
  assert.deepEqual(inspected, [7]);
});

test("F2 S5 later solo stops the window", () => {
  for (const batchSize of [4, 8]) {
    const entries = queued(4, 2, 9, 1);
    const inspected: number[] = [];
    const result = computeWindow(entries, batchSize, entry => { inspected.push(entry.pr); return entry.pr === 9; });
    assert.deepEqual(result.map(entry => entry.pr), [4, 2]);
    assert.deepEqual(inspected, [4, 2, 9]);
  }

  const expected = new Error("solo lookup failed");
  assert.throws(() => computeWindow(queued(1, 2), 4, entry => {
    if (entry.pr === 2) throw expected;
    return false;
  }), error => error === expected);
  assert.deepEqual(computeWindow(queued(1, 2, 3), 2, entry => {
    if (entry.pr === 3) throw new Error("past window");
    return false;
  }).map(entry => entry.pr), [1, 2]);
  assert.deepEqual(computeWindow(queued(1, 2, 3), 4, entry => {
    if (entry.pr === 3) throw new Error("behind solo");
    return entry.pr === 2;
  }).map(entry => entry.pr), [1]);
});

test("F2 S6 effective window follows the batchable prefix", () => {
  assert.equal(BATCH_ENABLED, true);
  for (const batchSize of [4, 8]) {
    assert.deepEqual(effectiveWindow(queued(1), batchSize, () => true).map(entry => entry.pr), [1]);
    assert.deepEqual(effectiveWindow(queued(2, 3, 4), batchSize, entry => entry.pr === 2).map(entry => entry.pr), [2]);
    const entries = queued(8, 7, 6);
    assert.deepEqual(effectiveWindow(entries, batchSize, () => false), computeWindow(entries, batchSize, () => false));
  }
  assert.deepEqual(effectiveWindow([], 8, () => { throw new Error("empty queue"); }), []);
});

test("S6 effective window follows computeWindow once BATCH_ENABLED is true", () => {
  assert.equal(BATCH_ENABLED, true);
  for (const batchSize of [4, 8]) {
    const entries = queued(9, 2, 7, 5, 3, 1, 6, 4, 8);
    const isSolo = () => false;
    assert.deepEqual(
      effectiveWindow(entries, batchSize, isSolo).map(entry => entry.pr),
      computeWindow(entries, batchSize, isSolo).map(entry => entry.pr),
    );
    assert.equal(effectiveWindow(entries, batchSize, isSolo).length, Math.min(batchSize, entries.length));

    assert.deepEqual(
      effectiveWindow(queued(7, 3, 9), batchSize, entry => entry.pr === 7).map(entry => entry.pr),
      [7],
    );

    assert.deepEqual(effectiveWindow(queued(42), batchSize, () => false).map(entry => entry.pr), [42]);
  }
});

test("S7 release gate lets the live effective window follow computeWindow", () => {
  const entries = queued(10, 11, 12);
  assert.deepEqual(effectiveWindow(entries, 8, () => false), computeWindow(entries, 8, () => false));
});

test("F2 S7 docs-like entry without solo stays eligible", () => {
  const entries: QueuedEntry[] = [
    { pr: 5, state: "queued", branch: "docs/update-guide" },
    { pr: 2, state: "queued", worktree: "/tmp/docs-migration" },
  ];
  assert.deepEqual(computeWindow(entries, 4, () => false), entries);
});

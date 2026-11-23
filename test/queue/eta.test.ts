import assert from "node:assert/strict";
import test from "node:test";

type EtaModule = typeof import("../../src/queue/eta.ts");

async function loadEta(): Promise<EtaModule> {
  return import("../../src/queue/eta.ts");
}

test("F9 S1: RETAINED_DURATION_CAP is 20", async () => {
  const { RETAINED_DURATION_CAP } = await loadEta();
  assert.equal(RETAINED_DURATION_CAP, 20);
});

test("F9 S2: odd and even medians, one-round product, zero sample, and unfinished count 0", async () => {
  const { etaSeconds } = await loadEta();
  const header = etaSeconds.toString().slice(0, etaSeconds.toString().indexOf("{"));
  assert.equal(etaSeconds.length, 3);
  assert.doesNotMatch(header, /\bnow\b/);
  assert.doesNotMatch(header, /claimed_at/);

  assert.equal(etaSeconds([10_000, 20_000, 30_000], 1080, 1), 20);
  assert.equal(etaSeconds([30_000, 10_000, 20_000], 1080, 1), 20);
  assert.equal(etaSeconds([10_000, 20_000, 30_000], 1080, 2), 40);
  assert.equal(etaSeconds([10_000, 20_000], 1080, 1), 15);
  assert.equal(etaSeconds([20_000, 10_000], 1080, 1), 15);
  assert.equal(etaSeconds([10_000, 20_000], 1080, 2), 30);
  assert.equal(etaSeconds([500], 1080, 1), 1);
  // One round on the product: round(500ms * 3 / 1000) is 2, not round(0.5s) * 3.
  assert.equal(etaSeconds([500], 1080, 3), 2);
  assert.equal(etaSeconds([0], 1080, 1), 0);
  assert.equal(etaSeconds([-5, -1], Number.NaN, 0), 0);
  assert.equal(etaSeconds([], 0, 0), 0);
  assert.throws(() => etaSeconds([10_000], 1080, -1));
});

test("F9 S4: fallback, all-negative samples, and mixed negatives", async () => {
  const { etaSeconds } = await loadEta();
  assert.equal(etaSeconds([], 1080, 3), 3240);
  assert.equal(etaSeconds([-5, -1], 1080, 1), 1080);
  assert.equal(etaSeconds([-5, -1], 1080, 3), 3240);
  assert.equal(etaSeconds([-5, 10_000], 1080, 1), 10);
  assert.equal(etaSeconds([-5, 10_000], 1080, 2), 20);
  assert.equal(etaSeconds([], 10, 1), 10);
  for (const fallback of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => etaSeconds([], fallback, 1), `${fallback} is not an integer fallback >= 1`);
  }
});

test("F9 S6: assignBatches is one entry per window and projected- does not collide with batch-", async () => {
  const { assignBatches, claimedBatchId, projectedBatchId } = await loadEta();
  const header = assignBatches.toString().slice(0, assignBatches.toString().indexOf("{"));
  assert.equal(assignBatches.length, 2);
  assert.doesNotMatch(header, /isSolo/);

  for (const batchSize of [4, 8]) {
    const three = assignBatches([{ id: 1 }, { id: 2 }, { id: 3 }], batchSize);
    assert.deepEqual(three.order, ["projected-1", "projected-2", "projected-3"]);
    assert.equal(three.keyByEntryId.get(1), "projected-1");
    assert.equal(three.keyByEntryId.get(2), "projected-2");
    assert.equal(three.keyByEntryId.get(3), "projected-3");
  }

  const claimed = assignBatches([
    { id: 10, claimedBatchId: claimedBatchId(7) },
    { id: 11, claimedBatchId: claimedBatchId(7) },
    { id: 12 },
  ], 4);
  assert.deepEqual(claimed.order, ["batch-7", "projected-12"]);
  assert.equal(claimed.keyByEntryId.get(10), "batch-7");
  assert.equal(claimed.keyByEntryId.get(11), "batch-7");
  assert.equal(claimed.keyByEntryId.get(12), "projected-12");
  assert.equal(projectedBatchId(7), "projected-7");
  assert.equal(claimedBatchId(7), "batch-7");
  assert.notEqual(projectedBatchId(7), claimedBatchId(7));
});

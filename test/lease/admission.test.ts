import { test } from "node:test";
import assert from "node:assert/strict";
import { admits, admissionChoice, readSnapshot } from "../../src/lease/admission.ts";

const ample = 8 * 1024 ** 3;
const request = { width: 4, rssBytes: 1024 };
const snapshot = { load1: 10, freeMemBytes: ample };

test("F2 S1 max of load and reservations grants the 10/8/4 fixture", () => {
  assert.equal(admits(snapshot, 0.9 * 24, [{ width: 8 }], request), true);
});

test("F2 S2 reservations bind when greater than load", () => {
  assert.equal(admits(snapshot, 0.9 * 24, [{ width: 18 }], request), false);
});

test("F2 S3 memory below RSS denies and equality grants", () => {
  assert.equal(admits({ ...snapshot, freeMemBytes: 1023 }, 24, [], request), false);
  assert.equal(admits({ ...snapshot, freeMemBytes: 1024 }, 24, [], request), true);
});

test("F2 S6 override replaces automatic threshold without bypassing admission", () => {
  assert.equal(admissionChoice({ load1: () => 10, freeMemBytes: () => ample, cores: () => 2 }, 24, [{ width: 8 }], request), "grant");
  assert.equal(admissionChoice({ load1: () => 10, freeMemBytes: () => ample, cores: () => 2 }, undefined, [{ width: 8 }], request), "reject");
  assert.equal(admissionChoice({ load1: () => 10, freeMemBytes: () => 0, cores: () => 2 }, 24, [{ width: 8 }], request), "queue");
  assert.equal(admissionChoice({ load1: () => 10, freeMemBytes: () => ample, cores: () => 2 }, 24, [{ width: 21 }], request), "queue");
});

test("F2 S7 admission uses the explicit threshold instead of process env", () => {
  const previous = process.env.MAESTRO_LEASE_CAPACITY;
  process.env.MAESTRO_LEASE_CAPACITY = "1";
  try {
    assert.equal(admits(snapshot, 24, [{ width: 8 }], request), true);
    assert.equal(admits(snapshot, 1, [{ width: 8 }], request), false);
  } finally {
    if (previous === undefined) delete process.env.MAESTRO_LEASE_CAPACITY;
    else process.env.MAESTRO_LEASE_CAPACITY = previous;
  }
});

test("F2 S9 unknown or thrown load counts as zero while reservations still constrain", () => {
  for (const load1 of [() => null, () => { throw new Error("unavailable"); }]) {
    const hostProbe = { load1, freeMemBytes: () => ample, cores: () => 24 };
    const read = readSnapshot(hostProbe);
    assert.equal(read.load1, null);
    assert.equal(admissionChoice(hostProbe, 10, [{ width: 10 }], { width: 1, rssBytes: 0 }), "queue");
  }
});

test("F2 S10 unknown memory grants positive RSS only with no other granted lease", () => {
  const unknownMemory = { load1: () => 0, freeMemBytes: () => null, cores: () => 24 };
  assert.equal(admissionChoice(unknownMemory, 24, [], request), "grant");
  assert.equal(admissionChoice(unknownMemory, 24, [{ width: 1 }], request), "queue");
  assert.equal(admissionChoice(unknownMemory, 24, [], { width: 1, rssBytes: 0 }), "grant");
});

test("F2 S11 non-positive RSS passes memory but not CPU", () => {
  for (const freeMemBytes of [0, null]) {
    assert.equal(admits({ load1: 0, freeMemBytes }, 1, [], { width: 1, rssBytes: 0 }), true);
    assert.equal(admits({ load1: 0, freeMemBytes }, 1, [{ width: 1 }], { width: 1, rssBytes: -1 }), false);
  }
});

test("F2 S12 unusable cores queue unless a valid override supplies capacity", () => {
  const invalidCores = [() => NaN, () => Infinity, () => 0, () => -1, () => { throw new Error("unavailable"); }];
  for (const cores of invalidCores) {
    const probe = { load1: () => 0, freeMemBytes: () => ample, cores };
    assert.equal(admissionChoice(probe, undefined, [], { width: 1, rssBytes: 0 }), "queue");
    assert.equal(admissionChoice(probe, 2, [], { width: 1, rssBytes: 0 }), "grant");
  }
});

test("F2 S13 invalid probe readings normalize to unknown without throwing", () => {
  const invalid = [NaN, Infinity, -Infinity, -1];
  for (const value of invalid) {
    const load = readSnapshot({ load1: () => value, freeMemBytes: () => ample, cores: () => 24 });
    const memory = readSnapshot({ load1: () => 0, freeMemBytes: () => value, cores: () => 24 });
    const core = readSnapshot({ load1: () => 0, freeMemBytes: () => ample, cores: () => value });
    assert.equal(load.load1, null);
    assert.equal(memory.freeMemBytes, null);
    assert.equal(core.cores, null);
  }
  const broken = readSnapshot({ load1: () => NaN, freeMemBytes: () => Infinity, cores: () => -1 });
  assert.deepEqual(broken, { load1: null, freeMemBytes: null, cores: null });
  const brokenProbe = { load1: () => NaN, freeMemBytes: () => Infinity, cores: () => -1 };
  assert.equal(admissionChoice(brokenProbe, 2, [], { width: 1, rssBytes: 0 }), "grant");
  assert.equal(admissionChoice(brokenProbe, undefined, [], { width: 1, rssBytes: 0 }), "queue");
});

test("F2 S14 pure admission uses only the supplied fake snapshot", () => {
  const fakeSnapshot = { load1: 0, freeMemBytes: ample };
  assert.equal(admits(fakeSnapshot, 24, [], { width: 1, rssBytes: 1 }), true);
});

test("F5 S9 ordinary known load/memory pressure queues rather than rejecting", () => {
  // At the threshold with no room for one more width, a known-pressure request queues; it is
  // never confused with the explicit "lease wider than capacity" rejection of too-wide requests.
  assert.equal(admissionChoice({ load1: () => 24, freeMemBytes: () => ample, cores: () => 24 }, 24, [], { width: 1, rssBytes: 0 }), "queue");
  assert.equal(admissionChoice({ load1: () => 0, freeMemBytes: () => 0, cores: () => 24 }, 24, [], { width: 1, rssBytes: 1024 }), "queue");
});

test("F2 S24 override does not bypass load, reservations, or memory", () => {
  const candidate = { width: 1, rssBytes: 1024 };
  assert.equal(admissionChoice({ load1: () => 1, freeMemBytes: () => ample, cores: () => 24 }, 1, [], candidate), "queue");
  assert.equal(admissionChoice({ load1: () => 0, freeMemBytes: () => ample, cores: () => 24 }, 1, [{ width: 1 }], candidate), "queue");
  assert.equal(admissionChoice({ load1: () => 0, freeMemBytes: () => 0, cores: () => 24 }, 1, [], candidate), "queue");
  assert.equal(admissionChoice({ load1: () => 0, freeMemBytes: () => 1024, cores: () => 24 }, 1, [], candidate), "grant");
});

// T296 S8: reserved widths still bind, but a low CPU-pressure reading replaces a stale load1.
test("S8 low cpuPressure grants when high stale load1 alone would queue", async () => {
  const admission = await import("../../src/lease/admission.ts");
  const low = (admission as unknown as { PSI_LOW_THRESHOLD: number }).PSI_LOW_THRESHOLD;
  assert.equal(low, 20);
  // load1 24 is stale; PSI says 10% of 24 cores = 2.4 busy. max(2.4, reserved 8) + 4 = 12 <= 21.6.
  const snapshot = { load1: 24, freeMemBytes: ample, cpuPressure: 10, cores: 24 };
  assert.equal(admits(snapshot, 21.6, [{ width: 8 }], { width: 4, rssBytes: 1024 }), true);
  assert.equal(admits({ ...snapshot, cpuPressure: null }, 21.6, [{ width: 8 }], { width: 4, rssBytes: 1024 }), false);
});

test("S8 cpuPressure at or above the veto threshold queues even with free headroom", async () => {
  const admission = await import("../../src/lease/admission.ts");
  assert.equal((admission as unknown as { PSI_VETO_THRESHOLD: number }).PSI_VETO_THRESHOLD, 50);
  const snapshot = { load1: 0, freeMemBytes: ample, cpuPressure: 50, cores: 24 };
  assert.equal(admits(snapshot, 24, [], { width: 1, rssBytes: 1 }), false);
  assert.equal(admits({ ...snapshot, cpuPressure: 49 }, 24, [], { width: 1, rssBytes: 1 }), true);
});

test("S8 a mid-range cpuPressure leaves the load1 formula unchanged", async () => {
  const requestMid = { width: 4, rssBytes: 1 };
  const base = { load1: 9, freeMemBytes: ample, cores: 24 };
  const withPressure = admits({ ...base, cpuPressure: 35 }, 21.6, [{ width: 8 }], requestMid);
  const withNull = admits({ ...base, cpuPressure: null }, 21.6, [{ width: 8 }], requestMid);
  const without = admits(base, 21.6, [{ width: 8 }], requestMid);
  assert.equal(withPressure, true);
  assert.equal(withNull, true);
  assert.equal(without, true);
});

test("CPU utilisation replaces load1 in the mid-range PSI band", () => {
  const base = { load1: 45.6, freeMemBytes: ample, cpuPressure: 25, cores: 24 };
  const granted = [{ width: 1 }];
  assert.equal(admissionChoice({ load1: () => 45.6, freeMemBytes: () => ample, cores: () => 24, cpuPressure: () => 25, cpuBusy: () => 4.5 }, undefined, granted, request), "grant");
  assert.equal(admissionChoice({ load1: () => 45.6, freeMemBytes: () => ample, cores: () => 24, cpuPressure: () => 25, cpuBusy: () => null }, undefined, granted, request), "queue");
  assert.equal(admits({ ...base, load1: 0, cpuBusy: 20 }, 21.6, [], request), false);
  assert.equal(admits({ ...base, cpuBusy: 0, cpuPressure: 50 }, 21.6, [], request), false);
  assert.equal(admits({ ...base, cpuBusy: 2 }, 21.6, [{ width: 18 }], request), false);
});

test("readSnapshot normalizes cpuBusy and omits it for old probes", () => {
  for (const cpuBusy of [NaN, -1]) {
    assert.equal(readSnapshot({ load1: () => 0, freeMemBytes: () => ample, cores: () => 24, cpuBusy: () => cpuBusy }).cpuBusy, null);
  }
  assert.equal(readSnapshot({ load1: () => 0, freeMemBytes: () => ample, cores: () => 24, cpuBusy: () => { throw new Error("no"); } }).cpuBusy, null);
  assert.equal("cpuBusy" in readSnapshot({ load1: () => 0, freeMemBytes: () => ample, cores: () => 24 }), false);
});

test("S14 queueReason names the three resource failure modes", async () => {
  const { queueReason } = await import("../../src/lease/admission.ts");
  const probe = (over: Record<string, unknown> = {}) => ({ load1: () => 0, freeMemBytes: () => ample, cores: () => 24, ...over });
  assert.equal(queueReason(probe({ cores: () => Number.NaN }), undefined, [], request), "lease threshold unknown");
  assert.equal(queueReason(probe({ freeMemBytes: () => 0 }), 24, [], request), "insufficient memory");
  assert.equal(queueReason(probe({ load1: () => 24 }), 24, [], request), "insufficient cpu headroom");
});

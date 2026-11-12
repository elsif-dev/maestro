import { test } from "node:test";
import assert from "node:assert/strict";
import { sampleCommand } from "../../src/runner/sample.ts";
import { tempDir } from "../helpers/tmp.ts";

const valid = (at: number, load1: number, threshold = 1) => ({ at, valid: true, load1, threshold });

test("F8 S10 load verdict uses a strict threshold and inclusive 60-second window", async () => {
  const { resolveLoadVerdict } = await import("../../src/lease/load-verdict.ts") as any;
  assert.equal(resolveLoadVerdict(true, 100_000, [valid(40_000, 2)], null).reason, "above_threshold");
  assert.equal(resolveLoadVerdict(true, 100_000, [valid(100_000, 2)], null).reason, "above_threshold");
  assert.equal(resolveLoadVerdict(true, 100_000, [valid(100_000, 1)], null).reason, "below_threshold");
  assert.equal(resolveLoadVerdict(true, 100_000, [], null).reason, "no_eligible_reading");
  assert.equal(resolveLoadVerdict(true, 100_000, [{ at: 100_000, valid: false }], null).reason, "invalid_reading");
  assert.equal(resolveLoadVerdict(true, 100_000, [valid(39_999, 99), valid(100_001, 0)], null).reason, "no_eligible_reading");
  assert.equal(resolveLoadVerdict(true, 100_000, [valid(100_001, 99)], null).reason, "no_eligible_reading", "late recovery readings are excluded");
});

test("F8 S10 failed load probes persist invalid observations using epoch time", async () => {
  const monotonic = { now: () => 8 };
  const epoch = { now: () => 1_800_000_000_000 };
  assert.notEqual(monotonic.now(), epoch.now(), "fixture clocks must diverge");
  for (const load1 of [() => { throw new Error("probe failed"); }, () => Number.NaN, () => -1]) {
    const observations: any[] = [];
    await sampleCommand({ command: "true", cwd: tempDir("f8-invalid-load-"), env: {},
      root: { pid: 1, start: "1" }, reader: { read: () => ({ nodes: [] }) },
      clock: { now: monotonic.now, sleep: async (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.min(ms, 5))) },
      loadTrail: { probe: { load1 }, threshold: 2, epochNow: epoch.now, onObservation: (observation: any) => observations.push(observation) },
    } as any);
    assert.ok(observations.length > 0, "each attempted probe must produce an observation");
    assert.ok(observations.every((observation) => observation.valid === false && observation.at === epoch.now()));
  }
});

test("F8 S10 invalid threshold observations are invalid_reading and no threshold is not a pass", async () => {
  const { resolveLoadVerdict } = await import("../../src/lease/load-verdict.ts") as any;
  assert.equal(resolveLoadVerdict(true, 100_000, [{ at: 100_000, valid: false }], null).reason, "invalid_reading");
  assert.equal(resolveLoadVerdict(true, 100_000, [], { at: 100_000, valid: false }).reason, "invalid_reading");
});

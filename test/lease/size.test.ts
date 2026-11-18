import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_LEASE_CPU_RATIO, DEFAULT_LEASE_RSS_BYTES, sizeExplicit, sizePrefix, type HistoryReader } from "../../src/lease/size.ts";

const noHistory: HistoryReader = () => [];

test("F5 S8 sizeExplicit normalizes the command and persists exactly one explicit entry", () => {
  const sized = sizeExplicit("  npm   run   build  ", "/checkout/a", noHistory);
  assert.deepEqual(sized.commands, [{ kind: "explicit", command: "npm run build" }]);
  assert.equal(sized.width, 1);
  assert.equal(sized.rssBytes, DEFAULT_LEASE_RSS_BYTES);
});

test("F5 S8 sizeExplicit rejects an empty normalized command", () => {
  assert.throws(() => sizeExplicit("   ", "/checkout/a", noHistory), /empty command/i);
  assert.throws(() => sizeExplicit("", "/checkout/a", noHistory), /empty command/i);
});

test("F5 S9 sizeExplicit uses per-checkout history and F3 defaults", () => {
  const calls: unknown[] = [];
  const history: HistoryReader = identity => {
    calls.push(identity);
    return identity.checkout === "/checkout/a" && identity.command === "npm run build"
      ? [1, 2, 2].map((cpuRatio, id) => ({ id, wallMs: 1, cpuRatio, peakRssBytes: cpuRatio * 1024 }))
      : [];
  };
  const sized = sizeExplicit("npm run build", "/checkout/a", history);
  assert.equal(sized.width, 2);
  assert.equal(sized.rssBytes, 2048);
  const otherCheckout = sizeExplicit("npm run build", "/checkout/b", history);
  assert.equal(otherCheckout.width, Math.max(1, Math.ceil(DEFAULT_LEASE_CPU_RATIO)));
  assert.equal(otherCheckout.rssBytes, DEFAULT_LEASE_RSS_BYTES);
  assert.deepEqual(calls[0], { checkout: "/checkout/a", kind: "explicit", command: "npm run build" });
});

test("F5 S9 explicit history read failures surface", () => {
  assert.throws(() => sizeExplicit("x", "/checkout", () => { throw new Error("store read failed"); }), /store read failed/);
});

test("F5 S8 sizePrefix's command kind type still rejects an explicit command", () => {
  // @ts-expect-error "explicit" is not a prefix command kind; sizeExplicit owns that path.
  sizePrefix([{ kind: "explicit", command: "x" }], "/checkout", noHistory);
});

test("F3 S5 defaults and last-ten median", () => {
  assert.equal(DEFAULT_LEASE_CPU_RATIO, 1);
  assert.equal(DEFAULT_LEASE_RSS_BYTES, 1_073_741_824);
  for (const count of [0, 2]) {
    const result = sizePrefix([{ kind: "test", command: "echo hi" }], "/checkout", () => Array.from({ length: count }, (_, id) => ({ id, wallMs: 1, cpuRatio: 9, peakRssBytes: 9 })));
    assert.deepEqual([result.cpuRatio, result.rssBytes], [1, 1_073_741_824]);
  }
  const rows = Array.from({ length: 11 }, (_, id) => ({ id, wallMs: id, cpuRatio: id, peakRssBytes: id * 10 }));
  const result = sizePrefix([{ kind: "test", command: " echo  hi " }], "/checkout", () => rows);
  assert.deepEqual([result.cpuRatio, result.rssBytes], [5.5, 55]);
  const failedRead = sizePrefix([{ kind: "test", command: "x" }], "/checkout", () => { throw Error("db"); });
  assert.deepEqual([failedRead.cpuRatio, failedRead.rssBytes], [1, 1_073_741_824]);
});

test("F3 S6 prefix maxima", () => {
  const calls: string[] = [];
  const result = sizePrefix([{ kind: "setup", command: "echo hi" }, { kind: "test", command: "echo hi" }], "/checkout", id => {
    calls.push(id.kind);
    return Array.from({ length: 3 }, (_, i) => ({ id: i, wallMs: 100 + i, cpuRatio: id.kind === "setup" ? 0.8 : 2.2, peakRssBytes: id.kind === "setup" ? 50 : 80 }));
  });
  assert.deepEqual(calls, ["setup", "test"]);
  assert.deepEqual([result.cpuRatio, result.rssBytes], [2.2, 80]);
  assert.deepEqual(sizePrefix([{ kind: "setup", command: "x" }], "/checkout", () => Array.from({ length: 3 }, (_, id) => ({ id, wallMs: id * 10, cpuRatio: 1, peakRssBytes: 5 }))), { cpuRatio: 1, rssBytes: 5, commands: [{ kind: "setup", command: "x" }] });
});

test("F3 S7 ceil at the boundary", () => {
  for (const ratio of [0.9, 1.1, 1.9]) {
    const sized = sizePrefix([{ kind: "test", command: "x" }], "/c", () => [ratio, ratio, ratio].map((cpuRatio, id) => ({ id, wallMs: 1, cpuRatio, peakRssBytes: 2.2 })));
    assert.equal(sized.cpuRatio, ratio);
    assert.equal(Math.max(1, Math.ceil(sized.cpuRatio)), ratio < 1 ? 1 : 2);
    assert.equal(sized.rssBytes, 3);
  }
});

test("F8 S7 combined cohorts retain newest-ten sizing and fallback constants", () => {
  const rows = Array.from({ length: 11 }, (_, id) => ({ id, wallMs: 10_000 - id, cpuRatio: id, peakRssBytes: id * 100, cohort: id % 2 ? "baseline" : "brokered" }));
  const sized = sizePrefix([{ kind: "test", command: "x" }], "/c", () => rows);
  assert.deepEqual([sized.cpuRatio, sized.rssBytes], [5.5, 550]);
  assert.deepEqual(sizePrefix([{ kind: "test", command: "x" }], "/c", () => []), {
    cpuRatio: DEFAULT_LEASE_CPU_RATIO, rssBytes: DEFAULT_LEASE_RSS_BYTES, commands: [{ kind: "test", command: "x" }],
  });
});

// T296 S6/S7/S15: history is supplied by the caller (the CLI merges the new profile table),
// and `kind` only seeds the first-run default when there is no history at all.
test("S6 profile-backed history sizes by p90 average cores and adds the rounded median duration", async () => {
  const { PROFILE_MIN_SAMPLES } = await import("../../src/lease/profile.ts");
  const history = () => [1, 2, 3].map((cpuRatio, id) => ({ id, wallMs: (id + 1) * 100, cpuRatio, peakRssBytes: cpuRatio * 1024 }));
  assert.equal(PROFILE_MIN_SAMPLES, 3);
  const sized = sizeExplicit("npm run build", "/checkout/a", history) as { width: number; rssBytes: number; estDurationMs?: number };
  assert.equal(sized.width, 3);
  assert.equal(sized.rssBytes, 2048);
  assert.equal(sized.estDurationMs, 200);
});

test("explicit profile width uses nearest-rank p90 average cores, not the median or peak cores", () => {
  const history = () => [
    { id: 1, wallMs: 100, cpuRatio: 0.2, peakRssBytes: 1_000 },
    { id: 2, wallMs: 100, cpuRatio: 0.4, peakRssBytes: 1_000 },
    { id: 3, wallMs: 100, cpuRatio: 1.2, peakRssBytes: 1_000 },
  ];
  const sized = sizeExplicit("npm run build", "/checkout/a", history);
  assert.equal(sized.width, 2, "ceil(p90([0.2, 0.4, 1.2])) is 2; median rounds to 1");
  assert.equal(sized.rssBytes, 1_000);
});

test("S7 no history and no kind keeps today's defaults with no duration estimate", async () => {
  const { PROFILE_MIN_SAMPLES } = await import("../../src/lease/profile.ts");
  assert.equal(PROFILE_MIN_SAMPLES, 3);
  const sized = sizeExplicit("npm run build", "/checkout/a", noHistory) as { width: number; rssBytes: number; estDurationMs?: number };
  assert.equal(sized.width, 1);
  assert.equal(sized.rssBytes, DEFAULT_LEASE_RSS_BYTES);
  assert.equal(sized.estDurationMs, undefined, "no history must not fabricate a zero duration");
});

test("S15 each kind seeds its first-run default; a profile always wins over a kind hint", async () => {
  const { KIND_DEFAULTS } = await import("../../src/lease/size.ts");
  const { PROFILE_MIN_SAMPLES } = await import("../../src/lease/profile.ts");
  assert.equal(PROFILE_MIN_SAMPLES, 3);
  const kinds = ["suite", "compile", "file", "install"] as const;
  for (const kind of kinds) {
    const expected = (KIND_DEFAULTS as Record<string, { width: number; rssBytes: number }>)[kind];
    assert.ok(expected, `${kind} default must exist`);
    const sized = sizeExplicit("npm run build", "/checkout/a", noHistory, kind) as { width: number; rssBytes: number };
    assert.deepEqual([sized.width, sized.rssBytes], [expected.width, expected.rssBytes], kind);
  }
  const withHistory = sizeExplicit("npm run build", "/checkout/a",
    () => [1, 2, 2].map((cpuRatio, id) => ({ id, wallMs: 100, cpuRatio, peakRssBytes: cpuRatio * 1024 })), "suite") as { width: number; rssBytes: number };
  assert.equal(withHistory.width, 2);
  assert.equal(withHistory.rssBytes, 2048);
});

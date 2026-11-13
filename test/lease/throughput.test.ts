import { test } from "node:test";
import assert from "node:assert/strict";
import { makeProject } from "../helpers/project.ts";

// F9 S1-S12, S14-S17: pure aggregation, formatting, and the store-to-report seam.
// Every throughput module is imported inside the test that needs it so a missing
// module fails that test instead of taking down the whole file.

const HOUR = 3_600_000;
const MINUTE = 60_000;
const DAY = 24 * HOUR;
const WINDOW = 14 * DAY;
const ASOF = 1_794_443_400_000; // 2026-11-12T00:30:00.000Z
const H0 = ASOF - 30 * MINUTE; // 2026-11-12T00:00:00.000Z
const WRAP_ASOF = 1_794_472_200_000; // 2026-11-12T08:30:00.000Z
const WRAP_START = 1_794_470_400_000; // 2026-11-12T08:00:00.000Z
const CHECKOUT = "/work/app";
const UNIT = "heavy commands completed per hour";

const gap = (claudeCounts: unknown = null) => [
  { runtime: "claude", coverage: "observed", counts: claudeCounts },
  { runtime: "codex", coverage: "unobserved", counts: null },
  { runtime: "opencode", coverage: "unobserved", counts: null },
  { runtime: "grok", coverage: "unobserved", counts: null },
];

let sequence = 0;
const nextId = (prefix: string) => `${prefix}-${++sequence}`;

function prefixRun(command: string, cohort: "baseline" | "brokered", over: Record<string, any> = {}): any {
  const id = over.id ?? nextId("run");
  const createdAt = over.createdAt ?? ASOF - 2 * HOUR;
  return {
    id,
    checkout: CHECKOUT,
    cohort,
    createdAt,
    concludedAt: createdAt + MINUTE,
    status: "done",
    leaseWaitMs: 0,
    leaseWaitStartedAt: null,
    prefixIdentities: JSON.stringify([`test: ${command}`]),
    loadAttributable: null,
    workerStartedAt: createdAt + 1,
    ...over,
  };
}

function sampleAt(command: string, cohort: "baseline" | "brokered", startedAt: number, endedAt: number, over: Record<string, any> = {}): any {
  return {
    checkout: CHECKOUT,
    kind: "test",
    command,
    cohort,
    runId: over.runId ?? nextId("sample-run"),
    startedAt,
    endedAt,
    wallMs: over.wallMs ?? Math.max(0, endedAt - startedAt),
    ...over,
  };
}

/** A complete sample: a usable one-second interval ending at endedAt. */
function qualificationSample(command: string, cohort: "baseline" | "brokered", endedAt: number): any {
  return sampleAt(command, cohort, endedAt - 1_000, endedAt, { wallMs: 1_000 });
}

async function aggregate(input: Record<string, any> = {}): Promise<any> {
  const { aggregateThroughput } = await import("../../src/lease/throughput.ts");
  return aggregateThroughput({
    asOf: ASOF,
    windowMs: WINDOW,
    minSamples: 0,
    runs: [],
    samples: [],
    leaseWaitRuns: [],
    session: null,
    coverage: gap(),
    ...input,
  });
}

function identityArm(report: any, command: string, cohort: "baseline" | "brokered", kind = "test"): any {
  const row = report.identities.find((item: any) => item.identity.kind === kind && item.identity.command === command);
  assert.ok(row, `identity ${kind}: ${command} should be present`);
  return row[cohort];
}

function busyHours(report: any, command: string, cohort: "baseline" | "brokered"): number {
  return identityArm(report, command, cohort).busyHours;
}

test("F9 S1 busy hours are the union of UTC clock hours per identity and cohort", async () => {
  const { BASELINE_MIN_SAMPLES, BASELINE_WINDOW_MS } = await import("../../src/lease/baseline.ts");
  assert.equal(BASELINE_MIN_SAMPLES, 5);
  assert.equal(BASELINE_WINDOW_MS, WINDOW);

  // Two runs of one identity in one UTC hour count once.
  const sameHour = await aggregate({
    runs: [
      prefixRun("probe", "brokered", { createdAt: H0 + 5 * MINUTE, concludedAt: H0 + 10 * MINUTE, workerStartedAt: null }),
      prefixRun("probe", "brokered", { createdAt: H0 + 20 * MINUTE, concludedAt: H0 + 25 * MINUTE, workerStartedAt: null }),
    ],
  });
  assert.equal(busyHours(sameHour, "probe", "brokered"), 1);

  // An interval spanning 23:30Z-00:10Z crosses two UTC hours.
  const spanning = await aggregate({
    runs: [prefixRun("probe", "brokered", { createdAt: ASOF - 3 * DAY })],
    samples: [sampleAt("probe", "brokered", ASOF - HOUR, ASOF - 20 * MINUTE)],
  });
  assert.equal(busyHours(spanning, "probe", "brokered"), 2);

  // An interval ending exactly on the hour boundary stays in one hour...
  const onBoundary = await aggregate({
    runs: [prefixRun("probe", "brokered", { createdAt: ASOF - 3 * DAY })],
    samples: [sampleAt("probe", "brokered", ASOF - 40 * MINUTE, H0)],
  });
  assert.equal(busyHours(onBoundary, "probe", "brokered"), 1);

  // ...and one ending a millisecond later enters the next hour.
  const pastBoundary = await aggregate({
    runs: [prefixRun("probe", "brokered", { createdAt: ASOF - 3 * DAY })],
    samples: [sampleAt("probe", "brokered", ASOF - 40 * MINUTE, H0 + 1)],
  });
  assert.equal(busyHours(pastBoundary, "probe", "brokered"), 2);

  // A sample and a lease-wait span in the same hour count once.
  const sampleAndWait = await aggregate({
    runs: [
      prefixRun("probe", "brokered", {
        createdAt: H0 + 10 * MINUTE,
        concludedAt: H0 + 20 * MINUTE,
        leaseWaitMs: 5 * MINUTE,
        workerStartedAt: H0 + 11 * MINUTE,
      }),
    ],
    samples: [sampleAt("probe", "brokered", H0, H0 + 5 * MINUTE)],
  });
  assert.equal(busyHours(sampleAndWait, "probe", "brokered"), 1);

  // The same hour occupied by both cohorts counts once in each cohort.
  const perCohort = await aggregate({
    runs: [prefixRun("probe", "baseline", { createdAt: ASOF - 3 * DAY }), prefixRun("probe", "brokered", { createdAt: ASOF - 3 * DAY })],
    samples: [
      sampleAt("probe", "baseline", H0, H0 + 5 * MINUTE),
      sampleAt("probe", "brokered", H0 + 5 * MINUTE, H0 + 10 * MINUTE),
    ],
  });
  assert.equal(busyHours(perCohort, "probe", "baseline"), 1);
  assert.equal(busyHours(perCohort, "probe", "brokered"), 1);

  // A zero-length interval still marks its hour.
  const zeroLength = await aggregate({
    runs: [prefixRun("probe", "brokered", { createdAt: ASOF - 3 * DAY })],
    samples: [sampleAt("probe", "brokered", H0 + 10 * MINUTE, H0 + 10 * MINUTE)],
  });
  assert.equal(busyHours(zeroLength, "probe", "brokered"), 1);

  // A non-finite bound and an interval with end before start are dropped.
  const badIntervals = await aggregate({
    runs: [prefixRun("probe", "brokered", { createdAt: ASOF - 3 * DAY })],
    samples: [
      sampleAt("probe", "brokered", Number.NaN, H0),
      sampleAt("probe", "brokered", Number.POSITIVE_INFINITY, H0),
      sampleAt("probe", "brokered", H0 + 10 * MINUTE, H0),
    ],
  });
  assert.equal(busyHours(badIntervals, "probe", "brokered"), 0);

  // The hour grid must not depend on the host timezone.
  const rows = {
    runs: [prefixRun("probe", "brokered", { createdAt: ASOF - 3 * DAY })],
    samples: [sampleAt("probe", "brokered", ASOF - HOUR, ASOF - 20 * MINUTE)],
  };
  const savedTz = process.env.TZ;
  try {
    delete process.env.TZ;
    const utc = await aggregate(rows);
    process.env.TZ = "Pacific/Kiritimati";
    const kiritimati = await aggregate(rows);
    assert.deepEqual(
      utc.identities.map((item: any) => [item.identity.command, item.baseline.busyHours, item.brokered.busyHours]),
      kiritimati.identities.map((item: any) => [item.identity.command, item.baseline.busyHours, item.brokered.busyHours]),
    );
  } finally {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  }
});

test("F9 S2 an in-flight wait adds hours but no completion, terminal run, or failure", async () => {
  const inflight = prefixRun("probe", "brokered", {
    id: "inflight",
    createdAt: ASOF - 2 * HOUR,
    concludedAt: null,
    status: "running",
    workerStartedAt: ASOF - 2 * HOUR + 1,
    leaseWaitStartedAt: ASOF - 90 * MINUTE,
  });
  const report = await aggregate({
    minSamples: 1,
    runs: [inflight],
    samples: [
      qualificationSample("probe", "baseline", ASOF - 2 * DAY),
      sampleAt("probe", "brokered", H0, H0 + 5 * MINUTE, { runId: "inflight", wallMs: 1_234 }),
    ],
  });
  const brokered = identityArm(report, "probe", "brokered");
  assert.equal(brokered.busyHours, 2, "23:00 and 00:00 UTC hours are occupied through asOf");
  assert.equal(brokered.completions, 0);
  assert.equal(brokered.terminalRuns, 0);
  assert.equal(brokered.loadAttributableFailures, 0);
  assert.equal(brokered.samples, 1, "the imported sample still counts toward the floor");
  assert.equal(brokered.medianWallMs, 1_234);
});

test("F9 S3 session arms use [startedAt, asOf], keep zero rows, and sum qualifying arms", async () => {
  const sessionStart = ASOF - 20 * DAY;
  const alphaSampleEnd = ASOF - DAY + 10 * MINUTE;
  const deltaSampleEnd = ASOF - 3 * DAY + 10 * MINUTE;
  const report = await aggregate({
    minSamples: 5,
    session: { id: 42, startedAt: sessionStart },
    runs: [
      // Identity alpha has session activity before the 14-day comparison window.
      prefixRun("alpha", "baseline", {
        createdAt: sessionStart + HOUR,
        concludedAt: sessionStart + HOUR + 10 * MINUTE,
        workerStartedAt: null,
      }),
      prefixRun("alpha", "brokered", {
        createdAt: sessionStart + 3 * HOUR,
        concludedAt: sessionStart + 3 * HOUR + 10 * MINUTE,
        workerStartedAt: null,
      }),
      prefixRun("alpha", "brokered", {
        createdAt: sessionStart + 5 * HOUR,
        concludedAt: sessionStart + 5 * HOUR + 10 * MINUTE,
        workerStartedAt: null,
      }),
      prefixRun("alpha", "brokered", {
        createdAt: sessionStart + 7 * HOUR,
        concludedAt: sessionStart + 7 * HOUR + 10 * MINUTE,
        status: "error",
        loadAttributable: true,
        workerStartedAt: sessionStart + 7 * HOUR + 1,
      }),
      // Identity delta has different per-identity rates, so a mean would differ from the sum.
      prefixRun("delta", "baseline", {
        createdAt: sessionStart + 9 * HOUR,
        concludedAt: sessionStart + 10 * HOUR + 30 * MINUTE,
        status: "error",
        workerStartedAt: null,
      }),
      prefixRun("delta", "brokered", {
        createdAt: sessionStart + 13 * HOUR,
        concludedAt: sessionStart + 15 * HOUR,
        workerStartedAt: null,
      }),
      // Identity beta is under the floor and must vanish from the session arms and sums.
      prefixRun("beta", "baseline", { createdAt: sessionStart + HOUR, concludedAt: sessionStart + HOUR + MINUTE }),
      prefixRun("beta", "baseline", { createdAt: sessionStart + 2 * HOUR, concludedAt: sessionStart + 2 * HOUR + MINUTE }),
    ],
    samples: [
      // Five complete samples per cohort qualify alpha and delta in the 14-day window.
      ...Array.from({ length: 5 }, () => qualificationSample("alpha", "baseline", alphaSampleEnd)),
      ...Array.from({ length: 5 }, () => qualificationSample("alpha", "brokered", alphaSampleEnd)),
      ...Array.from({ length: 5 }, () => qualificationSample("delta", "baseline", deltaSampleEnd)),
      ...Array.from({ length: 5 }, () => qualificationSample("delta", "brokered", deltaSampleEnd)),
      // Four baseline samples and no brokered samples leave beta unqualified.
      ...Array.from({ length: 4 }, () => qualificationSample("beta", "baseline", ASOF - 5 * DAY + 10 * MINUTE)),
    ],
  });

  // Each cohort also gains the sample hours (alpha: ASOF - 1d, delta: ASOF - 3d).
  assert.deepEqual(report.session.completions, { baseline: 1, brokered: 3 });
  assert.deepEqual(report.session.busyHours, { baseline: 5, brokered: 7 });
  assert.equal(report.session.completionsPerBusyHour.baseline, 1 / 5);
  assert.ok(Math.abs(report.session.completionsPerBusyHour.brokered - 3 / 7) < 1e-9);
  assert.deepEqual(report.session.loadAttributableFailures, { baseline: 0, brokered: 1 });

  const sessionCommands = report.session.identities.map((row: any) => row.identity.command);
  assert.deepEqual(sessionCommands, ["alpha", "delta"]);
  assert.deepEqual(
    report.identities.map((row: any) => row.identity.command),
    sessionCommands,
    "session identities repeat the 14-day identity order",
  );
  assert.equal(report.session.identities.some((row: any) => row.identity.command === "beta"), false);

  const sum = (cohort: "baseline" | "brokered", field: string) =>
    report.session.identities.reduce((total: number, row: any) => total + row[cohort][field], 0);
  for (const field of ["completions", "busyHours", "loadAttributableFailures"]) {
    assert.equal(report.session[field].baseline, sum("baseline", field));
    assert.equal(report.session[field].brokered, sum("brokered", field));
  }

  // A qualifying identity with no session activity is still listed with zeros.
  const quietStart = ASOF - 2 * DAY;
  const quiet = await aggregate({
    minSamples: 1,
    session: { id: 43, startedAt: quietStart },
    samples: [
      qualificationSample("gamma", "baseline", ASOF - 3 * DAY + 10 * MINUTE),
      qualificationSample("gamma", "brokered", ASOF - 3 * DAY + 10 * MINUTE),
    ],
  });
  assert.deepEqual(quiet.identities.map((row: any) => row.identity.command), ["gamma"]);
  assert.deepEqual(quiet.session.completions, { baseline: 0, brokered: 0 });
  assert.deepEqual(quiet.session.busyHours, { baseline: 0, brokered: 0 });
  assert.deepEqual(quiet.session.identities, [{
    identity: { checkout: CHECKOUT, kind: "test", command: "gamma" },
    baseline: { completions: 0, busyHours: 0, loadAttributableFailures: 0 },
    brokered: { completions: 0, busyHours: 0, loadAttributableFailures: 0 },
  }]);
});

test("F9 S4 session lease wait uses leaseWaitRuns once per run and counts no-prefix waits", async () => {
  const start = 1_700_000_000_000;

  const multiIdentity = prefixRun("alpha", "brokered", {
    id: "multi",
    prefixIdentities: JSON.stringify(["test: alpha", "prepare: build"]),
    createdAt: start,
    concludedAt: start + 10_000,
    leaseWaitMs: 10_000,
    workerStartedAt: start + 1,
  });
  const multiReport = await aggregate({
    asOf: start + 20_000,
    runs: [multiIdentity],
    leaseWaitRuns: [multiIdentity],
    session: { id: 1, startedAt: start },
  });
  assert.equal(multiReport.session.leaseWaitMs, 10_000, "a multi-identity prefix wait counts once");

  const unqualified = prefixRun("underfilled", "brokered", {
    id: "unqualified",
    createdAt: start,
    concludedAt: start + 5_000,
    leaseWaitMs: 5_000,
    workerStartedAt: start + 1,
  });
  const unqualifiedReport = await aggregate({
    asOf: start + 20_000,
    minSamples: 5,
    runs: [unqualified],
    leaseWaitRuns: [unqualified],
    session: { id: 1, startedAt: start },
  });
  assert.equal(unqualifiedReport.session.leaseWaitMs, 5_000);
  assert.deepEqual(unqualifiedReport.identities, []);

  const noPrefix = prefixRun("unused", "brokered", {
    id: "no-prefix",
    prefixIdentities: null,
    createdAt: start,
    concludedAt: start + 20_000,
    leaseWaitMs: 18_000,
    workerStartedAt: start + 1,
  });
  const noPrefixReport = await aggregate({
    asOf: start + 20_000,
    runs: [],
    leaseWaitRuns: [noPrefix],
    session: { id: 1, startedAt: start },
  });
  assert.equal(noPrefixReport.session.leaseWaitMs, 18_000);
  assert.deepEqual(noPrefixReport.identities, []);

  const fallbackOnly = prefixRun("alpha", "brokered", {
    id: "fallback-only",
    createdAt: start + HOUR,
    concludedAt: start + HOUR + 10 * MINUTE,
    workerStartedAt: null,
  });
  const fallbackReport = await aggregate({
    asOf: start + 2 * HOUR,
    runs: [fallbackOnly],
    leaseWaitRuns: [fallbackOnly],
    session: { id: 1, startedAt: start },
  });
  assert.equal(fallbackReport.session.leaseWaitMs, 0, "the fallback execution span is not lease wait");
  assert.equal(identityArm(fallbackReport, "alpha", "brokered").busyHours > 0, true);

  // A stopped run keeps both the accumulated and open wait columns describing the same time.
  const stopped = prefixRun("alpha", "brokered", {
    id: "stopped-union",
    createdAt: start,
    concludedAt: start + 10_000,
    status: "stopped",
    leaseWaitMs: 10_000,
    leaseWaitStartedAt: start + 6_000,
    workerStartedAt: start + 1,
  });
  const stoppedReport = await aggregate({
    asOf: start + 20_000,
    runs: [stopped],
    leaseWaitRuns: [stopped],
    session: { id: 1, startedAt: start },
  });
  assert.equal(stoppedReport.session.leaseWaitMs, 10_000, "the closed and open spans overlap and count once, not 14000");
});

test("F9 S4 a stored no-prefix wait reaches reportThroughput without creating an identity", async () => {
  const project = makeProject();
  try {
    const startedAt = ASOF - HOUR;
    const sessionId = project.store.session.start({ mainSha: "f9-s4", startedAt });
    project.store.insertRun({
      id: "f9-s4-no-prefix",
      role: "explorer",
      requested_tier: "free-cloud",
      label: "",
      tags: {},
      brief_path: "",
      checkout: project.root,
      cwd: project.root,
      timeout_s: 60,
      created_at: ASOF - 30 * MINUTE,
      concluded_at: ASOF - 20 * MINUTE,
      status: "done",
      lease_wait_ms: 18_000,
      prefix_identities: null,
    });
    const { reportThroughput } = await import("../../src/lease/throughput.ts");
    const report = reportThroughput({ store: project.store, now: () => ASOF }, { id: sessionId, startedAt });
    assert.equal(report.session.leaseWaitMs, 18_000);
    assert.deepEqual(report.identities, []);
    assert.deepEqual(report.session.identities, []);
  } finally {
    project.store.close();
  }
});

test("F9 S5 fallback hours apply only to unhosted terminal runs and malformed rows do not fail the report", async () => {
  const fallback = await aggregate({
    runs: [prefixRun("probe", "brokered", { createdAt: H0, concludedAt: H0 + 10 * MINUTE, workerStartedAt: null })],
  });
  assert.equal(busyHours(fallback, "probe", "brokered"), 1);

  const hosted = await aggregate({
    runs: [prefixRun("probe", "brokered", { createdAt: H0, concludedAt: H0 + 10 * MINUTE, workerStartedAt: H0 + 1 })],
  });
  assert.equal(busyHours(hosted, "probe", "brokered"), 0);

  const malformed = await aggregate({
    runs: [
      prefixRun("probe", "brokered", { prefixIdentities: "{not json", createdAt: H0, concludedAt: H0 + 10 * MINUTE, workerStartedAt: null }),
      prefixRun("other", "brokered", { createdAt: Number.NaN, concludedAt: H0 + 10 * MINUTE, workerStartedAt: null }),
      prefixRun("other-two", "brokered", { createdAt: H0, concludedAt: Number.POSITIVE_INFINITY, workerStartedAt: null }),
    ],
  });
  assert.equal("error" in malformed, false, "malformed rows do not turn the report into the error variant");
  assert.equal(identityArm(malformed, "other", "brokered").busyHours, 0);
  assert.equal(identityArm(malformed, "other-two", "brokered").busyHours, 0);
});

test("F9 S6 arm medians, rates, and null-versus-zero boundaries", async () => {
  const oddEven = await aggregate({
    runs: [prefixRun("probe", "baseline", { createdAt: ASOF - 3 * DAY }), prefixRun("probe", "brokered", { createdAt: ASOF - 3 * DAY })],
    samples: [
      sampleAt("probe", "baseline", ASOF - 2 * DAY - 1_000, ASOF - 2 * DAY, { wallMs: 3 }),
      sampleAt("probe", "baseline", ASOF - 2 * DAY - 1_000, ASOF - 2 * DAY, { wallMs: 1 }),
      sampleAt("probe", "baseline", ASOF - 2 * DAY - 1_000, ASOF - 2 * DAY, { wallMs: 2 }),
      sampleAt("probe", "brokered", ASOF - 2 * DAY - 1_000, ASOF - 2 * DAY, { wallMs: 1 }),
      sampleAt("probe", "brokered", ASOF - 2 * DAY - 1_000, ASOF - 2 * DAY, { wallMs: 2 }),
      sampleAt("probe", "brokered", ASOF - 2 * DAY - 1_000, ASOF - 2 * DAY, { wallMs: 3 }),
      sampleAt("probe", "brokered", ASOF - 2 * DAY - 1_000, ASOF - 2 * DAY, { wallMs: 4 }),
    ],
  });
  assert.equal(identityArm(oddEven, "probe", "baseline").medianWallMs, 2);
  assert.equal(identityArm(oddEven, "probe", "brokered").medianWallMs, 2.5);

  const withWait = await aggregate({
    runs: [
      prefixRun("probe", "brokered", {
        id: "run-wait",
        createdAt: H0,
        concludedAt: H0 + MINUTE,
        leaseWaitMs: 50_000,
        workerStartedAt: H0 + 1,
      }),
    ],
    samples: [sampleAt("probe", "brokered", H0, H0 + 1_000, { wallMs: 1_000, runId: "run-wait" })],
  });
  assert.equal(identityArm(withWait, "probe", "brokered").medianWallMs, 1_000, "lease wait is not added to wall time");

  const armed = identityArm(withWait, "probe", "brokered");
  assert.deepEqual(Object.keys(armed).sort(), [
    "busyHours",
    "cohort",
    "completions",
    "completionsPerBusyHour",
    "loadAttributableFailures",
    "loadFailureRate",
    "medianWallMs",
    "samples",
    "terminalRuns",
  ]);

  const zeroHours = await aggregate({
    runs: [
      prefixRun("probe", "baseline", { createdAt: ASOF - 3 * DAY, concludedAt: null, status: "running" }),
      prefixRun("probe", "brokered", { createdAt: ASOF - 3 * DAY, concludedAt: null, status: "running" }),
    ],
  });
  const zeroHoursBrokered = identityArm(zeroHours, "probe", "brokered");
  assert.equal(zeroHoursBrokered.busyHours, 0);
  assert.equal(zeroHoursBrokered.completionsPerBusyHour, null);
  assert.equal(zeroHoursBrokered.terminalRuns, 0);
  assert.equal(zeroHoursBrokered.loadFailureRate, null);

  const measuredZero = await aggregate({
    runs: [prefixRun("probe", "brokered", { createdAt: ASOF - 3 * DAY, concludedAt: ASOF - 3 * DAY + MINUTE, workerStartedAt: ASOF - 3 * DAY + 1 })],
  });
  const measuredZeroArm = identityArm(measuredZero, "probe", "brokered");
  assert.equal(measuredZeroArm.terminalRuns, 1);
  assert.equal(measuredZeroArm.loadAttributableFailures, 0);
  assert.equal(measuredZeroArm.loadFailureRate, 0);

  // A non-done terminal run with no worker host still marks its fallback hour:
  // zero completions over one busy hour is a measured zero, not an unknown rate.
  const measuredZeroRate = await aggregate({
    runs: [prefixRun("probe", "brokered", {
      createdAt: ASOF - 3 * DAY,
      concludedAt: ASOF - 3 * DAY + MINUTE,
      status: "error",
      loadAttributable: false,
      workerStartedAt: null,
    })],
  });
  const measuredZeroRateArm = identityArm(measuredZeroRate, "probe", "brokered");
  assert.equal(measuredZeroRateArm.completions, 0);
  assert.equal(measuredZeroRateArm.busyHours, 1);
  assert.equal(measuredZeroRateArm.completionsPerBusyHour, 0);
});

test("F9 S7 tagged failures without samples stay in the denominator and run ids count once per identity", async () => {
  const tagged = await aggregate({
    runs: [
      prefixRun("probe", "brokered", {
        createdAt: ASOF - 3 * DAY,
        concludedAt: ASOF - 3 * DAY + MINUTE,
        status: "error",
        loadAttributable: true,
        workerStartedAt: ASOF - 3 * DAY + 1,
      }),
    ],
  });
  const taggedArm = identityArm(tagged, "probe", "brokered");
  assert.equal(taggedArm.samples, 0);
  assert.equal(taggedArm.terminalRuns, 1);
  assert.equal(taggedArm.loadAttributableFailures, 1);
  assert.deepEqual([taggedArm.completions, taggedArm.loadFailureRate], [0, 1]);

  const done = await aggregate({
    runs: [prefixRun("probe", "brokered", { createdAt: ASOF - 3 * DAY, concludedAt: ASOF - 3 * DAY + MINUTE })],
  });
  const doneArm = identityArm(done, "probe", "brokered");
  assert.equal(doneArm.completions, 1);
  assert.equal(doneArm.loadAttributableFailures, 0);
  assert.equal(doneArm.loadFailureRate, 0);

  const repeated = prefixRun("probe", "brokered", {
    id: "repeated",
    prefixIdentities: JSON.stringify(["test: probe", "test: probe"]),
    createdAt: ASOF - 3 * DAY,
    concludedAt: ASOF - 3 * DAY + MINUTE,
  });
  const repeatedReport = await aggregate({ runs: [repeated, repeated] });
  assert.equal(identityArm(repeatedReport, "probe", "brokered").completions, 1);

  const distinct = await aggregate({
    runs: [
      prefixRun("probe", "brokered", {
        id: "distinct",
        prefixIdentities: JSON.stringify(["test: probe", "prepare: build"]),
        createdAt: ASOF - 3 * DAY,
        concludedAt: ASOF - 3 * DAY + MINUTE,
      }),
    ],
  });
  assert.equal(identityArm(distinct, "probe", "brokered").completions, 1);
  assert.equal(identityArm(distinct, "build", "brokered", "prepare").completions, 1);
  const build = distinct.identities.find((row: any) => row.identity.command === "build");
  assert.equal(build.identity.kind, "prepare");
});

test("F9 S8 the aggregate is summed completions over summed busy hours and carries a comparison token", async () => {
  const baselineRows = [
    prefixRun("alpha", "baseline", { createdAt: H0 + 5 * MINUTE, concludedAt: H0 + 10 * MINUTE, workerStartedAt: null }),
    prefixRun("alpha", "baseline", { createdAt: H0 + 20 * MINUTE, concludedAt: H0 + 25 * MINUTE, workerStartedAt: null }),
    prefixRun("beta", "baseline", { createdAt: H0 - 24 * HOUR + 2 * HOUR, concludedAt: H0 - 24 * HOUR + 5 * HOUR, workerStartedAt: null }),
    prefixRun("beta", "baseline", { createdAt: H0 - 24 * HOUR + 2 * HOUR + 10 * MINUTE, concludedAt: H0 - 24 * HOUR + 2 * HOUR + 20 * MINUTE, workerStartedAt: null }),
  ];
  const equalReport = await aggregate({
    runs: [
      ...baselineRows,
      prefixRun("alpha", "brokered", { createdAt: H0 + 5 * MINUTE, concludedAt: H0 + 10 * MINUTE, workerStartedAt: null }),
      prefixRun("alpha", "brokered", { createdAt: H0 + 20 * MINUTE, concludedAt: H0 + 25 * MINUTE, workerStartedAt: null }),
      prefixRun("beta", "brokered", { createdAt: H0 - 24 * HOUR + 2 * HOUR, concludedAt: H0 - 24 * HOUR + 5 * HOUR, workerStartedAt: null }),
      prefixRun("beta", "brokered", { createdAt: H0 - 24 * HOUR + 2 * HOUR + 10 * MINUTE, concludedAt: H0 - 24 * HOUR + 2 * HOUR + 20 * MINUTE, workerStartedAt: null }),
    ],
  });
  assert.equal(equalReport.aggregate.baseline, 1, "2/1 plus 2/3 is 4/4, not the mean of the arm rates");
  assert.equal(equalReport.aggregate.brokered, 1);
  assert.equal(equalReport.aggregate.comparison, "brokered_gte_baseline");

  const lessReport = await aggregate({
    runs: [
      ...baselineRows,
      prefixRun("alpha", "brokered", { createdAt: H0 - 24 * HOUR + 2 * HOUR, concludedAt: H0 - 24 * HOUR + 6 * HOUR, workerStartedAt: null }),
    ],
  });
  assert.equal(lessReport.aggregate.baseline, 1);
  assert.equal(lessReport.aggregate.brokered, 0.25);
  assert.equal(lessReport.aggregate.comparison, "brokered_lt_baseline");

  const unknownReport = await aggregate({
    runs: [
      prefixRun("probe", "baseline", { createdAt: ASOF - 3 * DAY, concludedAt: ASOF - 3 * DAY + MINUTE, workerStartedAt: ASOF - 3 * DAY + 1 }),
      prefixRun("probe", "brokered", { createdAt: ASOF - 3 * DAY, concludedAt: ASOF - 3 * DAY + MINUTE, workerStartedAt: ASOF - 3 * DAY + 1 }),
    ],
  });
  assert.deepEqual(unknownReport.aggregate, { baseline: null, brokered: null, comparison: "unknown" });
});

test("F9 S9 five samples in both cohorts qualify; an omitted identity keeps its reason and leaves both aggregates", async () => {
  const sessionStart = ASOF - HOUR;
  const control = await aggregate({
    minSamples: 5,
    session: { id: 7, startedAt: sessionStart },
    runs: [
      prefixRun("qualified", "baseline", { createdAt: ASOF - 2 * HOUR, concludedAt: ASOF - 2 * HOUR + 10 * MINUTE, workerStartedAt: null }),
      prefixRun("qualified", "brokered", { createdAt: ASOF - 2 * HOUR, concludedAt: ASOF - 2 * HOUR + 10 * MINUTE, workerStartedAt: null }),
      prefixRun("qualified", "baseline", { createdAt: ASOF - 30 * MINUTE, concludedAt: ASOF - 20 * MINUTE, workerStartedAt: null }),
      prefixRun("qualified", "brokered", { createdAt: ASOF - 30 * MINUTE, concludedAt: ASOF - 20 * MINUTE, workerStartedAt: null }),
    ],
    samples: [
      ...Array.from({ length: 5 }, (_, index) => qualificationSample("qualified", "baseline", ASOF - (index + 1) * MINUTE)),
      ...Array.from({ length: 5 }, (_, index) => qualificationSample("qualified", "brokered", ASOF - (index + 1) * MINUTE)),
    ],
  });

  const omittedRuns = [
    prefixRun("underfilled", "baseline", { createdAt: ASOF - 2 * HOUR, concludedAt: ASOF - 2 * HOUR + 10 * MINUTE, workerStartedAt: null }),
    ...Array.from({ length: 20 }, (_, index) =>
      prefixRun("underfilled", "brokered", {
        createdAt: sessionStart + index * MINUTE,
        concludedAt: sessionStart + index * MINUTE + MINUTE,
        workerStartedAt: null,
      })),
  ];
  const withOmitted = await aggregate({
    minSamples: 5,
    session: { id: 7, startedAt: sessionStart },
    runs: [
      ...controlInput(control).runs,
      ...omittedRuns,
    ],
    samples: [
      ...controlInput(control).samples,
      ...Array.from({ length: 5 }, (_, index) => qualificationSample("underfilled", "baseline", ASOF - (index + 10) * MINUTE)),
      ...Array.from({ length: 4 }, (_, index) => qualificationSample("underfilled", "brokered", ASOF - (index + 10) * MINUTE)),
    ],
  });

  assert.deepEqual(withOmitted.aggregate, control.aggregate);
  assert.deepEqual(withOmitted.session.completions, control.session.completions);
  assert.deepEqual(withOmitted.session.busyHours, control.session.busyHours);
  assert.deepEqual(withOmitted.session.loadAttributableFailures, control.session.loadAttributableFailures);
  assert.deepEqual(withOmitted.omitted, [{
    identity: { checkout: CHECKOUT, kind: "test", command: "underfilled" },
    reason: "omitted: baseline 5/5, brokered 4/5 complete samples in the 14-day window",
    baselineSamples: 5,
    brokeredSamples: 4,
  }]);
  assert.equal(withOmitted.identities.some((row: any) => row.identity.command === "underfilled"), false);
  assert.equal(withOmitted.session.identities.some((row: any) => row.identity.command === "underfilled"), false);
});

test("F9 S9 a pre-window session run does not create an omitted identity", async () => {
  const windowStart = ASOF - WINDOW;
  const oldRun = prefixRun("old-only", "baseline", {
    createdAt: windowStart - 2 * HOUR,
    concludedAt: windowStart - HOUR,
  });
  const report = await aggregate({
    minSamples: 5,
    session: { id: 8, startedAt: windowStart - 2 * DAY },
    runs: [oldRun],
  });

  assert.deepEqual(report.omitted, []);
  assert.deepEqual(report.identities, []);
  assert.deepEqual(report.session.identities, []);
});

// Reuse the control rows by rebuilding them with the same shape the fixture used.
function controlInput(_report: any): { runs: any[]; samples: any[] } {
  return {
    runs: [
      prefixRun("qualified", "baseline", { createdAt: ASOF - 2 * HOUR, concludedAt: ASOF - 2 * HOUR + 10 * MINUTE, workerStartedAt: null }),
      prefixRun("qualified", "brokered", { createdAt: ASOF - 2 * HOUR, concludedAt: ASOF - 2 * HOUR + 10 * MINUTE, workerStartedAt: null }),
      prefixRun("qualified", "baseline", { createdAt: ASOF - 30 * MINUTE, concludedAt: ASOF - 20 * MINUTE, workerStartedAt: null }),
      prefixRun("qualified", "brokered", { createdAt: ASOF - 30 * MINUTE, concludedAt: ASOF - 20 * MINUTE, workerStartedAt: null }),
    ],
    samples: [
      ...Array.from({ length: 5 }, (_, index) => qualificationSample("qualified", "baseline", ASOF - (index + 1) * MINUTE)),
      ...Array.from({ length: 5 }, (_, index) => qualificationSample("qualified", "brokered", ASOF - (index + 1) * MINUTE)),
    ],
  };
}

test("F9 S10 empty inputs return the success variant with the full key set", async () => {
  const coverageRows = gap({ denied: 0, granted: 0, passed: 0, refused: 0 });
  const report = await aggregate({ minSamples: 5, coverage: coverageRows });
  assert.equal("error" in report, false);
  assert.deepEqual(Object.keys(report).sort(), [
    "aggregate",
    "asOf",
    "coverage",
    "hourAlignment",
    "identities",
    "minSamples",
    "omitted",
    "session",
    "unit",
    "windowMs",
    "windowStart",
  ]);
  assert.equal(report.unit, UNIT);
  assert.equal(report.hourAlignment, "utc");
  assert.equal(report.asOf, ASOF);
  assert.equal(report.windowStart, ASOF - WINDOW);
  assert.equal(report.windowMs, WINDOW);
  assert.equal(report.minSamples, 5);
  assert.deepEqual(report.identities, []);
  assert.deepEqual(report.omitted, []);
  assert.deepEqual(report.aggregate, { baseline: null, brokered: null, comparison: "unknown" });
  assert.equal(report.session, null);
  assert.deepEqual(report.coverage, coverageRows);

  // The orchestrator over a fresh checkout database must return the same shape.
  const project = makeProject();
  try {
    const { reportThroughput } = await import("../../src/lease/throughput.ts");
    const fromStore = reportThroughput({ store: project.store, now: () => ASOF }, null);
    assert.equal("error" in fromStore, false);
    assert.deepEqual(Object.keys(fromStore).sort(), Object.keys(report).sort());
    assert.equal(fromStore.asOf, ASOF);
    assert.equal(fromStore.windowStart, ASOF - WINDOW);
    assert.deepEqual(fromStore.identities, []);
    assert.deepEqual(fromStore.omitted, []);
    assert.deepEqual(fromStore.aggregate, { baseline: null, brokered: null, comparison: "unknown" });
    assert.equal(fromStore.session, null);
    assert.deepEqual(fromStore.coverage, gap(null));
  } finally {
    project.store.close();
  }
});

test("F9 S11 coverage passes through in fixed order and is not invented for a null session", async () => {
  const zero = gap({ denied: 0, granted: 0, passed: 0, refused: 0 });
  const passedThrough = await aggregate({ session: null, coverage: zero });
  assert.deepEqual(passedThrough.coverage, zero);
  assert.equal(passedThrough.coverage[0].runtime, "claude");
  assert.equal(passedThrough.coverage[0].coverage, "observed");
  assert.deepEqual(passedThrough.coverage[0].counts, { denied: 0, granted: 0, passed: 0, refused: 0 });
  assert.deepEqual(passedThrough.coverage.slice(1).map((row: any) => [row.runtime, row.coverage, row.counts]), [
    ["codex", "unobserved", null],
    ["opencode", "unobserved", null],
    ["grok", "unobserved", null],
  ]);

  const nullClaude = gap(null);
  const nullReport = await aggregate({ session: null, coverage: nullClaude });
  assert.equal(nullReport.coverage[0].counts, null);
  assert.deepEqual(nullReport.coverage, nullClaude);

  const project = makeProject();
  try {
    const startedAt = ASOF - HOUR;
    const sessionId = project.store.session.start({ mainSha: "f9-s11", startedAt });
    project.store.bypassEvents.append({
      at: startedAt + MINUTE,
      runtime: "claude",
      outcome: "denied",
      checkout: project.root,
      command: "not a qualifying identity",
      sessionId,
    });
    project.store.bypassEvents.append({
      at: startedAt + 2 * MINUTE,
      runtime: "claude",
      outcome: "passed",
      checkout: project.root,
      command: "not a qualifying identity",
      sessionId,
    });
    project.store.bypassEvents.append({
      at: startedAt + 3 * MINUTE,
      runtime: "claude",
      outcome: "passed",
      checkout: project.root,
      command: "also not a qualifying identity",
      sessionId,
    });
    const { reportThroughput } = await import("../../src/lease/throughput.ts");
    const report = reportThroughput({ store: project.store, now: () => ASOF }, { id: sessionId, startedAt });
    assert.deepEqual(report.coverage[0], {
      runtime: "claude",
      coverage: "observed",
      counts: { denied: 1, granted: 0, passed: 2, refused: 0 },
    });
    assert.deepEqual(report.coverage.slice(1), [
      { runtime: "codex", coverage: "unobserved", counts: null },
      { runtime: "opencode", coverage: "unobserved", counts: null },
      { runtime: "grok", coverage: "unobserved", counts: null },
    ]);

    // With no open marker, the orchestrator must not query bypass events at all.
    const realCounts = project.store.bypassEvents.counts;
    let counted = false;
    project.store.bypassEvents.counts = () => { counted = true; throw new Error("bypass events must not be read"); };
    try {
      const noSession = reportThroughput({ store: project.store, now: () => ASOF }, null);
      assert.equal("error" in noSession, false);
      assert.equal(noSession.coverage[0].counts, null);
      assert.deepEqual(noSession.coverage, gap(null));
      assert.equal(counted, false);
    } finally {
      project.store.bypassEvents.counts = realCounts;
    }
  } finally {
    project.store.close();
  }
});

test("F9 S12 a thrown load or bypass read is the error variant and nothing else", async () => {
  const { reportThroughput } = await import("../../src/lease/throughput.ts");
  const loadFailure = reportThroughput({
    store: { throughput: { load: () => { throw new Error("load failed"); } } },
    now: () => ASOF,
  }, null);
  assert.deepEqual(loadFailure, { unit: UNIT, error: "load failed" });
  assert.deepEqual(Object.keys(loadFailure).sort(), ["error", "unit"]);

  const bypassFailure = reportThroughput({
    store: {
      throughput: { load: () => ({ runs: [], samples: [], leaseWaitRuns: [] }) },
      bypassEvents: { counts: () => { throw new Error("bypass coverage read failed"); } },
    },
    now: () => ASOF,
  }, { id: 1, startedAt: ASOF - HOUR });
  assert.deepEqual(bypassFailure, { unit: UNIT, error: "bypass coverage read failed" });
  assert.deepEqual(Object.keys(bypassFailure).sort(), ["error", "unit"]);
});

function wrapArm(cohort: "baseline" | "brokered", over: Record<string, any> = {}): any {
  return {
    cohort,
    samples: 0,
    medianWallMs: null,
    completions: 0,
    busyHours: 0,
    completionsPerBusyHour: null,
    terminalRuns: 0,
    loadAttributableFailures: 0,
    loadFailureRate: null,
    ...over,
  };
}

function wrappedReport(over: Record<string, any> = {}): any {
  return {
    unit: UNIT,
    hourAlignment: "utc",
    asOf: WRAP_ASOF,
    windowStart: WRAP_ASOF - WINDOW,
    windowMs: WINDOW,
    minSamples: 5,
    aggregate: { baseline: 1.2, brokered: 1.5, comparison: "brokered_gte_baseline" },
    identities: [{
      identity: { checkout: CHECKOUT, kind: "test", command: "npm run test:quiet" },
      baseline: wrapArm("baseline", {
        samples: 8,
        medianWallMs: 42_000,
        completions: 6,
        busyHours: 5,
        completionsPerBusyHour: 1.2,
        terminalRuns: 8,
        loadAttributableFailures: 2,
        loadFailureRate: 0.25,
      }),
      brokered: wrapArm("brokered", {
        samples: 7,
        medianWallMs: 35_000,
        completions: 6,
        busyHours: 4,
        completionsPerBusyHour: 1.5,
        terminalRuns: 7,
        loadAttributableFailures: 0,
        loadFailureRate: 0,
      }),
    }],
    omitted: [],
    session: null,
    coverage: gap(null),
    ...over,
  };
}

const QUALIFIED_WRAP = "## Throughput\n\n"
  + "Unit: heavy commands completed per hour\n"
  + "Hours: UTC\n"
  + "Window: 2026-10-29T08:30:00.000Z to 2026-11-12T08:30:00.000Z\n\n"
  + "Aggregate: baseline 1.2, brokered 1.5 (brokered_gte_baseline)\n\n"
  + "### test: npm run test:quiet (/work/app)\n"
  + "- baseline: samples 8, median wall 42000 ms, load-failure 2/8, completions per busy hour 6/5 = 1.2\n"
  + "- brokered: samples 7, median wall 35000 ms, load-failure 0/7, completions per busy hour 6/4 = 1.5\n\n"
  + "Omitted:\n"
  + "- prepare: npm run prepare (/work/app): omitted: baseline 4/5, brokered 5/5 complete samples in the 14-day window\n\n"
  + "### This session\n"
  + "Marker started: 2026-11-12T08:00:00.000Z\n"
  + "Window: 2026-11-12T08:00:00.000Z to 2026-11-12T08:30:00.000Z\n"
  + "Completions / busy hours: baseline 1/1, brokered 2/2\n"
  + "heavy commands completed per hour: baseline 1.0, brokered 1.0\n"
  + "Load-attributable failures: baseline 0, brokered 1\n\n"
  + "### test: npm run test:quiet (/work/app)\n"
  + "- baseline: completions 1, busy hours 1, load-attributable failures 0\n"
  + "- brokered: completions 2, busy hours 2, load-attributable failures 1\n\n"
  + "Lease wait (all leased runs this session): 18000 ms\n"
  + "Bypass (all events this session, claude): denied 1, granted 0, passed 2, refused 0\n"
  + "Coverage: codex unobserved, opencode unobserved, grok unobserved";

function qualifiedWrapFixture(): any {
  return {
    omitted: [{
      identity: { checkout: CHECKOUT, kind: "prepare", command: "npm run prepare" },
      reason: "omitted: baseline 4/5, brokered 5/5 complete samples in the 14-day window",
      baselineSamples: 4,
      brokeredSamples: 5,
    }],
    session: {
      id: 1,
      startedAt: WRAP_START,
      asOf: WRAP_ASOF,
      completions: { baseline: 1, brokered: 2 },
      busyHours: { baseline: 1, brokered: 2 },
      completionsPerBusyHour: { baseline: 1, brokered: 1 },
      loadAttributableFailures: { baseline: 0, brokered: 1 },
      leaseWaitMs: 18_000,
      identities: [{
        identity: { checkout: CHECKOUT, kind: "test", command: "npm run test:quiet" },
        baseline: { completions: 1, busyHours: 1, loadAttributableFailures: 0 },
        brokered: { completions: 2, busyHours: 2, loadAttributableFailures: 1 },
      }],
    },
    coverage: gap({ denied: 1, granted: 0, passed: 2, refused: 0 }),
  };
}

test("F9 S14 the formatter prints the approved wrapup section and keeps 1.25 exact", async () => {
  const { formatThroughputSection } = await import("../../src/lease/throughput.ts");
  const report = wrappedReport(qualifiedWrapFixture());
  const section = formatThroughputSection(report);
  assert.equal(section, QUALIFIED_WRAP);
  assert.doesNotMatch(section, /per minute/);
  assert.doesNotMatch(section, /lower is better/);
  assert.doesNotMatch(section, /higher is better/);

  const quarter = wrappedReport({
    aggregate: { baseline: 1.25, brokered: 1.25, comparison: "brokered_gte_baseline" },
    identities: [{
      identity: { checkout: CHECKOUT, kind: "test", command: "quarter" },
      baseline: wrapArm("baseline", { samples: 5, medianWallMs: 10, completions: 5, busyHours: 4, completionsPerBusyHour: 1.25, terminalRuns: 5, loadFailureRate: 0 }),
      brokered: wrapArm("brokered", { samples: 5, medianWallMs: 10, completions: 5, busyHours: 4, completionsPerBusyHour: 1.25, terminalRuns: 5, loadFailureRate: 0 }),
    }],
    session: null,
  });
  assert.match(formatThroughputSection(quarter), /Aggregate: baseline 1\.25, brokered 1\.25/);
  assert.match(formatThroughputSection(quarter), /completions per busy hour 5\/4 = 1\.25/);
});

const NO_ACTIVITY_WRAP = "## Throughput\n\n"
  + "Unit: heavy commands completed per hour\n"
  + "Hours: UTC\n"
  + "Window: 2026-10-29T08:30:00.000Z to 2026-11-12T08:30:00.000Z\n\n"
  + "Aggregate: baseline 1.2, brokered 1.5 (brokered_gte_baseline)\n\n"
  + "### test: npm run test:quiet (/work/app)\n"
  + "- baseline: samples 8, median wall 42000 ms, load-failure 2/8, completions per busy hour 6/5 = 1.2\n"
  + "- brokered: samples 7, median wall 35000 ms, load-failure 0/7, completions per busy hour 6/4 = 1.5\n\n"
  + "Omitted:\n\n"
  + "### This session\n"
  + "Marker started: 2026-11-12T08:00:00.000Z\n"
  + "Window: 2026-11-12T08:00:00.000Z to 2026-11-12T08:30:00.000Z\n"
  + "Completions / busy hours: baseline 0/0, brokered 0/0\n"
  + "heavy commands completed per hour: baseline n/a, brokered n/a\n"
  + "Load-attributable failures: baseline 0, brokered 0\n\n"
  + "### test: npm run test:quiet (/work/app)\n"
  + "- baseline: completions 0, busy hours 0, load-attributable failures 0\n"
  + "- brokered: completions 0, busy hours 0, load-attributable failures 0\n\n"
  + "Lease wait (all leased runs this session): 0 ms\n"
  + "Bypass (all events this session, claude): denied 0, granted 0, passed 0, refused 0\n"
  + "Coverage: codex unobserved, opencode unobserved, grok unobserved";

test("F9 S15 the no-activity section keeps the qualifying identity at zero and prints n/a rates", async () => {
  const { formatThroughputSection } = await import("../../src/lease/throughput.ts");
  const report = wrappedReport({
    session: {
      id: 1,
      startedAt: WRAP_START,
      asOf: WRAP_ASOF,
      completions: { baseline: 0, brokered: 0 },
      busyHours: { baseline: 0, brokered: 0 },
      completionsPerBusyHour: { baseline: null, brokered: null },
      loadAttributableFailures: { baseline: 0, brokered: 0 },
      leaseWaitMs: 0,
      identities: [{
        identity: { checkout: CHECKOUT, kind: "test", command: "npm run test:quiet" },
        baseline: { completions: 0, busyHours: 0, loadAttributableFailures: 0 },
        brokered: { completions: 0, busyHours: 0, loadAttributableFailures: 0 },
      }],
    },
    coverage: gap({ denied: 0, granted: 0, passed: 0, refused: 0 }),
  });
  assert.equal(formatThroughputSection(report), NO_ACTIVITY_WRAP);
});

test("F9 S16 the error variant renders only the heading and unavailable line", async () => {
  const { formatThroughputSection } = await import("../../src/lease/throughput.ts");
  const section = formatThroughputSection({ unit: UNIT, error: "bypass coverage read failed" });
  assert.equal(section, "## Throughput\n\nThroughput unavailable: bypass coverage read failed");
  assert.doesNotMatch(section, /Unit:|Window:|Aggregate:|This session|Lease wait|Bypass|Coverage:|denied/);
});

test("F9 S17 a success report with no session ends after the omitted block", async () => {
  const { formatThroughputSection } = await import("../../src/lease/throughput.ts");
  const section = formatThroughputSection(wrappedReport({ asOf: ASOF, windowStart: ASOF - WINDOW }));
  const expected = "## Throughput\n\n"
    + "Unit: heavy commands completed per hour\n"
    + "Hours: UTC\n"
    + "Window: 2026-10-29T00:30:00.000Z to 2026-11-12T00:30:00.000Z\n\n"
    + "Aggregate: baseline 1.2, brokered 1.5 (brokered_gte_baseline)\n\n"
    + "### test: npm run test:quiet (/work/app)\n"
    + "- baseline: samples 8, median wall 42000 ms, load-failure 2/8, completions per busy hour 6/5 = 1.2\n"
    + "- brokered: samples 7, median wall 35000 ms, load-failure 0/7, completions per busy hour 6/4 = 1.5\n\n"
    + "Omitted:\n\n"
    + "No open session.";
  assert.equal(section, expected);
  assert.doesNotMatch(section, /### This session/);
  assert.doesNotMatch(section, /Lease wait/);
  assert.doesNotMatch(section, /Bypass/);
  assert.doesNotMatch(section, /Coverage:/);
  assert.doesNotMatch(section, /denied/);
});

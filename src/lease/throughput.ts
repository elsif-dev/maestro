import type { Cohort, CommandSampleKind, ThroughputRun, ThroughputSample } from "./throughput-types.ts";
import { BASELINE_MIN_SAMPLES, BASELINE_WINDOW_MS } from "./baseline.ts";
import { readBypassCoverage } from "./coverage.ts";
import type { Store, SessionMarker } from "../store/store.ts";
import { normalizeCommand } from "./size.ts";

const UNIT = "heavy commands completed per hour" as const;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function uniqueRuns(runs: ThroughputRun[]): ThroughputRun[] {
  return [...new Map(runs.map(run => [run.id, run])).values()];
}

function uniqueSamples(samples: ThroughputSample[]): ThroughputSample[] {
  const key = (sample: ThroughputSample): string => JSON.stringify([
    sample.checkout, sample.kind, sample.command, sample.cohort,
    sample.runId, sample.startedAt, sample.endedAt, sample.wallMs,
  ]);
  return [...new Map(samples.map(sample => [key(sample), sample])).values()];
}

export function reportThroughput(
  input: { store: Store; now: () => number },
  session: Pick<SessionMarker, "id" | "startedAt"> | null,
): ThroughputReport {
  const asOf = input.now();
  const windowStart = asOf - BASELINE_WINDOW_MS;
  const gap: Coverage[] = [
    { runtime: "claude", coverage: "observed", counts: null },
    { runtime: "codex", coverage: "unobserved", counts: null },
    { runtime: "opencode", coverage: "unobserved", counts: null },
    { runtime: "grok", coverage: "unobserved", counts: null },
  ];

  try {
    const comparison = input.store.throughput.load({ start: windowStart, end: asOf });
    let runs = comparison.runs;
    let samples = comparison.samples;
    let leaseWaitRuns: ThroughputRun[] = [];
    let coverage = gap;

    if (session) {
      const sessionWindow = input.store.throughput.load({ start: session.startedAt, end: asOf });
      leaseWaitRuns = sessionWindow.leaseWaitRuns;
      if (session.startedAt < windowStart) {
        runs = uniqueRuns([...runs, ...sessionWindow.runs]);
        samples = uniqueSamples([...samples, ...sessionWindow.samples]);
      }
      coverage = readBypassCoverage(input.store, {
        sessionId: session.id,
        since: session.startedAt,
        until: asOf + 1,
      });
    }

    return aggregateThroughput({
      asOf,
      windowMs: BASELINE_WINDOW_MS,
      minSamples: BASELINE_MIN_SAMPLES,
      runs,
      samples,
      leaseWaitRuns,
      session: session ? { id: session.id, startedAt: session.startedAt } : null,
      coverage,
    });
  } catch (error) {
    return { unit: UNIT, error: errorMessage(error) };
  }
}

export type ThroughputIdentity = { checkout: string; kind: CommandSampleKind; command: string };
export type ThroughputArm = {
  cohort: Cohort; samples: number; medianWallMs: number | null; completions: number; busyHours: number;
  completionsPerBusyHour: number | null; terminalRuns: number; loadAttributableFailures: number;
  loadFailureRate: number | null;
};
type SessionCounts = { completions: number; busyHours: number; loadAttributableFailures: number };
export type SessionIdentity = {
  identity: ThroughputIdentity; baseline: SessionCounts; brokered: SessionCounts;
};
export type ThroughputComparison = {
  identity: ThroughputIdentity; baseline: ThroughputArm; brokered: ThroughputArm;
};
export type ThroughputError = { unit: "heavy commands completed per hour"; error: string };
type Coverage = {
  runtime: "claude" | "codex" | "opencode" | "grok";
  coverage: "observed" | "unobserved";
  counts: { denied: number; granted: number; passed: number; refused: number } | null;
};
type SessionTotals = {
  completions: Record<Cohort, number>;
  busyHours: Record<Cohort, number>;
  loadAttributableFailures: Record<Cohort, number>;
};
export type ThroughputSuccess = {
  unit: "heavy commands completed per hour";
  hourAlignment: "utc";
  asOf: number;
  windowStart: number;
  windowMs: number;
  minSamples: number;
  aggregate: {
    baseline: number | null;
    brokered: number | null;
    comparison: "brokered_gte_baseline" | "brokered_lt_baseline" | "unknown";
  };
  identities: ThroughputComparison[];
  omitted: Array<{
    identity: ThroughputIdentity; reason: string; baselineSamples: number; brokeredSamples: number;
  }>;
  session: null | {
    id: number; startedAt: number; asOf: number;
    completions: Record<Cohort, number>; busyHours: Record<Cohort, number>;
    completionsPerBusyHour: Record<Cohort, number | null>;
    loadAttributableFailures: Record<Cohort, number>;
    leaseWaitMs: number; identities: SessionIdentity[];
  };
  coverage: Coverage[];
};
export type ThroughputReport = ThroughputSuccess | ThroughputError;

type Input = {
  asOf: number; windowMs: number; minSamples: number;
  runs: ThroughputRun[]; samples: ThroughputSample[]; leaseWaitRuns: ThroughputRun[];
  session: { id: number; startedAt: number } | null; coverage: Coverage[];
};
type Interval = [number, number];
type SessionInput = NonNullable<Input["session"]>;
type SessionOutput = NonNullable<ThroughputSuccess["session"]>;
const HOUR_MS = 3_600_000;
const KINDS: CommandSampleKind[] = ["setup", "prepare", "test"];
const COHORTS: Cohort[] = ["baseline", "brokered"];
const TERMINAL_STATUSES = ["done", "error", "stopped", "timeout", "never_started"];

function isTerminal(run: ThroughputRun): boolean {
  return run.concludedAt !== null && TERMINAL_STATUSES.includes(run.status);
}

function identityKey(identity: ThroughputIdentity): string {
  return JSON.stringify([identity.checkout, identity.kind, identity.command]);
}

function matchesSample(sample: ThroughputSample, identity: ThroughputIdentity): boolean {
  return sample.checkout === identity.checkout
    && sample.kind === identity.kind
    && normalizeCommand(sample.command) === identity.command;
}

function median(values: number[]): number | null {
  const sorted = values.filter(Number.isFinite).filter(value => value >= 0).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function parsePrefixes(run: ThroughputRun): ThroughputIdentity[] {
  if (!run.prefixIdentities) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(run.prefixIdentities);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const found = new Map<string, ThroughputIdentity>();
  for (const item of parsed) {
    let kind: unknown;
    let command: unknown;
    if (typeof item === "string") {
      const separator = item.indexOf(": ");
      if (separator < 0) continue;
      kind = item.slice(0, separator);
      command = item.slice(separator + 2);
    } else if (item && typeof item === "object") {
      ({ kind, command } = item as { kind?: unknown; command?: unknown });
    }
    if (!KINDS.includes(kind as CommandSampleKind) || typeof command !== "string") continue;
    const normalized = normalizeCommand(command);
    if (!normalized) continue;
    const identity = { checkout: run.checkout, kind: kind as CommandSampleKind, command: normalized };
    found.set(identityKey(identity), identity);
  }
  return [...found.values()];
}

function hasIdentity(run: ThroughputRun, identity: ThroughputIdentity): boolean {
  return parsePrefixes(run).some(prefix => identityKey(prefix) === identityKey(identity));
}

function waitIntervals(run: ThroughputRun, openEnd: number): Interval[] {
  const intervals: Interval[] = [];
  if (run.leaseWaitMs > 0) intervals.push([run.createdAt, run.createdAt + run.leaseWaitMs]);
  if (Number.isFinite(run.leaseWaitStartedAt)) {
    const start = run.leaseWaitStartedAt!;
    const end = isTerminal(run) && run.concludedAt! >= start
      ? run.concludedAt!
      : run.concludedAt === null ? openEnd : Number.NaN;
    intervals.push([start, end]);
  }
  return intervals;
}

function buildIntervals(
  input: Input, identity: ThroughputIdentity, cohort: Cohort, start: number, asOf: number,
): Interval[] {
  const intervals: Interval[] = [];
  const identitySamples = input.samples.filter(sample => matchesSample(sample, identity));
  const sampledRunIds = new Set(identitySamples.map(sample => sample.runId));
  for (const sample of identitySamples) {
    if (sample.cohort === cohort && sample.endedAt >= start && sample.endedAt <= asOf) {
      intervals.push([sample.startedAt, sample.endedAt]);
    }
  }
  for (const run of input.runs) {
    if (run.cohort !== cohort || !hasIdentity(run, identity)) continue;
    intervals.push(...waitIntervals(run, asOf));
    // Fallback covers an unhosted prefix only; worker time is not command occupancy.
    if (isTerminal(run) && !sampledRunIds.has(run.id) && run.workerStartedAt === null) {
      intervals.push([run.createdAt, run.concludedAt!]);
    }
  }
  return intervals;
}

function busyHourUnion(intervals: Interval[], start: number, end: number): number {
  const hours = new Set<number>();
  for (const [intervalStart, intervalEnd] of intervals) {
    if (!Number.isFinite(intervalStart) || !Number.isFinite(intervalEnd) || intervalEnd < intervalStart) continue;
    const left = Math.max(intervalStart, start);
    const right = Math.min(intervalEnd === intervalStart ? intervalStart + 1 : intervalEnd, end);
    if (right <= left) continue;
    // Epoch hour indexes are UTC-aligned and independent of the host timezone.
    for (let hour = Math.floor(left / HOUR_MS); hour <= Math.floor((right - 1) / HOUR_MS); hour++) {
      hours.add(hour);
    }
  }
  return hours.size;
}

function compareIdentity(left: ThroughputIdentity, right: ThroughputIdentity): number {
  return left.checkout.localeCompare(right.checkout)
    || KINDS.indexOf(left.kind) - KINDS.indexOf(right.kind)
    || left.command.localeCompare(right.command);
}

function collectIdentities(input: Input, start: number, asOf: number): ThroughputIdentity[] {
  const identities = new Map<string, ThroughputIdentity>();
  for (const sample of input.samples) {
    if (sample.endedAt < start || sample.endedAt > asOf) continue;
    const command = normalizeCommand(sample.command);
    if (!command) continue;
    const identity = { checkout: sample.checkout, kind: sample.kind, command };
    identities.set(identityKey(identity), identity);
  }
  for (const run of input.runs) {
    if (run.concludedAt !== null && Number.isFinite(run.concludedAt)
      && (run.concludedAt < start || run.concludedAt > asOf)) continue;
    for (const identity of parsePrefixes(run)) identities.set(identityKey(identity), identity);
  }
  return [...identities.values()].sort(compareIdentity);
}

function terminalRuns(
  input: Input, identity: ThroughputIdentity, cohort: Cohort, start: number, end: number,
): ThroughputRun[] {
  const matches = input.runs.filter(run => run.cohort === cohort && isTerminal(run)
    && run.concludedAt! >= start && run.concludedAt! <= end && hasIdentity(run, identity));
  return [...new Map(matches.map(run => [run.id, run])).values()];
}

function armStats(
  input: Input, identity: ThroughputIdentity, cohort: Cohort, start: number, asOf: number,
): ThroughputArm {
  const samples = input.samples.filter(sample => matchesSample(sample, identity) && sample.cohort === cohort
    && sample.endedAt >= start && sample.endedAt <= asOf);
  const runs = terminalRuns(input, identity, cohort, start, asOf);
  const completions = runs.filter(run => run.status === "done").length;
  const failures = runs.filter(run => run.loadAttributable === true).length;
  const intervals = buildIntervals(input, identity, cohort, start, asOf);
  const busyHours = busyHourUnion(intervals, start, asOf + 1);
  return {
    cohort, samples: samples.length, medianWallMs: median(samples.map(sample => sample.wallMs)),
    completions, busyHours, completionsPerBusyHour: busyHours ? completions / busyHours : null,
    terminalRuns: runs.length, loadAttributableFailures: failures,
    loadFailureRate: runs.length ? failures / runs.length : null,
  };
}

function qualifies(baseline: ThroughputArm, brokered: ThroughputArm, minimum: number): boolean {
  return baseline.samples >= minimum && brokered.samples >= minimum;
}

function omissionReason(baseline: number, brokered: number, minimum: number): string {
  return "omitted: baseline " + baseline + "/" + minimum + ", brokered " + brokered + "/" + minimum
    + " complete samples in the 14-day window";
}

function emptySessionTotals(): SessionTotals {
  return {
    completions: { baseline: 0, brokered: 0 },
    busyHours: { baseline: 0, brokered: 0 },
    loadAttributableFailures: { baseline: 0, brokered: 0 },
  };
}

function sessionIdentityCounts(
  input: Input, identity: ThroughputIdentity, cohort: Cohort, session: SessionInput,
): SessionCounts {
  const runs = terminalRuns(input, identity, cohort, session.startedAt, input.asOf);
  const intervals = buildIntervals(input, identity, cohort, session.startedAt, input.asOf);
  return {
    completions: runs.filter(run => run.status === "done").length,
    busyHours: busyHourUnion(intervals, session.startedAt, input.asOf + 1),
    loadAttributableFailures: runs.filter(run => run.loadAttributable === true).length,
  };
}

function sessionRows(
  input: Input, identities: ThroughputComparison[], session: SessionInput,
): { rows: SessionIdentity[]; totals: SessionTotals } {
  const totals = emptySessionTotals();
  const rows = identities.map(({ identity }): SessionIdentity => {
    const counts = {
      baseline: sessionIdentityCounts(input, identity, "baseline", session),
      brokered: sessionIdentityCounts(input, identity, "brokered", session),
    };
    for (const cohort of COHORTS) {
      totals.completions[cohort] += counts[cohort].completions;
      totals.busyHours[cohort] += counts[cohort].busyHours;
      totals.loadAttributableFailures[cohort] += counts[cohort].loadAttributableFailures;
    }
    return { identity, ...counts };
  });
  return { rows, totals };
}

function mergeIntervals(intervals: Interval[]): Interval[] {
  const sorted = intervals
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end >= start && end > start)
    .sort(([left], [right]) => left - right);
  const merged: Interval[] = [];
  for (const [start, end] of sorted) {
    const previous = merged.at(-1);
    if (!previous || start > previous[1]) merged.push([start, end]);
    else previous[1] = Math.max(previous[1], end);
  }
  return merged;
}

function sessionWaitUnion(runs: ThroughputRun[], start: number, asOf: number): number {
  const uniqueRuns = new Map(runs.map(run => [run.id, run]));
  let total = 0;
  for (const run of uniqueRuns.values()) {
    // Union accumulated and open wait before clipping, so overlapping wait counts once.
    for (const [left, right] of mergeIntervals(waitIntervals(run, asOf))) {
      total += Math.max(0, Math.min(right, asOf) - Math.max(left, start));
    }
  }
  return total;
}

function ratio(completions: number, hours: number): number | null {
  return hours > 0 ? completions / hours : null;
}

function makeSession(input: Input, identities: ThroughputComparison[], session: SessionInput): SessionOutput {
  const { rows, totals } = sessionRows(input, identities, session);
  return {
    id: session.id, startedAt: session.startedAt, asOf: input.asOf,
    completions: totals.completions, busyHours: totals.busyHours,
    completionsPerBusyHour: {
      baseline: ratio(totals.completions.baseline, totals.busyHours.baseline),
      brokered: ratio(totals.completions.brokered, totals.busyHours.brokered),
    },
    loadAttributableFailures: totals.loadAttributableFailures,
    leaseWaitMs: sessionWaitUnion(input.leaseWaitRuns, session.startedAt, input.asOf),
    identities: rows,
  };
}

export function aggregateThroughput(input: Input): ThroughputSuccess {
  const windowStart = input.asOf - input.windowMs;
  const identities: ThroughputComparison[] = [];
  const omitted: ThroughputSuccess["omitted"] = [];
  const totals = {
    completions: { baseline: 0, brokered: 0 },
    busyHours: { baseline: 0, brokered: 0 },
  };
  for (const identity of collectIdentities(input, windowStart, input.asOf)) {
    const baseline = armStats(input, identity, "baseline", windowStart, input.asOf);
    const brokered = armStats(input, identity, "brokered", windowStart, input.asOf);
    if (!qualifies(baseline, brokered, input.minSamples)) {
      omitted.push({
        identity, reason: omissionReason(baseline.samples, brokered.samples, input.minSamples),
        baselineSamples: baseline.samples, brokeredSamples: brokered.samples,
      });
      continue;
    }
    identities.push({ identity, baseline, brokered });
    totals.completions.baseline += baseline.completions;
    totals.completions.brokered += brokered.completions;
    totals.busyHours.baseline += baseline.busyHours;
    totals.busyHours.brokered += brokered.busyHours;
  }

  const baseline = ratio(totals.completions.baseline, totals.busyHours.baseline);
  const brokered = ratio(totals.completions.brokered, totals.busyHours.brokered);
  const comparison = baseline === null || brokered === null ? "unknown"
    : brokered >= baseline ? "brokered_gte_baseline" : "brokered_lt_baseline";
  return {
    unit: "heavy commands completed per hour", hourAlignment: "utc", asOf: input.asOf,
    windowStart, windowMs: input.windowMs, minSamples: input.minSamples,
    aggregate: { baseline, brokered, comparison }, identities, omitted,
    session: input.session ? makeSession(input, identities, input.session) : null,
    coverage: input.coverage,
  };
}

function formatRate(value: number | null): string {
  if (value === null) return "n/a";
  return Math.abs(value * 10 - Math.round(value * 10)) < 1e-9
    ? (Math.round(value * 10) / 10).toFixed(1)
    : String(value);
}

function iso(value: number): string {
  return new Date(value).toISOString();
}

function formatArm(arm: ThroughputArm): string {
  const wall = arm.medianWallMs === null ? "n/a" : String(arm.medianWallMs);
  return "- " + arm.cohort + ": samples " + arm.samples + ", median wall " + wall + " ms, load-failure "
    + arm.loadAttributableFailures + "/" + arm.terminalRuns + ", completions per busy hour "
    + arm.completions + "/" + arm.busyHours + " = " + formatRate(arm.completionsPerBusyHour);
}

function formatComparisonRows(report: ThroughputSuccess): string[] {
  const lines: string[] = [];
  for (const row of report.identities) {
    lines.push("### " + row.identity.kind + ": " + row.identity.command + " (" + row.identity.checkout + ")");
    lines.push(formatArm(row.baseline), formatArm(row.brokered), "");
  }
  return lines;
}

function formatOmitted(report: ThroughputSuccess): string[] {
  return [
    "Omitted:",
    ...report.omitted.map(item => "- " + item.identity.kind + ": " + item.identity.command
      + " (" + item.identity.checkout + "): " + item.reason),
    "",
  ];
}

function formatSessionIdentity(row: SessionIdentity): string[] {
  const formatCounts = (cohort: Cohort, counts: SessionCounts): string =>
    "- " + cohort + ": completions " + counts.completions + ", busy hours " + counts.busyHours
      + ", load-attributable failures " + counts.loadAttributableFailures;
  return [
    "### " + row.identity.kind + ": " + row.identity.command + " (" + row.identity.checkout + ")",
    formatCounts("baseline", row.baseline), formatCounts("brokered", row.brokered), "",
  ];
}

function formatSession(report: ThroughputSuccess, session: SessionOutput): string[] {
  const lines = [
    "### This session",
    "Marker started: " + iso(session.startedAt),
    "Window: " + iso(session.startedAt) + " to " + iso(session.asOf),
    "Completions / busy hours: baseline " + session.completions.baseline + "/" + session.busyHours.baseline
      + ", brokered " + session.completions.brokered + "/" + session.busyHours.brokered,
    report.unit + ": baseline " + formatRate(session.completionsPerBusyHour.baseline)
      + ", brokered " + formatRate(session.completionsPerBusyHour.brokered),
    "Load-attributable failures: baseline " + session.loadAttributableFailures.baseline
      + ", brokered " + session.loadAttributableFailures.brokered,
    "",
  ];
  for (const identity of session.identities) lines.push(...formatSessionIdentity(identity));
  lines.push("Lease wait (all leased runs this session): " + session.leaseWaitMs + " ms");

  const claude = report.coverage.find(row => row.runtime === "claude")!;
  if (claude.counts) {
    lines.push("Bypass (all events this session, claude): denied " + claude.counts.denied
      + ", granted " + claude.counts.granted + ", passed " + claude.counts.passed
      + ", refused " + claude.counts.refused);
  }
  const remaining = report.coverage.filter(row => row.runtime !== "claude")
    .map(row => row.runtime + " " + row.coverage);
  lines.push("Coverage: " + remaining.join(", "));
  return lines;
}

function formatSuccess(report: ThroughputSuccess): string {
  const lines = [
    "## Throughput", "",
    "Unit: " + report.unit,
    "Hours: UTC",
    "Window: " + iso(report.windowStart) + " to " + iso(report.asOf),
    "",
    "Aggregate: baseline " + formatRate(report.aggregate.baseline) + ", brokered "
      + formatRate(report.aggregate.brokered) + " (" + report.aggregate.comparison + ")",
    "",
    ...formatComparisonRows(report),
    ...formatOmitted(report),
  ];
  if (report.session === null) lines.push("No open session.");
  else lines.push(...formatSession(report, report.session));
  return lines.join("\n");
}

export function formatThroughputSection(report: ThroughputReport): string {
  if ("error" in report) return "## Throughput\n\nThroughput unavailable: " + report.error;
  return formatSuccess(report);
}

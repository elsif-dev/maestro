#!/usr/bin/env node
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config/load.ts";
import { status } from "../src/dispatch/status.ts";
import type { Ctx } from "../src/dispatch/launch.ts";
import { formatThroughputSection, reportThroughput, type ThroughputSuccess, type ThroughputArm } from "../src/lease/throughput.ts";
import type { LeaseDeps } from "../src/lease/db.ts";
import type { Multiplexer } from "../src/mux/mux.ts";
import type { HostProbe, Probe } from "../src/routing/probe.ts";
import { openStore } from "../src/store/sqlite.ts";
import type { Attempt, Cohort, Run, Store } from "../src/store/store.ts";

const ROOT = "/tmp/maestro-f9-qa";
const HOME = join(ROOT, "home");
const CHECKOUT = join(ROOT, "checkout");
const DB = join(CHECKOUT, ".maestro", "maestro.db");
const SOURCE = realpathSync(join(dirname(fileURLToPath(import.meta.url)), ".."));
const FIXED_NOW = 1_794_443_400_000;
const WRAPUP_NOW = Date.parse("2026-11-12T08:30:00.000Z");
const IDENTITY = { checkout: "/work/app", kind: "test" as const, command: "npm run test:quiet" };
const OMITTED = { checkout: "/work/app", kind: "prepare" as const, command: "npm run prepare" };
const EXPECTED_BASELINE = "samples 8, medianWallMs 42000, completions 6, busyHours 5, terminalRuns 8, loadAttributableFailures 2, loadFailureRate 0.25, completionsPerBusyHour 1.2";
const EXPECTED_BROKERED = "samples 7, medianWallMs 35000, completions 6, busyHours 4, terminalRuns 7, loadAttributableFailures 0, loadFailureRate 0, completionsPerBusyHour 1.5";

type CaseName = "qualified" | "omitted" | "empty" | "no-activity" | "no-session";
type Command = "setup" | "seed" | "markdown" | "status" | "reset";
const CASES: readonly CaseName[] = ["qualified", "omitted", "empty", "no-activity", "no-session"];
const MARKDOWN_CASES = ["qualified", "no-activity", "no-session", "unavailable"] as const;
type MarkdownCase = typeof MARKDOWN_CASES[number];

function within(path: string, root: string): boolean { return path === root || path.startsWith(root + sep); }

function safeRoot(): string {
  const target = resolve(ROOT);
  const actual = existsSync(target) ? realpathSync(target) : resolve(realpathSync(dirname(target)), target.slice(dirname(target).length + 1));
  const homeMaestroPath = join(homedir(), ".maestro");
  const homeMaestro = existsSync(homeMaestroPath) ? realpathSync(homeMaestroPath) : resolve(homeMaestroPath);
  const roots = [homeMaestro, SOURCE];
  for (const protectedRoot of roots) {
    const protectedReal = existsSync(protectedRoot) ? realpathSync(protectedRoot) : resolve(protectedRoot);
    if (within(actual, protectedReal) || within(protectedReal, actual)) {
      throw new Error(`Refusing unsafe fixture root ${actual}: overlaps ${protectedReal}`);
    }
  }
  if (target !== ROOT) throw new Error(`Refusing unexpected fixture root ${target}`);
  return actual;
}

function configText(): string {
  return `version: 1\nmultiplexer: none\ndefault_timeout_min: 5\ntiers:\n  - name: signoff\n    runtime: codex\n    models: [gpt-6-luna]\n    context: 200000\n    price: {input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125}\nworkflow: {}\nroles:\n  signoff:\n    description: F9 sign-off fixture\n    access: write\n    default_tier: signoff\n    prompt: Fixture only\n  merge-queue:\n    default_tier: signoff\n    models: [signoff]\n`;
}

function runRow(id: string, cohort: Cohort, hour: string, statusValue: Run["status"], options: {
  leaseWaitMs?: number;
} = {}): Run {
  const at = Date.parse(hour);
  return {
    id, role: "signoff", requested_tier: "signoff", label: id, tags: {}, brief_path: "", checkout: "/work/app", cwd: "/work/app",
    timeout_s: 60, created_at: at, concluded_at: at + 60_000, status: statusValue, cohort,
    cohort_identity: "test: npm run test:quiet", had_host_prefix: true,
    prefix_identities: JSON.stringify(["test: npm run test:quiet"]),
    lease_wait_ms: options.leaseWaitMs ?? 0, lease_wait_started_at: null,
    report: { run_id: id, status: statusValue, role: "signoff", label: id, checkout: "/work/app", cwd: "/work/app" },
  };
}

function attempt(runId: string, n: number, at: number, tagged: boolean | null, started = true): Attempt {
  return {
    run_id: runId, n, tier: "signoff", runtime: "codex", model: "fixture", argv: [], env: {}, mux: "none",
    launched_at: at, ...(started ? { started_at: at + 1000 } : {}), ended_at: at + 60_000,
    exit_code: 0, log_path: "",
    ...(tagged === null ? {} : { load_attributable: tagged }),
  };
}

function sample(store: Store, runId: string, cohort: Cohort, commandIndex: number, hour: string, wallMs: number): void {
  const start = Date.parse(hour) + commandIndex * 20 * 60_000;
  store.commandSamples.append({
    checkout: IDENTITY.checkout, kind: IDENTITY.kind, command: IDENTITY.command, runId, attemptN: 1, commandIndex,
    startedAt: start, endedAt: start + 1000, wallMs, cpuMs: 500, cpuRatio: 0.5, peakRssBytes: 1024,
    exitCode: 0, exitSignal: null, method: "linux-proc", cohort,
  });
}

function seedDatabase(name: string): void {
  mkdirSync(join(CHECKOUT, ".maestro"), { recursive: true });
  for (const suffix of ["", "-wal", "-shm"]) rmSync(DB + suffix, { force: true });
  const store = openStore(DB);
  try {
    if (name === "empty") return;
    const qualified = name === "qualified" || name === "no-activity" || name === "no-session";
    const sessionId = name === "no-session" ? null : store.session.start({ mainSha: "f9-signoff", startedAt: FIXED_NOW - 30 * 60_000 });
    if (qualified) {
      const baselineRuns = [
        ["b-done-1", "done", "2026-11-10T01:00:00.000Z", 2, null],
        ["b-done-2", "done", "2026-11-10T03:00:00.000Z", 1, null],
        ["b-done-3", "done", "2026-11-10T05:00:00.000Z", 1, null],
        ["b-done-4", "done", "2026-11-10T07:00:00.000Z", 1, null],
        ["b-done-5", "done", "2026-11-10T09:00:00.000Z", 1, null],
        ["b-done-6", "done", "2026-11-10T01:00:00.000Z", 1, null],
        ["b-fail-sample", "error", "2026-11-10T03:00:00.000Z", 1, true],
        ["b-fail-nosample", "timeout", "2026-11-10T05:00:00.000Z", 0, true],
      ] as const;
      for (const [id, state, hour, count, tagged] of baselineRuns) {
        const row = runRow(id, "baseline", hour, state);
        store.insertRun(row);
        store.insertAttempt(attempt(id, 1, row.created_at, tagged));
        for (let i = 0; i < count; i++) sample(store, id, "baseline", i, hour, 42_000);
      }
      const brokeredRuns = [
        ["r-done-1", "done", "2026-11-11T01:00:00.000Z", 1, null],
        ["r-done-2", "done", "2026-11-11T03:00:00.000Z", 1, null],
        ["r-done-3", "done", "2026-11-11T05:00:00.000Z", 1, null],
        ["r-done-4", "done", "2026-11-11T07:00:00.000Z", 1, null],
        ["r-done-5", "done", "2026-11-11T01:00:00.000Z", 1, null],
        ["r-done-6", "done", "2026-11-11T01:00:00.000Z", 1, null],
        ["r-other", "stopped", "2026-11-11T03:00:00.000Z", 1, false],
      ] as const;
      for (const [id, state, hour, count, tagged] of brokeredRuns) {
        const row = runRow(id, "brokered", hour, state);
        store.insertRun(row);
        store.insertAttempt(attempt(id, 1, row.created_at, tagged));
        for (let i = 0; i < count; i++) sample(store, id, "brokered", i, hour, 35_000);
      }
      if (name === "qualified") {
        const omitted = { ...OMITTED, command: "npm run prepare" };
        for (const cohort of ["baseline", "brokered"] as const) {
          const count = cohort === "baseline" ? 5 : 4;
          for (let i = 0; i < count; i++) store.commandSamples.append({
            checkout: omitted.checkout, kind: omitted.kind, command: omitted.command,
            runId: `omitted-${cohort}-${i}`, attemptN: 1, commandIndex: 0,
            startedAt: FIXED_NOW - (count - i) * 1000, endedAt: FIXED_NOW - (count - i) * 1000 + 500,
            wallMs: 90_000, cpuMs: 0, cpuRatio: 0, peakRssBytes: 0, exitCode: 0, exitSignal: null,
            method: "linux-proc", cohort,
          });
        }
      }
      if (name === "qualified" && sessionId !== null) {
        const id = "session-lease-wait";
        const row = runRow(id, "brokered", new Date(FIXED_NOW - 30 * 60_000).toISOString(), "done", { leaseWaitMs: 18_000 });
        row.prefix_identities = null;
        row.cohort_identity = null;
        row.had_host_prefix = false;
        store.insertRun(row);
        store.insertAttempt(attempt(id, 1, row.created_at, null));
        store.bypassEvents.append({ at: FIXED_NOW - 1000, runtime: "claude", outcome: "denied", checkout: "/work/app", command: "test", sessionId });
        store.bypassEvents.append({ at: FIXED_NOW - 900, runtime: "claude", outcome: "passed", checkout: "/work/app", command: "test", sessionId });
        store.bypassEvents.append({ at: FIXED_NOW - 800, runtime: "claude", outcome: "passed", checkout: "/work/app", command: "test", sessionId });
      }
    }
    if (name === "omitted") {
      for (const cohort of ["baseline", "brokered"] as const) {
        const count = cohort === "baseline" ? 5 : 4;
        for (let i = 0; i < count; i++) store.commandSamples.append({
          checkout: OMITTED.checkout, kind: OMITTED.kind, command: OMITTED.command,
          runId: `omitted-${cohort}-${i}`, attemptN: 1, commandIndex: 0, startedAt: FIXED_NOW - 1000,
          endedAt: FIXED_NOW - 500, wallMs: 90_000, cpuMs: 0, cpuRatio: 0, peakRssBytes: 0,
          exitCode: 0, exitSignal: null, method: "linux-proc", cohort,
        });
      }
    }
  } finally { store.close(); }
}

function context(store: Store, now: number): Ctx {
  const env = { HOME, MAESTRO_HOME: HOME, PATH: "/usr/bin:/bin" };
  const cfg = loadConfig(CHECKOUT, env);
  const probe: Probe = { onPath: () => false, healthy: async () => false };
  const hostProbe: HostProbe = { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 2 };
  const mux: Multiplexer = { name: "none", capabilities: new Set(), host: async () => ({}), alive: async () => false,
    close: async () => "gone", label: async () => {} };
  const leaseDeps: LeaseDeps = { env, homedir: () => HOME, now: () => now, procStart: () => null, bootId: () => null,
    readMounts: () => null, hostProbe };
  return { cfg, store, mux, probe, now: () => now, env, self: [process.execPath, "fixture"], hostProbe, leaseDeps } as Ctx;
}

function openSeededStore(): Store { return openStore(DB); }

function printExpected(report: unknown): void {
  if (!report || typeof report !== "object" || "error" in report) throw new Error("qualified throughput report is unavailable");
  const value = report as ThroughputSuccess;
  const baseline = value.identities.find(row => row.identity.kind === IDENTITY.kind && row.identity.command === IDENTITY.command)?.baseline;
  const brokered = value.identities.find(row => row.identity.kind === IDENTITY.kind && row.identity.command === IDENTITY.command)?.brokered;
  if (!baseline || !brokered) throw new Error("qualified identity is missing from throughput report");
  const format = (arm: typeof baseline) => `samples ${arm.samples}, medianWallMs ${arm.medianWallMs}, completions ${arm.completions}, busyHours ${arm.busyHours}, terminalRuns ${arm.terminalRuns}, loadAttributableFailures ${arm.loadAttributableFailures}, loadFailureRate ${arm.loadFailureRate}, completionsPerBusyHour ${arm.completionsPerBusyHour}`;
  const baselineLine = format(baseline);
  const brokeredLine = format(brokered);
  console.log(`expected.baseline: ${EXPECTED_BASELINE}`);
  console.log(`expected.brokered: ${EXPECTED_BROKERED}`);
  console.log("expected.aggregate: baseline 1.2, brokered 1.5, comparison brokered_gte_baseline");
  if (baselineLine !== EXPECTED_BASELINE || brokeredLine !== EXPECTED_BROKERED || value.aggregate.baseline !== 1.2 ||
    value.aggregate.brokered !== 1.5 || value.aggregate.comparison !== "brokered_gte_baseline") {
    throw new Error(`qualified throughput differs: baseline ${baselineLine}; brokered ${brokeredLine}; aggregate ${JSON.stringify(value.aggregate)}`);
  }
}

function reportFor(name: MarkdownCase): string {
  if (name === "qualified") return formatThroughputSection(qualifiedIllustration());
  if (name === "no-activity") return formatThroughputSection(noActivityIllustration());
  if (name === "no-session") return formatThroughputSection(noSessionIllustration());
  return unavailableIllustration();
}

function qualifiedIllustration(): ThroughputSuccess {
  const baseline: ThroughputArm = { cohort: "baseline", samples: 8, medianWallMs: 42_000, completions: 6, busyHours: 5,
    completionsPerBusyHour: 1.2, terminalRuns: 8, loadAttributableFailures: 2, loadFailureRate: 0.25 };
  const brokered: ThroughputArm = { cohort: "brokered", samples: 7, medianWallMs: 35_000, completions: 6, busyHours: 4,
    completionsPerBusyHour: 1.5, terminalRuns: 7, loadAttributableFailures: 0, loadFailureRate: 0 };
  return {
    unit: "heavy commands completed per hour", hourAlignment: "utc", asOf: WRAPUP_NOW,
    windowStart: WRAPUP_NOW - 14 * 24 * 60 * 60 * 1000, windowMs: 14 * 24 * 60 * 60 * 1000, minSamples: 5,
    aggregate: { baseline: 1.2, brokered: 1.5, comparison: "brokered_gte_baseline" },
    identities: [{ identity: IDENTITY, baseline, brokered }],
    omitted: [{ identity: OMITTED, reason: "omitted: baseline 4/5, brokered 5/5 complete samples in the 14-day window", baselineSamples: 4, brokeredSamples: 5 }],
    session: {
      id: 1, startedAt: Date.parse("2026-11-12T08:00:00.000Z"), asOf: WRAPUP_NOW,
      completions: { baseline: 1, brokered: 2 }, busyHours: { baseline: 1, brokered: 2 },
      completionsPerBusyHour: { baseline: 1, brokered: 1 }, loadAttributableFailures: { baseline: 0, brokered: 1 },
      leaseWaitMs: 18_000,
      identities: [{ identity: IDENTITY, baseline: { completions: 1, busyHours: 1, loadAttributableFailures: 0 },
        brokered: { completions: 2, busyHours: 2, loadAttributableFailures: 1 } }],
    },
    coverage: [
      { runtime: "claude", coverage: "observed", counts: { denied: 1, granted: 0, passed: 2, refused: 0 } },
      { runtime: "codex", coverage: "unobserved", counts: null },
      { runtime: "opencode", coverage: "unobserved", counts: null },
      { runtime: "grok", coverage: "unobserved", counts: null },
    ],
  };
}

function noActivityIllustration(): ThroughputSuccess {
  const report = qualifiedIllustration();
  const zero = { completions: 0, busyHours: 0, loadAttributableFailures: 0 };
  return {
    ...report,
    omitted: [],
    session: {
      id: 1, startedAt: Date.parse("2026-11-12T08:00:00.000Z"), asOf: WRAPUP_NOW,
      completions: { baseline: 0, brokered: 0 }, busyHours: { baseline: 0, brokered: 0 },
      completionsPerBusyHour: { baseline: null, brokered: null }, loadAttributableFailures: { baseline: 0, brokered: 0 },
      leaseWaitMs: 0, identities: [{ identity: IDENTITY, baseline: zero, brokered: zero }],
    },
    coverage: [
      { runtime: "claude", coverage: "observed", counts: { denied: 0, granted: 0, passed: 0, refused: 0 } },
      { runtime: "codex", coverage: "unobserved", counts: null },
      { runtime: "opencode", coverage: "unobserved", counts: null },
      { runtime: "grok", coverage: "unobserved", counts: null },
    ],
  };
}

function noSessionIllustration(): ThroughputSuccess {
  const report = qualifiedIllustration();
  return {
    ...report,
    omitted: [],
    session: null,
    coverage: [
      { runtime: "claude", coverage: "observed", counts: null },
      { runtime: "codex", coverage: "unobserved", counts: null },
      { runtime: "opencode", coverage: "unobserved", counts: null },
      { runtime: "grok", coverage: "unobserved", counts: null },
    ],
  };
}

function unavailableIllustration(): string {
  const scratchDir = join(ROOT, "markdown");
  const scratchDb = join(scratchDir, "unavailable.db");
  mkdirSync(scratchDir, { recursive: true });
  for (const suffix of ["", "-wal", "-shm"]) rmSync(scratchDb + suffix, { force: true });
  const store = openStore(scratchDb);
  try {
    const throwingStore = Object.create(store) as Store;
    Object.defineProperty(throwingStore, "bypassEvents", {
      value: { counts: () => { throw new Error("bypass coverage read failed"); } },
    });
    const report = reportThroughput({ store: throwingStore, now: () => WRAPUP_NOW }, {
      id: 1, startedAt: Date.parse("2026-11-12T08:00:00.000Z"),
    });
    return formatThroughputSection(report);
  } finally {
    store.close();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(scratchDb + suffix, { force: true });
  }
}

async function statusEnvelope(name: string): Promise<unknown> {
  const store = openSeededStore();
  try {
    let selected: Store = store;
    if (name === "unavailable") {
      selected = Object.create(store) as Store;
      Object.defineProperty(selected, "bypassEvents", { value: { counts: () => { throw new Error("bypass coverage read failed"); } } });
    }
    return await status(context(selected, FIXED_NOW), {});
  } finally { store.close(); }
}

function printStatusCommand(): void {
  console.log(`MAESTRO_HOME=${HOME} node ${join(SOURCE, "src/cli/bin.ts")} status`);
  console.log(`Run from ${CHECKOUT}; filtered examples: status --active and status <run-id>`);
}

async function setup(): Promise<void> {
  safeRoot();
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(HOME, { recursive: true });
  mkdirSync(CHECKOUT, { recursive: true });
  execFileSync("git", ["init", "-q", CHECKOUT]);
  mkdirSync(join(CHECKOUT, ".maestro"), { recursive: true });
  writeFileSync(join(CHECKOUT, ".maestro", "config.yml"), configText());
  seedDatabase("qualified");
  const report = await statusEnvelope("qualified") as { throughput: unknown };
  printExpected(report.throughput);
  console.log(`status ${JSON.stringify(report)}`);
  console.log(`wrapup ${reportFor("qualified")}`);
  console.log(`database ${DB}`);
  console.log(`asOf ${new Date(FIXED_NOW).toISOString()}`);
  printStatusCommand();
  console.log("commands: markdown qualified|no-activity|no-session|unavailable; seed qualified|omitted|empty|no-activity|no-session; status <case>; reset");
}

async function main(): Promise<void> {
  const [commandValue, caseValue] = process.argv.slice(2);
  const command = commandValue as Command | undefined;
  if (command === "reset" && process.argv.length === 3) {
    safeRoot();
    rmSync(ROOT, { recursive: true, force: true });
    console.log(`reset ${ROOT}`);
    return;
  }
  if (command === "setup" && process.argv.length === 3) { await setup(); return; }
  safeRoot();
  if (command === "seed" && caseValue && CASES.includes(caseValue as CaseName) && process.argv.length === 4) {
    seedDatabase(caseValue);
    console.log(`seeded ${caseValue} database ${DB}`);
    printStatusCommand();
    return;
  }
  if (command === "markdown" && caseValue && MARKDOWN_CASES.includes(caseValue as MarkdownCase) && process.argv.length === 4) {
    console.log(reportFor(caseValue as MarkdownCase));
    return;
  }
  if (command === "status" && caseValue && [...CASES, "unavailable"].includes(caseValue as CaseName | "unavailable") && process.argv.length === 4) {
    seedDatabase(caseValue === "unavailable" ? "qualified" : caseValue);
    console.log(JSON.stringify(await statusEnvelope(caseValue)));
    return;
  }
  throw new Error(`Usage: node scripts/f9-signoff.ts setup|reset|seed <${CASES.join("|")}>|status <case>|markdown <${MARKDOWN_CASES.join("|")}>`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}

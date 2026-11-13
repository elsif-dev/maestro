import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { makeProject, type Project } from "../helpers/project.ts";

// F9 S18: the read-only throughput load is window-bounded, keeps no-prefix
// lease waits, parses nothing, and leaves every row exactly as it found it.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WINDOW = 14 * DAY;
const ASOF = 1_794_443_400_000; // 2026-11-12T00:30:00.000Z
const WINDOW_START = ASOF - WINDOW;
const CHECKOUT = "/work/app";
const IDENTITY = JSON.stringify(["test: npm run test:quiet"]);
const DB = ".maestro/maestro.db";

type RowFixture = Record<string, any>;

function insertRun(p: Project, id: string, over: RowFixture = {}): void {
  const { createdAt = ASOF - 2 * HOUR, ...rest } = over;
  p.store.insertRun({
    id,
    role: "ts-writer",
    requested_tier: "sonnet",
    label: "",
    tags: {},
    brief_path: `brief-${id}`,
    checkout: CHECKOUT,
    cwd: CHECKOUT,
    timeout_s: 60,
    deadline_at: createdAt + DAY,
    created_at: createdAt,
    status: "done",
    cohort: "brokered",
    prefix_identities: IDENTITY,
    lease_wait_ms: 0,
    concluded_at: createdAt + MINUTE,
    ...rest,
  } as any);
}

function insertAttempt(
  p: Project,
  runId: string,
  n: number,
  over: RowFixture = {},
): void {
  const launchedAt = over.launched_at ?? ASOF - 2 * HOUR;
  p.store.insertAttempt({
    run_id: runId,
    n,
    tier: "sonnet",
    runtime: "claude",
    model: "m",
    argv: [],
    env: {},
    mux: "none",
    launched_at: launchedAt,
    started_at: launchedAt + 1,
    ended_at: launchedAt + MINUTE,
    exit_code: 0,
    log_path: `${p.runsDir}/${runId}.${n}.jsonl`,
    ...over,
  } as any);
}

function insertSample(
  p: Project,
  runId: string,
  over: RowFixture = {},
): void {
  const endedAt = over.endedAt ?? ASOF - HOUR;
  p.store.commandSamples.append({
    checkout: CHECKOUT,
    kind: "test",
    command: "npm run test:quiet",
    runId,
    attemptN: 1,
    commandIndex: 0,
    startedAt: endedAt - 2 * MINUTE,
    endedAt,
    wallMs: 2 * MINUTE,
    cpuMs: MINUTE,
    cpuRatio: 0.5,
    peakRssBytes: 4096,
    exitCode: 0,
    exitSignal: null,
    method: "linux-proc",
    cohort: "brokered",
    ...over,
  });
}

function bind(sql: string, start: number, end: number): number[] {
  const count = (sql.match(/\?/g) ?? []).length;
  return Array.from({ length: count }, (_, index) => (index === 0 ? start : end));
}

function snapshot(p: Project): Record<string, unknown[]> {
  const db = new DatabaseSync(join(p.root, DB));
  try {
    return {
      runs: db.prepare("SELECT * FROM runs ORDER BY id").all() as unknown[],
      attempts: db.prepare("SELECT * FROM attempts ORDER BY run_id, n").all() as unknown[],
      samples: db.prepare("SELECT * FROM command_samples ORDER BY id").all() as unknown[],
    };
  } finally {
    db.close();
  }
}

test("F9 S18 throughput load bounds comparison rows, keeps no-prefix waits, and does not write", async () => {
  const p = makeProject();
  try {
    // A module that does not exist in Task 1 (or an unexported key later) fails
    // this test rather than passing quietly.
    const { throughputSql } = await import("../../src/store/sqlite.ts");

    const oldEndedAt = WINDOW_START - HOUR;
    const recentEndedAt = ASOF - HOUR;

    insertRun(p, "s18-recent", { concluded_at: ASOF - HOUR });
    insertAttempt(p, "s18-recent", 1, { load_attributable: false, started_at: ASOF - 2 * HOUR + 1 });
    insertAttempt(p, "s18-recent", 2, { load_attributable: true, started_at: ASOF - 90 * MINUTE });
    insertSample(p, "s18-recent", { endedAt: recentEndedAt });

    insertRun(p, "s18-old", { createdAt: WINDOW_START - 10 * HOUR, concluded_at: oldEndedAt });
    insertSample(p, "s18-old", { endedAt: oldEndedAt });

    insertRun(p, "s18-inflight", {
      createdAt: ASOF - 3 * HOUR,
      concluded_at: null,
      status: "running",
      lease_wait_started_at: ASOF - 90 * MINUTE,
    });
    insertAttempt(p, "s18-inflight", 1, { started_at: undefined, exit_code: undefined, ended_at: undefined });

    // The load must return the stored string without parsing it.
    insertRun(p, "s18-malformed", { prefix_identities: "not json at all" });

    insertRun(p, "s18-wait", {
      createdAt: ASOF - 3 * HOUR,
      concluded_at: ASOF - HOUR,
      status: "stopped",
      prefix_identities: null,
      lease_wait_ms: 18_000,
      lease_wait_started_at: ASOF - 3 * HOUR,
    });
    insertRun(p, "s18-wait-after-window", {
      createdAt: ASOF + MINUTE,
      concluded_at: ASOF + 2 * MINUTE,
      lease_wait_ms: 0,
      lease_wait_started_at: ASOF + MINUTE,
    });
    insertRun(p, "s18-wait-starts-at-end", {
      createdAt: ASOF,
      concluded_at: ASOF,
      lease_wait_ms: 1,
      lease_wait_started_at: null,
    });

    const before = snapshot(p);

    const comparison = p.store.throughput.load({ start: WINDOW_START, end: ASOF });
    const session = p.store.throughput.load({ start: ASOF - 30 * DAY, end: ASOF });

    assert.equal(comparison.samples.some((sample) => sample.endedAt === oldEndedAt), false, "a sample before the 14-day window is not in the comparison load");
    assert.equal(session.samples.some((sample) => sample.endedAt === oldEndedAt), true, "an earlier session start still sees the older sample");
    assert.equal(comparison.samples.some((sample) => sample.endedAt === recentEndedAt), true);

    assert.ok(comparison.runs.some((run) => run.id === "s18-inflight"), "an in-flight prefix run is returned");
    assert.ok(comparison.runs.some((run) => run.id === "s18-malformed"), "a malformed prefix string is returned, not thrown on");
    assert.equal(comparison.runs.some((run) => run.id === "s18-wait"), false, "a no-prefix run is never a comparison member");
    assert.ok(comparison.leaseWaitRuns.some((run) => run.id === "s18-wait" && run.leaseWaitMs === 18_000), "a no-prefix wait still reaches leaseWaitRuns");
    assert.equal(comparison.leaseWaitRuns.some((run) => run.id === "s18-wait-after-window"), false, "a wait starting after the window is excluded");
    assert.ok(comparison.leaseWaitRuns.some((run) => run.id === "s18-wait-starts-at-end"), "a closed wait starting exactly at end is included");

    const recent = comparison.runs.find((run) => run.id === "s18-recent")!;
    assert.equal(recent.loadAttributable, true, "the latest attempt supplies load_attributable");
    assert.equal(recent.workerStartedAt, ASOF - 90 * MINUTE, "workerStartedAt is the latest attempt started_at");
    assert.equal(recent.prefixIdentities, IDENTITY);

    // The concluded statement must keep the runs_active index instead of
    // letting the planner fall back to a full scan; the samples statement is a
    // bounded scan, so only its SQL text is asserted.
    const db = new DatabaseSync(join(p.root, DB));
    try {
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${throughputSql.concluded}`)
        .all(...bind(throughputSql.concluded, WINDOW_START, ASOF)) as Array<{ detail: string }>;
      assert.ok(plan.some((row) => /runs_active/.test(row.detail)), `concluded plan used ${plan.map((row) => row.detail).join(" | ")}`);
    } finally {
      db.close();
    }
    assert.match(throughputSql.active, /concluded_at\s+IS\s+NULL/i);
    assert.match(throughputSql.samples, /ended_at\s*>=\s*\?/i);
    assert.match(throughputSql.samples, /ended_at\s*<=\s*\?/i);

    assert.deepEqual(snapshot(p), before, "the load leaves runs, attempt verdicts, and samples untouched");
    assert.equal(existsSync(join(p.root, ".maestro", "leases.db")), false, "the throughput load does not open or create leases.db");
  } finally {
    p.store.close();
  }
});

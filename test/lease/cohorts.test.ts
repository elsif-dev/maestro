import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { makeProject, fakeClock } from "../helpers/project.ts";

const command = "npm run test:quiet";
const WINDOW = 14 * 24 * 60 * 60 * 1000;

function addSample(p: ReturnType<typeof makeProject>, runId: string, cohort: "baseline" | "brokered", endedAt: number,
  kind: "setup" | "prepare" | "test" = "test", sampleCommand = command, commandIndex = 0): void {
  p.store.commandSamples.append({ checkout: p.root, kind, command: sampleCommand, runId, attemptN: 1, commandIndex, startedAt: endedAt - 1, endedAt,
    wallMs: 1, cpuMs: 1, cpuRatio: 1, peakRssBytes: 10, exitCode: 0, exitSignal: null, method: "linux-proc", cohort } as any);
}

function cursor(p: ReturnType<typeof makeProject>): { state: string; turn: number } | undefined {
  const db = new DatabaseSync(`${p.root}/.maestro/maestro.db`);
  try { return db.prepare("SELECT state, turn FROM cohort_cursors WHERE checkout = ? AND kind = 'test' AND command = ?").get(p.root, command) as any; }
  finally { db.close(); }
}

function select(p: ReturnType<typeof makeProject>, id: string, commands: any[], asOf: number): any {
  const run: any = { id, role: "ts-writer", requested_tier: "sonnet", label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root,
    timeout_s: 60, created_at: asOf, status: "pending", cohort: "brokered", cohort_identity: null };
  p.store.tx(() => {
    (p.store as any).cohorts.selectAndInsertRun(run, commands, asOf);
    p.store.insertRun(run);
    p.store.insertAttempt({ run_id: id, n: 1, tier: "sonnet", runtime: "codex", model: "m", argv: [], env: {}, mux: "none", log_path: `${p.runsDir}/${id}.jsonl` });
  });
  return run;
}

test("F8 S1 alternating cohort fill counts complete samples in the inclusive window", () => {
  const p = makeProject();
  const api = (p.store as any).cohorts;
  assert.ok(api, "Store.cohorts API must exist");
  const clock = fakeClock(100);
  const prefix = [{ checkout: p.root, kind: "test", command }];
  const selected: string[] = [];
  for (let i = 0; i < 10; i++) {
    const runId = `f8-fill-${i}`;
    const run = select(p, runId, prefix, clock.now());
    selected.push(run.cohort);
    addSample(p, runId, run.cohort, clock.now());
    clock.advance(1);
  }
  assert.deepEqual(selected, ["baseline", "brokered", "baseline", "brokered", "baseline", "brokered", "baseline", "brokered", "baseline", "brokered"]);
  const next = select(p, "f8-after-full", prefix, clock.now());
  assert.equal(next.cohort, "brokered", "once each arm has five complete samples, selection is brokered only");
  p.store.close();
});

test("F8 S2 expired evidence reopens filling and only persisted samples fill the fifth slot", () => {
  const p = makeProject();
  const api = (p.store as any).cohorts;
  assert.ok(api, "Store.cohorts API must exist");
  const clock = fakeClock(100);
  const prefix = [{ checkout: p.root, kind: "test", command }];
  for (let i = 0; i < 8; i++) {
    const runId = `f8-expire-${i}`;
    const run = select(p, runId, prefix, clock.now());
    addSample(p, runId, run.cohort, clock.now());
    clock.advance(1);
  }
  // The lower boundary is inclusive: the sample exactly 14 days old still counts.
  const boundary = api.history({ checkout: p.root, kind: "test", command }, clock.now() - 8 + WINDOW);
  assert.equal(boundary.samples.length, 8);
  const failedTurn = select(p, "f8-failed-dispatch", prefix, clock.now());
  assert.equal(failedTurn.cohort, "baseline");
  assert.equal(cursor(p)?.state, "filling", "selecting the fifth dispatch cannot mark full before its sample is imported");
  assert.equal(api.history({ checkout: p.root, kind: "test", command }, clock.now()).samples.length, 8);
  assert.equal(cursor(p)?.turn, 9, "a failed dispatch still consumes an alternation turn");
  assert.equal(api.history({ checkout: p.root, kind: "test", command }, clock.now()).samples.length, 8, "failed dispatch contributes no sample");
  clock.advance(1);
  const brokeredTurn = select(p, "f8-brokered-turn", prefix, clock.now());
  assert.equal(brokeredTurn.cohort, "brokered");
  addSample(p, "f8-brokered-turn", "brokered", clock.now());
  const finalBaseline = select(p, "f8-final-baseline", prefix, clock.now());
  assert.equal(finalBaseline.cohort, "baseline");
  addSample(p, "f8-final-baseline", "baseline", clock.now());
  assert.equal(select(p, "f8-brokered-only", prefix, clock.now()).cohort, "brokered");
  assert.equal(cursor(p)?.state, "full");
  // Expire every complete sample by advancing beyond the inclusive window; fill resets to baseline.
  clock.advance(WINDOW + 2);
  const reopened = select(p, "f8-reopened", prefix, clock.now());
  assert.equal(reopened.cohort, "baseline");
  assert.equal(cursor(p)?.state, "filling");
  assert.equal(api.history({ checkout: p.root, kind: "test", command }, clock.now()).samples.length, 0);
  p.store.close();
});

test("F8 S3 concurrent cohort selection serializes turn and run insertion", async () => {
  const p = makeProject();
  const api = (p.store as any).cohorts;
  assert.ok(api, "Store.cohorts API must exist");
  const prefix = [{ checkout: p.root, kind: "test", command }];
  const results = await Promise.all(["concurrent-a", "concurrent-b"].map(id => Promise.resolve().then(() => select(p, id, prefix, 1))));
  assert.deepEqual(results.map((x: any) => x.cohort).sort(), ["baseline", "brokered"]);
  p.store.close();
});

test("F8 S8 mixed prefix selects first underfilled identity and records incidental samples", () => {
  const p = makeProject();
  const api = (p.store as any).cohorts;
  assert.ok(api, "Store.cohorts API must exist");
  const clock = fakeClock(1);
  const setup = { checkout: p.root, kind: "setup", command: "npm run setup" };
  const testIdentity = { checkout: p.root, kind: "test", command };
  const prefix = [setup, testIdentity];
  const selected: string[] = [];
  for (let i = 0; i < 10; i++) {
    const runId = `f8-mixed-${i}`;
    const run = select(p, runId, prefix, clock.now());
    selected.push(run.cohort_identity);
    // Both commands execute in the run and inherit its one cohort; the second gets incidental samples.
    addSample(p, runId, run.cohort, clock.now(), "setup", setup.command, 0);
    addSample(p, runId, run.cohort, clock.now(), "test", command, 1);
    clock.advance(1);
  }
  assert.ok(selected.slice(0, 9).every(identity => identity.startsWith("setup: ")), "the first underfilled identity in execution order remains the decision identity until setup fills");
  assert.equal(selected[9], null, "when both identities have five baseline samples, selection is brokered with no decision identity");
  for (const identity of [setup, testIdentity]) {
    const history = api.history(identity, clock.now());
    assert.equal(history.samples.length, 10);
    assert.deepEqual(history.samples.reduce((counts: Record<string, number>, sample: any) => {
      counts[sample.cohort] = (counts[sample.cohort] ?? 0) + 1; return counts;
    }, {}), { baseline: 5, brokered: 5 });
  }
  p.store.close();
});

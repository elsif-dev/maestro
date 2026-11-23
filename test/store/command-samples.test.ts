import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { openStore } from "../../src/store/sqlite.ts";
import { leaseDbPath } from "../../src/config/home.ts";
import { makeProject } from "../helpers/project.ts";

test("F3 S1 checkout command samples", () => {
  const p = makeProject();
  const store = openStore(p.ctx().cfg.dir + "/maestro.db");
  const base = { checkout: p.root, command: "  echo   hi ", runId: "r1", attemptN: 1, commandIndex: 0,
    startedAt: 1, endedAt: 3, wallMs: 2, cpuMs: 1, cpuRatio: 0.5, peakRssBytes: 4096,
    exitCode: 0, exitSignal: undefined, method: "linux-proc" as const };
  const setup = store.commandSamples.append({ ...base, kind: "setup" });
  store.commandSamples.append({ ...base, kind: "test", runId: "r2", command: "echo hi" });
  assert.equal(store.commandSamples.recent(p.root, "setup", "echo hi").length, 1);
  assert.equal(store.commandSamples.recent(p.root, "test", "echo hi").length, 1);
  assert.equal(store.commandSamples.recent(p.root, "setup", "echo hi")[0]?.id, setup.id);
  store.commandSamples.append({ ...base, kind: "setup", cpuMs: 999 });
  assert.equal(store.commandSamples.recent(p.root, "setup", "echo hi").length, 1);
  assert.equal(store.commandSamples.recent(p.root, "setup", "echo hi")[0]?.cpuMs, 1);

  const path = leaseDbPath(p.ctx().env, () => p.ctx().env.HOME!);
  const leaseDb = new DatabaseSync(path);
  assert.equal(leaseDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='command_samples'").get(), undefined);
  leaseDb.close();
  store.close();
});

// #306: an even sample count averages the two middle samples; lease.est_duration_ms is an
// INTEGER STRICT column, so the median must be a whole number of milliseconds.
test("#306 medianWall rounds an even-count median to an integer", () => {
  const p = makeProject();
  const store = openStore(p.ctx().cfg.dir + "/maestro.db");
  const base = { checkout: p.root, kind: "test" as const, command: "npm test", attemptN: 1, commandIndex: 0,
    startedAt: 1, endedAt: 3, cpuMs: 1, cpuRatio: 0.5, peakRssBytes: 4096,
    exitCode: 0, exitSignal: undefined, method: "linux-proc" as const };
  store.commandSamples.append({ ...base, runId: "a", wallMs: 1_000 });
  store.commandSamples.append({ ...base, runId: "b", wallMs: 1_001 });
  const median = store.commandSamples.medianWall(p.root, "test", "npm test");
  assert.equal(median, 1_001, "1000.5 rounds to 1001");
  assert.ok(Number.isInteger(median));
  store.commandSamples.append({ ...base, runId: "c", wallMs: 1_003 });
  assert.equal(store.commandSamples.medianWall(p.root, "test", "npm test"), 1_001, "odd count is the middle sample");
  store.close();
});

test("#306 medianWall averages the two middle samples, not the mean, and rounds a fractional sample", () => {
  const p = makeProject();
  const store = openStore(p.ctx().cfg.dir + "/maestro.db");
  const base = { checkout: p.root, kind: "test" as const, attemptN: 1, commandIndex: 0,
    startedAt: 1, endedAt: 3, cpuMs: 1, cpuRatio: 0.5, peakRssBytes: 4096,
    exitCode: 0, exitSignal: undefined, method: "linux-proc" as const };
  for (const [i, wallMs] of [10, 20, 31, 100].entries()) store.commandSamples.append({ ...base, command: "even", runId: `e${i}`, wallMs });
  assert.equal(store.commandSamples.medianWall(p.root, "test", "even"), 26, "(20 + 31) / 2 = 25.5 rounds to 26; the mean would be 40");
  store.commandSamples.append({ ...base, command: "single", runId: "s", wallMs: 1_523.7 });
  assert.equal(store.commandSamples.medianWall(p.root, "test", "single"), 1_524, "a fractional stored sample still rounds");
  store.close();
});

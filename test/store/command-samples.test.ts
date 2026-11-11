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

import { test } from "node:test";
import assert from "node:assert/strict";
import { makeProject } from "../helpers/project.ts";

function runWithIdentity(p: ReturnType<typeof makeProject>, id: string, verdict: { load_attributable?: boolean; load_reason?: string | null } = {}) {
  const run = { id, role: "ts-writer", requested_tier: "sonnet", label: "", tags: { test: "true" }, brief_path: "b", checkout: p.root,
    cwd: p.root, timeout_s: 60, created_at: 1, concluded_at: 10, status: "error" as const, cohort: "brokered",
    cohort_identity: "test: npm run test:quiet", had_host_prefix: true,
    prefix_identities: JSON.stringify([{ kind: "test", command: "npm run test:quiet" }]) };
  p.store.insertRun(run as any);
  p.store.insertAttempt({ run_id: id, n: 1, tier: "sonnet", runtime: "codex", model: "m", argv: [], env: {}, mux: "none", exit_code: 127,
    ended_at: 10, stop_reason: "host failed: start", log_path: `${p.runsDir}/${id}.1.jsonl`, ...verdict } as any);
}

test("F8 S17 cohort history shape", () => {
  const p = makeProject();
  runWithIdentity(p, "history-r1");
  p.store.insertAttempt({ run_id: "history-r1", n: 2, tier: "sonnet", runtime: "codex", model: "m", argv: [], env: {}, mux: "none", exit_code: 127,
    ended_at: 10, stop_reason: "host failed: retry", log_path: `${p.runsDir}/history-r1.2.jsonl` } as any);
  const history = (p.store as any).cohorts.history({ checkout: p.root, kind: "test", command: "npm run test:quiet" }, 20);
  assert.deepEqual(Object.keys(history).sort(), ["asOf", "samples", "taggedFailures", "terminalRuns", "windowStart"].sort());
  assert.equal(history.samples.length, 0);
  assert.equal(history.terminalRuns.length, 1, "a run with retries is counted once per identity");
  assert.equal(history.terminalRuns[0].loadAttributable, null);
  assert.equal(history.terminalRuns[0].loadReason, null);
  for (const field of ["runId", "cohort", "createdAt", "concludedAt", "status", "leaseWaitMs", "loadAttributable", "loadReason"])
    assert.ok(field in history.terminalRuns[0], `terminal run exposes ${field}`);
  assert.equal("failure_rate" in history, false);
  p.store.close();
});

test("F8 S17 cohort history tagged failure", () => {
  const p = makeProject();
  runWithIdentity(p, "history-tagged", { load_attributable: true, load_reason: "above_threshold" });
  const history = (p.store as any).cohorts.history({ checkout: p.root, kind: "test", command: "npm run test:quiet" }, 20);
  assert.equal(history.taggedFailures.length, 1);
  assert.ok(history.taggedFailures.some((run: any) => run.runId === "history-tagged" && run.loadAttributable === true && run.loadReason === "above_threshold"));
  p.store.close();
});

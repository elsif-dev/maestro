import assert from "node:assert/strict";
import { test } from "node:test";
import { status } from "../../src/dispatch/status.ts";
import { auditWorld, seedRuns } from "../helpers/audit-fixture.ts";

test("F5 S6 status attaches waits[] for a gate without changing the gate audit", async () => {
  const world = auditWorld();
  try {
    seedRuns(world);
    const path = world.alpha.plan;
    world.store.gateEvents.appendOnce({ key: world.alpha.ref.key, stage: "plan", path, version: 1, type: "gate_wait",
      unique_key: "gate-wait-status", at: 300, data: { stage: "plan", path, revision_hash: "c".repeat(64), cohort: "human-path",
        ready_at: new Date(100).toISOString(), ready_source: "gate_start", approval_commit: "approval", approval_at: new Date(300).toISOString(), wait_ms: 200 } });
    const result = await status(world.ctx(), { ids: ["alpha-1"] }) as Array<{ audit?: { gates: unknown[]; waits?: Array<{ wait_ms: number }> } }>;
    assert.equal(result[0]?.audit?.waits?.[0]?.wait_ms, 200);
  } finally { world.close(); }
});

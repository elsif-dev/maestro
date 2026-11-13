/** #235: explicit leases taken by a merge-queue child inherit F4 priority from the trusted run record. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execLeasePriority, runLeasePriority } from "../../src/lease/priority.ts";
import { mintToken } from "../../src/inbox/tokens.ts";
import type { Run } from "../../src/store/store.ts";
import { makeProject } from "../helpers/project.ts";

function run(id: string, overrides: Partial<Run> = {}): Run {
  return {
    id, role: "qa", requested_tier: "sonnet", label: "l", tags: {}, brief_path: "b", checkout: "/c",
    cwd: "/c", timeout_s: 60, created_at: Date.now(), status: "running", ...overrides,
  };
}

test("#235 runLeasePriority is 1 for lease_priority 1 or the trusted queue_child_of tag, else 0", () => {
  assert.equal(runLeasePriority(undefined), 0);
  assert.equal(runLeasePriority(run("a")), 0);
  assert.equal(runLeasePriority(run("a", { lease_priority: 0 })), 0);
  assert.equal(runLeasePriority(run("a", { lease_priority: 1 })), 1);
  assert.equal(runLeasePriority(run("a", { tags: { queue_child_of: "q1" } })), 1);
  assert.equal(runLeasePriority(run("a", { lease_priority: 7 })), 0);
});

test("#235 lease exec takes the run's priority only when the run token proves the caller is that run", () => {
  const p = makeProject();
  const child = run("child", { lease_priority: 1, tags: { queue_child_of: "q1" } });
  p.store.insertRun(child);
  p.store.insertRun(run("other"));
  const childToken = mintToken(p.store, "child", Date.now());
  const otherToken = mintToken(p.store, "other", Date.now());
  assert.equal(execLeasePriority(p.store, childToken, child), 1);
  // MAESTRO_RUN_ID alone is caller input: a spoofed run id without that run's token stays routine.
  assert.equal(execLeasePriority(p.store, undefined, child), 0);
  assert.equal(execLeasePriority(p.store, otherToken, child), 0);
  assert.equal(execLeasePriority(p.store, "not-a-token", child), 0);
  assert.equal(execLeasePriority(p.store, childToken, undefined), 0);
});

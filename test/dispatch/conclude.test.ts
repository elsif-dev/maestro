import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { concludeRun } from "../../src/dispatch/conclude.ts";
import { mintToken, resolveToken } from "../../src/inbox/tokens.ts";
import { openStore } from "../../src/store/sqlite.ts";
import type { Run, RunStatus } from "../../src/store/store.ts";
import { createTree, releaseTasks } from "../../src/tasks/tree.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "maestro-conclude-"));
  const store = openStore(join(dir, "db.sqlite"));
  const { id: treeId, keys } = createTree(store, { title: "Work", tasks: [
    { key: "active", title: "Active", children: [{ key: "open", title: "Open" }] },
    { key: "terminal", title: "Terminal" },
  ] }, 1, dir);
  const run: Run = { id: "r1", role: "dev", requested_tier: "cheap", label: "r1", tags: {},
    brief_path: "b", checkout: "c", cwd: "c", timeout_s: 1, deadline_at: 2,
    created_at: 1, status: "running", task_tree: treeId };
  store.insertRun(run);
  store.tasks.cas(keys.active!, {}, { state: "in_progress", assignee: run.id });
  store.tasks.cas(keys.open!, {}, { assignee: run.id });
  return { store, treeId, keys, run };
}

for (const status of ["error", "timeout", "stopped", "never_started", "done"] as const) {
  test(`releaseTasks handles ${status}`, () => {
    const { store, treeId, keys, run } = setup();
    releaseTasks(store, run.id, status, 5);
    const active = store.tasks.get(keys.active!)!;
    const open = store.tasks.get(keys.open!)!;
    assert.equal(active.state, status === "done" ? "open" : "failed");
    assert.equal(active.assignee, status === "done" ? undefined : run.id);
    assert.equal(active.updated_at, 5);
    assert.equal(open.state, "open");
    assert.equal(open.assignee, undefined);
    const events = store.tasks.events({ treeIds: [treeId], afterSeq: 0 }).filter(e => e.kind === "released");
    assert.deepEqual(events.map(e => [e.task_id, e.actor, e.from_state, e.to_state, e.note]), [
      [keys.active, "maestro", "in_progress", status === "done" ? "open" : "failed",
        status === "done" ? `run ${run.id} finished without marking this task` : `run ${run.id} ended: ${status}`],
      [keys.open, "maestro", "open", "open", undefined],
    ]);
    store.close();
  });
}

test("releaseTasks leaves terminal tasks alone", () => {
  for (const state of ["done", "failed", "cancelled"] as const) {
    const { store, treeId, keys, run } = setup();
    const id = keys.terminal!;
    store.tasks.cas(id, {}, { state, assignee: run.id });
    const before = store.tasks.get(id);
    releaseTasks(store, run.id, "error", 5);
    assert.deepEqual(store.tasks.get(id), before);
    assert.equal(store.tasks.events({ treeIds: [treeId], afterSeq: 0 }).filter(e => e.kind === "released" && e.task_id === id).length, 0);
    store.close();
  }
});

test("releaseTasks auto-closes when the last top-level task becomes terminal", () => {
  const { store, treeId, keys, run } = setup();
  store.tasks.cas(keys.terminal!, {}, { state: "done" });
  releaseTasks(store, run.id, "error", 5);
  assert.equal(store.tasks.getTree(treeId)?.closed_at, 5);
  assert.equal(store.tasks.events({ treeIds: [treeId], afterSeq: 0 }).filter(e => e.kind === "tree_closed").length, 1);
  store.close();
});

test("concludeRun is idempotent and revokes tokens", () => {
  const { store, treeId, keys, run } = setup();
  const token = mintToken(store, run.id, 2);
  assert.equal(resolveToken(store, token).runId, run.id);
  assert.equal(concludeRun(store, run.id, { status: "error" }, 5), true);
  const first = store.tasks.events({ treeIds: [treeId], afterSeq: 0 });
  assert.equal(store.getRun(run.id)?.concluded_at, 5);
  assert.equal(store.tasks.get(keys.active!)?.state, "failed");
  assert.throws(() => resolveToken(store, token), /inbox: invalid or revoked token/);
  assert.equal(concludeRun(store, run.id, { status: "done" }, 6), false);
  assert.deepEqual(store.tasks.events({ treeIds: [treeId], afterSeq: 0 }), first);
  assert.equal(store.getRun(run.id)?.status, "error");
  store.close();
});

test("concludeRun uses the stored status when set does not provide one", () => {
  const { store, keys, run } = setup();
  store.casRun(run.id, {}, { status: "timeout" satisfies RunStatus });
  assert.equal(concludeRun(store, run.id, {}, 5), true);
  assert.equal(store.tasks.get(keys.active!)?.state, "failed");
  store.close();
});

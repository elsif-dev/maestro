import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../../src/store/sqlite.ts";
import type { Run, Store, TaskState } from "../../src/store/store.ts";
import { addTask, claimTask, closeTree, createTree, taskEvents, updateTask, WAKING, type TaskPatch } from "../../src/tasks/tree.ts";

const controller = { kind: "controller" as const };
const worker = { kind: "worker" as const, runId: "r1" };

function setup(items = [{ key: "a", title: "A" }, { key: "b", title: "B" }]) {
  const dir = mkdtempSync(join(tmpdir(), "maestro-task-update-"));
  const store = openStore(join(dir, "db.sqlite"));
  const { id, keys } = createTree(store, { title: "Work", tasks: items }, 1, dir);
  const run: Run = { id: "r1", role: "dev", requested_tier: "cheap", label: "r1", tags: {}, brief_path: "b",
    checkout: "c", cwd: "c", timeout_s: 1, deadline_at: 2, created_at: 1, status: "running", task_tree: id };
  store.insertRun(run);
  return { store, dir, treeId: id, keys };
}

test("permission table", () => {
  type Row = ["worker" | "controller", TaskState, boolean, TaskPatch, TaskState | string];
  const rows: Row[] = [
    ["worker", "open", true, { state: "in_progress" }, "in_progress"],
    ["worker", "open", true, { state: "done" }, "done"],
    ["worker", "in_progress", true, { state: "failed", note: "blocked" }, "failed"],
    ["worker", "open", true, { note: "working" }, "open"],
    ["worker", "open", true, { unassign: true }, "open"],
    ["worker", "open", true, { unassign: true, state: "done" }, "cannot move"],
    ["worker", "open", false, { state: "done" }, "not yours"],
    ["worker", "done", true, { state: "open" }, "cannot move"],
    ["worker", "open", true, { state: "cancelled" }, "cannot move"],
    ["worker", "open", true, { title: "Edit" }, "not yours"],
    ["worker", "open", true, { assignee: "r2" }, "not yours"],
    ["worker", "in_progress", true, { unassign: true }, "cannot move"],
    ["controller", "done", false, { state: "open" }, "open"],
    ["controller", "open", false, { state: "cancelled" }, "cancelled"],
    ["controller", "open", false, { assignee: "r2" }, "open"],
    ["controller", "open", false, { parent_id: "b" }, "open"],
    ["controller", "open", false, { depends_on: ["b"] }, "open"],
    ["controller", "open", false, { depends_on: ["b"], note: "cycle" }, "dependency would create a cycle"],
  ];
  for (const [actor, starting, assigned, patch, expected] of rows) {
    const { store, dir, treeId, keys } = setup();
    const taskId = keys.a!;
    store.tasks.cas(taskId, { state: "open" }, { state: starting, assignee: assigned ? "r1" : null });
    if (expected === "dependency would create a cycle") store.tasks.setDeps(keys.b!, [taskId]);
    const resolved: TaskPatch = { ...patch,
      ...(patch.parent_id === "b" ? { parent_id: keys.b } : {}),
      ...(patch.depends_on ? { depends_on: [keys.b!] } : {}) };
    const call = () => updateTask(store, actor === "worker" ? worker : controller, taskId, resolved, 2, dir);
    if (["not yours", "cannot move", "dependency would create a cycle"].includes(expected)) {
      assert.throws(call, new RegExp(expected === "not yours" ? `tasks: task ${taskId} is not yours`
        : expected === "cannot move" ? `tasks: cannot move ${taskId} from ${starting} to ${patch.state ?? "open"}` : expected));
    } else {
      assert.equal(call().state, expected, `${actor} ${starting} ${JSON.stringify(patch)}`);
      if (patch.unassign) assert.equal(store.tasks.get(taskId)?.assignee, undefined);
      if (patch.parent_id) assert.equal(store.tasks.get(taskId)?.parent_id, keys.b);
      if (patch.depends_on) assert.deepEqual(store.tasks.deps(treeId), [{ task_id: taskId, depends_on: keys.b! }]);
    }
    store.close();
  }
});

test("last top-level task closes tree, and controller reopen clears closed_at", () => {
  const { store, dir, treeId, keys } = setup();
  updateTask(store, controller, keys.a!, { state: "done" }, 2, dir);
  assert.equal(store.tasks.getTree(treeId)?.closed_at, undefined);
  updateTask(store, controller, keys.b!, { state: "cancelled" }, 3, dir);
  assert.equal(store.tasks.getTree(treeId)?.closed_at, 3);
  assert.equal(store.tasks.events({ treeIds: [treeId], afterSeq: 0 }).at(-1)?.kind, "tree_closed");
  assert.throws(() => updateTask(store, controller, keys.a!, { note: "no" }, 4, dir), /is closed/);
  store.tasks.cas(keys.a!, { assignee: undefined }, { assignee: "r1" });
  updateTask(store, controller, keys.a!, { state: "open" }, 5, dir);
  assert.equal(store.tasks.getTree(treeId)?.closed_at, undefined);
  assert.equal(store.tasks.get(keys.a!)?.assignee, undefined);
  store.close();
});

test("controller reopening a failed assigned task clears its assignee", () => {
  const { store, dir, keys } = setup();
  store.tasks.cas(keys.a!, { state: "open" }, { state: "failed", assignee: "r1" });
  const reopened = updateTask(store, controller, keys.a!, { state: "open" }, 2, dir);
  assert.equal(reopened.assignee, undefined);
  store.close();
});

test("adding or moving a task under a parent in another tree reports a parent error", () => {
  const { store, dir, treeId, keys } = setup();
  const other = createTree(store, { title: "Other", tasks: [{ key: "parent", title: "Parent" }] }, 2, dir);
  assert.throws(() => addTask(store, controller, { tree_id: treeId, parent_id: other.keys.parent, title: "Child" }, 3, dir),
    /tasks: parent must be in the same tree/);
  assert.throws(() => updateTask(store, controller, keys.a!, { parent_id: other.keys.parent }, 3, dir),
    /tasks: parent must be in the same tree/);
  store.close();
});

test("moving a task appends it after the destination parent's last sibling position", () => {
  const { store, dir, keys } = setup([
    { key: "moving", title: "Moving" },
    { key: "parent", title: "Parent", children: [{ key: "first", title: "First" }, { key: "second", title: "Second" }] },
  ]);
  const moved = updateTask(store, controller, keys.moving!, { parent_id: keys.parent }, 2, dir);
  assert.equal(moved.position, store.tasks.get(keys.second!)!.position + 1);
  assert.equal(moved.parent_id, keys.parent);
  store.close();
});

test("state changes record from, to and note; note-only updates record note_by", () => {
  const { store, dir, treeId, keys } = setup();
  store.tasks.cas(keys.a!, { assignee: undefined }, { assignee: "r1" });
  updateTask(store, worker, keys.a!, { state: "done", note: "finished" }, 2, dir);
  assert.equal(store.tasks.get(keys.a!)?.note_by, "r1");
  updateTask(store, controller, keys.b!, { note: "hold" }, 3, dir);
  assert.equal(store.tasks.get(keys.b!)?.note_by, "controller");
  assert.deepEqual(store.tasks.events({ treeIds: [treeId], afterSeq: 2 }).map(e =>
    [e.kind, e.actor, e.from_state, e.to_state, e.note]),
  [["state", "r1", "open", "done", "finished"], ["note", "controller", undefined, undefined, "hold"]]);
  store.close();
});

test("claim picks first ready depth-first and reports none when exhausted", () => {
  const { store, treeId, keys } = setup([
    { key: "parent", title: "Parent", children: [{ key: "child", title: "Child" }] },
    { key: "later", title: "Later" },
  ]);
  assert.equal((claimTask(store, worker, undefined, 2) as { id: string }).id, keys.child);
  assert.equal((claimTask(store, worker, undefined, 3) as { id: string }).id, keys.later);
  assert.deepEqual(claimTask(store, worker, undefined, 4), { status: "none_ready" });
  assert.equal(store.tasks.events({ treeIds: [treeId], afterSeq: 0 }).filter(e => e.kind === "claimed").length, 2);
  store.close();
});

test("explicit claim refuses a blocked task", () => {
  const { store, keys } = setup();
  store.tasks.setDeps(keys.b!, [keys.a!]);
  assert.throws(() => claimTask(store, worker, keys.b, 2), new RegExp(`tasks: task ${keys.b} is not ready`));
  store.close();
});

test("taskEvents excludes controller events and advances only when asked", () => {
  const { store, dir, treeId, keys } = setup();
  store.tasks.cas(keys.a!, { assignee: undefined }, { assignee: "r1" });
  updateTask(store, worker, keys.a!, { state: "done", note: "done" }, 2, dir);
  updateTask(store, controller, keys.b!, { note: "controller" }, 3, dir);
  const first = taskEvents(store, [treeId], "controller", false);
  assert.equal(first.length, 1);
  assert.equal(first[0]?.actor, "r1");
  assert.match(first[0]!.note!, /untrusted="true"/);
  assert.deepEqual(taskEvents(store, [treeId], "controller", false), first);
  assert.deepEqual(taskEvents(store, [treeId], "controller", true), first);
  assert.deepEqual(taskEvents(store, [treeId], "controller", false), []);
  assert.equal(WAKING(first[0]!), true);
  assert.equal(WAKING({ ...first[0]!, kind: "note" }), false);
  store.close();
});

test("taskEvents keeps a cursor for each tree", () => {
  const { store, dir, treeId: treeA, keys } = setup();
  const treeB = createTree(store, { title: "Other" }, 1, dir).id;
  const eventB = store.tasks.appendEvent({ tree_id: treeB, actor: "r2", kind: "note", note: "earlier", at: 2 });
  const eventA = store.tasks.appendEvent({ tree_id: treeA, task_id: keys.a, actor: "r1", kind: "note", note: "later", at: 3 });
  assert.deepEqual(taskEvents(store, [treeA], "controller", true).map(event => event.seq), [eventA]);
  assert.deepEqual(taskEvents(store, [treeB], "controller", true).map(event => event.seq), [eventB]);
  assert.equal(store.tasks.cursor(`controller:${treeA}`), eventA);
  assert.equal(store.tasks.cursor(`controller:${treeB}`), eventB);
  assert.deepEqual(taskEvents(store, [treeA, treeB], "controller", false), []);
  const nextB = store.tasks.appendEvent({ tree_id: treeB, actor: "r2", kind: "note", at: 4 });
  const nextA = store.tasks.appendEvent({ tree_id: treeA, actor: "r1", kind: "note", at: 5 });
  assert.deepEqual(taskEvents(store, [treeA, treeB], "controller", true).map(event => event.seq), [nextB, nextA]);
  store.close();
});

test("replacing an oversized body with a short body clears body_path", () => {
  const { store, dir, keys } = setup();
  updateTask(store, controller, keys.a!, { body: "x".repeat(16_385) }, 2, dir);
  assert.ok(store.tasks.get(keys.a!)?.body_path);
  const task = updateTask(store, controller, keys.a!, { body: "short" }, 3, dir);
  assert.equal(task.body, "short");
  assert.equal(task.body_path, undefined);
  store.close();
});

test("closeTree closes an open tree and writes one event", () => {
  const { store, treeId } = setup();
  closeTree(store, treeId, 2);
  closeTree(store, treeId, 3);
  assert.equal(store.tasks.getTree(treeId)?.closed_at, 2);
  assert.equal(store.tasks.events({ treeIds: [treeId], afterSeq: 0 }).filter(e => e.kind === "tree_closed").length, 1);
  store.close();
});

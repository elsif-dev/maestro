import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openStore } from "../../src/store/sqlite.ts";
import type { Run, Store } from "../../src/store/store.ts";
import { addTask, createTree, listTrees, readTree, treeOf } from "../../src/tasks/tree.ts";
import { tempDir } from "../helpers/tmp.ts";

function setup(): { store: Store; runsDir: string } {
  const dir = tempDir("maestro-tree-");
  return { store: openStore(join(dir, "db.sqlite")), runsDir: dir };
}

function run(id: string, task_tree?: string): Run {
  return { id, role: "dev", requested_tier: "cheap", label: id, tags: {}, brief_path: "b", checkout: "c",
    cwd: "c", timeout_s: 1, deadline_at: 2, created_at: 1, status: "running", task_tree };
}

test("createTree nests items, resolves dependency keys, and records one controller event per task", () => {
  const { store, runsDir } = setup();
  const { id, keys } = createTree(store, { title: "Build", issue_ref: "F12", worktree: "/work",
    tasks: [{ key: "parent", title: "Parent", children: [{ key: "first", title: "First" },
      { key: "second", title: "Second", depends_on: ["first"] }] }, { title: "Later" }] }, 42, runsDir);
  assert.match(id, /^tt_[0-9a-f]{8}$/);
  assert.deepEqual(Object.keys(keys), ["parent", "first", "second"]);
  const tasks = store.tasks.list(id);
  assert.equal(tasks.length, 4);
  assert.equal(store.tasks.get(keys.first!)?.parent_id, keys.parent);
  assert.equal(store.tasks.get(keys.second!)?.position, 1);
  assert.deepEqual(store.tasks.deps(id), [{ task_id: keys.second!, depends_on: keys.first! }]);
  const events = store.tasks.events({ treeIds: [id], afterSeq: 0 });
  assert.deepEqual(events.map(e => e.task_id).sort(), tasks.map(t => t.id).sort());
  assert.ok(events.every(e => e.kind === "created" && e.actor === "controller"));
  assert.deepEqual(readTree(store, { kind: "controller", checkout: "c" }, id).tree,
    { id, title: "Build", issue_ref: "F12", closed: false });
  assert.deepEqual(readTree(store, { kind: "controller", checkout: "c" }, id).tasks.map(t => t.title), ["Parent", "Later"]);
  assert.deepEqual(listTrees(store, false).map(t => t.id), [id]);
  store.close();
});

test("createTree rejects an unknown dependency key and a dependency cycle without writing", () => {
  for (const tasks of [
    [{ key: "a", title: "A", depends_on: ["missing"] }],
    [{ key: "a", title: "A", depends_on: ["b"] }, { key: "b", title: "B", depends_on: ["a"] }],
  ]) {
    const { store, runsDir } = setup();
    assert.throws(() => createTree(store, { title: "Invalid", tasks }, 1, runsDir),
      tasks.length === 1 ? /unknown dependency key missing/ : /tasks: dependency would create a cycle/);
    assert.deepEqual(listTrees(store, true), []);
    store.close();
  }
});

test("createTree resolves a dependency on the __proto__ key", () => {
  const { store, runsDir } = setup();
  const { id, keys } = createTree(store, { title: "Special key", tasks: [
    { key: "__proto__", title: "First" },
    { key: "after", title: "After", depends_on: ["__proto__"] },
  ] }, 1, runsDir);
  assert.equal(Object.hasOwn(keys, "__proto__"), true);
  assert.match(keys["__proto__"]!, /^t_[0-9a-f]{8}$/);
  assert.deepEqual(store.tasks.deps(id), [{ task_id: keys.after!, depends_on: keys["__proto__"]! }]);
  store.close();
});

test("worker adds under an assigned or created parent, with default and opt-out assignment", () => {
  const { store, runsDir } = setup();
  const { id: treeId, keys } = createTree(store, { title: "Build", tasks: [{ key: "parent", title: "Parent" }] }, 1, runsDir);
  store.insertRun(run("r1", treeId));
  store.tasks.cas(keys.parent!, { assignee: undefined }, { assignee: "r1", state: "in_progress" });
  const who = { kind: "worker" as const, runId: "r1" };
  const first = addTask(store, who, { tree_id: treeId, parent_id: keys.parent, title: "First" }, 2, runsDir);
  const second = addTask(store, who, { tree_id: treeId, parent_id: keys.parent, title: "Second", assign_self: false }, 3, runsDir);
  assert.deepEqual(store.tasks.get(first.id), { id: first.id, tree_id: treeId, parent_id: keys.parent,
    title: "First", state: "open", assignee: "r1", created_by: "r1", position: 0, created_at: 2, updated_at: 2 });
  assert.equal(store.tasks.get(second.id)?.assignee, undefined);
  assert.equal(store.tasks.get(second.id)?.position, 1);
  assert.equal(addTask(store, who, { tree_id: treeId, parent_id: first.id, title: "Grandchild" }, 4, runsDir).id.startsWith("t_"), true);
  assert.deepEqual(store.tasks.events({ treeIds: [treeId], afterSeq: 1 }).slice(0, 2).map(e => [e.actor, e.kind]),
    [["r1", "created"], ["r1", "created"]]);
  const view = readTree(store, who, treeId);
  assert.equal(view.tasks[0]?.children[0]?.mine, true);
  assert.equal(view.tasks[0]?.children[1]?.mine, false);
  assert.match(view.tasks[0]!.children[0]!.title, /untrusted="true"/);
  store.close();
});

test("worker cannot add below someone else's task or depend on a non-sibling", () => {
  const { store, runsDir } = setup();
  const { id: treeId, keys } = createTree(store, { title: "Build", tasks: [
    { key: "own", title: "Own", children: [{ key: "sibling", title: "Sibling" }] },
    { key: "other", title: "Other" },
  ] }, 1, runsDir);
  store.insertRun(run("r1", treeId));
  store.tasks.cas(keys.own!, { assignee: undefined }, { assignee: "r1" });
  const who = { kind: "worker" as const, runId: "r1" };
  assert.throws(() => addTask(store, who, { tree_id: treeId, parent_id: keys.other, title: "No" }, 2, runsDir),
    new RegExp(`tasks: task ${keys.other} is not yours`));
  assert.throws(() => addTask(store, who, { tree_id: treeId, parent_id: keys.own, title: "No", depends_on: [keys.other!] }, 2, runsDir),
    new RegExp(`tasks: task ${keys.other} is not yours`));
  const added = addTask(store, who, { tree_id: treeId, parent_id: keys.own, title: "Yes", depends_on: [keys.sibling!] }, 2, runsDir);
  assert.deepEqual(store.tasks.deps(treeId), [{ task_id: added.id, depends_on: keys.sibling! }]);
  store.close();
});

test("cross-tree dependencies are rejected before sibling permissions", () => {
  const { store, runsDir } = setup();
  const a = createTree(store, { title: "A", tasks: [{ key: "parent", title: "Parent" }] }, 1, runsDir);
  const b = createTree(store, { title: "B", tasks: [{ key: "other", title: "Other" }] }, 1, runsDir);
  store.insertRun(run("r1", a.id));
  store.tasks.cas(a.keys.parent!, { assignee: undefined }, { assignee: "r1" });
  assert.throws(() => addTask(store, { kind: "worker", runId: "r1" },
    { tree_id: a.id, parent_id: a.keys.parent, title: "No", depends_on: [b.keys.other!] }, 2, runsDir),
  /tasks: dependencies must be in the same tree/);
  store.close();
});

test("worker requires a bound tree and cannot read another tree", () => {
  const { store, runsDir } = setup();
  const a = createTree(store, { title: "A" }, 1, runsDir);
  const b = createTree(store, { title: "B" }, 1, runsDir);
  store.insertRun(run("unbound"));
  store.insertRun(run("bound", a.id));
  assert.throws(() => treeOf(store, { kind: "worker", runId: "unbound" }), /tasks: no task tree for this run/);
  assert.throws(() => readTree(store, { kind: "worker", runId: "bound" }, b.id), /tasks: no task tree for this run/);
  assert.equal(treeOf(store, { kind: "worker", runId: "bound" }), a.id);
  store.close();
});

test("oversized task bodies use the shared inbox body file convention", () => {
  const { store, runsDir } = setup();
  const body = "💫".repeat(4097);
  const { id, keys } = createTree(store, { title: "Build", tasks: [{ key: "large", title: "Large", body }] }, 1, runsDir);
  const task = store.tasks.get(keys.large!)!;
  assert.equal(task.body_path, join(runsDir, `${task.id}.body.md`));
  assert.match(task.body!, /body too large/);
  assert.equal(readFileSync(task.body_path!, "utf8"), body);
  assert.equal(store.tasks.list(id).length, 1);
  store.close();
});

test("addTask refuses a closed tree", () => {
  const { store, runsDir } = setup();
  const { id } = createTree(store, { title: "Build" }, 1, runsDir);
  store.tasks.casTree(id, { closed_at: undefined }, { closed_at: 2 });
  assert.throws(() => addTask(store, { kind: "controller", checkout: "c" }, { tree_id: id, title: "No" }, 3, runsDir),
    new RegExp(`tasks: tree ${id} is closed`));
  assert.deepEqual(listTrees(store, false), []);
  assert.equal(listTrees(store, true).length, 1);
  store.close();
});

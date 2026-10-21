import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { openStore } from "../../src/store/sqlite.ts";
import { LEGACY_ORDER, migrations } from "../../src/store/migrations.ts";
import type { Run, Task, TaskTree } from "../../src/store/store.ts";

function dbPath(): string { return join(mkdtempSync(join(tmpdir(), "maestro-tasks-")), "db.sqlite"); }
function run(id: string, task_tree?: string): Run {
  return { id, role: "dev", requested_tier: "cheap", label: id, tags: {}, brief_path: "b", checkout: "c",
    cwd: "c", timeout_s: 1, deadline_at: 2, created_at: 1, status: "pending", task_tree };
}
function tree(id: string, created_at = 1): TaskTree { return { id, title: id, created_at }; }
function task(id: string, tree_id = "tt1", over: Partial<Task> = {}): Task {
  return { id, tree_id, title: id, state: "open", created_by: "controller", position: 0,
    created_at: 1, updated_at: 1, ...over };
}

test("migration from previous version keeps runs and adds task_tree as NULL", () => {
  const path = dbPath();
  const db = new DatabaseSync(path);
  for (const migration of migrations.slice(0, LEGACY_ORDER.length)) db.exec(migration.sql);
  db.exec(`PRAGMA user_version = ${LEGACY_ORDER.length}`);
  db.prepare("INSERT INTO runs (id, role, requested_tier, label, tags, brief_path, checkout, cwd, timeout_s, deadline_at, created_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run("old", "dev", "cheap", "old", "{}", "b", "c", "c", 1, 2, 1, "pending");
  db.close();
  const store = openStore(path);
  assert.equal(store.getRun("old")?.task_tree, undefined);
  store.close();
});

test("trees round-trip optional fields, list by creation, and filter closed trees", () => {
  const store = openStore(dbPath());
  store.tasks.insertTree(tree("late", 2));
  store.tasks.insertTree({ ...tree("early"), worktree: "/tmp/work", issue_ref: "issue-1" });
  assert.deepEqual(store.tasks.getTree("early"), { ...tree("early"), worktree: "/tmp/work", issue_ref: "issue-1" });
  assert.equal(store.tasks.getTree("missing"), undefined);
  assert.deepEqual(store.tasks.listTrees({ open: true }).map((t) => t.id), ["early", "late"]);
  assert.equal(store.tasks.casTree("early", { closed_at: undefined }, { closed_at: 3 }), true);
  assert.equal(store.tasks.casTree("early", { closed_at: undefined }, { closed_at: 4 }), false);
  assert.deepEqual(store.tasks.listTrees({ open: true }).map((t) => t.id), ["late"]);
  assert.deepEqual(store.tasks.listTrees({}).map((t) => t.id), ["early", "late"]);
  store.close();
});

test("tasks round-trip optional fields and list siblings by position", () => {
  const store = openStore(dbPath());
  store.tasks.insertTree(tree("tt1"));
  store.tasks.insert(task("parent"));
  store.tasks.insert(task("second", "tt1", { parent_id: "parent", position: 2 }));
  store.tasks.insert(task("first", "tt1", { parent_id: "parent", position: 1, body: "text", body_path: "/tmp/body", note: "ok", note_by: "r1" }));
  assert.deepEqual(store.tasks.get("first"), task("first", "tt1", { parent_id: "parent", position: 1, body: "text", body_path: "/tmp/body", note: "ok", note_by: "r1" }));
  assert.equal(store.tasks.get("missing"), undefined);
  assert.deepEqual(store.tasks.list("tt1").map((t) => t.id), ["parent", "first", "second"]);
  store.close();
});

test("CAS with assignee undefined matches only unassigned tasks", () => {
  const store = openStore(dbPath());
  store.tasks.insertTree(tree("tt1"));
  store.tasks.insert(task("t1"));
  assert.equal(store.tasks.cas("t1", { assignee: undefined }, { assignee: "r1" }), true);
  assert.equal(store.tasks.cas("t1", { assignee: undefined }, { assignee: "r2" }), false);
  assert.equal(store.tasks.get("t1")?.assignee, "r1");
  store.close();
});

test("CAS clears assignee with null and leaves it unchanged with undefined", () => {
  const store = openStore(dbPath());
  store.tasks.insertTree(tree("tt1"));
  store.tasks.insert(task("t1", "tt1", { assignee: "r1" }));
  assert.equal(store.tasks.cas("t1", { assignee: "r1" }, { assignee: undefined, updated_at: 2 }), true);
  assert.equal(store.tasks.get("t1")?.assignee, "r1");
  assert.equal(store.tasks.cas("t1", { assignee: "r1" }, { assignee: null }), true);
  assert.equal(store.tasks.get("t1")?.assignee, undefined);
  store.close();
});

test("CAS clears closed_at with null to reopen a tree", () => {
  const store = openStore(dbPath());
  store.tasks.insertTree({ ...tree("tt1"), closed_at: 3 });
  assert.equal(store.tasks.casTree("tt1", { closed_at: 3 }, { closed_at: null }), true);
  assert.equal(store.tasks.getTree("tt1")?.closed_at, undefined);
  assert.deepEqual(store.tasks.listTrees({ open: true }).map((t) => t.id), ["tt1"]);
  store.close();
});

test("setDeps replaces dependencies and deps returns tree dependencies", () => {
  const store = openStore(dbPath());
  store.tasks.insertTree(tree("tt1"));
  store.tasks.insertTree(tree("tt2"));
  for (const id of ["a", "b", "c"]) store.tasks.insert(task(id));
  store.tasks.insert(task("other", "tt2"));
  store.tasks.setDeps("a", ["b", "c"]);
  store.tasks.setDeps("other", ["b"]);
  assert.deepEqual(store.tasks.deps("tt1"), [{ task_id: "a", depends_on: "b" }, { task_id: "a", depends_on: "c" }]);
  store.tasks.setDeps("a", ["c"]);
  assert.deepEqual(store.tasks.deps("tt1"), [{ task_id: "a", depends_on: "c" }]);
  store.close();
});

test("events have increasing seq and filter by tree and cursor", () => {
  const store = openStore(dbPath());
  const first = store.tasks.appendEvent({ tree_id: "tt1", actor: "controller", kind: "created", at: 1 });
  const second = store.tasks.appendEvent({ tree_id: "tt2", task_id: "t2", actor: "r1", kind: "state", from_state: "open", to_state: "done", note: "done", at: 2 });
  const third = store.tasks.appendEvent({ tree_id: "tt1", task_id: "t1", actor: "r1", kind: "claimed", at: 3 });
  assert.ok(first < second && second < third);
  assert.deepEqual(store.tasks.events({ treeIds: ["tt1"], afterSeq: first }),
    [{ seq: third, tree_id: "tt1", task_id: "t1", actor: "r1", kind: "claimed", at: 3 }]);
  assert.deepEqual(store.tasks.events({ treeIds: ["tt1", "tt2"], afterSeq: first })[0],
    { seq: second, tree_id: "tt2", task_id: "t2", actor: "r1", kind: "state", from_state: "open", to_state: "done", note: "done", at: 2 });
  assert.deepEqual(store.tasks.events({ treeIds: [], afterSeq: 0 }), []);
  store.close();
});

test("task events persist an optional run_id", () => {
  const store = openStore(dbPath());
  const seq = store.tasks.appendEvent({ tree_id: "tt1", task_id: "t1", actor: "maestro", kind: "released", run_id: "r1", at: 1 });
  assert.equal(store.tasks.events({ treeIds: ["tt1"], afterSeq: 0 }).find(event => event.seq === seq)?.run_id, "r1");
  store.close();
});

test("cursor starts at zero and can be updated", () => {
  const store = openStore(dbPath());
  assert.equal(store.tasks.cursor("controller"), 0);
  store.tasks.setCursor("controller", 4);
  store.tasks.setCursor("controller", 7);
  assert.equal(store.tasks.cursor("controller"), 7);
  store.close();
});

test("runs round-trip task_tree", () => {
  const store = openStore(dbPath());
  store.insertRun(run("bound", "tt1"));
  store.insertRun(run("unbound"));
  assert.equal(store.getRun("bound")?.task_tree, "tt1");
  assert.equal(store.getRun("unbound")?.task_tree, undefined);
  store.close();
});

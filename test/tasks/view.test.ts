import assert from "node:assert/strict";
import { test } from "node:test";
import type { Task, TaskDep, TaskTree } from "../../src/store/store.ts";
import { nest, present, renderChecklist, walk, wouldCycle } from "../../src/tasks/view.ts";

function task(id: string, fields: Partial<Task> = {}): Task {
  return { id, tree_id: "tt_1", title: id, state: "open", created_by: "controller",
    position: 0, created_at: 1, updated_at: 1, ...fields };
}

const tree: TaskTree = { id: "tt_1", title: "F12 build", created_at: 1 };

test("nest derives blocked_by and readiness from dependencies and children", () => {
  const tasks = [
    task("parent", { position: 0 }),
    task("child", { parent_id: "parent", position: 0 }),
    task("assigned", { assignee: "r1", position: 1 }),
    task("blocked", { position: 2 }),
    task("done", { state: "done", position: 3 }),
  ];
  const deps: TaskDep[] = [{ task_id: "blocked", depends_on: "child" }, { task_id: "blocked", depends_on: "done" }];
  const nodes = nest(tasks, deps);
  assert.deepEqual(nodes.map(n => n.id), ["parent", "assigned", "blocked", "done"]);
  assert.deepEqual(nodes[0]?.children.map(n => n.id), ["child"]);
  assert.equal(nodes[0]?.ready, false, "parent has an open child");
  assert.equal(nodes[0]?.children[0]?.ready, true);
  assert.equal(nodes[1]?.ready, false, "assigned task is not ready");
  assert.deepEqual(nodes[2]?.blocked_by, ["child"]);
  assert.equal(nodes[2]?.ready, false, "dependency is not done");
  assert.equal(nodes[3]?.ready, false, "done task is not open");
  assert.deepEqual(nodes[3]?.blocked_by, []);
});

test("walk follows depth-first position order", () => {
  const nodes = nest([
    task("later", { position: 2 }), task("child2", { parent_id: "first", position: 2 }),
    task("first", { position: 0 }), task("child1", { parent_id: "first", position: 0 }),
    task("middle", { position: 1 }),
  ], []);
  assert.deepEqual(walk(nodes).map(n => n.id), ["first", "child1", "child2", "middle", "later"]);
  assert.deepEqual(walk([...nodes].reverse()).map(n => n.id), ["first", "child1", "child2", "middle", "later"]);
});

test("mine is set only when viewer is given", () => {
  const tasks = [task("a", { assignee: "r1" }), task("b", { position: 1, assignee: "r2" })];
  assert.deepEqual(nest(tasks, [], "r1").map(n => n.mine), [true, false]);
  assert.equal(Object.hasOwn(nest(tasks, [])[0]!, "mine"), false);
});

test("wouldCycle detects direct and transitive cycles but allows a diamond", () => {
  assert.equal(wouldCycle([{ task_id: "a", depends_on: "b" }], "b", ["a"]), true);
  assert.equal(wouldCycle([
    { task_id: "a", depends_on: "b" }, { task_id: "b", depends_on: "c" },
  ], "c", ["a"]), true);
  assert.equal(wouldCycle([
    { task_id: "a", depends_on: "b" }, { task_id: "a", depends_on: "c" },
    { task_id: "b", depends_on: "d" }, { task_id: "c", depends_on: "d" },
  ], "e", ["a"]), false);
  assert.equal(wouldCycle([], "a", ["a"]), true);
});

test("present frames worker title, body and note, leaving controller text unchanged", () => {
  const original = nest([
    task("worker", { title: "Title", body: "Body", note: "Note", created_by: "r1", note_by: "r2" }),
    task("controller", { title: "Safe", body: "Safe body", note: "Safe note", position: 1 }),
  ], []);
  const shown = present(original);
  assert.match(shown[0]!.title, /kind="task" from="r1" untrusted="true">\nTitle\n/);
  assert.match(shown[0]!.body!, /kind="task" from="r1" untrusted="true">\nBody\n/);
  assert.match(shown[0]!.note!, /kind="task" from="r2" untrusted="true">\nNote\n/);
  assert.equal(shown[1]!.title, "Safe");
  assert.equal(shown[1]!.body, "Safe body");
  assert.equal(shown[1]!.note, "Safe note");
  assert.equal(original[0]!.title, "Title", "presentation does not mutate input");
});

test("renderChecklist formats nested tasks, assignment role and blockers exactly", () => {
  const nodes = nest([
    task("t_c", { title: "Wire CLI", position: 1 }),
    task("t_b", { title: "Sub", parent_id: "t_a", state: "done" }),
    task("t_a", { title: "Write schema", state: "in_progress", assignee: "r1" }),
  ], [{ task_id: "t_c", depends_on: "t_a" }]);
  const checklist = renderChecklist(tree, nodes, runId => runId === "r1" ? "dev" : undefined);
  assert.equal(checklist, "F12 build (tt_1)\n[~] t_a Write schema @r1 (dev)\n  [x] t_b Sub\n[ ] t_c Wire CLI (blocked by t_a)");
  assert.equal(renderChecklist({ ...tree, closed_at: 2 }, [], () => undefined), "F12 build (tt_1) [closed]");
});

test("renderChecklist uses marks for every state", () => {
  const states = ["open", "in_progress", "done", "failed", "cancelled"] as const;
  const nodes = nest(states.map((state, position) => task(state, { state, position })), []);
  assert.deepEqual(renderChecklist(tree, nodes, () => undefined).split("\n").slice(1), [
    "[ ] open open", "[~] in_progress in_progress", "[x] done done",
    "[!] failed failed", "[-] cancelled cancelled",
  ]);
});

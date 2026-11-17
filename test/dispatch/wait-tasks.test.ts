import assert from "node:assert/strict";
import { test } from "node:test";
import { dispatch } from "../../src/dispatch/launch.ts";
import { status } from "../../src/dispatch/status.ts";
import { wait } from "../../src/dispatch/wait.ts";
import { claimTask, createTree, updateTask } from "../../src/tasks/tree.ts";
import { inertMux, makeProject } from "../helpers/project.ts";

test("wait wakes for a worker completion, frames its note, and advances the tree cursor", async () => {
  const p = makeProject();
  const ctx = p.ctx({ mux: inertMux() });
  const { id: tree, keys } = createTree(p.store, { title: "Goal", tasks: [
    { key: "work", title: "Work" }, { key: "later", title: "Later" },
  ] }, ctx.now(), p.runsDir);
  const id = (await dispatch(ctx, { role: "explorer", brief: "Work", cwd: p.root, detach: true, task: keys.work })) as { run_id: string };
  assert.deepEqual((await status(ctx, { ids: [id.run_id] }))[0]!.task, { id: keys.work, state: "in_progress" });
  setTimeout(() => updateTask(p.store, { kind: "worker", runId: id.run_id }, keys.work!,
    { state: "done", note: "finished <work>" }, ctx.now(), p.runsDir), 100);
  const first = await wait(ctx, [id.run_id], 2);
  assert.deepEqual(first.pending, [id.run_id]);
  assert.equal(first.tasks.length, 1);
  assert.equal(first.tasks[0]!.to_state, "done");
  assert.match(first.tasks[0]!.note!, new RegExp(`id="e${first.tasks[0]!.seq}" kind="task" from="${id.run_id}"`));
  assert.match(first.tasks[0]!.note!, /finished <work>/);
  assert.deepEqual((await wait(ctx, [id.run_id], 0)).tasks, []);
  assert.deepEqual((await status(ctx, { ids: [id.run_id] }))[0]!.task, { id: keys.work, state: "done" });
  assert.equal(p.store.getRun(id.run_id)!.task_tree, tree);
});

test("claimed events ride along on timeout but do not wake wait", async () => {
  const p = makeProject();
  const ctx = p.ctx({ mux: inertMux() });
  const { id: tree, keys } = createTree(p.store, { title: "Goal", tasks: [{ key: "work", title: "Work" }] }, ctx.now(), p.runsDir);
  const { run_id } = await dispatch(ctx, { role: "explorer", brief: "Work", cwd: p.root, detach: true, task: keys.work }) as { run_id: string };
  p.store.tasks.appendEvent({ tree_id: tree, task_id: keys.work, actor: run_id, kind: "claimed", at: ctx.now() });
  const start = Date.now();
  const result = await wait(ctx, [run_id], 0.25);
  assert.ok(Date.now() - start >= 200);
  assert.deepEqual(result.tasks.map(event => event.kind), ["claimed"]);
  assert.deepEqual((await wait(ctx, [run_id], 0)).tasks, []);
});

test("internal wait ignores waking task events and leaves the controller cursor untouched", async () => {
  const p = makeProject();
  const ctx = p.ctx({ mux: inertMux() });
  const { id: tree, keys } = createTree(p.store, { title: "Goal", tasks: [
    { key: "work", title: "Work" }, { key: "other", title: "Other" },
  ] }, ctx.now(), p.runsDir);
  const { run_id } = await dispatch(ctx, { role: "explorer", brief: "Work", cwd: p.root,
    detach: true, task: keys.work }) as { run_id: string };
  const event = p.store.tasks.appendEvent({ tree_id: tree, task_id: keys.other, actor: "other-run",
    kind: "state", from_state: "in_progress", to_state: "done", at: ctx.now() });
  const start = Date.now();
  const result = await wait(ctx, [run_id], 0.25, { tasks: false });
  assert.ok(Date.now() - start >= 200);
  assert.deepEqual(result.tasks, []);
  assert.equal(p.store.tasks.cursor(`controller:${tree}`), 0);
  assert.deepEqual((await wait(ctx, [run_id], 0)).tasks.map(item => item.seq), [event]);
});

test("wait without a task tree keeps reports, pending, and questions while adding empty tasks", async () => {
  const p = makeProject();
  const ctx = p.ctx({ mux: inertMux() });
  const { run_id } = await dispatch(ctx, { role: "explorer", brief: "Work", cwd: p.root, detach: true }) as { run_id: string };
  assert.deepEqual(await wait(ctx, [run_id], 0), { reports: [], pending: [run_id], questions: [], tasks: [] });
  assert.equal((await status(ctx, { ids: [run_id] }))[0]!.task, undefined);
});

test("status reports the dispatched task after the run claims an earlier task", async () => {
  const p = makeProject();
  const ctx = p.ctx({ mux: inertMux() });
  const { keys } = createTree(p.store, { title: "Goal", tasks: [
    { key: "earlier", title: "Earlier" }, { key: "bound", title: "Bound" },
  ] }, ctx.now(), p.runsDir);
  const { run_id } = await dispatch(ctx, { role: "explorer", brief: "Work", cwd: p.root,
    detach: true, task: keys.bound }) as { run_id: string };
  claimTask(p.store, { kind: "worker", runId: run_id }, keys.earlier, ctx.now());
  assert.deepEqual((await status(ctx, { ids: [run_id] }))[0]!.task, { id: keys.bound, state: "in_progress" });
  updateTask(p.store, { kind: "worker", runId: run_id }, keys.bound!, { state: "done" }, ctx.now(), p.runsDir);
  assert.deepEqual((await status(ctx, { ids: [run_id] }))[0]!.task, { id: keys.bound, state: "done" });
});

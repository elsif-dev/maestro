import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dispatch } from "../../src/dispatch/launch.ts";
import { concludeRun } from "../../src/dispatch/conclude.ts";
import { resume } from "../../src/dispatch/resume.ts";
import { wait } from "../../src/dispatch/wait.ts";
import { frame, taskPreamble } from "../../src/inbox/framing.ts";
import { resolveToken } from "../../src/inbox/tokens.ts";
import { createTree, updateTask } from "../../src/tasks/tree.ts";
import { inertMux, makeProject } from "../helpers/project.ts";

test("dispatch binds a task, scopes its token, and frames its brief", async () => {
  const p = makeProject();
  const ctx = p.ctx({ mux: inertMux() });
  const { id: tree, keys } = createTree(p.store, { title: "Goal", tasks: [{ key: "one", title: "Do work", body: "Untrusted body" }] }, ctx.now(), p.runsDir);
  const task = keys.one!;
  const { run_id } = await dispatch(ctx, { role: "explorer", brief: "Original", cwd: p.root, detach: true, task }) as { run_id: string };
  const run = p.store.getRun(run_id)!;
  assert.equal(run.task_tree, tree);
  assert.deepEqual({ state: p.store.tasks.get(task)?.state, assignee: p.store.tasks.get(task)?.assignee }, { state: "in_progress", assignee: run_id });
  assert.deepEqual(resolveToken(p.store, p.store.getAttempt(run_id, 1)!.env.MAESTRO_RUN_TOKEN).scopes,
    ["ask", "inbox", "send:controller", `tasks:${tree}`]);
  const brief = `${frame({ id: task, kind: "task", from: "controller", body: "Do work\n\nUntrusted body" })}\n\nOriginal`;
  assert.equal(readFileSync(run.brief_path, "utf8"), brief);
  assert.ok(p.store.getAttempt(run_id, 1)!.argv.at(-1)?.endsWith(brief));
  const claim = p.store.tasks.events({ treeIds: [tree], afterSeq: 0 }).at(-1);
  assert.equal(claim?.actor, "controller");
  assert.equal(claim?.run_id, run_id);
});

test("dispatch refuses an assigned task without inserting a run", async () => {
  const p = makeProject();
  const ctx = p.ctx({ mux: inertMux() });
  const { keys } = createTree(p.store, { title: "Goal", tasks: [{ key: "one", title: "Work" }] }, ctx.now(), p.runsDir);
  const task = keys.one!;
  await dispatch(ctx, { role: "explorer", brief: "First", cwd: p.root, detach: true, task });
  const runsBefore = p.store.listRuns({}).length;
  const before = p.store.tasks.events({ treeIds: [p.store.tasks.get(task)!.tree_id], afterSeq: 0 }).length;
  await assert.rejects(dispatch(ctx, { role: "explorer", brief: "Second", cwd: p.root, detach: true, task }),
    new RegExp(`tasks: task ${task} is not ready`));
  assert.equal(p.store.tasks.events({ treeIds: [p.store.tasks.get(task)!.tree_id], afterSeq: 0 }).length, before);
  assert.equal(p.store.listRuns({}).length, runsBefore);
  const worktreesBefore = execFileSync("git", ["-C", p.root, "worktree", "list", "--porcelain"], { encoding: "utf8" });
  await assert.rejects(dispatch(ctx, { role: "explorer", brief: "Second", cwd: p.root, detach: true, task, worktree: true }),
    new RegExp(`tasks: task ${task} is not ready`));
  assert.equal(execFileSync("git", ["-C", p.root, "worktree", "list", "--porcelain"], { encoding: "utf8" }), worktreesBefore);
});

test("resume concludes an exited parent, rebinds untouched released tasks, and scopes the child", async () => {
  const p = makeProject();
  const ctx = p.ctx({ mux: inertMux(false) });
  const { id: tree, keys } = createTree(p.store, { title: "Goal", tasks: [
    { key: "one", title: "One" }, { key: "two", title: "Two" }, { key: "three", title: "Three" },
  ] }, ctx.now(), p.runsDir);
  const parent = (await dispatch(ctx, { role: "explorer", brief: "First", cwd: p.root, detach: true, task: keys.one })) as { run_id: string };
  updateTask(p.store, { kind: "controller", checkout: "c" }, keys.two!, { assignee: parent.run_id, state: "in_progress" }, ctx.now(), p.runsDir);
  const attempt = p.store.getAttempt(parent.run_id, 1)!;
  p.store.casAttempt(parent.run_id, 1, {}, { exit_code: 1, ended_at: ctx.now(), session_id: "session-1" });
  const oldToken = attempt.env.MAESTRO_RUN_TOKEN!;
  await wait(ctx, [parent.run_id], 0);
  updateTask(p.store, { kind: "controller", checkout: "c" }, keys.two!, { note: "Changed after release" }, ctx.now(), p.runsDir);
  const child = (await resume(ctx, { runId: parent.run_id, brief: "Continue", detach: true })) as { run_id: string };
  assert.equal(p.store.getRun(child.run_id)?.task_tree, tree);
  assert.equal(p.store.tasks.get(keys.one!)?.assignee, child.run_id);
  assert.equal(p.store.tasks.get(keys.one!)?.state, "in_progress");
  assert.equal(p.store.tasks.get(keys.two!)?.assignee, parent.run_id);
  assert.equal(p.store.tasks.get(keys.two!)?.state, "failed");
  assert.throws(() => resolveToken(p.store, oldToken), /invalid or revoked/);
  assert.ok(resolveToken(p.store, p.store.getAttempt(child.run_id, 1)!.env.MAESTRO_RUN_TOKEN).scopes.includes(`tasks:${tree}`));
});

test("resume an exited but unconcluded parent releases and rebinds its task", async () => {
  const p = makeProject();
  const ctx = p.ctx({ mux: inertMux(false) });
  const { keys } = createTree(p.store, { title: "Goal", tasks: [{ key: "one", title: "One" }] }, ctx.now(), p.runsDir);
  const parent = await dispatch(ctx, { role: "explorer", brief: "First", cwd: p.root, detach: true, task: keys.one }) as { run_id: string };
  p.store.casAttempt(parent.run_id, 1, {}, { exit_code: 1, ended_at: ctx.now(), session_id: "session-1" });
  assert.equal(p.store.getRun(parent.run_id)?.concluded_at, undefined);
  const child = await resume(ctx, { runId: parent.run_id, brief: "Continue", detach: true }) as { run_id: string };
  assert.ok(p.store.getRun(parent.run_id)?.concluded_at);
  assert.equal(p.store.tasks.get(keys.one!)?.assignee, child.run_id);
});

test("resume leaves another worker's unread completion for the controller's next wait", async () => {
  const p = makeProject();
  const ctx = p.ctx({ mux: inertMux(false) });
  const { keys } = createTree(p.store, { title: "Goal", tasks: [
    { key: "parent", title: "Parent" }, { key: "other", title: "Other" },
  ] }, ctx.now(), p.runsDir);
  const parent = await dispatch(ctx, { role: "explorer", brief: "First", cwd: p.root, detach: true, task: keys.parent }) as { run_id: string };
  const other = await dispatch(ctx, { role: "explorer", brief: "Other", cwd: p.root, detach: true, task: keys.other }) as { run_id: string };
  updateTask(p.store, { kind: "worker", runId: other.run_id }, keys.other!, { state: "done" }, ctx.now(), p.runsDir);
  p.store.casAttempt(parent.run_id, 1, {}, { exit_code: 1, ended_at: ctx.now(), session_id: "session-1" });
  await resume(ctx, { runId: parent.run_id, brief: "Continue", detach: true });
  const events = (await wait(ctx, [other.run_id], 0)).tasks;
  assert.ok(events.some(event => event.task_id === keys.other && event.to_state === "done"));
});

test("a failed released task can be reopened and dispatched again", async () => {
  const p = makeProject();
  const ctx = p.ctx({ mux: inertMux(false) });
  const { keys } = createTree(p.store, { title: "Goal", tasks: [{ key: "work", title: "Work" }] }, ctx.now(), p.runsDir);
  const first = await dispatch(ctx, { role: "explorer", brief: "First", cwd: p.root, detach: true, task: keys.work }) as { run_id: string };
  p.store.casAttempt(first.run_id, 1, {}, { exit_code: 1, ended_at: ctx.now() });
  await wait(ctx, [first.run_id], 0);
  assert.equal(p.store.tasks.get(keys.work!)?.state, "failed");
  updateTask(p.store, { kind: "controller", checkout: "c" }, keys.work!, { state: "open" }, ctx.now(), p.runsDir);
  const second = await dispatch(ctx, { role: "explorer", brief: "Retry", cwd: p.root, detach: true, task: keys.work }) as { run_id: string };
  assert.equal(p.store.tasks.get(keys.work!)?.assignee, second.run_id);
});

test("same-millisecond releases rebind only the resumed parent's task", async () => {
  const p = makeProject();
  const now = 1_000_000;
  const ctx = p.ctx({ mux: inertMux(false), now: () => now });
  const { id: tree, keys } = createTree(p.store, { title: "Goal", tasks: [
    { key: "one", title: "One" }, { key: "two", title: "Two" },
  ] }, now, p.runsDir);
  const first = await dispatch(ctx, { role: "explorer", brief: "First", cwd: p.root, detach: true, task: keys.one }) as { run_id: string };
  const second = await dispatch(ctx, { role: "explorer", brief: "Second", cwd: p.root, detach: true, task: keys.two }) as { run_id: string };
  for (const id of [first.run_id, second.run_id]) {
    p.store.casAttempt(id, 1, {}, { exit_code: 0, ended_at: now, session_id: "session-1" });
    concludeRun(p.store, id, { status: "done" }, now);
  }
  const child = await resume(ctx, { runId: first.run_id, brief: "Continue", detach: true }) as { run_id: string };
  assert.equal(p.store.tasks.get(keys.one!)?.assignee, child.run_id);
  assert.equal(p.store.tasks.get(keys.two!)?.assignee, undefined);
  const releases = p.store.tasks.events({ treeIds: [tree], afterSeq: 0 }).filter(event => event.kind === "released");
  assert.deepEqual(releases.map(event => event.run_id), [first.run_id, second.run_id]);
  assert.equal(p.store.tasks.events({ treeIds: [tree], afterSeq: 0 }).at(-1)?.run_id, child.run_id);
});

test("resume with no rebound task still gives its tree and a general task preamble", async () => {
  const p = makeProject();
  const ctx = p.ctx({ mux: inertMux(false) });
  const { id: tree, keys } = createTree(p.store, { title: "Goal", tasks: [{ key: "one", title: "One" }] }, ctx.now(), p.runsDir);
  const parent = await dispatch(ctx, { role: "explorer", brief: "First", cwd: p.root, detach: true, task: keys.one }) as { run_id: string };
  updateTask(p.store, { kind: "controller", checkout: "c" }, keys.one!, { state: "done" }, ctx.now(), p.runsDir);
  p.store.casAttempt(parent.run_id, 1, {}, { exit_code: 0, ended_at: ctx.now(), session_id: "session-1" });
  const child = await resume(ctx, { runId: parent.run_id, brief: "Continue", detach: true }) as { run_id: string };
  assert.equal(p.store.getRun(child.run_id)?.task_tree, tree);
  assert.ok(p.store.getAttempt(child.run_id, 1)!.argv.at(-1)?.includes(taskPreamble()));
});

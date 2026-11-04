import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { dispatch, paneRefSaves } from "../../src/dispatch/launch.ts";
import { wait } from "../../src/dispatch/wait.ts";
import { createTree } from "../../src/tasks/tree.ts";
import { inertMux, makeProject } from "../helpers/project.ts";

// #137: many controllers polling `wait` at once starved each other of the write
// lock, because every read-only poll tick took BEGIN IMMEDIATE several times.

test("a read-only wait poll does not need the write lock", async () => {
  const p = makeProject();
  const ctx = p.ctx({ mux: inertMux() });
  const { keys } = createTree(p.store, { title: "Goal", tasks: [{ key: "work", title: "Work" }] }, ctx.now(), p.runsDir);
  const { run_id } = await dispatch(ctx, { role: "explorer", brief: "Work", cwd: p.root, detach: true, task: keys.work }) as { run_id: string };
  p.store.casRun(run_id, { status: "pending" }, { status: "running" });
  const other = new DatabaseSync(join(p.root, ".maestro", "maestro.db"));
  other.exec("BEGIN IMMEDIATE");
  try {
    const start = Date.now();
    const result = await wait(ctx, [run_id], 0.3);
    assert.deepEqual(result.pending, [run_id]);
    assert.ok(Date.now() - start < 2000, `wait blocked on the write lock for ${Date.now() - start} ms`);
  } finally {
    other.exec("ROLLBACK");
    other.close();
  }
});

test("wait retries a poll tick that hits SQLITE_BUSY instead of failing", async () => {
  const p = makeProject();
  const ctx = p.ctx({ mux: inertMux() });
  const { run_id } = await dispatch(ctx, { role: "explorer", brief: "Work", cwd: p.root, detach: true }) as { run_id: string };
  const real = p.store.getRun.bind(p.store);
  let calls = 0;
  p.store.getRun = (id) => {
    if (++calls === 2) throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
    return real(id);
  };
  const result = await wait(ctx, [run_id], 0.3);
  assert.deepEqual(result.pending, [run_id]);
  assert.ok(calls > 2, "wait kept polling after the busy tick");
});

test("wait still surfaces errors that are not SQLITE_BUSY", async () => {
  const p = makeProject();
  const ctx = p.ctx({ mux: inertMux() });
  const { run_id } = await dispatch(ctx, { role: "explorer", brief: "Work", cwd: p.root, detach: true }) as { run_id: string };
  const real = p.store.getRun.bind(p.store);
  let calls = 0;
  p.store.getRun = (id) => {
    if (++calls === 2) throw new Error("disk I/O error");
    return real(id);
  };
  await assert.rejects(wait(ctx, [run_id], 0.3), /disk I\/O error/);
});

test("a busy pane_ref save after the worker started is retried, not recorded as a host failure", async () => {
  const p = makeProject();
  const ctx = p.ctx({ mux: inertMux() });
  const real = p.store.casAttempt.bind(p.store);
  let busied = 0;
  p.store.casAttempt = (runId, n, where, set) => {
    if ("pane_ref" in set && busied++ === 0) throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
    return real(runId, n, where, set);
  };
  const { run_id } = await dispatch(ctx, { role: "explorer", brief: "Work", cwd: p.root, detach: true }) as { run_id: string };
  await paneRefSaves();
  const a = p.store.attempts(run_id).at(-1)!;
  assert.equal(a.stop_reason, undefined);
  assert.equal(a.exit_code, undefined);
  assert.deepEqual(a.pane_ref, { inert: true });
});

test("wait retries building its result when advancing the task cursor hits SQLITE_BUSY", async () => {
  const p = makeProject();
  const ctx = p.ctx({ mux: inertMux() });
  const { id: tree, keys } = createTree(p.store, { title: "Goal", tasks: [{ key: "work", title: "Work" }] }, ctx.now(), p.runsDir);
  const { run_id } = await dispatch(ctx, { role: "explorer", brief: "Work", cwd: p.root, detach: true, task: keys.work }) as { run_id: string };
  p.store.tasks.appendEvent({ tree_id: tree, task_id: keys.work, actor: run_id, kind: "claimed", at: ctx.now() });
  const real = p.store.tasks.setCursor.bind(p.store.tasks);
  let busied = 0;
  p.store.tasks.setCursor = (consumer, seq) => {
    if (busied++ === 0) throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
    return real(consumer, seq);
  };
  const result = await wait(ctx, [run_id], 0.2);
  assert.deepEqual(result.tasks.map((e) => e.kind), ["claimed"]);
  assert.ok(p.store.tasks.cursor(`controller:${tree}`) > 0, "the cursor advanced on the retry");
});

test("a pane_ref save still busy at the startup deadline closes the pane and fails the host, not drops the ref", async () => {
  const p = makeProject();
  const mux = inertMux();
  const closed: unknown[] = [];
  mux.close = async (ref) => { closed.push(ref); return "gone"; };
  let clock = Date.now();
  const ctx = p.ctx({ mux, now: () => (clock += 20_000) });
  const real = p.store.casAttempt.bind(p.store);
  p.store.casAttempt = (runId, n, where, set) => {
    if ("pane_ref" in set) throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
    return real(runId, n, where, set);
  };
  const out = await dispatch(ctx, { role: "explorer", brief: "Work", cwd: p.root, detach: true }).catch((e: Error) => e);
  const run_id = out instanceof Error ? p.store.listRuns({}).at(-1)!.id : (out as { run_id: string }).run_id;
  await paneRefSaves();
  const a = p.store.attempts(run_id).at(-1)!;
  assert.deepEqual(closed, [{ inert: true }], "the untracked pane was closed");
  assert.match(a.stop_reason ?? "", /^host failed: database is locked/);
});

test("a non-busy pane_ref save error after the worker started closes the pane and fails the host", async () => {
  const p = makeProject();
  const mux = inertMux();
  const closed: unknown[] = [];
  mux.close = async (ref) => { closed.push(ref); return "gone"; };
  const ctx = p.ctx({ mux });
  const real = p.store.casAttempt.bind(p.store);
  p.store.casAttempt = (runId, n, where, set) => {
    if ("pane_ref" in set) throw new Error("disk I/O error");
    return real(runId, n, where, set);
  };
  await dispatch(ctx, { role: "explorer", brief: "Work", cwd: p.root, detach: true }).catch(() => {});
  const a = p.store.attempts(p.store.listRuns({}).at(-1)!.id).at(-1)!;
  assert.deepEqual(closed, [{ inert: true }], "the untracked pane was closed");
  assert.match(a.stop_reason ?? "", /^host failed: disk I\/O error/);
});

test("a wait batch keeps polling while a busy pane_ref save is retried in the background (#167)", async () => {
  const p = makeProject();
  const ctx = p.ctx({ mux: inertMux() });
  const { run_id: done } = await dispatch(ctx, { role: "explorer", brief: "Done", cwd: p.root, detach: true }) as { run_id: string };
  const { run_id: hosting } = await dispatch(ctx, { role: "explorer", brief: "Rerun", cwd: p.root, detach: true }) as { run_id: string };
  // A rerun recorded by a controller that died before hosting it: wait hosts it.
  const db = new DatabaseSync(join(p.root, ".maestro", "maestro.db"));
  db.prepare("UPDATE attempts SET launched_at = NULL, pane_ref = NULL WHERE run_id = ?").run(hosting);
  db.close();
  const real = p.store.casAttempt.bind(p.store);
  let locked = true;
  p.store.casAttempt = (runId, n, where, set) => {
    if ("pane_ref" in set && locked) throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
    return real(runId, n, where, set);
  };
  try {
    const start = Date.now();
    const result = await wait(ctx, [hosting, done], 0.3);
    assert.ok(Date.now() - start < 3000, `wait stalled ${Date.now() - start} ms behind the pane_ref retries`);
    assert.ok(result.pending.includes(hosting));
    assert.notEqual(p.store.getAttempt(hosting, 1)!.launched_at, undefined, "wait hosted the rerun");
  } finally {
    locked = false;
  }
  await paneRefSaves();
  const a = p.store.getAttempt(hosting, 1)!;
  assert.deepEqual(a.pane_ref, { inert: true }, "the background retry saved the ref once the lock freed");
  assert.equal(a.stop_reason, undefined);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dispatch } from "../../src/dispatch/launch.ts";
import type { Report } from "../../src/dispatch/report.ts";
import { resume } from "../../src/dispatch/resume.ts";
import { status } from "../../src/dispatch/status.ts";
import { stop } from "../../src/dispatch/stop.ts";
import { wait } from "../../src/dispatch/wait.ts";
import { frame } from "../../src/inbox/framing.ts";
import { fakeClock, fixture, makeProject, until, type Project } from "../helpers/project.ts";
import { leaseDbPath } from "../../src/config/home.ts";
import { bootId, procStart } from "../../src/runner/procs.ts";

const downProbe = { onPath: () => false, healthy: async () => false };

test("S40: a resume keeps tier, runtime and model, resumes the session, ignores reachability, sets parent_run_id", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  const first = (await dispatch(ctx, { role: "explorer", brief: "one", cwd: p.root, detach: false })) as Report;
  assert.equal(first.status, "done");
  assert.ok(first.session_id);
  const down = p.ctx({ probe: downProbe });
  const r = (await resume(down, { runId: first.run_id, brief: "again", detach: false })) as Report;
  assert.equal(r.status, "done");
  assert.notEqual(r.run_id, first.run_id);
  assert.equal(r.tier, first.tier);
  assert.equal(r.runtime, first.runtime);
  assert.equal(r.model, first.model);
  assert.equal(p.store.getRun(r.run_id)!.parent_run_id, first.run_id);
  assert.equal(p.store.getRun(r.run_id)!.controller, p.store.getRun(first.run_id)!.controller);
  const call = p.calls("opencode")[1]!;
  assert.equal(call.argv[call.argv.indexOf("-s") + 1], first.session_id);
  const d = await resume(down, { runId: first.run_id, brief: "x", detach: true });
  assert.deepEqual(Object.keys(d), ["run_id"]);
});

test("resume prepends sent parent messages oldest first and delivers them", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  const first = (await dispatch(ctx, { role: "explorer", brief: "one", cwd: p.root, detach: false })) as Report;
  const bodies = ["first note", "second note", "third note"];
  const messages = bodies.map((body, i) => {
    const id = `m_00000000000${i}`;
    p.store.insertMessage({ id, kind: "note", run_scope: first.run_id, sender: "controller", recipient: first.run_id, body, created_at: ctx.now() + i }, [first.run_id]);
    return { id };
  });

  const resumed = (await resume(ctx, { runId: first.run_id, brief: "original brief", detach: true })) as { run_id: string };
  const child = p.store.getRun(resumed.run_id)!;
  const expected = `Messages received while you were away:\n${messages.map((message, i) => {
    const body = bodies[i]!;
    return frame({ id: message.id, kind: "note", from: "controller", body });
  }).join("\n")}\n\noriginal brief`;
  assert.equal(readFileSync(child.brief_path, "utf8"), expected);
  assert.deepEqual(messages.map(({ id }) => p.store.deliveries({ recipient: first.run_id }).find((d) => d.message_id === id)?.state), ["delivered", "delivered", "delivered"]);

  const noMessages = (await resume(ctx, { runId: first.run_id, brief: "plain brief", detach: true })) as { run_id: string };
  assert.equal(readFileSync(p.store.getRun(noMessages.run_id)!.brief_path, "utf8"), "plain brief");
});

test("Important 2: an answer already returned to the worker via ask is excluded from the resume digest", async () => {
  const p = makeProject();
  p.bin("opencode", { stdout: fixture("opencode", "success"), sleep: "forever" });
  const ctx = p.ctx();
  const firstId = (await dispatch(ctx, { role: "explorer", brief: "one", cwd: p.root, detach: true })) as { run_id: string };
  await until(() => p.store.getAttempt(firstId.run_id, 1)?.pid);
  await until(() => {
    const path = p.store.getAttempt(firstId.run_id, 1)!.log_path;
    return existsSync(path) && readFileSync(path, "utf8").includes("sessionID");
  });
  const { askQuestion, askStatus, answer } = await import("../../src/inbox/inbox.ts");
  const { id: qid } = askQuestion(p.store, { kind: "worker", runId: firstId.run_id }, "q?", undefined, ctx.now(), p.runsDir);
  answer(p.store, { kind: "controller", checkout: p.root }, qid, "the answer", ctx.now(), p.runsDir);
  // the worker reads the answer through ask before resuming.
  const status = askStatus(p.store, { kind: "worker", runId: firstId.run_id }, qid, ctx.now());
  assert.equal(status.status, "answered");
  await stop(ctx, [firstId.run_id]);
  await wait(ctx, [firstId.run_id]);

  const resumed = (await resume(ctx, { runId: firstId.run_id, brief: "continue", detach: true })) as { run_id: string };
  const brief = readFileSync(p.store.getRun(resumed.run_id)!.brief_path, "utf8");
  assert.equal(brief, "continue");
  assert.doesNotMatch(brief, /the answer/);
});

test("S41: resuming an unknown run throws; unavailable model must be dispatched again", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  await assert.rejects(() => resume(ctx, { runId: "nope", brief: "b", detach: true }), /unknown run/);
  p.bin("claude", { stdout: fixture("claude", "model_unavailable"), status: 1 });
  const first = (await dispatch(ctx, { role: "top", brief: "one", cwd: p.root, detach: false })) as Report;
  assert.equal(first.attempts[0]!.outcome, "model_unavailable");
  assert.equal(first.attempts.at(-1)!.outcome, "model_unavailable");
  await assert.rejects(() => resume(ctx, { runId: first.run_id, brief: "again", detach: true }), /opus\/claude-opus-5-5.*dispatch again/i);
  assert.equal(p.store.attempts(first.run_id).length, 1);
  assert.equal(p.calls("claude").length, 1);
});

test("S41: a resume that hits model unavailable is not rerun", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  const first = (await dispatch(ctx, { role: "explorer", brief: "one", cwd: p.root, detach: false })) as Report;
  p.bin("opencode", { stdout: fixture("opencode", "model_unavailable"), status: 1 });
  const r = (await resume(ctx, { runId: first.run_id, brief: "again", detach: false })) as Report;
  assert.equal(r.status, "error");
  assert.equal(r.attempts.length, 1);
  assert.equal(r.attempts[0]!.outcome, "model_unavailable");
  assert.equal(p.store.attempts(r.run_id).length, 1);
});

test("S47: stop with a reason ends stopped and the reason shows in the report; status reflects it", async () => {
  const p = makeProject();
  p.bin("opencode", { sleep: "forever" });
  const ctx = p.ctx();
  const { run_id: id } = (await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true })) as { run_id: string };
  await until(() => p.store.getAttempt(id, 1)?.pid !== undefined);
  assert.equal(status(ctx, { ids: [id] })[0]!.status, "running");
  assert.equal(status(ctx, { active: true }).length, 1);
  const out = await stop(ctx, [id, "ghost"], "no longer needed");
  assert.deepEqual(out, { stopped: [id], unknown: ["ghost"], already_ended: [] });
  assert.equal(p.store.getAttempt(id, 1)!.stop_reason, "stop: no longer needed");
  const r = (await wait(ctx, [id])).reports[0] as Report;
  assert.equal(r.status, "stopped");
  assert.match(r.result, /no longer needed/);
  assert.equal(r.attempts[0]!.outcome, "stopped");
  const s = status(ctx, { ids: [id] })[0]!;
  assert.equal(s.status, "stopped");
  assert.equal("result" in s, false);
  assert.equal(status(ctx, { active: true }).length, 0);
  assert.throws(() => status(ctx, { ids: ["ghost"] }), /unknown run/);
});

test("stop without a reason stores plain 'stop'; a user reason 'timeout' is not the internal timeout", async () => {
  const p = makeProject();
  p.bin("opencode", { sleep: "forever" });
  const ctx = p.ctx();
  const a = ((await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true })) as { run_id: string }).run_id;
  const b = ((await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true })) as { run_id: string }).run_id;
  await until(() => p.store.getAttempt(a, 1)?.pid !== undefined && p.store.getAttempt(b, 1)?.pid !== undefined);
  await stop(ctx, [a]);
  await stop(ctx, [b], "timeout");
  assert.equal(p.store.getAttempt(a, 1)!.stop_reason, "stop");
  assert.equal(p.store.getAttempt(b, 1)!.stop_reason, "stop: timeout");
  const reports = (await wait(ctx, [a, b])).reports as Report[];
  assert.deepEqual(reports.map((r) => r.status), ["stopped", "stopped"]);
});

test("stop reports already-ended runs; resume refuses a run that is still running", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  const done = (await dispatch(ctx, { role: "explorer", brief: "one", cwd: p.root, detach: false })) as Report;
  assert.deepEqual(await stop(ctx, [done.run_id]), { stopped: [], unknown: [], already_ended: [done.run_id] });
  p.bin("opencode", { sleep: "forever" });
  const { run_id: live } = (await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true })) as { run_id: string };
  await until(() => p.store.getAttempt(live, 1)?.pid !== undefined);
  await assert.rejects(() => resume(ctx, { runId: live, brief: "x", detach: true }), /still running/);
  await stop(ctx, [live]);
  await wait(ctx, [live]);
});

test("Important 4: a resume whose hosting fails concludes the resumed run and names it in the error", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  const first = (await dispatch(ctx, { role: "explorer", brief: "one", cwd: p.root, detach: false })) as Report;
  const failing = {
    name: "none" as const, host: async () => { throw new Error("boom"); }, alive: async () => true, close: async () => "gone" as const, label: async () => {},
  };
  const failingCtx = p.ctx({ mux: failing });
  await assert.rejects(
    resume(failingCtx, { runId: first.run_id, brief: "again", detach: true }),
    (e: Error) => { assert.match(e.message, /boom/); assert.match(e.message, /run_id: /); return true; },
  );
  const child = p.store.listRuns({}).find((r) => r.parent_run_id === first.run_id)!;
  assert.ok(child, "the resumed run was recorded");
  assert.notEqual(child.concluded_at, undefined, "it is concluded rather than left dangling");
  assert.equal(child.status, "error");
  assert.deepEqual(status(failingCtx, { active: true }).map((r) => r.run_id), []);
});

/** Builds a never_started run with a brief file on disk, optionally concluded. */
function neverStartedRun(p: Project, opts: { concluded: boolean; tags?: Record<string, string>; lease_priority?: number; id?: string }) {
  const id = opts.id ?? "20260101T000000-explorer-ffffff";
  const brief_path = join(p.runsDir, `${id}.brief.md`);
  writeFileSync(brief_path, "original brief");
  p.store.insertRun({
    id, role: "explorer", requested_tier: "free-cloud", label: "", tags: opts.tags ?? {}, brief_path,
    checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now() - 1000, created_at: Date.now() - 2000, status: "never_started",
    ...(opts.concluded ? { concluded_at: Date.now() - 500 } : {}),
  } as never);
  p.store.insertAttempt({
    run_id: id, n: 1, tier: "free-cloud", runtime: "opencode", model: "opencode/big-pickle", argv: [], env: {},
    mux: "none", log_path: join(p.runsDir, `${id}.1.jsonl`), launched_at: Date.now() - 2000,
    stop_requested_at: Date.now() - 1000, stop_reason: "never started",
  });
  return id;
}

test("resuming a never_started run (already concluded) creates a child run with the parent's tier, model and tags", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  const id = neverStartedRun(p, { concluded: true, tags: { reviews: "some-id", k: "v" } });
  const r = (await resume(ctx, { runId: id, brief: "continue please", detach: false })) as Report;
  assert.equal(r.status, "done");
  const child = p.store.getRun(r.run_id)!;
  assert.equal(child.parent_run_id, id);
  assert.deepEqual(child.tags, { reviews: "some-id", k: "v" });
  assert.equal(r.tier, "free-cloud");
  assert.equal(r.model, "opencode/big-pickle");
  const brief = readFileSync(child.brief_path, "utf8");
  assert.match(brief, /original brief/);
  assert.match(brief, /continue please/);
  const call = p.calls("opencode").at(-1)!;
  assert.equal(call.argv.includes("-s"), false);
});

test("resuming a never_started run that is not yet concluded waits for it, then resumes", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  const id = neverStartedRun(p, { concluded: false });
  const r = (await resume(ctx, { runId: id, brief: "continue", detach: false })) as Report;
  assert.equal(r.status, "done");
  assert.equal(p.store.getRun(id)!.concluded_at !== undefined, true);
  assert.equal(p.store.getRun(r.run_id)!.parent_run_id, id);
});

test("resuming a never_started run with an empty brief gives exactly the original brief", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  const id = neverStartedRun(p, { concluded: true });
  const r = (await resume(ctx, { runId: id, brief: "", detach: false })) as Report;
  const child = p.store.getRun(r.run_id)!;
  assert.equal(readFileSync(child.brief_path, "utf8"), "original brief");
});

test("resuming a never_started run whose brief file is missing throws, naming the missing path", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  const id = neverStartedRun(p, { concluded: true });
  const brief_path = p.store.getRun(id)!.brief_path;
  rmSync(brief_path);
  await assert.rejects(
    () => resume(ctx, { runId: id, brief: "x", detach: true }),
    (e: Error) => { assert.match(e.message, /never started/); assert.match(e.message, new RegExp(brief_path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))); return true; },
  );
});

test("F4 S9 resume inherits parent lease priority", async () => {
  const p = makeProject();
  const clock = fakeClock();
  const ctx = p.ctx({ now: clock.now });
  ctx.cfg.workflow.setup_command = "sleep 120";
  const projectDb = new DatabaseSync(join(p.root, ".maestro", "maestro.db"));
  try {
    const columns = projectDb.prepare("PRAGMA table_info(runs)").all() as Array<{ name: string }>;
    if (!columns.some(column => column.name === "lease_priority")) {
      projectDb.exec("ALTER TABLE runs ADD COLUMN lease_priority INTEGER NOT NULL DEFAULT 0");
    }
  } finally { projectDb.close(); }
  const deps = {
    env: ctx.env,
    homedir: () => ctx.env.HOME!,
    now: clock.now,
    procStart,
    bootId: () => bootId() ?? "f4-resume-test",
    readMounts: () => "rootfs / ext4 rw 0 0\n/dev/sda1 /tmp ext4 rw 0 0\n",
    fits: (live: { width: number }[], request: { width: number }, cap: number | undefined) =>
      cap === undefined || live.reduce((sum, row) => sum + row.width, 0) + request.width <= cap,
  };
  Object.assign(ctx, { leaseDeps: deps, spawnWaiter: async () => ({ pid: process.pid }) });
  const dbPath = leaseDbPath(ctx.env, () => ctx.env.HOME!);
  const priorityParent = neverStartedRun(p, { id: "f4-priority-parent", concluded: true, tags: { setup: "true" }, lease_priority: 1 });
  const routineParent = neverStartedRun(p, { id: "f4-routine-parent", concluded: true, tags: { setup: "true", queue_child_of: "some-queue-run" } });
  const parentDb = new DatabaseSync(join(p.root, ".maestro", "maestro.db"));
  try { parentDb.prepare("UPDATE runs SET lease_priority = 1 WHERE id = ?").run(priorityParent); }
  finally { parentDb.close(); }
  const resumedIds: string[] = [];
  try {
    const resumed = await resume(ctx, { runId: priorityParent, brief: "continue", detach: true }) as { run_id: string };
    resumedIds.push(resumed.run_id);
    const ordinary = await resume(ctx, { runId: routineParent, brief: "continue", detach: true }) as { run_id: string };
    resumedIds.push(ordinary.run_id);
    const db = new DatabaseSync(dbPath);
    try {
      const priorities = [resumed.run_id, ordinary.run_id].map(runId =>
        (db.prepare("SELECT priority FROM lease WHERE run_id = ?").get(runId) as { priority: number } | undefined)?.priority);
      assert.deepEqual(priorities, [1, 0]);
    } finally { db.close(); }
  } finally { await stop(ctx, resumedIds); }
});

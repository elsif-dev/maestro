import { test } from "node:test";
import assert from "node:assert/strict";
import { dispatch } from "../../src/dispatch/launch.ts";
import type { Report } from "../../src/dispatch/report.ts";
import { resume } from "../../src/dispatch/resume.ts";
import { status } from "../../src/dispatch/status.ts";
import { stop } from "../../src/dispatch/stop.ts";
import { wait } from "../../src/dispatch/wait.ts";
import { fixture, makeProject, until } from "../helpers/project.ts";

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
  const call = p.calls("opencode")[1]!;
  assert.equal(call.argv[call.argv.indexOf("-s") + 1], first.session_id);
  const d = await resume(down, { runId: first.run_id, brief: "x", detach: true });
  assert.deepEqual(Object.keys(d), ["run_id"]);
});

test("S41: resuming an unknown run throws; a resume that hits model unavailable is not rerun", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  await assert.rejects(() => resume(ctx, { runId: "nope", brief: "b", detach: true }), /unknown run/);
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

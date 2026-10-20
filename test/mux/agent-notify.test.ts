import assert from "node:assert/strict";
import { test } from "node:test";
import { attemptMux, noticeBody, notifyStarted, notifyQuestion, notifyFinished } from "../../src/mux/agent-notify.ts";
import { makeProject } from "../helpers/project.ts";
import type { Notice, Multiplexer } from "../../src/mux/mux.ts";

test("notification copy, levels, and bounded first lines", async () => {
  const notices: Notice[] = [];
  const mux = { capabilities: new Set(["notify"]), notify: async (_: unknown, n: Notice) => { notices.push(n); } } as unknown as Multiplexer;
  await notifyStarted({ mux, ref: {}, role: "explorer", tier: "luna", label: "look" });
  await notifyQuestion({ mux, ref: {}, role: "explorer", body: "a".repeat(5000) + "\nsecret" });
  await notifyFinished({ mux, ref: {}, role: "explorer", status: "done", result: "ok\nmore" });
  await notifyFinished({ mux, ref: {}, role: "explorer", status: "error", result: "bad" });
  assert.deepEqual(notices, [
    { title: "miestro", body: "explorer@luna started: look", level: "info" },
    { title: "miestro: explorer asks", body: "a".repeat(120), level: "warning" },
    { title: "miestro: explorer done", body: "ok", level: "info" },
    { title: "miestro: explorer error", body: "bad", level: "error" },
  ]);
  assert.equal(noticeBody("a\0b\tc\r\nsecond"), "abc");
});

test("start notice bounds the complete body and strips label controls", async () => {
  const notices: Notice[] = [];
  const mux = { capabilities: new Set(["notify"]), notify: async (_: unknown, n: Notice) => { notices.push(n); } } as unknown as Multiplexer;
  await notifyStarted({ mux, ref: {}, role: "explorer", tier: "luna", label: "x".repeat(5000) });
  await notifyStarted({ mux, ref: {}, role: "explorer", tier: "luna", label: "a\0b\tc\u007fd" });
  assert.equal(notices[0]!.body, "explorer@luna started: " + "x".repeat(120 - "explorer@luna started: ".length));
  assert.equal(notices[0]!.body.length, 120);
  assert.equal(notices[1]!.body, "explorer@luna started: abcd");
  await notifyStarted({ mux, ref: {}, role: "explorer", tier: "luna", label: "" });
  assert.equal(notices[2]!.body, "explorer@luna started");
});

test("attemptMux reads the attempt's mux and ignores unknown or unhosted attempts", () => {
  const p = makeProject();
  assert.equal(attemptMux({ cfg: p.ctx().cfg, store: p.store, env: p.ctx().env, runId: "missing" }), undefined);
  p.store.insertRun({ id: "r", role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now()+60000, created_at: Date.now(), status: "running" });
  p.store.insertAttempt({ run_id: "r", n: 1, tier: "free-cloud", runtime: "opencode", model: "m", argv: [], env: {}, mux: "none", log_path: "l" });
  assert.equal(attemptMux({ cfg: p.ctx().cfg, store: p.store, env: p.ctx().env, runId: "r", n: 1 }), undefined);
});

test("attemptMux resolves a hosted herdr attempt", () => {
  const p = makeProject();
  p.store.insertRun({ id: "r", role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now()+60000, created_at: Date.now(), status: "running" });
  p.store.insertAttempt({ run_id: "r", n: 1, tier: "free-cloud", runtime: "opencode", model: "m", argv: [], env: {}, mux: "herdr", pane_ref: { session: null, workspace: "w1", tab: "t1", pane: "p1", terminal: "term_1" }, log_path: "l" });
  assert.equal(attemptMux({ cfg: p.ctx().cfg, store: p.store, env: p.ctx().env, runId: "r" })?.mux.name, "herdr");
});

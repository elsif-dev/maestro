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

test("attemptMux reads the attempt's mux and ignores unknown or unhosted attempts", () => {
  const p = makeProject();
  assert.equal(attemptMux({ cfg: p.ctx().cfg, store: p.store, env: p.ctx().env, runId: "missing" }), undefined);
  p.store.insertRun({ id: "r", role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now()+60000, created_at: Date.now(), status: "running" });
  p.store.insertAttempt({ run_id: "r", n: 1, tier: "free-cloud", runtime: "opencode", model: "m", argv: [], env: {}, mux: "none", log_path: "l" });
  assert.equal(attemptMux({ cfg: p.ctx().cfg, store: p.store, env: p.ctx().env, runId: "r", n: 1 }), undefined);
});

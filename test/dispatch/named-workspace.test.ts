import assert from "node:assert/strict";
import { test } from "node:test";
import { hostAttempt } from "../../src/dispatch/launch.ts";
import type { HostOpts, Multiplexer } from "../../src/mux/mux.ts";
import type { Run } from "../../src/store/store.ts";
import { makeProject } from "../helpers/project.ts";

function recordingMux(): Multiplexer & { hosts: HostOpts[] } {
  const hosts: HostOpts[] = [];
  return {
    name: "herdr", capabilities: new Set(), hosts,
    async host(o) { hosts.push(o); return null; },
    async alive() { return true; },
    async close() { return "gone"; },
    async label() {},
  };
}

async function hostNamed(saved?: string, worktree?: Run["worktree"]): Promise<HostOpts> {
  const p = makeProject();
  const mux = recordingMux();
  const run: Run = {
    id: "named-worker", role: "ts-writer", requested_tier: "sonnet", label: "task", tags: {},
    brief_path: "brief", checkout: p.root, cwd: p.root, timeout_s: 60,
    deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running",
    ...(worktree === undefined ? {} : { worktree }),
  };
  const attempt = {
    run_id: run.id, n: 1, tier: "sonnet", runtime: "claude", model: "claude-sonnet-5",
    argv: [], env: {}, mux: "herdr", log_path: "log",
  };
  p.store.insertRun(run);
  p.store.insertAttempt(attempt);
  if (saved !== undefined) p.store.muxState.set("worktree", run.checkout, saved);
  await hostAttempt(p.ctx({ mux }), run, attempt);
  assert.equal(mux.hosts.length, 1);
  return mux.hosts[0]!;
}

test("a worker in a named worktree uses its stored workspace", async () => {
  const workspace = { session: "s", workspace: "named" };
  const hosted = await hostNamed(JSON.stringify({ mux: "herdr", ref: workspace, links: [] }));
  assert.deepEqual(hosted.workspace, workspace);
  const withNullRunRef = await hostNamed(JSON.stringify({ mux: "herdr", ref: workspace, links: [] }), {
    path: "worktree", branch: "branch", base: "base", links: [], mux: "herdr", ref: null,
  });
  assert.deepEqual(withNullRunRef.workspace, workspace);
});

test("a per-run workspace wins over named worktree state", async () => {
  const hosted = await hostNamed(JSON.stringify({ mux: "herdr", ref: { workspace: "named" }, links: [] }), {
    path: "worktree", branch: "branch", base: "base", links: [], mux: "herdr", ref: { workspace: "run" },
  });
  assert.deepEqual(hosted.workspace, { workspace: "run" });
});

test("a named worktree without a matching, non-null workspace hosts without one", async () => {
  for (const saved of [
    undefined,
    JSON.stringify({ mux: "cmux", ref: { workspace: "other" }, links: [] }),
    JSON.stringify({ mux: "herdr", ref: null, links: [] }),
    "not json",
  ]) {
    const hosted = await hostNamed(saved);
    assert.equal(Object.hasOwn(hosted, "workspace"), false);
  }
});

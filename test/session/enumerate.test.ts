import { test } from "node:test";
import assert from "node:assert/strict";
import { listWorktrees } from "../../src/session/enumerate.ts";
import { MuxUnavailable } from "../../src/mux/mux.ts";

const entry = (path: string, branch: string, detached = false) => `worktree ${path}\n${detached ? "detached\n" : `branch refs/heads/${branch}\n`}\n`;
const setup = (states: Record<string, any>, records: Record<string, any> = {}) => ({
  deps: { mux: { findController: async ({ cwd }: { cwd: string }) => {
    const state = states[cwd]; if (state instanceof Error) throw state; return state;
  } } },
  cfg: { mainCheckout: "/repo" }, env: {}, store: { muxState: { get: (path: string) => records[path] } },
});

test("enumeration joins porcelain worktrees to explicit store records and preserves tri-state liveness", async () => {
  const x = setup({ "/repo/wt/a": { state: "live", ref: "pane-a" }, "/repo/wt/b": { state: "absent" }, "/repo/wt/c": { state: "unknown" } }, {
    "/repo/wt/a": { issue: "#1" }, "/repo/wt/b": { issue: "#2" }, "/repo/wt/c": {},
  });
  const result = await listWorktrees({ ...x.deps, git: () => [entry("/repo" ,"main"), entry("/repo/wt/a", "feat/a"), entry("/repo/wt/b", "feat/b"), entry("/repo/wt/c", "feat/c")].join("") }, x.cfg, x.env, x.store);
  assert.equal(result.length, 3);
  assert.deepEqual(result.map((w: any) => w.status), ["live", "absent", "unknown"]);
  assert.equal(result[0].issue, "#1");
});

test("enumeration excludes main and flags detached, unnamed, and unrecorded worktrees ineligible", async () => {
  const x = setup({}, { "/repo/wt/named": {} });
  const listing = [entry("/repo", "main"), entry("/repo/wt/detached", "", true), entry("/repo/random", "feat/random"), entry("/repo/wt/missing", "feat/missing"), entry("/repo/wt/named", "feat/named")].join("");
  const result = await listWorktrees({ ...x.deps, git: () => listing }, x.cfg, x.env, x.store);
  assert.equal(result.some((w: any) => w.path === "/repo"), false);
  assert.deepEqual(result.slice(0, 3).map((w: any) => w.reason), ["detached", "not-named", "no-record"]);
  assert.equal(result[3].eligible, true);
});

test("a MuxUnavailable lookup is reported unknown and does not abort enumeration", async () => {
  const x = setup({ "/repo/wt/a": new MuxUnavailable("offline"), "/repo/wt/b": { state: "absent" } }, { "/repo/wt/a": {}, "/repo/wt/b": {} });
  const result = await listWorktrees({ ...x.deps, git: () => entry("/repo/wt/a", "feat/a") + entry("/repo/wt/b", "feat/b") }, x.cfg, x.env, x.store);
  assert.deepEqual(result.map((w: any) => w.status), ["unknown", "absent"]);
});

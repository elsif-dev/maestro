import { test } from "node:test";
import assert from "node:assert/strict";
import { listWorktrees } from "../../src/session/enumerate.ts";
import { MuxUnavailable } from "../../src/mux/mux.ts";
import { namedWorktreePath } from "../../src/worktree/worktree.ts";

const entry = (path: string, branch: string, detached = false) => `worktree ${path}\n${detached ? "detached\n" : `branch refs/heads/${branch}\n`}\n`;
const named = (branch: string) => namedWorktreePath("/repo", branch);
const setup = (states: Record<string, any>, records: Record<string, any> = {}) => ({
  deps: { startWork: async () => { throw new Error("unexpected startWork"); }, mux: { findController: async ({ cwd }: { cwd: string }) => {
    const state = states[cwd]; if (state instanceof Error) throw state; return state;
  } } },
  cfg: { mainCheckout: "/repo" }, env: {}, store: { muxState: { get: (mux: string, path: string) => mux === "worktree" && records[path] !== undefined ? JSON.stringify(records[path]) : undefined } },
});

test("enumeration joins porcelain worktrees to explicit store records and preserves tri-state liveness", async () => {
  const x = setup({ [named("feat/a")]: { state: "live", ref: "pane-a" }, [named("feat/b")]: { state: "absent" }, [named("feat/c")]: { state: "unknown" } }, {
    [named("feat/a")]: { issue: "#1" }, [named("feat/b")]: { issue: "#2" }, [named("feat/c")]: {},
  });
  const result = await listWorktrees({ ...x.deps, git: () => [entry("/repo" ,"main"), entry(named("feat/a"), "feat/a"), entry(named("feat/b"), "feat/b"), entry(named("feat/c"), "feat/c")].join("") }, x.cfg, x.env, x.store);
  assert.equal(result.length, 3);
  assert.deepEqual(result.map((w: any) => w.status), ["live", "absent", "unknown"]);
  assert.equal(result[0].issue, "#1");
});

test("enumeration excludes main and flags detached, unnamed, and unrecorded worktrees ineligible", async () => {
  const x = setup({}, { [named("feat/named")]: {} });
  const listing = [entry("/repo", "main"), entry(named("feat/detached"), "", true), entry("/repo/random", "feat/random"), entry(named("feat/missing"), "feat/missing"), entry(named("feat/named"), "feat/named")].join("");
  const result = await listWorktrees({ ...x.deps, git: () => listing }, x.cfg, x.env, x.store);
  assert.equal(result.some((w: any) => w.path === "/repo"), false);
  assert.deepEqual(result.slice(0, 3).map((w: any) => w.reason), ["detached", "not-named", "no-record"]);
  assert.equal(result[3].eligible, true);
});

test("a MuxUnavailable lookup is reported unknown and does not abort enumeration", async () => {
  const x = setup({ [named("feat/a")]: new MuxUnavailable("offline"), [named("feat/b")]: { state: "absent" } }, { [named("feat/a")]: {}, [named("feat/b")]: {} });
  const result = await listWorktrees({ ...x.deps, git: () => entry(named("feat/a"), "feat/a") + entry(named("feat/b"), "feat/b") }, x.cfg, x.env, x.store);
  assert.deepEqual(result.map((w: any) => w.status), ["unknown", "absent"]);
});

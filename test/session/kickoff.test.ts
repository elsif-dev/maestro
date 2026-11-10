import { test } from "node:test";
import assert from "node:assert/strict";
import { kickoff } from "../../src/session/kickoff.ts";
import { buildDeps } from "../../src/session/deps.ts";
import { wrapupPrepare, wrapupFinalize, wrapupSummary } from "../../src/session/wrapup.ts";
import { makeProject, commitInit } from "../helpers/project.ts";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { namedWorktreePath } from "../../src/worktree/worktree.ts";

const worktree = (branch: string) => namedWorktreePath("/repo", branch);
const porcelain = (branch: string) => `worktree ${worktree(branch)}\nbranch refs/heads/${branch}\n\n`;

function fixture() {
  const calls: string[] = [];
  const states: Record<string, "live" | "absent" | "unknown"> = {
    [worktree("feat/absent")]: "absent", [worktree("feat/live")]: "live",
    [worktree("feat/unknown")]: "unknown", [worktree("feat/ineligible")]: "absent",
  };
  const records: Record<string, { issue?: string }> = {
    [worktree("feat/absent")]: { issue: "#131" }, [worktree("feat/live")]: {}, [worktree("feat/unknown")]: {},
  };
  let elapsed = 0;
  const ctx: any = { cfg: { mainCheckout: "/repo", baseBranch: "main" }, env: {}, now: () => 100, store: {
    sessionLock: { acquire: () => { calls.push("acquire"); return true; }, release: () => calls.push("release") },
    session: { latest: () => undefined, start: (m: any) => { calls.push(`start:${m.mainSha}`); return 1; } }, muxState: { get: (mux: string, path: string) => mux === "worktree" && records[path] ? JSON.stringify(records[path]) : undefined },
  } };
  const deps: any = { mux: { findController: async ({ cwd }: { cwd: string }) => ({ state: states[cwd] ?? "absent" }) }, queueDriver: { status: () => ({ entries: [] }), resume: async () => calls.push("resume"), stop: async () => {} },
    git: (...args: string[]) => { calls.push(`git:${args.at(-1)}`); return args.includes("--porcelain") ? [`worktree /repo\nbranch refs/heads/main\n\n`, ...["feat/absent", "feat/live", "feat/unknown", "feat/ineligible"].map(branch => porcelain(branch))].join("") : "sha"; },
    clock: { now: () => elapsed, sleep: async () => {} },
    startWork: async (_ctx: unknown, o: { branch: string }) => { calls.push(`open:${o.branch}`); if (deps.expireAfterOpen) elapsed += 90_000; },
  };
  return { ctx, deps, calls };
}

test("kickoff reopens only eligible absent controllers and supplies a pickup prompt", async () => {
  const { ctx, deps } = fixture();
  const result = await kickoff(deps, ctx);
  assert.equal(result.done, true);
  assert.deepEqual(result.reopened.map((x: any) => x.branch), ["feat/absent"]);
  assert.match(result.reopened[0].prompt, /pick up where you left off/i);
  assert.deepEqual(result.skipped.map((x: any) => x.branch), ["feat/live", "feat/unknown", "feat/ineligible"]);
});

test("kickoff resumes the queue only when queued entries exist", async () => {
  const { ctx, deps, calls } = fixture();
  deps.queueDriver.status = () => ({ entries: [{ state: "queued" }] });
  await kickoff(deps, ctx);
  assert.ok(calls.includes("resume"));
});

test("kickoff acquires and releases the repo session lease around each call, including cursor returns", async () => {
  const { ctx, deps, calls } = fixture();
  const result = await kickoff(deps, ctx);
  assert.deepEqual(calls.filter(x => x === "acquire" || x === "release"), ["acquire", "release"]);
  assert.equal(typeof result.done, "boolean");
  if (!result.done) assert.equal(typeof result.next, "string");
});

test("competing kickoff calls on an empty store let only one create a session and reopen", async () => {
  const { ctx, deps } = fixture(); let locked = false; let starts = 0; let opens = 0;
  ctx.store.sessionLock.acquire = () => { if (locked) return false; locked = true; return true; };
  ctx.store.sessionLock.release = () => { locked = false; };
  ctx.store.session.start = () => { starts++; return 1; };
  ctx.store.muxState.get = (mux: string, path: string) => mux === "worktree" && path === worktree("feat/absent") ? JSON.stringify({ issue: "#131" }) : undefined;
  deps.mux.findController = async () => ({ state: "absent" });
  deps.startWork = async () => { opens++; };
  const [a, b] = await Promise.all([kickoff(deps, ctx), kickoff(deps, ctx)]);
  assert.equal([a, b].filter((r: any) => r.busy).length, 1);
  assert.equal(starts, 1); assert.equal(opens, 1);
});

test("kickoff resumes a cursor across more worktrees than one clock budget", async () => {
  const { ctx, deps } = fixture();
  deps.expireAfterOpen = true;
  const first = await kickoff(deps, ctx);
  assert.equal(first.done, false); assert.ok(first.next);
  const second = await kickoff(deps, ctx, { cursor: first.next });
  assert.equal(second.done, true);
});

test("buildDeps leaves tracker and PR client unset for a scratch repo without origin or tracker config", async () => {
  const p = makeProject();
  try {
    execFileSync("git", ["init", p.root]); commitInit(p.root);
    const deps = buildDeps(p.ctx());
    assert.equal(deps.tracker, undefined); assert.equal(deps.prClient, undefined);
    assert.equal((await kickoff(deps, p.ctx())).done, true);
    const prepared = await wrapupPrepare(deps, p.ctx());
    assert.equal((await wrapupFinalize(deps, p.ctx(), { sessionId: prepared.sessionId, prepareSeq: prepared.prepareSeq, outcomes: {} })).done, true);
    const summary = await wrapupSummary(deps, p.ctx(), { sessionId: prepared.sessionId });
    assert.equal(summary.done, true); assert.match(summary.note, /tracker|GitHub/i);
  } finally { p.store.close(); }
});

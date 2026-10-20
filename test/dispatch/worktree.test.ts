import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildAttempt, dispatch, hostAttempt } from "../../src/dispatch/launch.ts";
import { wait } from "../../src/dispatch/wait.ts";
import type { HostOpts, Multiplexer } from "../../src/mux/mux.ts";
import { WorktreeError, worktreePath } from "../../src/worktree/worktree.ts";
import { commitInit, CONFIG, makeProject } from "../helpers/project.ts";

const config = CONFIG.replace("    prompt: You write TypeScript.", "    prompt: You write TypeScript.\n    worktree: true");
const start = async (p: ReturnType<typeof makeProject>, cwd = p.root, worktree?: boolean) => {
  const out = await dispatch(p.ctx(), { role: "ts-writer", brief: "write", cwd, detach: true, ...(worktree === undefined ? {} : { worktree }) });
  return (out as { run_id: string }).run_id;
};

test("a worktree role runs in its own worktree", async () => {
  const p = makeProject(config);
  commitInit(p.root);
  const script = join(p.binDir, "claude");
  writeFileSync(script, readFileSync(script, "utf8").replace("if (o.trapTerm)", 'fs.writeFileSync("out.txt", "written");\nif (o.trapTerm)'));
  const id = await start(p);
  await wait(p.ctx(), [id]);
  const path = worktreePath(p.root, id);
  assert.equal(p.store.getRun(id)?.checkout, path);
  assert.equal(p.store.getRun(id)?.cwd, path);
  assert.equal(p.calls("claude")[0]?.cwd, path);
  assert.equal(existsSync(join(path, "out.txt")), true);
  assert.equal(existsSync(join(p.root, "out.txt")), false);
  assert.equal(p.store.getRun(id)?.worktree?.base, execFileSync("git", ["-C", p.root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim());
});

test("dispatch keeps tracked subdirectories but uses worktree root for untracked ones", async () => {
  const p = makeProject(config);
  mkdirSync(join(p.root, "sub"));
  writeFileSync(join(p.root, "sub", "tracked.txt"), "x");
  commitInit(p.root);
  const tracked = await start(p, join(p.root, "sub"));
  assert.equal(p.store.getRun(tracked)?.cwd, join(worktreePath(p.root, tracked), "sub"));
  mkdirSync(join(p.root, "tmpdir"));
  const untracked = await start(p, join(p.root, "tmpdir"));
  assert.equal(p.store.getRun(untracked)?.cwd, worktreePath(p.root, untracked));
});

test("explicit worktree overrides role default and concurrent runs have separate branches", async () => {
  const p = makeProject(config);
  commitInit(p.root);
  const no = await start(p, p.root, false);
  assert.equal(p.store.getRun(no)?.worktree, undefined);
  const yes = (await dispatch(p.ctx(), { role: "explorer", brief: "x", cwd: p.root, detach: true, worktree: true })) as { run_id: string };
  assert.equal(p.store.getRun(yes.run_id)?.worktree?.path, worktreePath(p.root, yes.run_id));
  const [a, b] = await Promise.all([start(p), start(p)]);
  assert.notEqual(a, b);
  assert.notEqual(p.store.getRun(a)?.worktree?.path, p.store.getRun(b)?.worktree?.path);
  assert.deepEqual([p.store.getRun(a)?.worktree?.branch, p.store.getRun(b)?.worktree?.branch], [`maestro/${a}`, `maestro/${b}`]);
});

test("failed worktree add records no run", async () => {
  const p = makeProject(config);
  commitInit(p.root);
  const old = p.store.listRuns({}).length;
  // Occupy the maestro branch prefix so git worktree add -b maestro/<id> fails.
  execFileSync("git", ["-C", p.root, "branch", "maestro"]);
  await assert.rejects(start(p), WorktreeError);
  assert.equal(p.store.listRuns({}).length, old);
});

function workspaceMux(fail = false): Multiplexer & { hosts: HostOpts[]; opened: string[] } {
  const hosts: HostOpts[] = [];
  const opened: string[] = [];
  return {
    name: "herdr", capabilities: new Set(["worktree"]), hosts, opened,
    async openWorktree(o) { opened.push(o.label); if (fail) throw new Error("unavailable"); return { session: "s", workspace: "w" }; },
    async host(o) { hosts.push(o); return null; },
    async alive() { return true; }, async close() { return "gone"; }, async label() {},
  };
}

test("workspace failure falls back to shared host and stores null ref", async () => {
  const p = makeProject(config);
  commitInit(p.root);
  const mux = workspaceMux(true);
  const id = ((await dispatch(p.ctx({ mux }), { role: "ts-writer", brief: "x", label: "task", cwd: p.root, detach: true })) as { run_id: string }).run_id;
  assert.deepEqual(mux.opened, ["ts-writer: task"]);
  assert.equal(p.store.getRun(id)?.worktree?.ref, null);
  assert.equal(mux.hosts[0]?.workspace, undefined);
});

test("fallback attempt reuses the worktree and workspace ref", async () => {
  const p = makeProject(config);
  commitInit(p.root);
  const mux = workspaceMux();
  const ctx = p.ctx({ mux });
  const id = ((await dispatch(ctx, { role: "ts-writer", brief: "x", cwd: p.root, detach: true })) as { run_id: string }).run_id;
  const run = p.store.getRun(id)!;
  const a2 = buildAttempt(ctx, run, 2, { tier: ctx.cfg.tiers.find((t) => t.name === "opus")!, model: "claude-opus-5-5" }, ctx.cfg.roles["ts-writer"]!, "x", "model_unavailable", undefined, "herdr");
  p.store.insertAttempt(a2);
  await hostAttempt(ctx, run, a2);
  assert.equal(mux.opened.length, 1);
  assert.equal(mux.hosts.length, 2);
  assert.deepEqual(mux.hosts.map((h) => h.workspace), [{ session: "s", workspace: "w" }, { session: "s", workspace: "w" }]);
  assert.deepEqual(mux.hosts.map((h) => h.cwd), [worktreePath(p.root, id), worktreePath(p.root, id)]);
});

test("none mux stores a null workspace ref", async () => {
  const p = makeProject(config);
  commitInit(p.root);
  const id = await start(p);
  assert.equal(p.store.getRun(id)?.worktree?.mux, "none");
  assert.equal(p.store.getRun(id)?.worktree?.ref, null);
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildAttempt, dispatch, hostAttempt } from "../../src/dispatch/launch.ts";
import { resume } from "../../src/dispatch/resume.ts";
import type { Report } from "../../src/dispatch/report.ts";
import { stop } from "../../src/dispatch/stop.ts";
import { wait } from "../../src/dispatch/wait.ts";
import type { HostOpts, Multiplexer } from "../../src/mux/mux.ts";
import { finishWorktree } from "../../src/worktree/finish.ts";
import { WorktreeError, worktreePath } from "../../src/worktree/worktree.ts";
import type { FakeConfig } from "../helpers/fake-bin.ts";
import { commitInit, CONFIG, fixture, makeProject, type Project } from "../helpers/project.ts";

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

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A committed worktree project whose repo has an identity, so Maestro's commit can run. */
function finishing(gitignore?: string): Project {
  const p = makeProject(config);
  if (gitignore !== undefined) writeFileSync(join(p.root, ".gitignore"), gitignore);
  commitInit(p.root);
  git(p.root, "config", "user.name", "t");
  git(p.root, "config", "user.email", "t@t");
  return p;
}

/** Makes the fake claude run `js` (with `fs` and `cp` in scope) in its cwd before replying. */
function worker(p: Project, js: string, cfg: FakeConfig = { stdout: fixture("claude", "success") }): void {
  p.bin("claude", cfg);
  const script = join(p.binDir, "claude");
  writeFileSync(script, readFileSync(script, "utf8").replace("if (o.trapTerm)", `${js}\nif (o.trapTerm)`));
}

const until = async (f: () => unknown): Promise<void> => {
  for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 25));
};

const reportOf = (p: Project, id: string) => (p.store.getRun(id)!.report as Report).worktree;
const finishedRun = async (p: Project) => {
  const id = await start(p);
  const r = (await wait(p.ctx(), [id])).reports[0] as Report;
  return { id, r, path: worktreePath(p.root, id), branch: `maestro/${id}`, base: p.store.getRun(id)!.worktree!.base };
};

/** Marks the run's worktree as claimed `ago` ms before now. */
const claim = (p: Project, id: string, ago: number) => {
  const cur = p.store.getRun(id)!.worktree!;
  assert.equal(p.store.casRun(id, { worktree: cur }, { worktree: { ...cur, finishing_at: Date.now() - ago } }), true);
};

test("a dirty run is committed and removed", async () => {
  const p = finishing();
  worker(p, 'fs.writeFileSync("out.txt", "written");');
  const { id, r, path, branch, base } = await finishedRun(p);
  assert.deepEqual(r.worktree, { branch, base, commit: git(p.root, "rev-parse", branch), removed: true });
  assert.deepEqual(reportOf(p, id), r.worktree);
  assert.equal(existsSync(path), false);
  assert.equal(git(p.root, "show", `${branch}:out.txt`), "written");
  assert.match(git(p.root, "log", "-1", "--format=%B", branch), new RegExp(`Maestro-Run: ${id}`));
  assert.deepEqual(p.store.getRun(id)!.worktree!.finished, { commit: r.worktree!.commit, removed: true });
});

test("resuming a finished worktree run re-adds it from the branch", async () => {
  const p = finishing();
  worker(p, 'fs.writeFileSync("out.txt", "parent");');
  const parent = await finishedRun(p);
  const parentCommit = git(p.root, "rev-parse", parent.branch);
  assert.equal(existsSync(parent.path), false);
  worker(p, 'if (fs.readFileSync("out.txt", "utf8") !== "parent") process.exit(1); fs.writeFileSync("child.txt", "child");');
  const mux = workspaceMux();
  const originalMux = p.ctx().mux;
  const realHost = originalMux.host.bind(originalMux);
  mux.host = async (o) => { mux.hosts.push(o); return realHost(o); };
  const ctx = p.ctx({ mux });
  const child = (await resume(ctx, { runId: parent.id, brief: "continue", detach: true, mux: "herdr" })) as { run_id: string };
  const run = p.store.getRun(child.run_id)!;
  assert.equal(run.parent_run_id, parent.id);
  assert.equal(run.checkout, parent.path);
  assert.equal(run.cwd, parent.path);
  assert.equal(run.worktree?.path, parent.path);
  assert.equal(run.worktree?.branch, parent.branch);
  assert.equal(run.worktree?.finished, undefined);
  assert.equal(run.worktree?.finishing_at, undefined);
  assert.deepEqual(run.worktree?.ref, { session: "s", workspace: "w" });
  assert.deepEqual(mux.opened, ["ts-writer: "]);
  assert.deepEqual(mux.hosts[0]?.workspace, run.worktree?.ref);
  assert.equal(readFileSync(join(parent.path, "out.txt"), "utf8"), "parent");
  const report = (await wait(ctx, [child.run_id])).reports[0] as Report;
  assert.equal(report.status, "done");
  assert.notEqual(report.worktree?.commit, parentCommit);
  assert.equal(report.worktree?.removed, true);
  assert.equal(git(p.root, "show", `${parent.branch}:child.txt`), "child");
  assert.match(git(p.root, "log", "-1", "--format=%B", parent.branch), new RegExp(`Maestro-Run: ${child.run_id}`));
});

test("resuming a kept worktree reuses its checkout", async () => {
  const p = finishing();
  const hook = join(p.root, ".git", "hooks", "pre-commit");
  writeFileSync(hook, "#!/bin/sh\nexit 1\n");
  chmodSync(hook, 0o755);
  worker(p, 'fs.writeFileSync("out.txt", "kept");');
  const parent = await finishedRun(p);
  assert.equal(parent.r.worktree?.removed, false);
  assert.equal(existsSync(parent.path), true);
  const child = (await resume(p.ctx(), { runId: parent.id, brief: "continue", detach: true })) as { run_id: string };
  const run = p.store.getRun(child.run_id)!;
  assert.equal(run.checkout, parent.path);
  assert.equal(run.cwd, parent.path);
  assert.equal(run.worktree?.path, parent.path);
  assert.equal(run.worktree?.branch, parent.branch);
  assert.equal(run.worktree?.mux, "none");
  assert.equal(run.worktree?.ref, null);
  assert.equal(run.worktree?.finished, undefined);
  assert.equal(run.worktree?.finishing_at, undefined);
  assert.equal(readFileSync(join(parent.path, "out.txt"), "utf8"), "kept");
  assert.equal(git(p.root, "worktree", "list", "--porcelain").split(`worktree ${parent.path}`).length - 1, 1);
  await wait(p.ctx(), [child.run_id]);
});

test("a kept worktree resumed with a mux override opens a workspace on the selected mux", async () => {
  const p = finishing();
  const hook = join(p.root, ".git", "hooks", "pre-commit");
  writeFileSync(hook, "#!/bin/sh\nexit 1\n");
  chmodSync(hook, 0o755);
  worker(p, 'fs.writeFileSync("out.txt", "kept");');
  const parent = await finishedRun(p);
  assert.equal(p.store.getRun(parent.id)!.worktree!.mux, "none");
  const mux = workspaceMux();
  const originalMux = p.ctx().mux;
  mux.host = async (o) => { mux.hosts.push(o); return originalMux.host(o); };
  const ctx = p.ctx({ mux });
  const child = (await resume(ctx, { runId: parent.id, brief: "continue", detach: true, mux: "herdr" })) as { run_id: string };
  const run = p.store.getRun(child.run_id)!;
  assert.equal(run.worktree?.path, parent.path);
  assert.equal(run.worktree?.mux, "herdr");
  assert.deepEqual(run.worktree?.ref, { session: "s", workspace: "w" });
  assert.deepEqual(mux.opened, ["ts-writer: "]);
  assert.deepEqual(mux.hosts[0]?.workspace, run.worktree?.ref);
  await wait(ctx, [child.run_id]);
});

test("a kept herdr worktree opens its workspace again on resume", async () => {
  const p = finishing();
  const hook = join(p.root, ".git", "hooks", "pre-commit");
  writeFileSync(hook, "#!/bin/sh\nexit 1\n");
  chmodSync(hook, 0o755);
  worker(p, 'fs.writeFileSync("out.txt", "kept");');
  const mux = workspaceMux();
  const originalMux = p.ctx().mux;
  mux.host = async (o) => { mux.hosts.push(o); return originalMux.host(o); };
  mux.openWorktree = async (o) => {
    mux.opened.push(o.label);
    return { session: "s", workspace: `w${mux.opened.length}` };
  };
  const ctx = p.ctx({ mux });
  const parentId = ((await dispatch(ctx, { role: "ts-writer", brief: "write", cwd: p.root, detach: true })) as { run_id: string }).run_id;
  await wait(ctx, [parentId]);
  const parent = p.store.getRun(parentId)!;
  assert.equal(parent.worktree?.finished?.removed, false);
  assert.deepEqual(parent.worktree?.ref, { session: "s", workspace: "w1" });
  const child = (await resume(ctx, { runId: parentId, brief: "continue", detach: true })) as { run_id: string };
  const run = p.store.getRun(child.run_id)!;
  assert.equal(run.worktree?.path, parent.worktree?.path);
  assert.equal(run.worktree?.mux, "herdr");
  assert.deepEqual(run.worktree?.ref, { session: "s", workspace: "w2" });
  assert.deepEqual(mux.opened, ["ts-writer: ", "ts-writer: "]);
  assert.deepEqual(mux.hosts[1]?.workspace, run.worktree?.ref);
  await wait(ctx, [child.run_id]);
});

test("resuming a run without a worktree stays in its cwd", async () => {
  const p = finishing();
  const first = (await dispatch(p.ctx(), { role: "ts-writer", brief: "write", cwd: p.root, detach: false, worktree: false })) as Report;
  const child = (await resume(p.ctx(), { runId: first.run_id, brief: "continue", detach: true })) as { run_id: string };
  const run = p.store.getRun(child.run_id)!;
  assert.equal(run.checkout, p.root);
  assert.equal(run.cwd, p.root);
  assert.equal(run.worktree, undefined);
  await wait(p.ctx(), [child.run_id]);
});

test("a clean run makes no commit and is removed", async () => {
  const p = finishing();
  const { r, path, branch, base } = await finishedRun(p);
  assert.deepEqual(r.worktree, { branch, base, commit: null, removed: true });
  assert.equal(existsSync(path), false);
  assert.equal(git(p.root, "rev-parse", branch), base);
});

test("a run whose worker committed itself", async () => {
  const p = finishing();
  const id = ["-c", "user.name=w", "-c", "user.email=w@w"];
  worker(p, `fs.writeFileSync("out.txt", "mine"); cp.execFileSync("git", ["add", "-A"]); cp.execFileSync("git", ${JSON.stringify([...id, "commit", "-qm", "worker"])});`);
  const { r, branch, base } = await finishedRun(p);
  assert.deepEqual(r.worktree, { branch, base, commit: null, removed: true });
  assert.equal(git(p.root, "log", "-1", "--format=%s", branch), "worker");
  assert.equal(git(p.root, "show", `${branch}:out.txt`), "mine");
});

test("a rejecting pre-commit hook keeps the worktree", async () => {
  const p = finishing();
  const hook = join(p.root, ".git", "hooks", "pre-commit");
  writeFileSync(hook, "#!/bin/sh\necho 'lint failed: out.txt' >&2\necho 'second line' >&2\nexit 1\n");
  chmodSync(hook, 0o755);
  worker(p, 'fs.writeFileSync("out.txt", "written");');
  const { r, path, branch, base } = await finishedRun(p);
  assert.deepEqual(r.worktree, { branch, base, commit: null, removed: false, kept_reason: "lint failed: out.txt", path });
  assert.equal(readFileSync(join(path, "out.txt"), "utf8"), "written");
});

test("failed, stopped and timed-out runs are finished", async () => {
  const p = finishing();
  worker(p, "", { status: 1 });
  const failed = await finishedRun(p);
  assert.equal(failed.r.status, "error");
  assert.equal(failed.r.worktree?.removed, true);

  worker(p, "", { stdout: fixture("claude", "success"), sleep: "forever" });
  const ctx = p.ctx();
  const stopped = await start(p);
  await until(() => p.store.getAttempt(stopped, 1)?.pid);
  await stop(ctx, [stopped]);
  const sr = (await wait(ctx, [stopped])).reports[0] as Report;
  assert.equal(sr.status, "stopped");
  assert.equal(sr.worktree?.removed, true);

  const timed = (await dispatch(ctx, { role: "ts-writer", brief: "b", cwd: p.root, detach: false, timeoutMin: 1 / 60 })) as Report;
  assert.equal(timed.status, "timeout");
  assert.equal(timed.worktree?.removed, true);
  assert.equal(existsSync(worktreePath(p.root, timed.run_id)), false);
});

test("two concurrent waits finish once", async () => {
  const p = finishing();
  worker(p, 'fs.writeFileSync("out.txt", "written");');
  const id = await start(p);
  const [a, b] = await Promise.all([wait(p.ctx(), [id]), wait(p.ctx(), [id])]);
  const branch = `maestro/${id}`;
  assert.equal(git(p.root, "rev-list", "--count", `${p.store.getRun(id)!.worktree!.base}..${branch}`), "1");
  assert.deepEqual((a.reports[0] as Report).worktree, (b.reports[0] as Report).worktree);
  assert.equal((a.reports[0] as Report).worktree?.removed, true);
});

test("a stale finishing_at is retried", async () => {
  const p = finishing();
  const id = await start(p);
  claim(p, id, 11 * 60_000);
  const r = (await wait(p.ctx(), [id])).reports[0] as Report;
  assert.equal(r.worktree?.removed, true);
  assert.equal(existsSync(worktreePath(p.root, id)), false);
});

test("a fresh finishing_at is not, and the run stays pending", async () => {
  const p = finishing();
  const id = await start(p);
  await until(() => p.store.getAttempt(id, 1)?.exit_code !== undefined);
  claim(p, id, 60_000);
  const w = await wait(p.ctx(), [id], 0);
  assert.deepEqual(w.pending, [id]);
  assert.notEqual(p.store.getRun(id)!.concluded_at, undefined);
  assert.equal(p.store.getRun(id)!.worktree!.finished, undefined);
  assert.equal(existsSync(worktreePath(p.root, id)), true);
});

test("two concurrent waits both see the final worktree when the close yields", async () => {
  const p = finishing();
  worker(p, 'fs.writeFileSync("out.txt", "written");');
  const mux = workspaceMux();
  const originalMux = p.ctx().mux;
  mux.host = async (o) => { mux.hosts.push(o); return originalMux.host(o); };
  const closing = { ...mux, async closeWorktree(): Promise<"closed"> { await new Promise((r) => setTimeout(r, 300)); return "closed"; } };
  const ctx = p.ctx({ mux: closing });
  const id = ((await dispatch(ctx, { role: "ts-writer", brief: "x", cwd: p.root, detach: true })) as { run_id: string }).run_id;
  const [a, b] = await Promise.all([wait(ctx, [id]), wait(ctx, [id])]);
  const ra = a.reports[0] as Report;
  const rb = b.reports[0] as Report;
  assert.equal(ra.worktree?.pending, undefined);
  assert.equal(ra.worktree?.removed, true);
  assert.deepEqual(rb.worktree, ra.worktree);
  assert.equal(git(p.root, "rev-list", "--count", `${p.store.getRun(id)!.worktree!.base}..maestro/${id}`), "1");
});

test("resuming a run whose worktree finish has not run finishes the parent first", async () => {
  const p = finishing();
  worker(p, 'if (fs.existsSync("parent.txt")) fs.writeFileSync("child.txt", "child"); else fs.writeFileSync("parent.txt", "parent");');
  const parent = await start(p);
  await until(() => p.store.getAttempt(parent, 1)?.exit_code !== undefined);
  assert.equal(p.store.getRun(parent)!.concluded_at, undefined);
  const child = ((await resume(p.ctx(), { runId: parent, brief: "continue", detach: true })) as { run_id: string }).run_id;
  const pw = p.store.getRun(parent)!.worktree!.finished;
  assert.equal(pw?.removed, true);
  const [rp, rc] = (await wait(p.ctx(), [parent, child])).reports as Report[];
  assert.equal(rp!.worktree?.commit, pw!.commit);
  assert.equal(git(p.root, "show", `${pw!.commit}:parent.txt`), "parent");
  assert.throws(() => git(p.root, "show", `${pw!.commit}:child.txt`));
  assert.equal(rc!.status, "done");
  assert.equal(rc!.worktree?.removed, true);
  assert.equal(git(p.root, "show", `${rc!.worktree!.commit}:child.txt`), "child");
  assert.match(git(p.root, "log", "-1", "--format=%B", rc!.worktree!.commit!), new RegExp(`Maestro-Run: ${child}`));
});

test("resuming a run whose worktree another process is finishing asks to retry", async () => {
  const p = finishing();
  const parent = await start(p);
  await until(() => p.store.getAttempt(parent, 1)?.exit_code !== undefined);
  claim(p, parent, 60_000);
  await assert.rejects(resume(p.ctx(), { runId: parent, brief: "continue", detach: true }), /retry/);
});

test("resuming a kept worktree whose directory is gone re-adds it from the branch", async () => {
  const p = finishing();
  const hook = join(p.root, ".git", "hooks", "pre-commit");
  writeFileSync(hook, "#!/bin/sh\nexit 1\n");
  chmodSync(hook, 0o755);
  worker(p, 'fs.writeFileSync("out.txt", "kept");');
  const parent = await finishedRun(p);
  assert.equal(parent.r.worktree?.removed, false);
  rmSync(parent.path, { recursive: true, force: true });
  rmSync(hook);
  worker(p, 'fs.writeFileSync("child.txt", "child");');
  const child = ((await resume(p.ctx(), { runId: parent.id, brief: "continue", detach: true })) as { run_id: string }).run_id;
  assert.equal(existsSync(parent.path), true);
  const r = (await wait(p.ctx(), [child])).reports[0] as Report;
  assert.equal(r.status, "done");
  assert.equal(git(p.root, "show", `${parent.branch}:child.txt`), "child");
});

test("the sweep finishes a concluded run with no finished", async () => {
  const p = finishing();
  const id = await start(p);
  await until(() => p.store.getAttempt(id, 1)?.exit_code !== undefined);
  claim(p, id, 60_000);
  await wait(p.ctx(), [id], 0);
  assert.equal(p.store.getRun(id)!.worktree!.finished, undefined);
  claim(p, id, 11 * 60_000);
  await start(p);
  assert.equal(p.store.getRun(id)!.worktree!.finished?.removed, true);
  assert.equal(reportOf(p, id)?.removed, true);
  assert.equal(reportOf(p, id)?.pending, undefined);
  assert.equal(existsSync(worktreePath(p.root, id)), false);
});

test("closeWorktree is called with the stored ref and its failure does not stop the removal", async () => {
  const p = finishing();
  const closed: unknown[] = [];
  const mux = { ...workspaceMux(), async closeWorktree(ref: unknown): Promise<"closed"> { closed.push(ref); throw new Error("herdr down"); } };
  const ctx = p.ctx({ mux });
  const id = ((await dispatch(ctx, { role: "ts-writer", brief: "x", cwd: p.root, detach: true })) as { run_id: string }).run_id;
  assert.equal(p.store.casRun(id, { concluded_at: undefined }, { concluded_at: Date.now() }), true);
  await finishWorktree(ctx, id);
  assert.deepEqual(closed, [{ session: "s", workspace: "w" }]);
  assert.equal(p.store.getRun(id)!.worktree!.finished?.removed, true);
  assert.equal(existsSync(worktreePath(p.root, id)), false);
  await finishWorktree(ctx, id);
  assert.equal(closed.length, 1, "finishing again is a no-op");
});

test("ignored build output does not block removal", async () => {
  // Task 1's probe: ignored files alone do not block `git worktree remove`.
  const p = finishing("dist/\n");
  worker(p, 'fs.mkdirSync("dist"); fs.writeFileSync("dist/out.js", "built");');
  const { r, path, branch, base } = await finishedRun(p);
  assert.deepEqual(r.worktree, { branch, base, commit: null, removed: true });
  assert.equal(existsSync(path), false);
  assert.throws(() => git(p.root, "show", `${branch}:dist/out.js`));
});

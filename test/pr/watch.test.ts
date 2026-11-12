import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { UsageError } from "../../src/dispatch/launch.ts";
import type { Report } from "../../src/dispatch/report.ts";
import type { Multiplexer } from "../../src/mux/mux.ts";
import { stop } from "../../src/dispatch/stop.ts";
import { wait } from "../../src/dispatch/wait.ts";
import { readPr, writePr } from "../../src/pr/state.ts";
import { startWatch } from "../../src/pr/watch.ts";
import { costRows } from "../../src/costs/table.ts";
import { CONFIG, commitInit, makeProject, until } from "../helpers/project.ts";
import { fakeGh } from "../helpers/fake-gh.ts";
import { tempDir } from "../helpers/tmp.ts";
import { initRepo } from "../helpers/git.ts";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "cli", "main.ts");
const git = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();

/** A project with a pushed `main`, a feature branch one commit ahead, and a PR already open on it. */
function fixture(maxRounds = 3) {
  const cfg = CONFIG.replace("multiplexer: none\n", `multiplexer: none\nissue_tracker: {kind: github, repo: o/r}\npr: {max_rounds: ${maxRounds}}\n`);
  const p = makeProject(cfg);
  writeFileSync(join(p.root, ".gitignore"), "/.maestro/maestro.db*\n/.maestro/runs/\n/bin/\n");
  commitInit(p.root);
  git(p.root, "branch", "-M", "main");

  const originDir = join(p.root, "..", `origin-${Math.random().toString(36).slice(2)}.git`);
  initRepo(originDir, { bare: true });
  git(p.root, "remote", "add", "origin", originDir);
  git(p.root, "push", "-q", "origin", "main");

  git(p.root, "checkout", "-q", "-b", "feat/x");
  execFileSync("node", ["-e", `require('fs').writeFileSync(${JSON.stringify(join(p.root, "feature.txt"))}, 'x')`]);
  commitInit(p.root);
  const head = git(p.root, "rev-parse", "HEAD");

  const gh = fakeGh(tempDir("pr-watch-gh-"), {
    pulls: [{ number: 1, head: "feat/x", base: "main", title: "t", body: "b", state: "open", merged: false, sha: head }],
  });
  const ctx = p.ctx({ self: [process.execPath, MAIN] });
  ctx.env.PATH = `${dirname(gh.bin)}:${ctx.env.PATH}`;
  writePr(ctx.store, p.root, { number: 1, url: "https://github.com/o/r/pull/1", branch: "feat/x", base: "basesha", rounds: 0, reruns: {} });
  return { p, gh, ctx, head };
}

function newCommit(root: string): string {
  execFileSync("node", ["-e", `require('fs').appendFileSync(${JSON.stringify(join(root, "feature.txt"))}, 'y')`]);
  commitInit(root);
  return git(root, "rev-parse", "HEAD");
}

test("wait returns a green verdict report", async () => {
  const { p, gh, ctx, head } = fixture();
  gh.set({
    checks: { [head]: [[{ name: "ci", status: "completed", conclusion: "success", details_url: null, html_url: "u", started_at: "t" }]] },
  });
  const { run_id } = await startWatch(ctx, { cwd: p.root, intervalS: 0.02, appearS: 1 });
  const briefPath = ctx.store.getRun(run_id)!.brief_path;
  assert.ok(existsSync(briefPath), "brief_path is written, like other runs");
  assert.deepEqual(JSON.parse(readFileSync(briefPath, "utf8")).argv.slice(0, 2), ["--repo", "o/r"]);
  const report = (await wait(ctx, [run_id])).reports[0] as Report;
  assert.equal(report.status, "done");
  assert.equal(report.role, "pr-watch");
  const parsed = JSON.parse(report.result);
  assert.equal(parsed.verdict, "green");
  // The built-in watch tier is priced at zero (spec: "the watch tier is built in, priced at
  // zero"), even though no config tier is named "watch" (the name is reserved).
  assert.equal(report.cost_usd, 0);
  const rows = costRows(ctx.cfg, ctx.store, { by: "tier" });
  const row = rows.find((r) => r.tier === "watch")!;
  assert.ok(row, "the watch tier appears in the costs table");
  assert.equal(row.cost, 0);
});

test("until merged keeps polling past green and only stops once merged", async () => {
  const { p, gh, ctx, head } = fixture();
  gh.set({
    checks: { [head]: [[{ name: "ci", status: "completed", conclusion: "success", details_url: null, html_url: "u", started_at: "t" }]] },
  });
  const { run_id } = await startWatch(ctx, { cwd: p.root, intervalS: 0.02, appearS: 1, until: "merged" });
  const briefPath = ctx.store.getRun(run_id)!.brief_path;
  assert.ok(JSON.parse(readFileSync(briefPath, "utf8")).argv.includes("--until-merged"));
  await until(() => p.ctx().store.getAttempt(run_id, 1)?.pid);
  gh.set({ pulls: [{ number: 1, head: "feat/x", base: "main", title: "t", body: "b", state: "open", merged: true, sha: head, mergeSha: "deadbeef" }] });
  const report = (await wait(ctx, [run_id])).reports[0] as Report;
  assert.equal(report.status, "done");
  const parsed = JSON.parse(report.result);
  assert.equal(parsed.verdict, "merged");
  assert.equal(parsed.merge_sha, "deadbeef");
});

test("the default until (checks) omits --until-merged", async () => {
  const { p, gh, ctx, head } = fixture();
  gh.set({
    checks: { [head]: [[{ name: "ci", status: "completed", conclusion: "success", details_url: null, html_url: "u", started_at: "t" }]] },
  });
  const { run_id } = await startWatch(ctx, { cwd: p.root, intervalS: 0.02, appearS: 1 });
  const briefPath = ctx.store.getRun(run_id)!.brief_path;
  assert.equal(JSON.parse(readFileSync(briefPath, "utf8")).argv.includes("--until-merged"), false);
  await wait(ctx, [run_id]);
});

test("wait returns red with a saved log", async () => {
  const { p, gh, ctx, head } = fixture();
  gh.set({
    checks: {
      [head]: [[{
        name: "build", status: "completed", conclusion: "failure",
        details_url: null, html_url: "https://github.com/o/r/actions/runs/1/job/789", started_at: "t1",
      }]],
      basesha: [[]],
    },
    jobLogs: { "789": "line1\nError: boom\n" },
    refs: { main: "basesha" },
  });
  const { run_id } = await startWatch(ctx, { cwd: p.root, intervalS: 0.02, appearS: 1 });
  const report = (await wait(ctx, [run_id])).reports[0] as Report;
  const parsed = JSON.parse(report.result);
  assert.equal(parsed.verdict, "red");
  assert.ok(parsed.checks[0].log);
  assert.ok(isAbsolute(parsed.checks[0].log), "the log path resolves from any worktree, not just the main checkout");
  assert.ok(existsSync(parsed.checks[0].log));
});

test("stop ends a running watch", async () => {
  const { p, gh: _gh, ctx } = fixture();
  const { run_id } = await startWatch(ctx, { cwd: p.root, intervalS: 0.02, appearS: 1000 });
  await until(() => p.ctx().store.getAttempt(run_id, 1)?.pid);
  await stop(ctx, [run_id]);
  const report = (await wait(ctx, [run_id])).reports[0] as Report;
  assert.equal(report.status, "stopped");
});

/** Makes the PR's checks at `head` fail, so a watch there ends `red`. */
function redAt(gh: ReturnType<typeof fakeGh>, head: string): void {
  gh.set({
    pulls: [{ number: 1, head: "feat/x", base: "main", title: "t", body: "b", state: "open", merged: false, sha: head }],
    checks: {
      [head]: [[{ name: "build", status: "completed", conclusion: "failure", details_url: null, html_url: "https://github.com/o/r/actions/runs/1/job/789", started_at: "t1" }]],
      basesha: [[]],
    },
    jobLogs: { "789": "Error: boom\n" },
    refs: { main: "basesha" },
  });
}

async function verdictOf(ctx: Parameters<typeof wait>[0], runId: string): Promise<string> {
  return JSON.parse(((await wait(ctx, [runId])).reports[0] as Report).result).verdict;
}

test("pr_watch counts red-then-push rounds, allows round 3 and refuses round 4", async () => {
  const { p, gh, ctx, head } = fixture(3);
  redAt(gh, head);
  const first = await startWatch(ctx, { cwd: p.root, intervalS: 0.02, appearS: 0.05 });
  assert.equal(first.round, 0);
  assert.equal(await verdictOf(ctx, first.run_id), "red");

  for (const expected of [1, 2, 3]) {
    redAt(gh, newCommit(p.root));
    const out = await startWatch(ctx, { cwd: p.root, intervalS: 0.02, appearS: 0.05 });
    assert.equal(out.round, expected);
    assert.equal(await verdictOf(ctx, out.run_id), "red");
  }

  newCommit(p.root);
  await assert.rejects(
    startWatch(ctx, { cwd: p.root, intervalS: 0.02, appearS: 0.05 }),
    (e: unknown) => e instanceof UsageError && /cap reached: 3 fix rounds/.test(e.message),
  );
  assert.equal(readPr(ctx.store, p.root)!.rounds, 3);
});

test("pushes after a non-red watch (merge main, review-bounce fix) do not count a round (#217)", async () => {
  const { p, ctx } = fixture(3);
  const first = await startWatch(ctx, { cwd: p.root, intervalS: 0.02, appearS: 0.05 });
  assert.notEqual(await verdictOf(ctx, first.run_id), "red");

  for (let i = 0; i < 4; i++) {
    newCommit(p.root);
    const out = await startWatch(ctx, { cwd: p.root, intervalS: 0.02, appearS: 0.05 });
    assert.equal(out.round, 0, "a push after a green/no_checks watch is not a CI fix round");
    await wait(ctx, [out.run_id]);
  }
  assert.equal(readPr(ctx.store, p.root)!.rounds, 0);
});

test("a red watch followed by a non-red one does not carry the red into the next push", async () => {
  const { p, gh, ctx, head } = fixture(3);
  redAt(gh, head);
  const first = await startWatch(ctx, { cwd: p.root, intervalS: 0.02, appearS: 0.05 });
  assert.equal(await verdictOf(ctx, first.run_id), "red");

  newCommit(p.root);
  gh.set({ checks: {} });
  const fixed = await startWatch(ctx, { cwd: p.root, intervalS: 0.02, appearS: 0.05 });
  assert.equal(fixed.round, 1, "the push after red is a fix round");
  assert.notEqual(await verdictOf(ctx, fixed.run_id), "red");

  newCommit(p.root);
  const merged = await startWatch(ctx, { cwd: p.root, intervalS: 0.02, appearS: 0.05 });
  assert.equal(merged.round, 1, "a later push after a non-red watch is not counted");
  await wait(ctx, [merged.run_id]);
});

test("a push while the previous watch is still running counts, so skipping the wait cannot dodge the cap", async () => {
  const { p, ctx } = fixture(3);
  const first = await startWatch(ctx, { cwd: p.root, intervalS: 0.02, appearS: 1000 });
  await until(() => p.ctx().store.getAttempt(first.run_id, 1)?.pid);

  newCommit(p.root);
  const second = await startWatch(ctx, { cwd: p.root, intervalS: 0.02, appearS: 0.05 });
  assert.equal(second.round, 1, "an unconcluded previous watch is treated as a possible red");
  await stop(ctx, [first.run_id]);
  await wait(ctx, [first.run_id, second.run_id]);
});

test("legacy PR state without watched_run does not count a moved head", async () => {
  const { p, ctx, head } = fixture(3);
  writePr(ctx.store, p.root, { ...readPr(ctx.store, p.root)!, watched_head: head });
  newCommit(p.root);
  const out = await startWatch(ctx, { cwd: p.root, intervalS: 0.02, appearS: 0.05 });
  assert.equal(out.round, 0);
  await wait(ctx, [out.run_id]);
});

test("a merge-queue watch neither checks nor consumes the controller's fix-round cap (#217)", async () => {
  const { p, ctx } = fixture(1);
  const prior = readPr(ctx.store, p.root)!;
  writePr(ctx.store, p.root, { ...prior, rounds: 1, watched_head: "0000000000000000000000000000000000000000" });
  const atCap = readPr(ctx.store, p.root)!;
  newCommit(p.root);

  const out = await startWatch(ctx, { cwd: p.root, intervalS: 0.02, appearS: 0.05, rounds: false });
  await wait(ctx, [out.run_id]);
  assert.deepEqual(readPr(ctx.store, p.root), atCap, "the queue's watch leaves the controller's round state untouched");
});

test("same head does not count a round", async () => {
  const { p, ctx } = fixture();
  const first = await startWatch(ctx, { cwd: p.root, intervalS: 0.02, appearS: 0.05 });
  assert.equal(first.round, 0);
  await wait(ctx, [first.run_id]);

  const second = await startWatch(ctx, { cwd: p.root, intervalS: 0.02, appearS: 0.05 });
  assert.equal(second.round, 0);
  await wait(ctx, [second.run_id]);
});

test("pr_watch returns max_rounds and rerun_cap for the skill to apply its cap check", async () => {
  const { p, ctx } = fixture(5);
  const out = await startWatch(ctx, { cwd: p.root, intervalS: 0.02, appearS: 0.05 });
  assert.equal(out.max_rounds, 5);
  assert.equal(out.rerun_cap, 1);
  await wait(ctx, [out.run_id]);
});

test("a host failure rolls back the round and watched_head instead of leaving them advanced", async () => {
  const { p, ctx } = fixture();
  const prior = readPr(ctx.store, p.root)!;
  const failing: Multiplexer = {
    name: "none", host: async () => { throw new Error("boom: pane unavailable"); }, alive: async () => true, close: async () => "gone", label: async () => {},
  };
  const failingCtx = { ...ctx, mux: failing };
  await assert.rejects(startWatch(failingCtx, { cwd: p.root, intervalS: 0.02, appearS: 1 }), /boom: pane unavailable/);
  assert.deepEqual(readPr(ctx.store, p.root), prior);
});

test("no PR state is refused", async () => {
  const p = makeProject(CONFIG.replace("multiplexer: none\n", "multiplexer: none\nissue_tracker: {kind: github, repo: o/r}\n"));
  commitInit(p.root);
  const ctx = p.ctx({ self: [process.execPath, MAIN] });
  await assert.rejects(startWatch(ctx, { cwd: p.root }), (e: unknown) => e instanceof UsageError && /no PR for this worktree; run pr_create first/.test(e.message));
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { UsageError } from "../../src/dispatch/launch.ts";
import { wait } from "../../src/dispatch/wait.ts";
import { prCreate } from "../../src/pr/create.ts";
import { readPr, writePr } from "../../src/pr/state.ts";
import { startWatch } from "../../src/pr/watch.ts";
import { CONFIG, commitInit, makeProject } from "../helpers/project.ts";
import { fakeGh } from "../helpers/fake-gh.ts";
import { tempDir } from "../helpers/tmp.ts";
import { initRepo } from "../helpers/git.ts";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "cli", "main.ts");
const git = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();

/** A project with a pushed `main`, a fake `gh`, and the feature branch checked out with one commit ahead. */
function fixture(init?: { issue?: string }) {
  const p = makeProject(CONFIG.replace("multiplexer: none\n", "multiplexer: none\nissue_tracker: {kind: github, repo: o/r}\n"));
  writeFileSync(join(p.root, ".gitignore"), "/.maestro/maestro.db*\n/.maestro/runs/\n/bin/\n");
  commitInit(p.root);
  git(p.root, "branch", "-M", "main");

  const originDir = join(p.root, "..", `origin-${Math.random().toString(36).slice(2)}.git`);
  initRepo(originDir, { bare: true });
  git(p.root, "remote", "add", "origin", originDir);
  git(p.root, "push", "-q", "origin", "main");

  git(p.root, "checkout", "-q", "-b", "feat/x");
  const file = join(p.root, "feature.txt");
  execFileSync("node", ["-e", `require('fs').writeFileSync(${JSON.stringify(file)}, 'x')`]);
  commitInit(p.root);

  const gh = fakeGh(tempDir("pr-create-gh-"), {
    issues: init?.issue ? [{ id: 1007, number: 7, title: "t", body: "b", state: "open", labels: [], type: null, html_url: "https://github.com/o/r/issues/7" }] : [],
  });
  const env = p.ctx().env;
  env.PATH = `${dirname(gh.bin)}:${env.PATH}`;

  if (init?.issue) {
    p.ctx().store.muxState.set("worktree", p.root, JSON.stringify({ mux: "none", ref: null, links: [], issue: init.issue }));
  }
  return { p, gh, env };
}

test("creates a PR and pushes the branch", async () => {
  const { p, gh } = fixture();
  const ctx = p.ctx();
  const result = await prCreate(ctx, { cwd: p.root, title: "t", body: "b" });
  assert.equal(result.created, true);
  const ls = execFileSync("git", ["ls-remote", "origin", "feat/x"], { cwd: p.root, encoding: "utf8" });
  assert.ok(ls.includes(result.head));
  const pull = gh.state().pulls?.find((x) => x.number === result.number);
  assert.equal(pull?.base, "main");
});

test("appends Closes and comments on the linked issue", async () => {
  const { p, gh } = fixture({ issue: "#7" });
  const ctx = p.ctx();
  const result = await prCreate(ctx, { cwd: p.root, title: "t", body: "b" });
  assert.equal(result.created, true);
  const pull = gh.state().pulls?.find((x) => x.number === result.number);
  assert.match(pull!.body, /^Closes #7$/m);
  const issue = gh.state().issues.find((i) => i.number === 7);
  assert.deepEqual(issue?.comments, [`PR opened: ${result.url}`]);
});

test("reuse does not duplicate Closes or comment", async () => {
  const { p, gh } = fixture({ issue: "#7" });
  const ctx = p.ctx();
  const first = await prCreate(ctx, { cwd: p.root, title: "t", body: "b" });
  assert.equal(first.created, true);
  const second = await prCreate(ctx, { cwd: p.root, title: "t", body: "b" });
  assert.equal(second.created, false);
  const pull = gh.state().pulls?.find((x) => x.number === second.number);
  assert.equal((pull!.body.match(/Closes #7/g) ?? []).length, 1);
  const issue = gh.state().issues.find((i) => i.number === 7);
  assert.equal(issue?.comments?.length, 1);
});

test("reuse keeps rounds", async () => {
  const { p } = fixture();
  const ctx = p.ctx();
  const first = await prCreate(ctx, { cwd: p.root, title: "t", body: "b" });
  const prior = readPr(ctx.store, p.root)!;
  writePr(ctx.store, p.root, { ...prior, rounds: 2 });
  const second = await prCreate(ctx, { cwd: p.root, title: "t", body: "b" });
  assert.equal(second.created, false);
  assert.equal(readPr(ctx.store, p.root)?.rounds, 2);
});

test("reuse keeps watched_head and watched_run so a push after a red watch still counts", async () => {
  const { p, gh } = fixture();
  const ctx = p.ctx({ self: [process.execPath, MAIN] });
  const first = await prCreate(ctx, { cwd: p.root, title: "t", body: "b" });

  gh.set({
    pulls: [{ number: first.number, head: "feat/x", base: "main", title: "t", body: "b", state: "open", merged: false, sha: first.head }],
    checks: {
      [first.head]: [[{ name: "build", status: "completed", conclusion: "failure", details_url: null, html_url: "https://github.com/o/r/actions/runs/1/job/789", started_at: "t1" }]],
      basesha: [[]],
    },
    jobLogs: { "789": "Error: boom\n" },
    refs: { main: "basesha" },
  });
  const red = await startWatch(ctx, { cwd: p.root, intervalS: 0.02, appearS: 0.05 });
  assert.equal(JSON.parse(((await wait(ctx, [red.run_id])).reports[0] as { result: string }).result).verdict, "red");
  const watched = readPr(ctx.store, p.root)!;

  execFileSync("node", ["-e", `require('fs').appendFileSync(${JSON.stringify(join(p.root, "feature.txt"))}, 'y')`]);
  commitInit(p.root);
  const second = await prCreate(ctx, { cwd: p.root, title: "t", body: "b" });
  assert.equal(second.created, false);
  assert.equal(readPr(ctx.store, p.root)?.watched_head, first.head, "watched_head survives reuse instead of being dropped");
  assert.equal(readPr(ctx.store, p.root)?.watched_run, watched.watched_run, "watched_run survives reuse instead of being dropped");

  const watch = await startWatch(ctx, { cwd: p.root, intervalS: 0.02, appearS: 0.05 });
  assert.equal(watch.round, 1, "the push after the preserved red watch counts as a fix round");
  await wait(ctx, [watch.run_id]);
});

test("refuses uncommitted changes", async () => {
  const { p } = fixture();
  const ctx = p.ctx();
  execFileSync("node", ["-e", `require('fs').writeFileSync(${JSON.stringify(join(p.root, "dirty.txt"))}, 'x')`]);
  await assert.rejects(prCreate(ctx, { cwd: p.root, title: "t", body: "b" }), /uncommitted changes/);
});

test("refuses no commits ahead", async () => {
  const { p } = fixture();
  const ctx = p.ctx();
  git(p.root, "reset", "-q", "--hard", "origin/main");
  await assert.rejects(prCreate(ctx, { cwd: p.root, title: "t", body: "b" }), /no commits ahead of main/);
});

test("never force-pushes", async () => {
  const { p } = fixture();
  const ctx = p.ctx();
  const first = await prCreate(ctx, { cwd: p.root, title: "t", body: "b" });
  execFileSync("git", ["-C", p.root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--amend", "-q", "-m", "amended"]);
  await assert.rejects(prCreate(ctx, { cwd: p.root, title: "t", body: "b" }), (e: unknown) => e instanceof UsageError && /rejected/.test(e.message));
  const ls = execFileSync("git", ["ls-remote", "origin", "feat/x"], { cwd: p.root, encoding: "utf8" });
  assert.ok(ls.includes(first.head));
});

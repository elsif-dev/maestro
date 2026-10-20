import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { UsageError } from "../../src/dispatch/launch.ts";
import { herdrMux } from "../../src/mux/herdr.ts";
import { createWorktree, namedWorktreePath, removeNamedWorktree } from "../../src/worktree/manage.ts";
import { WorktreeError } from "../../src/worktree/worktree.ts";
import { fakeHerdr } from "../helpers/fake-herdr.ts";
import { commitInit, CONFIG, makeProject } from "../helpers/project.ts";

const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const linkedConfig = CONFIG.replace("multiplexer: none\n", "multiplexer: none\nworktree_links: [node_modules]\n");

function project(link = false) {
  const p = makeProject(link ? linkedConfig : CONFIG);
  if (link) {
    mkdirSync(join(p.root, "node_modules"));
    writeFileSync(join(p.root, ".gitignore"), "node_modules/\n");
  }
  const base = commitInit(p.root);
  return { p, base };
}

test("create new named branch at main HEAD with its configured link", async () => {
  const { p, base } = project(true);
  const out = await createWorktree(p.ctx(), { branch: "feat/x" });
  assert.deepEqual(out, { branch: "feat/x", path: namedWorktreePath(p.root, "feat/x"), base, workspace: null });
  assert.equal(out.path, join(p.root, ".maestro", "worktrees", "feat-x"));
  assert.equal(git(out.path, "branch", "--show-current"), "feat/x");
  assert.equal(git(p.root, "rev-parse", "feat/x"), base);
  assert.equal(lstatSync(join(out.path, "node_modules")).isSymbolicLink(), true);
  assert.equal(readlinkSync(join(out.path, "node_modules")), join(p.root, "node_modules"));
  assert.deepEqual(JSON.parse(p.store.muxState.get("worktree", out.path)!), { mux: "none", ref: null, links: ["node_modules"] });
});

test("create checks out an existing branch and records that branch's HEAD", async () => {
  const { p } = project();
  git(p.root, "branch", "feat/existing");
  git(p.root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "main advanced");
  const expected = git(p.root, "rev-parse", "feat/existing");
  const out = await createWorktree(p.ctx(), { branch: "feat/existing", base: "HEAD" });
  assert.equal(out.base, expected);
  assert.equal(git(out.path, "rev-parse", "HEAD"), expected);
  assert.equal(git(out.path, "branch", "--show-current"), "feat/existing");
});

test("existing branch base uses its head when a same-named tag points elsewhere", async () => {
  const { p, base } = project();
  git(p.root, "branch", "feat/tagged");
  git(p.root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "main advanced");
  git(p.root, "tag", "feat/tagged", "HEAD");
  const out = await createWorktree(p.ctx(), { branch: "feat/tagged" });
  assert.equal(out.base, base);
  assert.equal(git(out.path, "rev-parse", "HEAD"), base);
  assert.equal(git(out.path, "branch", "--show-current"), "feat/tagged");
});

test("create resolves an explicit base and rejects bad, reserved, or occupied names", async () => {
  const { p, base } = project();
  git(p.root, "tag", "start", base);
  assert.equal((await createWorktree(p.ctx(), { branch: "feat/base", base: "start" })).base, base);
  await assert.rejects(createWorktree(p.ctx(), { branch: "bad name" }), UsageError);
  await assert.rejects(createWorktree(p.ctx(), { branch: "maestro/run" }), UsageError);
  const path = namedWorktreePath(p.root, "feat/occupied");
  mkdirSync(path, { recursive: true });
  await assert.rejects(createWorktree(p.ctx(), { branch: "feat/occupied" }), WorktreeError);
});

test("fake herdr opens by path and branch label, then closes the stored workspace", async () => {
  const { p } = project();
  const fake = fakeHerdr(join(p.root, "fake-herdr"));
  const ctx = p.ctx({ mux: herdrMux({ env: p.ctx().env, store: p.store, runsDir: p.runsDir, bin: fake.bin }) });
  const out = await createWorktree(ctx, { branch: "feat/x" });
  assert.deepEqual(fake.calls()[0]?.argv, ["worktree", "open", "--path", out.path, "--cwd", p.root, "--label", "feat/x", "--no-focus"]);
  const ref = out.workspace as { workspace: string };
  assert.equal(typeof ref.workspace, "string");
  await removeNamedWorktree(ctx, { branch: "feat/x" });
  assert.ok(fake.calls().some(c => c.argv[0] === "workspace" && c.argv[1] === "close" && c.argv.includes(ref.workspace)));
  assert.equal(p.store.muxState.get("worktree", out.path), undefined);
});

test("remove refuses untracked and modified files, keeping the worktree", async () => {
  const { p } = project(true);
  const out = await createWorktree(p.ctx(), { branch: "feat/x" });
  writeFileSync(join(out.path, ".maestro", "config.yml"), "changed");
  await assert.rejects(removeNamedWorktree(p.ctx(), { branch: "feat/x" }), (e: unknown) => e instanceof UsageError && /config\.yml/.test(e.message));
  git(out.path, "restore", ".maestro/config.yml");
  writeFileSync(join(out.path, "new.txt"), "new");
  await assert.rejects(removeNamedWorktree(p.ctx(), { branch: "feat/x" }), (e: unknown) => e instanceof UsageError && /new\.txt/.test(e.message));
  assert.equal(existsSync(out.path), true);
  execFileSync("git", ["-C", out.path, "add", "new.txt"]);
  await assert.rejects(removeNamedWorktree(p.ctx(), { branch: "feat/x" }), (e: unknown) => e instanceof UsageError && /new\.txt/.test(e.message));
  assert.equal(existsSync(out.path), true);
});

test("remove refuses a colliding branch name without touching the other worktree", async () => {
  const { p } = project();
  const out = await createWorktree(p.ctx(), { branch: "feat/x" });
  await assert.rejects(createWorktree(p.ctx(), { branch: "feat-x" }), WorktreeError);
  await assert.rejects(removeNamedWorktree(p.ctx(), { branch: "feat-x" }), (e: unknown) =>
    e instanceof UsageError && /feat\/x/.test(e.message));
  assert.equal(git(out.path, "branch", "--show-current"), "feat/x");
  assert.equal(existsSync(out.path), true);
  assert.notEqual(p.store.muxState.get("worktree", out.path), undefined);
});

test("remove refuses a worktree switched to another branch", async () => {
  const { p } = project();
  const out = await createWorktree(p.ctx(), { branch: "feat/x" });
  git(out.path, "switch", "-c", "feat/other");
  await assert.rejects(removeNamedWorktree(p.ctx(), { branch: "feat/x" }), (e: unknown) =>
    e instanceof UsageError && /feat\/other/.test(e.message));
  assert.equal(git(out.path, "branch", "--show-current"), "feat/other");
  assert.equal(existsSync(out.path), true);
  assert.notEqual(p.store.muxState.get("worktree", out.path), undefined);
});

test("remove refuses a recorded link replaced by an ignored real directory", async () => {
  const { p } = project(true);
  const out = await createWorktree(p.ctx(), { branch: "feat/x" });
  const link = join(out.path, "node_modules");
  rmSync(link);
  mkdirSync(link);
  writeFileSync(join(link, "mine.txt"), "keep");
  await assert.rejects(removeNamedWorktree(p.ctx(), { branch: "feat/x" }), (e: unknown) =>
    e instanceof UsageError && /node_modules/.test(e.message));
  assert.equal(lstatSync(link).isDirectory(), true);
  assert.equal(existsSync(join(link, "mine.txt")), true);
  assert.notEqual(p.store.muxState.get("worktree", out.path), undefined);
});

test("remove refuses a replaced link even when its saved state is missing", async () => {
  const { p } = project(true);
  const out = await createWorktree(p.ctx(), { branch: "feat/x" });
  p.store.muxState.delete("worktree", out.path);
  const link = join(out.path, "node_modules");
  rmSync(link);
  mkdirSync(link);
  writeFileSync(join(link, "mine.txt"), "keep");
  await assert.rejects(removeNamedWorktree(p.ctx(), { branch: "feat/x" }), (e: unknown) =>
    e instanceof UsageError && /node_modules/.test(e.message));
  assert.equal(lstatSync(link).isDirectory(), true);
  assert.equal(existsSync(join(link, "mine.txt")), true);
});

test("remove refuses ignored build output outside Maestro links", async () => {
  const { p } = project();
  writeFileSync(join(p.root, ".gitignore"), "dist/\n");
  git(p.root, "add", ".gitignore");
  git(p.root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "ignore build output");
  const out = await createWorktree(p.ctx(), { branch: "feat/x" });
  mkdirSync(join(out.path, "dist"));
  writeFileSync(join(out.path, "dist", "out.js"), "keep");
  await assert.rejects(removeNamedWorktree(p.ctx(), { branch: "feat/x" }), (e: unknown) =>
    e instanceof UsageError && /dist/.test(e.message));
  assert.equal(existsSync(join(out.path, "dist", "out.js")), true);
});

test("remove ignores recorded links and deletes a clean merged branch", async () => {
  const { p } = project(true);
  const out = await createWorktree(p.ctx(), { branch: "feat/x" });
  p.store.muxState.delete("worktree", out.path);
  const result = await removeNamedWorktree(p.ctx(), { branch: "feat/x" });
  assert.deepEqual(result, { branch: "feat/x", path: out.path, removed: true, branch_deleted: true });
  assert.equal(existsSync(out.path), false);
  assert.throws(() => git(p.root, "show-ref", "--verify", "refs/heads/feat/x"));
});

test("remove keeps an unmerged branch and reports git's refusal", async () => {
  const { p } = project();
  const out = await createWorktree(p.ctx(), { branch: "feat/x" });
  writeFileSync(join(out.path, "new.txt"), "new");
  git(out.path, "add", "new.txt");
  git(out.path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "feature");
  const result = await removeNamedWorktree(p.ctx(), { branch: "feat/x" });
  assert.equal(result.branch_deleted, false);
  assert.match(result.reason ?? "", /not fully merged/i);
  assert.equal(existsSync(out.path), false);
  assert.equal(git(p.root, "show-ref", "--verify", "refs/heads/feat/x").length > 0, true);
});

test("remove rejects an unknown worktree", async () => {
  const { p } = project();
  await assert.rejects(removeNamedWorktree(p.ctx(), { branch: "feat/missing" }), /no worktree for branch feat\/missing/);
});

test("remove continues when closing the workspace throws", async () => {
  const { p } = project();
  const fake = fakeHerdr(join(p.root, "fake-herdr"));
  const mux = herdrMux({ env: p.ctx().env, store: p.store, runsDir: p.runsDir, bin: fake.bin });
  const ctx = p.ctx({ mux });
  const out = await createWorktree(ctx, { branch: "feat/x" });
  ctx.mux = { ...mux, async closeWorktree() { throw new Error("offline"); } };
  const result = await removeNamedWorktree(ctx, { branch: "feat/x" });
  assert.equal(result.removed, true);
  assert.equal(existsSync(out.path), false);
});

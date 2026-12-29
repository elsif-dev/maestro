import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join, relative } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { initRepo } from "../helpers/git.ts";
import { tempDir } from "../helpers/tmp.ts";
import { makeWorkspaceFixture } from "../helpers/workspace-fixture.ts";
import type { WorkspacePlan } from "../../src/multirepo/types.ts";
import { commit, validateDocsHome } from "../../src/multirepo/commit.ts";
import { WorkspaceConfigSchema } from "../../src/multirepo/schema.ts";
import { detect } from "../../src/multirepo/detect.ts";
import { migrations } from "../../src/store/migrations.ts";

const workspaceTableNames = ["admission_queue", "ports", "projects", "schema_migrations", "stacks", "workspace_task_cursors", "workspace_task_deps", "workspace_task_events", "workspace_task_trees", "workspace_tasks"];

function workspacePlan(fixture: ReturnType<typeof makeWorkspaceFixture>): WorkspacePlan {
  return { services: [{ path: "services/api", include: true }, { path: "services/web", include: true }], docsHome: join(fixture.workspace, "docs") };
}

test("S1 workspace DB is created after workspace commit", () => {
  const fixture = makeWorkspaceFixture();
  commit(fixture.workspace, workspacePlan(fixture), env(fixture.root));
  const path = join(fixture.workspace, ".maestro", "maestro.db");
  assert.equal(existsSync(path), true);
  const db = new DatabaseSync(path);
  try {
    const ids = (db.prepare("SELECT id FROM schema_migrations").all() as Array<{ id: string }>).map((row) => row.id);
    assert.ok(ids.includes("ws-2026-12-16-initial"));
    assert.equal(ids.some((id) => migrations.some((migration) => migration.id === id)), false);
    const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>).map((row) => row.name).sort();
    assert.deepEqual(names, workspaceTableNames);
  } finally { db.close(); }
});

test("S2 failed commit leaves no workspace DB", () => {
  const fixture = makeWorkspaceFixture();
  writeFileSync(join(fixture.workspace, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  assert.throws(() => commit(fixture.workspace, workspacePlan(fixture), env(fixture.root)));
  for (const suffix of ["", "-wal", "-shm"]) assert.equal(existsSync(join(fixture.workspace, ".maestro", `maestro.db${suffix}`)), false);
});

test("S3 DB ignore committed and workspace tree clean", () => {
  const fixture = makeWorkspaceFixture();
  const result = commit(fixture.workspace, workspacePlan(fixture), env(fixture.root));
  assert.ok(fixture.git(fixture.workspace, "show", "HEAD:.gitignore").split(/\r?\n/).includes(".maestro/maestro.db*"));
  assert.equal(fixture.git(fixture.workspace, "status", "--porcelain"), "");
  const serviceIgnore = result.gitignoreChanges.find((change) => change.line === "services/");
  assert.ok(serviceIgnore);
  assert.ok(result.gitignoreChanges.some((change) => change.line === ".maestro/maestro.db*" && change.repo === serviceIgnore!.repo && change.added));
});

test("S4 repeated commit and re-detect preserve workspace DB", () => {
  const fixture = makeWorkspaceFixture();
  const plan = workspacePlan(fixture);
  commit(fixture.workspace, plan, env(fixture.root));
  const path = join(fixture.workspace, ".maestro", "maestro.db");
  const head = fixture.git(fixture.workspace, "rev-parse", "HEAD");
  assert.equal(existsSync(path), true, "the first commit must create the workspace DB");
  const inode = statSync(path).ino;
  const result = commit(fixture.workspace, plan, env(fixture.root));
  assert.equal(fixture.git(fixture.workspace, "rev-parse", "HEAD"), head);
  assert.equal(statSync(path).ino, inode);
  assert.ok(result.gitignoreChanges.some((change) => change.line === ".maestro/maestro.db*" && !change.added));
  const detected = detect(fixture.workspace);
  assert.ok(detected.services.some((service) => service.path === "services/api"));
  assert.ok(detected.services.some((service) => service.path === "services/web"));
  assert.equal(detected.diff?.removed.includes("services/api") ?? false, false);
  assert.equal(detected.diff?.removed.includes("services/web") ?? false, false);
  assert.equal(existsSync(path), true);
});

function env(home: string): Record<string, string> {
  return { PATH: process.env.PATH ?? "", HOME: home, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
}

// S6: validateDocsHome accepts the default docs/ subpath (given the workspace root it lives
// in) and any other git-checkout path, and rejects a non-git directory with a reason, never
// throwing.
test("S6 validateDocsHome accepts git checkouts and rejects a non-git directory", () => {
  const fixture = makeWorkspaceFixture();
  assert.deepEqual(validateDocsHome(join(fixture.workspace, "docs"), fixture.workspace), { ok: true });
  assert.deepEqual(validateDocsHome(fixture.services.api), { ok: true });

  const plainDir = tempDir("maestro-not-a-repo-");
  const rejected = validateDocsHome(plainDir);
  assert.equal(rejected.ok, false);
  if (!rejected.ok) assert.ok(rejected.reason.length > 0);
});

// Bounce #3: a plain subdirectory inside some *other* git repository must not pass just because
// an ancestor happens to have a .git — it must itself be a checkout root (its own .git directory
// or a worktree .git file). Another repo's own root, and a worktree of it, still pass.
test("S6b validateDocsHome rejects a subdirectory of another repo, but accepts the repo's root and a worktree root", () => {
  const home = tempDir("maestro-git-home-");
  const gitEnv = env(home);
  const otherRepo = tempDir("maestro-other-repo-");
  initRepo(otherRepo);
  writeFileSync(join(otherRepo, "README.md"), "x\n");
  execFileSync("git", ["-C", otherRepo, "add", "-A"], { env: gitEnv });
  execFileSync("git", ["-C", otherRepo, "commit", "-q", "-m", "init"], { env: gitEnv });

  const sub = join(otherRepo, "sub");
  mkdirSync(sub);
  const rejected = validateDocsHome(sub);
  assert.equal(rejected.ok, false);
  if (!rejected.ok) assert.match(rejected.reason, /is inside a git repository but is not itself a git checkout/);

  assert.deepEqual(validateDocsHome(otherRepo), { ok: true });

  const worktreeDir = tempDir("maestro-worktree-");
  rmSync(worktreeDir, { recursive: true, force: true });
  execFileSync("git", ["-C", otherRepo, "worktree", "add", "-b", "wt-branch", worktreeDir], { env: gitEnv });
  assert.deepEqual(validateDocsHome(worktreeDir), { ok: true });

  // Unrelated to the workspace root given: still falls back to checking the path itself.
  const wsHome = tempDir("maestro-unrelated-workspace-");
  mkdirSync(wsHome, { recursive: true });
  initRepo(wsHome);
  const unrelatedRejected = validateDocsHome(sub, wsHome);
  assert.equal(unrelatedRejected.ok, false);
});

// Reviewer fix: a non-existent docs path under a *symlinked* ancestor must not pass just
// because the lexical path looks like it sits inside workspaceRoot — the symlink's target
// (an external, plain, non-git directory) is what actually resolves, and it is outside the
// workspace. A non-existent plain path directly under the workspace (no symlink involved)
// still passes, matching S6's existing missing-docs/ case.
test("S6c validateDocsHome rejects a non-existent path reached through a symlinked ancestor that escapes the workspace", () => {
  const fixture = makeWorkspaceFixture();
  const external = tempDir("maestro-external-plain-dir-");
  symlinkSync(external, join(fixture.workspace, "link"), "dir");

  const escaped = validateDocsHome(join(fixture.workspace, "link", "newdocs"), fixture.workspace);
  assert.equal(escaped.ok, false);

  assert.deepEqual(validateDocsHome(join(fixture.workspace, "docs"), fixture.workspace), { ok: true });
});

// Reviewer fix: a dangling symlink (one whose target doesn't exist) must be reported as such,
// not silently treated the same as "no such entry" — existsSync can't tell the two apart, so
// the walk must use lstatSync to notice the symlink itself exists even though it resolves to
// nothing.
test("S6d validateDocsHome reports a broken symbolic link by name instead of a generic rejection", () => {
  const fixture = makeWorkspaceFixture();
  const dangling = join(fixture.workspace, "dangling");
  symlinkSync(join(fixture.workspace, "does-not-exist"), dangling, "dir");

  const direct = validateDocsHome(dangling, fixture.workspace);
  assert.equal(direct.ok, false);
  if (!direct.ok) assert.match(direct.reason, /goes through a broken symbolic link/);
  if (!direct.ok) assert.ok(direct.reason.includes(dangling));

  const throughDangling = validateDocsHome(join(dangling, "newdocs"), fixture.workspace);
  assert.equal(throughDangling.ok, false);
  if (!throughDangling.ok) assert.match(throughDangling.reason, /goes through a broken symbolic link/);
  if (!throughDangling.ok) assert.ok(throughDangling.reason.includes(dangling));
});

// S7: commit() calls validateDocsHome internally and throws before any write when the plan's
// docsHome is not a git checkout, even when called directly (bypassing any pre-check).
test("S7 commit() throws before writing when docsHome is not a git checkout", () => {
  const fixture = makeWorkspaceFixture();
  const plainDir = tempDir("maestro-not-a-repo-");
  const plan: WorkspacePlan = {
    services: [{ path: "services/api", include: true }],
    docsHome: plainDir,
  };
  assert.throws(() => commit(fixture.workspace, plan, env(fixture.root)));
  assert.equal(existsSync(join(fixture.workspace, ".maestro", "workspace.yml")), false);
});

// Reviewer bounce (blocking): a "*-workspace"-named directory with a services/ subdirectory but
// no `.git` of its own, nested inside some other repository, must not be accepted as that other
// repository's workspace just because `rev-parse --is-inside-work-tree` succeeds there — that
// would commit workspace.yml into the *parent* repo. commit() must require the checkout root
// (`git rev-parse --show-toplevel`) to actually be workspaceRoot itself.
test("commit() throws for a workspace-shaped dir with no git checkout of its own, nested inside another repo", () => {
  const home = tempDir("maestro-git-home-");
  const gitEnv = env(home);
  const parentRepo = tempDir("maestro-parent-repo-");
  initRepo(parentRepo);
  writeFileSync(join(parentRepo, "README.md"), "x\n");
  execFileSync("git", ["-C", parentRepo, "add", "-A"], { env: gitEnv });
  execFileSync("git", ["-C", parentRepo, "commit", "-q", "-m", "init"], { env: gitEnv });

  const nestedWorkspace = join(parentRepo, "nested-workspace");
  mkdirSync(join(nestedWorkspace, "services"), { recursive: true });

  const beforeLog = execFileSync("git", ["-C", parentRepo, "log", "--oneline"], { env: gitEnv, encoding: "utf8" });

  // docsHome points at the parent repo's own root (a valid checkout on its own), so the only
  // thing that can still catch this is assertWorkspaceShape's own checkout-root check — not a
  // docsHome validation failure riding along for the wrong reason.
  const plan: WorkspacePlan = { services: [], docsHome: parentRepo };
  assert.throws(() => commit(nestedWorkspace, plan, gitEnv));

  const afterLog = execFileSync("git", ["-C", parentRepo, "log", "--oneline"], { env: gitEnv, encoding: "utf8" });
  assert.equal(afterLog, beforeLog);
  assert.equal(existsSync(join(nestedWorkspace, ".maestro", "workspace.yml")), false);
});

// Reviewer bounce: a plan with a duplicate services[].path must be rejected by
// WorkspacePlanSchema before commit() writes anything — a duplicate would otherwise persist
// into workspace.yml and make re-detect's prior-order chain self-cycle on that path.
test("commit() rejects a plan with a duplicate service path before writing anything", () => {
  const fixture = makeWorkspaceFixture();
  const plan: WorkspacePlan = {
    services: [
      { path: "services/api", include: true },
      { path: "services/web", include: true },
      { path: "services/api", include: true },
    ],
    docsHome: join(fixture.workspace, "docs"),
  };
  assert.throws(() => commit(fixture.workspace, plan, env(fixture.root)), /services\/api/);
  assert.equal(existsSync(join(fixture.workspace, ".maestro", "workspace.yml")), false);
});

test("commit() rejects unsafe service paths before writing workspace files", () => {
  for (const path of ["services/../../outside", "../x", "services/a/b", "/tmp/service"]) {
    const fixture = makeWorkspaceFixture();
    const plan: WorkspacePlan = { services: [{ path, include: false }], docsHome: join(fixture.workspace, "docs") };
    assert.throws(() => commit(fixture.workspace, plan, env(fixture.root)));
    assert.equal(existsSync(join(fixture.workspace, ".maestro", "workspace.yml")), false);
    assert.equal(existsSync(join(fixture.root, "outside")), false);
  }
});

test("commit() rejects a service symlink before writing to the linked repository", () => {
  const fixture = makeWorkspaceFixture();
  const external = tempDir("maestro-external-service-");
  initRepo(external);
  writeFileSync(join(external, ".gitignore"), "existing\n");
  symlinkSync(external, join(fixture.servicesDir, "foo"), "dir");
  const workspaceYml = join(fixture.workspace, ".maestro", "workspace.yml");
  const originalYaml = "services: []\ndocs_home: docs/\n";
  mkdirSync(join(fixture.workspace, ".maestro"), { recursive: true });
  writeFileSync(workspaceYml, originalYaml);
  const plan: WorkspacePlan = { services: [{ path: "services/foo", include: true }], docsHome: join(fixture.workspace, "docs") };
  assert.throws(() => commit(fixture.workspace, plan, env(fixture.root)), /symbolic link.*services\/foo/i);
  assert.equal(readFileSync(workspaceYml, "utf8"), originalYaml);
  assert.equal(existsSync(join(external, ".maestro", "workspace.link")), false);
  assert.equal(readFileSync(join(external, ".gitignore"), "utf8"), "existing\n");
});

test("commit() rejects a symlinked services/ directory before writing anything", () => {
  const fixture = makeWorkspaceFixture();
  const external = tempDir("maestro-external-services-dir-");
  const fooDir = join(external, "foo");
  mkdirSync(join(fooDir, ".maestro"), { recursive: true });
  initRepo(fooDir);
  writeFileSync(join(fooDir, ".maestro", "config.yml"), "");
  writeFileSync(join(external, ".gitignore"), "existing\n");

  rmSync(fixture.servicesDir, { recursive: true, force: true });
  symlinkSync(external, fixture.servicesDir, "dir");

  const plan: WorkspacePlan = { services: [{ path: "services/foo", include: true }], docsHome: join(fixture.workspace, "docs") };
  assert.throws(() => commit(fixture.workspace, plan, env(fixture.root)));
  assert.equal(existsSync(join(fixture.workspace, ".maestro", "workspace.yml")), false);
  assert.equal(existsSync(join(fooDir, ".maestro", "workspace.link")), false);
  assert.equal(readFileSync(join(external, ".gitignore"), "utf8"), "existing\n");
});

// S10: commit() writes a validated workspace.yml with confirmed order, docs_home (relative when
// inside the workspace, absolute otherwise), stack_idle_timeout, and a defaulted controller_cap;
// commitSha matches git rev-parse HEAD read independently.
test("S10 commit() writes a validated workspace.yml and commits it, docs_home relative inside the workspace", () => {
  const fixture = makeWorkspaceFixture();
  const plan: WorkspacePlan = {
    services: [{ path: "services/api", include: true }, { path: "services/web", include: true }],
    docsHome: join(fixture.workspace, "docs"),
    stackIdleTimeout: 1200,
  };
  const result = commit(fixture.workspace, plan, env(fixture.root));

  const workspaceYmlPath = join(fixture.workspace, ".maestro", "workspace.yml");
  assert.equal(result.workspaceYmlPath, workspaceYmlPath);
  assert.equal(existsSync(workspaceYmlPath), true);
  const parsed = WorkspaceConfigSchema.parse(parse(readFileSync(workspaceYmlPath, "utf8")));
  assert.deepEqual(parsed.services, ["services/api", "services/web"]);
  assert.equal(parsed.docs_home, "docs/");
  assert.equal(parsed.stack_idle_timeout, 1200);
  assert.equal(parsed.controller_cap, 5);

  const headSha = fixture.git(fixture.workspace, "rev-parse", "HEAD");
  assert.equal(result.commitSha, headSha);
});

// S10 (absolute case): a docsHome outside the workspace main checkout is stored absolute.
test("S10 commit() stores docs_home absolute when it resolves outside the workspace checkout", () => {
  const fixture = makeWorkspaceFixture();
  const externalDocs = tempDir("maestro-external-docs-");
  initRepo(externalDocs);

  const plan: WorkspacePlan = {
    services: [{ path: "services/api", include: true }],
    docsHome: externalDocs,
  };
  commit(fixture.workspace, plan, env(fixture.root));

  const workspaceYmlPath = join(fixture.workspace, ".maestro", "workspace.yml");
  const parsed = WorkspaceConfigSchema.parse(parse(readFileSync(workspaceYmlPath, "utf8")));
  assert.equal(parsed.docs_home, externalDocs);
});

// S12: a plan entry with include: false gets no link file and is reported as excluded with
// reason "declined", even for a service that was never configured (never had a link file).
test("S12 a declined plan entry is excluded with reason declined and gets no link file", () => {
  const fixture = makeWorkspaceFixture();
  const plan: WorkspacePlan = {
    services: [
      { path: "services/api", include: true },
      { path: "services/shared", include: false },
    ],
    docsHome: join(fixture.workspace, "docs"),
  };
  const result = commit(fixture.workspace, plan, env(fixture.root));

  assert.equal(existsSync(join(fixture.services.shared, ".maestro", "workspace.link")), false);
  const declined = result.excluded.find((item) => item.path === "services/shared");
  assert.deepEqual(declined, { path: "services/shared", reason: "declined" });
});

// S19: running commit() twice with the same plan is idempotent: no duplicate workspace.yml
// commit, no duplicate .gitignore line, and link files are restored if deleted between runs.
test("S19 commit() is idempotent across repeated runs, and resumes a partial first run", () => {
  const fixture = makeWorkspaceFixture();
  const plan: WorkspacePlan = {
    services: [{ path: "services/api", include: true }, { path: "services/web", include: true }],
    docsHome: join(fixture.workspace, "docs"),
  };
  const first = commit(fixture.workspace, plan, env(fixture.root));
  const workspaceYmlPath = join(fixture.workspace, ".maestro", "workspace.yml");
  const contentAfterFirst = readFileSync(workspaceYmlPath, "utf8");
  const headAfterFirst = fixture.git(fixture.workspace, "rev-parse", "HEAD");

  const second = commit(fixture.workspace, plan, env(fixture.root));
  assert.equal(readFileSync(workspaceYmlPath, "utf8"), contentAfterFirst);
  assert.equal(fixture.git(fixture.workspace, "rev-parse", "HEAD"), headAfterFirst);
  assert.equal(second.commitSha, first.commitSha);
  assert.deepEqual(second.linked.sort(), first.linked.sort());

  // Simulate a partial failure: the link file for `web` got lost between runs.
  const webLink = join(fixture.services.web, ".maestro", "workspace.link");
  assert.equal(existsSync(webLink), true);
  unlinkSync(webLink);

  const third = commit(fixture.workspace, plan, env(fixture.root));
  assert.equal(existsSync(webLink), true, "the lost link file must be restored");
  assert.equal(fixture.git(fixture.workspace, "rev-parse", "HEAD"), headAfterFirst, "no needless workspace.yml re-commit");
  assert.equal(third.commitSha, headAfterFirst);
});

// Merge-queue bounce #6: if the workspace commit itself fails (e.g. a failing pre-commit hook),
// commit() must not leave workspace.yml written-but-uncommitted, must not touch the workspace
// .gitignore, and must create no service-side link files or .gitignore edits at all — the link
// step only runs after a successful commit, so a failed commit must roll back cleanly instead of
// leaving a half-applied state that looks like services are linked to config that was never
// actually recorded.
test("commit() rolls back workspace.yml and .gitignore, and creates no links, when the git commit fails", () => {
  const fixture = makeWorkspaceFixture();
  const workspaceYmlPath = join(fixture.workspace, ".maestro", "workspace.yml");
  const gitignorePath = join(fixture.workspace, ".gitignore");
  assert.equal(existsSync(workspaceYmlPath), false);
  const gitignoreBefore = readFileSync(gitignorePath, "utf8");

  const hookPath = join(fixture.workspace, ".git", "hooks", "pre-commit");
  writeFileSync(hookPath, "#!/bin/sh\necho 'rejected by hook' >&2\nexit 1\n", { mode: 0o755 });

  const plan: WorkspacePlan = {
    services: [{ path: "services/api", include: true }, { path: "services/web", include: true }],
    docsHome: join(fixture.workspace, "docs"),
  };
  assert.throws(() => commit(fixture.workspace, plan, env(fixture.root)), (error: unknown) => {
    // Bounce #6 (part 2): rollback succeeded here (no chmod trick), so the thrown message must
    // be exactly the original git failure — no "(rollback also failed: ...)" suffix appended.
    assert.match((error as Error).message, /rejected by hook/);
    assert.doesNotMatch((error as Error).message, /rollback also failed/);
    return true;
  });

  assert.equal(existsSync(workspaceYmlPath), false, "workspace.yml must not be left behind after a failed commit");
  assert.equal(readFileSync(gitignorePath, "utf8"), gitignoreBefore, "the workspace .gitignore must be restored");
  assert.equal(existsSync(join(fixture.services.api, ".maestro", "workspace.link")), false, "no service must be linked after a failed commit");
  assert.equal(existsSync(join(fixture.services.web, ".maestro", "workspace.link")), false, "no service must be linked after a failed commit");
  const status = fixture.git(fixture.workspace, "status", "--porcelain");
  assert.equal(status, "", "the workspace repo must be left clean after a failed commit");
});

// Bounce #6 (part 1): a pre-existing staged change to either file commit() writes must be
// refused up front, before anything is written, so the later `git reset` never wipes out a
// staged change that wasn't ours.
test("commit() refuses to run when .gitignore already has a staged change", () => {
  const fixture = makeWorkspaceFixture();
  const gitignorePath = join(fixture.workspace, ".gitignore");
  const workspaceYmlPath = join(fixture.workspace, ".maestro", "workspace.yml");
  writeFileSync(gitignorePath, "services/\nsomething-else/\n");
  fixture.git(fixture.workspace, "add", "--", ".gitignore");
  const stagedBefore = fixture.git(fixture.workspace, "diff", "--cached", "--name-only");
  assert.equal(stagedBefore, ".gitignore");

  const plan: WorkspacePlan = { services: [{ path: "services/api", include: true }], docsHome: join(fixture.workspace, "docs") };
  assert.throws(() => commit(fixture.workspace, plan, env(fixture.root)), (error: unknown) => {
    assert.match((error as Error).message, /\.gitignore/);
    assert.match((error as Error).message, /staged changes/);
    return true;
  });

  assert.equal(fixture.git(fixture.workspace, "diff", "--cached", "--name-only"), stagedBefore, "the pre-existing staged change must survive untouched");
  assert.equal(existsSync(workspaceYmlPath), false, "nothing must be written");
});

// Bounce #6 (part 2): when rollback itself also fails (here, a read-only .maestro directory
// blocks restoring workspace.yml), the thrown error must still carry the ORIGINAL git failure,
// with the rollback failure appended to the message, via Error.cause.
test("commit() preserves the original git error, with rollback failures appended, when rollback itself fails", () => {
  const fixture = makeWorkspaceFixture();
  const maestroDir = join(fixture.workspace, ".maestro");
  mkdirSync(maestroDir, { recursive: true });

  const hookPath = join(fixture.workspace, ".git", "hooks", "pre-commit");
  writeFileSync(hookPath, `#!/bin/sh\necho 'rejected by hook' >&2\nchmod 500 "${maestroDir}"\nexit 1\n`, { mode: 0o755 });

  const plan: WorkspacePlan = { services: [{ path: "services/api", include: true }], docsHome: join(fixture.workspace, "docs") };
  try {
    assert.throws(() => commit(fixture.workspace, plan, env(fixture.root)), (error: unknown) => {
      const err = error as Error & { cause?: unknown };
      assert.match(err.message, /rejected by hook/, "original git failure must still be in the message");
      assert.match(err.message, /rollback also failed/);
      assert.ok(err.cause instanceof Error, "the original error must be preserved as Error.cause");
      assert.match((err.cause as Error).message, /rejected by hook/);
      return true;
    });
  } finally {
    chmodSync(maestroDir, 0o755);
  }
});

// An include:true entry for an unconfigured service never reaches workspace.yml's services
// list, gets no link, and is reported excluded with reason "declined" — same on-disk check the
// link step uses, not a plan-trusted value.
test("commit() omits an include:true but unconfigured service from workspace.yml, excluded declined", () => {
  const fixture = makeWorkspaceFixture();
  const plan: WorkspacePlan = {
    services: [
      { path: "services/api", include: true },
      { path: "services/shared", include: true },
    ],
    docsHome: join(fixture.workspace, "docs"),
  };
  const result = commit(fixture.workspace, plan, env(fixture.root));

  const workspaceYmlPath = join(fixture.workspace, ".maestro", "workspace.yml");
  const parsed = WorkspaceConfigSchema.parse(parse(readFileSync(workspaceYmlPath, "utf8")));
  assert.deepEqual(parsed.services, ["services/api"]);
  assert.equal(existsSync(join(fixture.services.shared, ".maestro", "workspace.link")), false);
  assert.deepEqual(result.excluded.find((item) => item.path === "services/shared"), { path: "services/shared", reason: "declined" });
});

// Merge-queue bounce #5: a plan entry whose path is not a git checkout must never be written to
// workspace.yml or linked, even when it has a .maestro/config.yml planted directly (e.g. a
// non-git directory under services/ that was never actually cloned/initialized as a repo).
test("commit() excludes an included non-git service with a planted config.yml, reason 'not a git checkout'", () => {
  const fixture = makeWorkspaceFixture();
  mkdirSync(join(fixture.nonGitDir, ".maestro"), { recursive: true });
  writeFileSync(join(fixture.nonGitDir, ".maestro", "config.yml"), "name: notes\n");

  const plan: WorkspacePlan = {
    services: [
      { path: "services/api", include: true },
      { path: "services/notes", include: true },
    ],
    docsHome: join(fixture.workspace, "docs"),
  };
  const result = commit(fixture.workspace, plan, env(fixture.root));

  const workspaceYmlPath = join(fixture.workspace, ".maestro", "workspace.yml");
  const parsed = WorkspaceConfigSchema.parse(parse(readFileSync(workspaceYmlPath, "utf8")));
  assert.deepEqual(parsed.services, ["services/api"]);
  assert.equal(existsSync(join(fixture.nonGitDir, ".maestro", "workspace.link")), false);
  assert.deepEqual(result.excluded.find((item) => item.path === "services/notes"), { path: "services/notes", reason: "not a git checkout" });
});

// Same, but the non-git directory has no config.yml at all — still excluded with the specific
// "not a git checkout" reason, not conflated with "declined".
test("commit() excludes an included non-git service with no config.yml, reason 'not a git checkout'", () => {
  const fixture = makeWorkspaceFixture();

  const plan: WorkspacePlan = {
    services: [
      { path: "services/api", include: true },
      { path: "services/notes", include: true },
    ],
    docsHome: join(fixture.workspace, "docs"),
  };
  const result = commit(fixture.workspace, plan, env(fixture.root));

  const workspaceYmlPath = join(fixture.workspace, ".maestro", "workspace.yml");
  const parsed = WorkspaceConfigSchema.parse(parse(readFileSync(workspaceYmlPath, "utf8")));
  assert.deepEqual(parsed.services, ["services/api"]);
  assert.equal(existsSync(join(fixture.nonGitDir, ".maestro", "workspace.link")), false);
  assert.deepEqual(result.excluded.find((item) => item.path === "services/notes"), { path: "services/notes", reason: "not a git checkout" });
});

// commit() must stage and commit only workspace.yml and .gitignore — an unrelated file already
// staged in the workspace repo stays staged and uncommitted.
test("commit() leaves an unrelated already-staged file staged and uncommitted", () => {
  const fixture = makeWorkspaceFixture();
  writeFileSync(join(fixture.workspace, "unrelated.txt"), "unrelated\n");
  fixture.git(fixture.workspace, "add", "unrelated.txt");
  const statusBefore = fixture.git(fixture.workspace, "status", "--porcelain", "--", "unrelated.txt");
  assert.equal(statusBefore, "A  unrelated.txt");

  const plan: WorkspacePlan = {
    services: [{ path: "services/api", include: true }],
    docsHome: join(fixture.workspace, "docs"),
  };
  commit(fixture.workspace, plan, env(fixture.root));

  const statusAfter = fixture.git(fixture.workspace, "status", "--porcelain", "--", "unrelated.txt");
  assert.equal(statusAfter, "A  unrelated.txt", "the unrelated staged file must remain staged, not committed");
});

// commit() resolves workspaceRoot to absolute internally, so a relative workspaceRoot still
// produces an absolute link path (link files always record the workspace's absolute checkout).
test("commit() writes an absolute link path even when called with a relative workspaceRoot", () => {
  const fixture = makeWorkspaceFixture();
  const relativeWorkspace = relative(process.cwd(), fixture.workspace);
  const plan: WorkspacePlan = {
    services: [{ path: "services/api", include: true }],
    docsHome: join(fixture.workspace, "docs"),
  };
  commit(relativeWorkspace, plan, env(fixture.root));

  const linkPath = join(fixture.services.api, ".maestro", "workspace.link");
  const linkContent = readFileSync(linkPath, "utf8").trim();
  assert.equal(linkContent, fixture.workspace);
});

// Regression (merge-queue bounce #2 on #516): a removed stale link is gitignored and untracked
// in the service repo, so git has no record of the removal to undo. Deleting it is persistent
// across branch switches in that repo, unlike a tracked file a checkout could restore.
test("commit() removes a stale link file that stays absent across branch checkouts in the service repo", () => {
  const fixture = makeWorkspaceFixture();
  const apiLink = join(fixture.services.api, ".maestro", "workspace.link");

  const included: WorkspacePlan = {
    services: [{ path: "services/api", include: true }],
    docsHome: join(fixture.workspace, "docs"),
  };
  commit(fixture.workspace, included, env(fixture.root));
  assert.equal(existsSync(apiLink), true);

  const ignoredStatus = fixture.git(fixture.services.api, "status", "--porcelain", "--ignored", "--", ".maestro/workspace.link");
  assert.equal(ignoredStatus, "!! .maestro/workspace.link");
  assert.equal(fixture.git(fixture.services.api, "ls-files", "--", ".maestro/workspace.link"), "");

  const excluded: WorkspacePlan = {
    services: [{ path: "services/api", include: false }],
    docsHome: join(fixture.workspace, "docs"),
  };
  const result = commit(fixture.workspace, excluded, env(fixture.root));
  assert.equal(existsSync(apiLink), false);
  assert.deepEqual(result.excluded.find((item) => item.path === "services/api"), { path: "services/api", reason: "declined" });
  assert.deepEqual(result.warnings, []);

  fixture.git(fixture.services.api, "checkout", "-q", "-b", "other-branch");
  writeFileSync(join(fixture.services.api, "tracked.txt"), "x\n");
  fixture.git(fixture.services.api, "add", "tracked.txt");
  fixture.git(fixture.services.api, "commit", "-q", "-m", "add tracked file");
  assert.equal(existsSync(apiLink), false);
  assert.equal(fixture.git(fixture.services.api, "ls-files", "--", ".maestro/workspace.link"), "");

  fixture.git(fixture.services.api, "checkout", "-q", "main");
  assert.equal(existsSync(apiLink), false, "the removed link file must not reappear on checking back out");
  assert.equal(fixture.git(fixture.services.api, "ls-files", "--", ".maestro/workspace.link"), "");

  fixture.git(fixture.services.api, "checkout", "-q", "other-branch");
  assert.equal(existsSync(apiLink), false);
  fixture.git(fixture.services.api, "checkout", "-q", "main");
  assert.equal(existsSync(apiLink), false);
});

// Edge case: if a user force-added the link file in the service repo (git add -f), removing it
// from disk leaves a tracked deletion a checkout could restore. commit() still removes it, but
// warns so the user can `git rm --cached` it there; it never commits in the service repo.
test("commit() warns when a stale link file was tracked in the service repo, without committing there", () => {
  const fixture = makeWorkspaceFixture();
  const apiLink = join(fixture.services.api, ".maestro", "workspace.link");

  const included: WorkspacePlan = {
    services: [{ path: "services/api", include: true }],
    docsHome: join(fixture.workspace, "docs"),
  };
  commit(fixture.workspace, included, env(fixture.root));
  assert.equal(existsSync(apiLink), true);

  fixture.git(fixture.services.api, "add", "-f", "--", ".maestro/workspace.link");
  fixture.git(fixture.services.api, "commit", "-q", "-m", "force-add link file");
  assert.equal(fixture.git(fixture.services.api, "ls-files", "--", ".maestro/workspace.link"), ".maestro/workspace.link");
  const headBefore = fixture.git(fixture.services.api, "rev-parse", "HEAD");

  const excluded: WorkspacePlan = {
    services: [{ path: "services/api", include: false }],
    docsHome: join(fixture.workspace, "docs"),
  };
  const result = commit(fixture.workspace, excluded, env(fixture.root));

  assert.equal(existsSync(apiLink), false, "the stale link must still be removed from disk");
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /services\/api/);
  assert.match(result.warnings[0], /tracked in git/);
  assert.match(result.warnings[0], /git rm --cached/);
  assert.equal(fixture.git(fixture.services.api, "rev-parse", "HEAD"), headBefore, "commit() must never commit in the service repo");
});

// Regression (reviewer 20261217T215913-reviewer-ec02f1): a service dir that is not its own git
// repo root walks up to an enclosing repo under `git -C <svc>`. Querying that enclosing index
// for the link path must not be mistaken for the service's own index being tracked, even when
// the enclosing (workspace) repo happens to have a file at that nested path force-tracked.
test("commit() does not falsely warn tracked for a stale link when the service dir is not its own git repo root", () => {
  const fixture = makeWorkspaceFixture();
  const plainDir = join(fixture.servicesDir, "plain");
  mkdirSync(join(plainDir, ".maestro"), { recursive: true });
  writeFileSync(join(plainDir, ".maestro", "workspace.link"), `${fixture.workspace}\n`);

  // Force-track a file at the same nested path in the *workspace* repo's own index, so an
  // unguarded `ls-files` run with cwd=plainDir (which walks up to the workspace's .git) would
  // find a match there and could be mistaken for the service's own index being tracked.
  fixture.git(fixture.workspace, "add", "-f", "--", "services/plain/.maestro/workspace.link");
  fixture.git(fixture.workspace, "commit", "-q", "-m", "oops tracked nested path");

  const plan: WorkspacePlan = { services: [], docsHome: join(fixture.workspace, "docs") };
  const result = commit(fixture.workspace, plan, env(fixture.root));

  assert.equal(existsSync(join(plainDir, ".maestro", "workspace.link")), false, "the stale link is still removed");
  assert.deepEqual(result.warnings, [], "no false tracked warning for a non-repo-root service dir");
});

const F11_RECIPE = { start: "npm start", stop: "npm run stop", health: "true", ports: [3000, 4200], width: 2, rss_bytes: 1073741824 };

test("S7 confirmed recipe persists as a schema-valid object with rss_bytes", () => {
  const fixture = makeWorkspaceFixture();
  const plan: WorkspacePlan = { ...workspacePlan(fixture), services: [
    { path: "services/api", include: true, recipe: F11_RECIPE },
    { path: "services/web", include: true },
  ] };
  commit(fixture.workspace, plan, env(fixture.root));
  const raw = parse(readFileSync(join(fixture.workspace, ".maestro", "workspace.yml"), "utf8"));
  assert.deepEqual(raw.services, [{ path: "services/api", recipe: F11_RECIPE }, "services/web"]);
  assert.equal("rssBytes" in raw.services[0].recipe, false);
  assert.deepEqual(WorkspaceConfigSchema.parse(raw).services, raw.services);
});

test("S7 invalid recipe width and blank starts reject before workspace write", () => {
  for (const invalid of [{ ...F11_RECIPE, width: 0 }, { ...F11_RECIPE, start: "" }, { ...F11_RECIPE, start: "   " }]) {
    const fixture = makeWorkspaceFixture();
    const plan: WorkspacePlan = { ...workspacePlan(fixture), services: [{ path: "services/api", include: true, recipe: invalid }] };
    assert.throws(() => commit(fixture.workspace, plan, env(fixture.root)));
    assert.equal(existsSync(join(fixture.workspace, ".maestro", "workspace.yml")), false);
  }
});

test("S8 skipping a proposal and clearing a confirmed recipe write plain paths", () => {
  const fixture = makeWorkspaceFixture();
  const initial: WorkspacePlan = { ...workspacePlan(fixture), services: [
    { path: "services/api", include: true, recipe: F11_RECIPE },
    { path: "services/web", include: true },
    { path: "services/worker", include: true, recipe: F11_RECIPE },
  ] };
  commit(fixture.workspace, initial, env(fixture.root));
  const config = join(fixture.workspace, ".maestro", "workspace.yml");
  assert.deepEqual((parse(readFileSync(config, "utf8")) as { services: unknown[] }).services, [{ path: "services/api", recipe: F11_RECIPE }, "services/web"]);
  const cleared: WorkspacePlan = { ...initial, services: [
    { path: "services/api", include: true },
    { path: "services/web", include: true },
    { path: "services/worker", include: true, recipe: F11_RECIPE },
  ] };
  commit(fixture.workspace, cleared, env(fixture.root));
  assert.deepEqual((parse(readFileSync(config, "utf8")) as { services: unknown[] }).services, ["services/api", "services/web"]);
});

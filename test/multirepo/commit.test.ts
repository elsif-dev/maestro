import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { initRepo } from "../helpers/git.ts";
import { tempDir } from "../helpers/tmp.ts";
import { makeWorkspaceFixture } from "../helpers/workspace-fixture.ts";
import type { WorkspacePlan } from "../../src/multirepo/types.ts";
import { commit, validateDocsHome } from "../../src/multirepo/commit.ts";
import { WorkspaceConfigSchema } from "../../src/multirepo/schema.ts";

function env(home: string): Record<string, string> {
  return { PATH: process.env.PATH ?? "", HOME: home, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
}

// S6: validateDocsHome accepts the default docs/ subpath and any other git-checkout path,
// and rejects a non-git directory with a reason, never throwing.
test("S6 validateDocsHome accepts git checkouts and rejects a non-git directory", () => {
  const fixture = makeWorkspaceFixture();
  assert.deepEqual(validateDocsHome(join(fixture.workspace, "docs")), { ok: true });
  assert.deepEqual(validateDocsHome(fixture.services.api), { ok: true });

  const plainDir = tempDir("maestro-not-a-repo-");
  const rejected = validateDocsHome(plainDir);
  assert.equal(rejected.ok, false);
  if (!rejected.ok) assert.ok(rejected.reason.length > 0);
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

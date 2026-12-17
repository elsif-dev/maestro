import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { makeWorkspaceFixture } from "../helpers/workspace-fixture.ts";
import { tempDir } from "../helpers/tmp.ts";
import { clone } from "../../src/multirepo/clone.ts";

function env(home: string): Record<string, string> {
  return { PATH: process.env.PATH ?? "", HOME: home, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
}

// S8: clone() given the fixture's local-path cloneUrl clones into services/billing and returns
// its path; a destination that already exists under services/<name> is rejected before git runs.
test("S8 clone() clones by local path into services/<name>, rejecting an existing destination", async () => {
  const fixture = makeWorkspaceFixture();
  const e = env(fixture.root);

  const result = await clone(fixture.workspace, fixture.cloneUrl, undefined, e);
  assert.equal(result.path, join(fixture.workspace, "services", "billing"));

  await assert.rejects(() => clone(fixture.workspace, fixture.cloneUrl, undefined, e), (error: unknown) => {
    assert.match((error as Error).message, /services[/\\]billing/);
    return true;
  });

  // Also rejected when the conflicting path already exists for an unrelated reason.
  const occupied = join(fixture.workspace, "services", "occupied");
  mkdirSync(occupied, { recursive: true });
  await assert.rejects(() => clone(fixture.workspace, fixture.cloneUrl, "occupied", e), (error: unknown) => {
    assert.match((error as Error).message, /services[/\\]occupied/);
    return true;
  });
});

// S9: clone() adds `services/` to the workspace .gitignore immediately after a successful clone
// when it is not already present, without duplicating the line on a second clone.
test("S9 clone() gitignores services/ after a successful clone, without duplicating the line", async () => {
  const fixture = makeWorkspaceFixture();
  const e = env(fixture.root);
  const gitignorePath = join(fixture.workspace, ".gitignore");
  writeFileSync(gitignorePath, "");

  await clone(fixture.workspace, fixture.cloneUrl, "billing", e);
  assert.equal(fixture.git(fixture.workspace, "check-ignore", "services/billing"), "services/billing");
  assert.equal((readFileSync(gitignorePath, "utf8").match(/^services\/$/gm) ?? []).length, 1);

  // Cloning a second service must not duplicate the services/ line.
  const secondUrl = join(fixture.root, "remotes", "billing.git");
  await clone(fixture.workspace, secondUrl, "billing2", e);
  assert.equal((readFileSync(gitignorePath, "utf8").match(/^services\/$/gm) ?? []).length, 1);
});

// Explicit service names that are empty, ".", "..", ".git", or path-separator-bearing are rejected
// before existsSync/git ever run, naming the rejected value, and create nothing under services/.
test("clone() rejects invalid explicit service names before touching the filesystem or git", async () => {
  const fixture = makeWorkspaceFixture();
  const e = env(fixture.root);
  const servicesDir = join(fixture.workspace, "services");
  const before = readdirSync(servicesDir).sort();

  for (const bad of ["../x", "a/b", "", ".git", ".."]) {
    await assert.rejects(() => clone(fixture.workspace, fixture.cloneUrl, bad, e), (error: unknown) => {
      assert.match((error as Error).message, new RegExp(bad.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") || '""'));
      return true;
    });
  }

  assert.deepEqual(readdirSync(servicesDir).sort(), before);
});

// A derived name that is itself rejected (URL ending in "/.git" derives "") also throws before git runs.
test("clone() rejects a derived service name that resolves to empty", async () => {
  const fixture = makeWorkspaceFixture();
  const e = env(fixture.root);
  const badUrl = `${fixture.cloneUrl.replace(/billing\.git$/, "")}/.git`;

  await assert.rejects(() => clone(fixture.workspace, badUrl, undefined, e));
});

// Reviewer bounce (important): if services/ is a symlink (or otherwise resolves outside the
// workspace), clone() must refuse before ever invoking git, instead of cloning the service into
// wherever the symlink points — outside the workspace entirely.
test("clone() rejects a symlinked services/ directory before cloning anything", async () => {
  const fixture = makeWorkspaceFixture();
  const e = env(fixture.root);
  const external = tempDir("maestro-external-services-");
  rmSync(fixture.servicesDir, { recursive: true, force: true });
  symlinkSync(external, fixture.servicesDir, "dir");

  const gitignorePath = join(fixture.workspace, ".gitignore");
  const gitignoreBefore = readFileSync(gitignorePath, "utf8");

  await assert.rejects(() => clone(fixture.workspace, fixture.cloneUrl, "billing", e), (error: unknown) => {
    assert.match((error as Error).message, /symbolic link/i);
    return true;
  });

  assert.deepEqual(readdirSync(external), [], "nothing must be cloned into the external symlink target");
  assert.equal(readFileSync(gitignorePath, "utf8"), gitignoreBefore, "the workspace .gitignore must be untouched");
});

// scp-like URLs with no "/" (git@host:repo.git) derive the name from after the last ":".
test("clone() derives the service name from an scp-like URL with no slash", async () => {
  const fixture = makeWorkspaceFixture();
  const e = env(fixture.root);
  const scpUrl = "git@host:repo.git";

  // The scp-style host won't actually resolve, but the name derivation happens before git runs
  // and the rejection (existsSync passes, git clone fails on the unreachable host) still proves
  // the name was accepted as "repo" rather than rejected as invalid.
  await assert.rejects(() => clone(fixture.workspace, scpUrl, undefined, e), (error: unknown) => {
    assert.doesNotMatch((error as Error).message, /invalid service name/);
    return true;
  });
});

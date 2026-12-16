import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { makeWorkspaceFixture } from "../helpers/workspace-fixture.ts";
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

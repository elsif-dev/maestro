import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { makeWorkspaceFixture } from "../helpers/workspace-fixture.ts";
import type { WorkspacePlan } from "../../src/multirepo/types.ts";
import { commit } from "../../src/multirepo/commit.ts";

function env(home: string): Record<string, string> {
  return { PATH: process.env.PATH ?? "", HOME: home, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
}

// S11: a confirmed, configured service gets a one-line link file containing the workspace main
// checkout's absolute path, ignored by its own .gitignore, and the service repo gets no new commit.
test("S11 commit() writes a one-line, gitignored workspace.link for a configured, included service", () => {
  const fixture = makeWorkspaceFixture();
  const headBefore = fixture.git(fixture.services.api, "rev-parse", "HEAD");
  const plan: WorkspacePlan = {
    services: [{ path: "services/api", include: true }],
    docsHome: join(fixture.workspace, "docs"),
  };
  commit(fixture.workspace, plan, env(fixture.root));

  const linkPath = join(fixture.services.api, ".maestro", "workspace.link");
  assert.equal(existsSync(linkPath), true);
  const lines = readFileSync(linkPath, "utf8").split("\n").filter((l) => l.length > 0);
  assert.deepEqual(lines, [fixture.workspace]);

  assert.equal(fixture.git(fixture.services.api, "check-ignore", ".maestro/workspace.link"), ".maestro/workspace.link");
  assert.equal(fixture.git(fixture.services.api, "rev-parse", "HEAD"), headBefore, "the service repo must get no new commit");
});

// S14(a): declining a previously-included, configured service on a later commit removes its
// stale link file and reports it excluded with reason "declined".
test("S14a excluding a previously-linked configured service removes its link file, reason declined", () => {
  const fixture = makeWorkspaceFixture();
  const planWithApi: WorkspacePlan = {
    services: [{ path: "services/api", include: true }],
    docsHome: join(fixture.workspace, "docs"),
  };
  commit(fixture.workspace, planWithApi, env(fixture.root));
  const linkPath = join(fixture.services.api, ".maestro", "workspace.link");
  assert.equal(existsSync(linkPath), true);

  const planExcludingApi: WorkspacePlan = {
    services: [{ path: "services/api", include: false }],
    docsHome: join(fixture.workspace, "docs"),
  };
  const result = commit(fixture.workspace, planExcludingApi, env(fixture.root));

  assert.equal(existsSync(linkPath), false, "the stale link file must be removed");
  assert.deepEqual(result.excluded.find((item) => item.path === "services/api"), { path: "services/api", reason: "declined" });
});

// S14(b): a service that drops out of the plan's services array entirely (not mentioned at all,
// simulating membership lost on a prior re-detect) gets its stale link removed, reason "removed".
test("S14b a service dropped from the plan entirely has its stale link removed, reason removed", () => {
  const fixture = makeWorkspaceFixture();
  const planWithWeb: WorkspacePlan = {
    services: [{ path: "services/web", include: true }],
    docsHome: join(fixture.workspace, "docs"),
  };
  commit(fixture.workspace, planWithWeb, env(fixture.root));
  const linkPath = join(fixture.services.web, ".maestro", "workspace.link");
  assert.equal(existsSync(linkPath), true);

  const planWithoutWeb: WorkspacePlan = {
    services: [],
    docsHome: join(fixture.workspace, "docs"),
  };
  const result = commit(fixture.workspace, planWithoutWeb, env(fixture.root));

  assert.equal(existsSync(linkPath), false, "the stale link file must be removed");
  assert.deepEqual(result.excluded.find((item) => item.path === "services/web"), { path: "services/web", reason: "removed" });
  assert.ok(result.unlinked.includes("services/web"));
});

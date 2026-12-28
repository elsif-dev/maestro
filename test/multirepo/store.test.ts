import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { openWorkspaceMainStore, openWorkspaceStore } from "../../src/multirepo/store.ts";
import type { WorkspacePortRow } from "../../src/multirepo/store.ts";
import { workspaceMigrations } from "../../src/multirepo/workspace-migrations.ts";
import { migrations } from "../../src/store/migrations.ts";
import { openStore } from "../../src/store/sqlite.ts";
import { ConfigError } from "../../src/config/schema.ts";
import { writeWorkspaceLink } from "../../src/multirepo/link.ts";
import { initRepo } from "../helpers/git.ts";
import { makeWorkspaceFixture } from "../helpers/workspace-fixture.ts";

const workspaceTables = ["admission_queue", "ports", "projects", "stacks", "workspace_task_cursors", "workspace_task_deps", "workspace_task_events", "workspace_task_trees", "workspace_tasks"];

function plantWorkspace(workspace: string): void {
  mkdirSync(join(workspace, ".maestro"), { recursive: true });
  writeFileSync(join(workspace, ".maestro", "workspace.yml"), "services: []\n");
}

function tableNames(path: string): string[] {
  const db = new DatabaseSync(path);
  try {
    return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>).map((row) => row.name).sort();
  } finally { db.close(); }
}

test("S5 initial schema tables and key constraints", () => {
  const fixture = makeWorkspaceFixture();
  plantWorkspace(fixture.workspace);
  const store = openWorkspaceMainStore(fixture.workspace);
  const path = join(fixture.workspace, ".maestro", "maestro.db");
  try {
    store.insertProject({ id: "p1", branch: "project/p1", services: ["services/api"], archiveState: "active" });
    assert.deepEqual(store.getProject("p1"), {
      id: "p1", branch: "project/p1", services: ["services/api"], archiveState: "active",
      createdAt: store.getProject("p1")!.createdAt, updatedAt: store.getProject("p1")!.updatedAt,
    });
    const claim = store.insertAdmissionClaim({ checkout: fixture.services.api, role: "dev", projectId: "p1" });
    assert.equal(claim.state, "queued");
    assert.deepEqual(store.listAdmissionQueue().map((row) => row.id), [claim.id]);
    const port: WorkspacePortRow = { repo: fixture.services.api, branch: "main", service: "api", port: 3111, projectId: "p1" };
    store.insertPort(port);
    assert.deepEqual(store.listPorts(), [port]);
    const stack = { repo: fixture.services.api, branch: "main", service: "api", supervisorPid: 123, leaseId: 7, lastActiveAt: 900 };
    store.insertStack(stack);
    assert.deepEqual(store.listStacks(), [stack]);
  } finally { store.close(); }

  assert.deepEqual(tableNames(path), [...workspaceTables, "schema_migrations"].sort());
  const db = new DatabaseSync(path);
  try {
    assert.throws(() => db.prepare("INSERT INTO ports (repo, branch, service, port, project_id, assigned_at) VALUES (?, ?, ?, ?, ?, ?)").run(fixture.services.api, "main", "api", 3112, "p1", 901));
    assert.throws(() => db.prepare("INSERT INTO admission_queue (checkout, role, state, requested_at) VALUES (?, ?, ?, ?)").run(fixture.services.api, "dev", "waiting", 901));
  } finally { db.close(); }
});

test("S6 service and workspace schemas remain separate", () => {
  const fixture = makeWorkspaceFixture();
  plantWorkspace(fixture.workspace);
  const service = openStore(join(fixture.services.api, ".maestro", "maestro.db"));
  const workspace = openWorkspaceMainStore(fixture.workspace);
  service.close();
  workspace.close();
  const serviceTables = tableNames(join(fixture.services.api, ".maestro", "maestro.db"));
  const workspaceTableList = tableNames(join(fixture.workspace, ".maestro", "maestro.db"));
  for (const name of ["runs", "port_assignments", "tasks"]) assert.ok(serviceTables.includes(name));
  for (const name of ["runs", "port_assignments", "tasks"]) assert.equal(workspaceTableList.includes(name), false);
  for (const name of workspaceTables) assert.equal(serviceTables.includes(name), false);
});

test("S7 workspace migration ids are separate", () => {
  const workspaceIds = workspaceMigrations.map((migration) => migration.id);
  assert.equal(new Set(workspaceIds).size, workspaceIds.length);
  assert.equal(workspaceIds.some((id) => migrations.some((migration) => migration.id === id)), false);
  assert.deepEqual(workspaceIds, ["ws-2026-12-16-initial"]);
});

test("S8 opens from service main checkout and linked worktree", () => {
  const fixture = makeWorkspaceFixture();
  plantWorkspace(fixture.workspace);
  writeWorkspaceLink(fixture.services.api, fixture.workspace);
  const linkedDir = join(fixture.root, "linked-api");
  fixture.git(fixture.services.api, "worktree", "add", "-q", "-b", "store-s8-linked", linkedDir, "HEAD");
  assert.equal(statSync(join(linkedDir, ".git")).isFile(), true);
  assert.equal(existsSync(join(linkedDir, ".maestro", "workspace.link")), false);
  const warnings: string[] = [];
  const fromMain = openWorkspaceStore(fixture.services.api, (message) => warnings.push(message));
  const fromWorktree = openWorkspaceStore(linkedDir, (message) => warnings.push(message));
  assert.ok(fromMain);
  assert.ok(fromWorktree);
  try {
    fromMain!.insertProject({ id: "shared", branch: "project/shared", services: [], archiveState: "active" });
    assert.equal(fromWorktree!.getProject("shared")?.branch, "project/shared");
  } finally { fromMain!.close(); fromWorktree!.close(); }
  assert.deepEqual(warnings, []);
});

test("S9 absent link quietly returns undefined", () => {
  const fixture = makeWorkspaceFixture();
  const warnings: string[] = [];
  assert.equal(openWorkspaceStore(fixture.services.worker, (message) => warnings.push(message)), undefined);
  assert.deepEqual(warnings, []);
  assert.equal(existsSync(join(fixture.services.worker, ".maestro", "maestro.db")), false);
  assert.equal(existsSync(join(fixture.workspace, ".maestro", "maestro.db")), false);
});

test("S10 missing and non-workspace link targets warn without creating DB", () => {
  {
    const fixture = makeWorkspaceFixture();
    const missing = join(fixture.root, "missing-workspace");
    writeWorkspaceLink(fixture.services.api, missing);
    const warnings: string[] = [];
    assert.equal(openWorkspaceStore(fixture.services.api, (message) => warnings.push(message)), undefined);
    assert.deepEqual(warnings, [`workspace link ${fixture.services.api} -> ${missing} does not resolve to a committed workspace; falling back to local behavior`]);
    assert.equal(existsSync(missing), false);
    assert.equal(existsSync(join(fixture.services.api, ".maestro", "maestro.db")), false);
  }
  {
    const fixture = makeWorkspaceFixture();
    const other = join(fixture.root, "other-repo");
    mkdirSync(other, { recursive: true });
    initRepo(other);
    writeWorkspaceLink(fixture.services.api, other);
    const warnings: string[] = [];
    assert.equal(openWorkspaceStore(fixture.services.api, (message) => warnings.push(message)), undefined);
    assert.deepEqual(warnings, [`workspace link ${fixture.services.api} -> ${other} does not resolve to a committed workspace; falling back to local behavior`]);
    assert.equal(existsSync(join(other, ".maestro", "maestro.db")), false);
  }
});

test("S11 main opener rejects non-workspace checkout", () => {
  const fixture = makeWorkspaceFixture();
  assert.throws(() => openWorkspaceMainStore(fixture.services.worker), (error: unknown) => {
    assert.ok(error instanceof ConfigError);
    assert.match((error as Error).message, /no \.maestro\/workspace\.yml/);
    return true;
  });
  assert.equal(existsSync(join(fixture.services.worker, ".maestro", "maestro.db")), false);
});

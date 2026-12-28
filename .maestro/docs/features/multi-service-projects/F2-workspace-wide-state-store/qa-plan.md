# QA Plan: Workspace-wide state store
**Status:** Approved
**Feature:** F2 Workspace-wide state store (#487)
**PRD:** .maestro/docs/prd/2026-12-16-multi-service-projects.md@10796ba

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | After a successful `commit()` on the workspace fixture, `.maestro/maestro.db` exists at the workspace main checkout and opens with the workspace migration list. | AC1 | automated | n | `test/multirepo/commit.test.ts` — workspace DB is created after workspace commit |
| S2 | Force the workspace git commit to fail; `commit()` fails and no `.maestro/maestro.db` is created. | AC1 | automated | n | `test/multirepo/commit.test.ts` — failed commit leaves no workspace DB |
| S3 | `commit()` adds `.maestro/maestro.db*` to the workspace `.gitignore` before staging, includes that line in the same commit as `workspace.yml`, and leaves `git status --porcelain` empty. | AC1 | automated | n | `test/multirepo/commit.test.ts` — DB ignore committed and workspace tree clean |
| S4 | Repeating `commit()` on an unchanged plan creates no extra workspace commit, retains the same DB and schema, and a later `detect()` still returns the expected services and diff without replacing or deleting the DB. | AC1 | automated | n | `test/multirepo/commit.test.ts` — repeated commit and re-detect preserve workspace DB |
| S5 | A newly opened workspace store has exactly the nine architecture-defined tables: `projects`, `admission_queue`, `ports`, `workspace_task_trees`, `workspace_tasks`, `workspace_task_deps`, `workspace_task_events`, `workspace_task_cursors`, and `stacks`. Verify `ports` has primary key `(repo, branch, service)` and rejects a duplicate key; verify `admission_queue.state` rejects values outside `queued`, `granted`, and `released`. | AC2 | automated | n | `test/multirepo/store.test.ts` — initial schema tables and key constraints |
| S6 | Open service and workspace databases side by side: service tables are absent from the workspace DB, and all workspace-only tables are absent from the service DB. | AC1 | automated | n | `test/multirepo/store.test.ts` — service and workspace schemas remain separate |
| S7 | Every `workspaceMigrations` id is unique within that list and disjoint from every id in `src/store/migrations.ts`. | AC1 | automated | n | `test/multirepo/store.test.ts` — workspace migration ids are separate |
| S8 | `openWorkspaceStore(cwd)` called from a service main checkout with its own `.maestro/workspace.link` opens the linked workspace DB; calling it from a linked worktree resolves that service's main checkout first and opens the same DB. | AC3 | automated | n | `test/multirepo/store.test.ts` — opens from service main checkout and linked worktree |
| S9 | With no service link file, `openWorkspaceStore(cwd)` returns `undefined`, emits no warning, and does not create a workspace DB or search another checkout. | AC3 | automated | n | `test/multirepo/store.test.ts` — absent link quietly returns undefined |
| S10 | A service link that points to a nonexistent target, or to an existing repo with no `.maestro/workspace.yml`, returns `undefined` with one warning and creates no `.maestro/maestro.db` in the target. | AC3 | automated | n | `test/multirepo/store.test.ts` — missing and non-workspace link targets warn without creating DB |
| S11 | Calling `openWorkspaceMainStore()` on a checkout without `.maestro/workspace.yml` throws `ConfigError` and creates no database file. | AC3 | automated | n | `test/multirepo/store.test.ts` — main opener rejects non-workspace checkout |
| S12 | Extracting `openDatabase()` preserves existing `openStore()` behavior: service migrations and service accessors still work, and the existing SQLite store regression suite passes. | AC1 | automated | n | `test/store/sqlite.test.ts` — existing `openStore` behavior; `test/store/migrations.test.ts` — service migrations remain unchanged |
| S13 | MCP daemon project-context resolution remains bound to the caller's own repo: assert the context-resolution regression through a daemon test, and assert the F2 diff does not change `src/mcp/daemon.ts`. | AC4 | automated | n | `test/mcp/daemon.test.ts` — caller repo context resolution; `test/multirepo/store.test.ts` — daemon source remains unchanged |

## Risk areas

- `commit()` must only open/create the database after the workspace git commit succeeds. A failure-path assertion should fail the git commit itself and inspect the filesystem, rather than merely mocking the store opener.
- The fixture's workspace `.gitignore` begins with `services/`; the DB ignore assertion must also verify the new exact line and commit contents, rather than treating the existing ignore entry as evidence.
- Schema checks should inspect SQLite constraints through behavior as well as table names. In particular, reject invalid admission states and duplicate `(repo, branch, service)` port keys.
- Service worktrees use a `.git` file and need to resolve to their main checkout before reading the link. Test both a main checkout and a linked worktree, including the target path actually used for the DB.
- A present link can point to a valid but unrelated repo. Require `.maestro/workspace.yml` before opening the store so that this case warns and does not create a DB in the wrong checkout.
- The MCP daemon scenario is an architectural invariant as well as a runtime behavior. Keep a regression assertion on caller-repo resolution; the source-diff check supplements but does not replace it.

### Seed data and fixtures

Use `makeWorkspaceFixture()` from `test/helpers/workspace-fixture.ts` for isolated temporary workspace and service checkouts. Each automated test should create a fresh fixture and clean it through the existing temp-dir lifecycle. Add a linked service worktree from the fixture for S8; create a second ordinary repo without `workspace.yml` for S10. No persistent seed records are required.

### Accounts

None. Tests use local temporary git repositories and never access a hosted account.

### Flags and config

None. Use injected warning collection where available; do not depend on process-global environment configuration.

### Services

No services or ports are started. Tests use temporary files, SQLite, and local git only; no model CLI or multiplexer is invoked.

### Stubs and reset

No external stubs are needed. Use the existing test git helpers and fresh temporary fixture directories per test. Reset is automatic with the test temp-dir cleanup.

### Setup command

The automated tests build and reset their own fixtures; this idempotent targeted command runs the relevant regression coverage:

```sh
npm run test:file -- test/multirepo/commit.test.ts test/multirepo/store.test.ts test/store/sqlite.test.ts test/store/migrations.test.ts test/mcp/daemon.test.ts
```

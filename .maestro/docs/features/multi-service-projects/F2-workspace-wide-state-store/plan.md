# Plan: Workspace-wide state store

**Status:** Approved
**Feature:** F2 Workspace-wide state store (#487)
**PRD:** .maestro/docs/prd/2026-12-16-multi-service-projects.md@10796ba
**Architecture:** .maestro/docs/features/multi-service-projects/F2-workspace-wide-state-store/architecture.md@4ed1533
**QA plan:** .maestro/docs/features/multi-service-projects/F2-workspace-wide-state-store/qa-plan.md@0dceecc

No `ux.md`. Architecture marks this feature `User-visible: no`. Every scenario in the QA plan is automated and none are user-facing, so there is no sign-off sheet.

## Global constraints

- Node `>=24.16`, ESM (`"type": "module"`). Erasable TypeScript only: no `enum`, no `namespace`, no parameter properties. Relative imports end in `.ts`. Runtime dependencies stay `yaml`, `zod`, `@modelcontextprotocol/server`; dev dependencies stay `typescript`, `@types/node`. No native modules, no new dependency. `node:sqlite` is the existing built-in, not a new package.
- Only `src/config/` and `src/runner/` read `process.env` (`src/runtimes/opencode-plugin/` may, as an out-of-process entry point). Nothing this feature adds in `src/store/sqlite.ts` or `src/multirepo/` reads `process.env`. `openWorkspaceStore`'s warning sink is the `(message: string) => void` argument from architecture.md, defaulting to `console.warn`. Tests that need git pass an explicit `env` argument or use `makeWorkspaceFixture()`'s `git` helper. They never pass the test runner's `process.env` wholesale, and they never call a real model CLI, GitHub, cmux, or herdr. Never pass `--dangerously-bypass-approvals-and-sandbox`, `bypassPermissions`, or `danger-full-access`.
- Migrations in `src/store/migrations.ts` are append-only `{ id, sql }` entries: never edit, reorder, remove, or reuse an id. `workspaceMigrations` in `src/multirepo/workspace-migrations.ts` is a second list with the same rule. This plan adds exactly one entry there, `ws-2026-12-16-initial`. No task edits `src/store/migrations.ts`.
- Work test first. Task 1 writes the failing tests before any production change. Later tasks make those tests pass and must not weaken or delete an assertion Task 1 wrote. A test must fail for a missing module, a missing export, or a wrong behavior, never a syntax error. Task 1 runs its files and reads the output before finishing.
- Do not edit `architecture.md`, `qa-plan.md`, the PRD, `src/mcp/daemon.ts`, `src/store/migrations.ts`, `src/multirepo/schema.ts`, `src/multirepo/detect.ts`, or `test/helpers/workspace-fixture.ts`. Sibling branch `feat/497-stack-recipe-detection` (F11) also edits `src/multirepo/schema.ts`, `src/multirepo/detect.ts`, `src/multirepo/commit.ts`, and `test/helpers/workspace-fixture.ts`. This slice stays out of those files except the `commit.ts` edits Task 4 lists, which stay limited to the gitignore line, the rollback condition that covers that line, and the post-commit open/close.
- Reuse, do not reinvent: `migrate`, `retryBusy`, and the WAL / `synchronous=NORMAL` / `busy_timeout` sequence in `src/store/sqlite.ts`; `findMainCheckout` from `src/config/checkout.ts`; `readWorkspaceLink` from `src/multirepo/link.ts`; `ensureGitignored` from `src/multirepo/gitignore.ts`; `ConfigError` from `src/config/schema.ts`. The only fixture is `makeWorkspaceFixture()` from `test/helpers/workspace-fixture.ts`. `openStore`'s signature, return type, and behavior stay as they are. `WorkspaceStore` is a separate type, built in `src/multirepo/store.ts`, and it has no service-table method.
- No seed data, throwaway accounts, flags, or services are needed. Tests create a fresh temporary fixture per case and rely on the existing temp-dir cleanup. Nothing starts a port, a model CLI, or a multiplexer. The setup command is the QA plan's targeted run, and it is idempotent:

  ```sh
  npm run test:file -- test/multirepo/commit.test.ts test/multirepo/store.test.ts test/store/sqlite.test.ts test/store/migrations.test.ts test/mcp/daemon.test.ts
  ```

- Run targeted tests with `npm run test:file -- <files>` (never bare `node --test`). After the last wave, `npm run test:quiet` must pass once. The controller runs that full suite under a CPU lease (`lease_acquire`) before the PR, and dispatches `qa` on the cheapest cloud tier to run it once more. Tasks in this plan do not run the full suite themselves.
- `Tier: pool` means omit a tier override so configured routing balances runtimes. Tasks that share a wave must be independent and have disjoint `Files` lists. This plan puts one task in each wave because each production task imports the previous task's export. The controller reviews each diff with `git diff` and the `reviewer` role before commit. Every commit message this plan's tasks produce ends with these two lines, copied verbatim:

  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_01AGSeFDjrSCgyhqAU2bpL7d
  ```

## Waves

Wave 1 is Task 1 alone. It writes the failing tests. Wave 2 is Task 2 alone: extracting `openDatabase()` is what Task 3 calls, and it must land before any workspace module imports it. Wave 3 is Task 3 alone: the workspace migration list and `WorkspaceStore` openers. Wave 4 is Task 4 alone: `commit()` calls `openWorkspaceMainStore`, so it waits until that function exists. No two tasks share a wave, so the file-disjoint rule holds even though later tasks are sequenced.

S13's "daemon.ts unchanged" half is not a test assertion. The reviewer runs `git diff main... -- src/mcp/daemon.ts` and expects an empty diff. Task 1 must not add a `store.test.ts` (or any other) assertion that reads `src/mcp/daemon.ts`. The caller-repo half already exists: `test/mcp/daemon.test.ts` test "S5 two project stores stay isolated and only changed config reloads and closes" loads context with `loadCtx(root)` for each `x-maestro-checkout` and asserts a write through checkout B stays out of checkout A's store. No `test/mcp/daemon*.test.ts` file mentions `workspace.link`. That existing test is the regression. Task 1 does not add another one. The daemon never reads a workspace link, and no task in this plan edits `src/mcp/daemon.ts`.

### Task 1. Write the failing tests for S1–S13

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/multirepo/store.test.ts, test/multirepo/commit.test.ts, test/store/sqlite.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13

Do not add or edit any file under `src/`. Do not edit `test/store/migrations.test.ts`, `test/helpers/workspace-fixture.ts`, or any `test/mcp/daemon*.test.ts` file. S13 is covered by leaving the existing daemon regression in place and by the review check named above, not by a new assertion.

`test/multirepo/store.test.ts` is new. Import `openWorkspaceStore`, `openWorkspaceMainStore`, and the row types from `src/multirepo/store.ts`, and `workspaceMigrations` from `src/multirepo/workspace-migrations.ts`, at the top of the file. Those modules do not exist yet, so the file fails to load with `Cannot find module`. That is the expected red. Also import `migrations` from `src/store/migrations.ts`, `openStore` from `src/store/sqlite.ts`, `ConfigError` from `src/config/schema.ts`, `writeWorkspaceLink` from `src/multirepo/link.ts`, and `makeWorkspaceFixture` from `test/helpers/workspace-fixture.ts`. Those modules exist. Write the tests against architecture.md's Interfaces and the accessor signatures in its schema decision (`insertProject`, `getProject`, `insertAdmissionClaim`, `listAdmissionQueue`, `insertPort`, `listPorts`, `insertStack`, `listStacks`, `close`, `tx`). Store tests must not call `commit()`. Plant `.maestro/workspace.yml` with `writeFileSync` (presence is the check; contents are not validated) and plant a link with `writeWorkspaceLink`. Each test gets its own `makeWorkspaceFixture()`.

- **S5, "initial schema tables and key constraints".** Write a `workspace.yml` and call `openWorkspaceMainStore(fixture.workspace)`. Close the handle. Open `.maestro/maestro.db` with `node:sqlite`'s `DatabaseSync`. User tables (`sqlite_master` where `type = 'table'` and `name` not like `sqlite_%`) are exactly `admission_queue`, `ports`, `projects`, `schema_migrations`, `stacks`, `workspace_task_cursors`, `workspace_task_deps`, `workspace_task_events`, `workspace_task_trees`, and `workspace_tasks`. `schema_migrations` is `migrate()`'s bookkeeping table, and the indexes `admission_queue_pending` and `workspace_tasks_tree` may exist. No other application table may. Then, on that connection, an `INSERT` of two `ports` rows with the same `(repo, branch, service)` throws a constraint error, and an `INSERT` into `admission_queue` with `state` outside `queued`, `granted`, and `released` throws a constraint error. Also round-trip one row through the accessors before closing: `insertProject` / `getProject` (camelCase `archiveState`, `services` as `string[]`), `insertAdmissionClaim` / `listAdmissionQueue` (state `queued`), `insertPort` / `listPorts`, and `insertStack` / `listStacks`.
- **S6, "service and workspace schemas remain separate".** `openStore` on `services/api/.maestro/maestro.db` and `openWorkspaceMainStore` on the fixture workspace, side by side. `runs`, `port_assignments`, and `tasks` are present in the service DB and absent from the workspace DB. The nine workspace tables from S5 are absent from the service DB. `schema_migrations` may exist in both files.
- **S7, "workspace migration ids are separate".** Every `workspaceMigrations` id is unique inside that array, every id is disjoint from every id in `migrations`, and the single id is `ws-2026-12-16-initial`. This test does not open a database.
- **S8, "opens from service main checkout and linked worktree".** Write `workspace.yml` at the fixture workspace and `writeWorkspaceLink(fixture.services.api, fixture.workspace)`. Add a worktree with `fixture.git(fixture.services.api, "worktree", "add", "-q", "-b", "store-s8-linked", linkedDir, "HEAD")`, the same shape as `test/multirepo/detect.test.ts`. Assert the worktree's `.git` is a file and that the worktree working tree has no `.maestro/workspace.link`. `openWorkspaceStore(fixture.services.api)` and `openWorkspaceStore(linkedDir)` both open the workspace DB: insert a project through one handle and read it back through the other. Pass a warn spy and assert it was not called.
- **S9, "absent link quietly returns undefined".** Call `openWorkspaceStore` on `fixture.services.worker` (no link file) with a warn spy. It returns `undefined`, the spy is not called, and no `.maestro/maestro.db` appears under the service checkout or the fixture workspace.
- **S10, "missing and non-workspace link targets warn without creating DB".** Two cases, each with its own fixture and its own warn spy. (a) Point `services/api`'s link at a path that does not exist. (b) Point it at a second repo created with `initRepo` from `test/helpers/git.ts` that has no `.maestro/workspace.yml`. Each call returns `undefined`, calls the spy once with `workspace link ${main} -> ${link} does not resolve to a committed workspace; falling back to local behavior`, and creates no `.maestro/maestro.db`. Case (a) does not create the missing target directory. Case (b) leaves the target repo without a database file.
- **S11, "main opener rejects non-workspace checkout".** `openWorkspaceMainStore(fixture.services.worker)` throws `ConfigError` (assert `instanceof`, and the message includes `no .maestro/workspace.yml`). No `.maestro/maestro.db` is created in that checkout.

`test/multirepo/commit.test.ts` already imports `commit`. Add four tests. Do not add a top-level import of `src/multirepo/store.ts` or `src/multirepo/workspace-migrations.ts`; that would stop the existing file from loading. Reuse the file's `env()` helper and the pre-commit hook pattern in the existing "git commit fails" test. Importing `migrations` from `src/store/migrations.ts` and `detect` from `src/multirepo/detect.ts` is fine; both exist. The new tests fail on assertions (the database or the gitignore line is absent), and every test already in the file stays green.

- **S1, "workspace DB is created after workspace commit".** `commit()` a plan that includes `services/api` and `services/web`, with `docsHome` at the fixture's `docs/` directory. `.maestro/maestro.db` exists at `fixture.workspace`. Open it with `DatabaseSync`, close it when done, and assert `schema_migrations` contains the literal id `ws-2026-12-16-initial` and contains no id from the service `migrations` array. The nine workspace table names from S5 are present.
- **S2, "failed commit leaves no workspace DB".** Install a `pre-commit` hook that exits 1, as the existing rollback test does. `commit()` throws. `.maestro/maestro.db`, `.maestro/maestro.db-wal`, and `.maestro/maestro.db-shm` do not exist. Do not change the existing rollback test.
- **S3, "DB ignore committed and workspace tree clean".** After a successful `commit()`, `git show HEAD:.gitignore` (via `fixture.git`) contains the exact line `.maestro/maestro.db*` in addition to the fixture's existing `services/` line. The line is in that commit, not only in the working tree. `fixture.git(fixture.workspace, "status", "--porcelain")` is empty. `CommitResult.gitignoreChanges` includes an entry whose `line` is `.maestro/maestro.db*` and whose `repo` matches the existing `services/` entry's `repo`, with `added: true` on this first run. The pre-existing `services/` line is not evidence for this scenario.
- **S4, "repeated commit and re-detect preserve workspace DB".** Commit once, record `git rev-parse HEAD` and the database file's inode, then commit the same plan again. HEAD is unchanged, the inode is unchanged, and `gitignoreChanges` reports the database line with `added: false`. `detect(fixture.workspace)` still lists `services/api` and `services/web`, does not list them under `diff.removed`, and leaves the database file in place.

`test/store/sqlite.test.ts`: add one test, **S12, "openDatabase preserves openStore behavior"**. Do not import `openDatabase` at the top of the file. A top-level import would make the existing tests fail to load. Inside this test, dynamically `import("../../src/store/sqlite.ts")` and take `openDatabase` from that module. Until Task 2 exports it, this test fails with a missing export and the rest of the file stays green. The test, once the export exists, opens one temporary database with `openDatabase(path)` and no migrations override and finds the service `runs` table; opens another with `openStore` and round-trips one run through the existing accessor (`insertRun` / `listRuns`); and opens a third with `openDatabase(path, { migrations: [{ id: "ws-test-only", sql: "CREATE TABLE ws_only (id INTEGER PRIMARY KEY)" }] })` and finds `ws_only` present and `runs` absent. That third case is what proves the override is real. `openStore` is still called with no migrations argument.

Run `npm run test:file -- test/multirepo/store.test.ts test/multirepo/commit.test.ts test/store/sqlite.test.ts` and read the output. Expected red: `store.test.ts` fails to load (`Cannot find module` for `src/multirepo/store.ts` or `workspace-migrations.ts`); the four new `commit.test.ts` tests fail on assertions; the new `sqlite.test.ts` test fails on a missing `openDatabase` export. Expected green: every test that was already in `commit.test.ts` and `sqlite.test.ts`. Do not write any file outside the three listed above.

### Task 2. Extract openDatabase() from openStore

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/store/sqlite.ts
**Covers:** S12

Extract `openDatabase` in `src/store/sqlite.ts` exactly as architecture.md's module-placement decision specifies: `OpenDatabaseOptions` is `{ openDeadlineMs?: number; migrations?: Migration[] }`, and `openDatabase(dbPath, opts)` runs the current open sequence (`DatabaseSync`, WAL, `synchronous=NORMAL`, `migrate` with `opts.migrations ?? migrations`, close-and-rethrow on failure, then `busy_timeout`) and returns the `DatabaseSync`. Do not duplicate that sequence. Do not change `migrate`, `retryBusy`, `isBusy`, `OPEN_DEADLINE_MS`, `BUSY_TIMEOUT_MS`, or `src/store/migrations.ts`.

`openStore(dbPath, opts)` keeps its current `OpenOptions` signature (`openDeadlineMs` only, no `migrations` field) and return type. It calls the extracted opener with `openDeadlineMs` and never a migrations override, then binds the existing `Store` methods as it does today, including nested `tx`.

Preserve `Store.unknownMigrations`. Today `openStore` assigns it from `migrate()`'s return value (`sqlite.ts` around the `unknownMigrations` local, returned on the `Store`). Architecture's snippet returns only a `DatabaseSync` and drops that array. Do not drop it. Share one private helper between `openDatabase` and `openStore` so `openDatabase`'s public return stays `DatabaseSync` and `openStore` still receives the exact array `migrate()` returned. `test/store/migrations.test.ts` asserts that field, including a `legacy-index-9` case, and must stay green without edits.

Do not edit any test. Run `npm run test:file -- test/store/sqlite.test.ts test/store/migrations.test.ts` and `npm run typecheck`. S12's new test and the existing sqlite and migrations suites must be green. `test/multirepo/store.test.ts` stays red (module not found). The four new `commit.test.ts` tests stay red. Do not touch them.

### Task 3. Workspace migration list and WorkspaceStore openers

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2
**Files:** src/multirepo/workspace-migrations.ts, src/multirepo/store.ts
**Covers:** S5, S6, S7, S8, S9, S10, S11, S13

Add `src/multirepo/workspace-migrations.ts` exporting `workspaceMigrations: Migration[]`, reusing the `Migration` type from `src/store/migrations.ts`. The array has one entry, id `ws-2026-12-16-initial`, whose `sql` is the nine `CREATE TABLE` statements and the two `CREATE INDEX` statements in architecture.md's schema decision, copied as written (`projects`, `admission_queue`, `ports`, `workspace_task_trees`, `workspace_tasks`, `workspace_task_deps`, `workspace_task_events`, `workspace_task_cursors`, `stacks`). Do not add a second migration. Do not edit `src/store/migrations.ts`. Ids stay prefixed `ws-2026-12-` so a search cannot confuse them with a service migration.

Add `src/multirepo/store.ts` with `openWorkspaceStore`, `openWorkspaceMainStore`, `ProjectRow`, `AdmissionQueueRow`, `WorkspacePortRow`, `WorkspaceStackRow`, and `WorkspaceStore`, matching architecture.md's Interfaces and the accessor block in the schema decision. `openDatabase(dbPath, { migrations: workspaceMigrations })` is the only way this module opens a database. Do not call `openStore`, and do not put a service-table method on `WorkspaceStore`.

`isWorkspaceCheckout` is `existsSync` of `<dir>/.maestro/workspace.yml` after `resolve`. `openWorkspaceStore(cwd, warn = console.warn)` calls `findMainCheckout(cwd)`, then `readWorkspaceLink` on that checkout only. No link returns `undefined` and does not call `warn`. A link whose target fails `isWorkspaceCheckout` calls `warn` once with `workspace link ${main} -> ${link} does not resolve to a committed workspace; falling back to local behavior` and returns `undefined`, creating no directory and no database. A valid link returns `openWorkspaceMainStore(link)`. `openWorkspaceMainStore` throws `ConfigError` with `no .maestro/workspace.yml` when the file is absent, and otherwise opens `<checkout>/.maestro/maestro.db`, builds the store, and returns it. `close()` closes the `DatabaseSync`. `tx()` is `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` around the callback, rolling back and rethrowing on failure, the same shape `migrate()` uses. It does not need `Store`'s nesting counter.

Accessors map snake_case columns to the camelCase fields on the row types. `services` is stored as a JSON string and returned as `string[]`. `insertProject` sets `created_at` and `updated_at`. `insertAdmissionClaim` inserts `state = 'queued'` and `version = 0` and returns the row. `insertStack` sets `started_at`. These accessors are enough to round-trip a row. Do not add claim/grant CAS, port allocation, task-tree helpers, or stack supervision. Those belong to F6, F7, F8, and F12.

Do not edit `src/mcp/daemon.ts`, `src/multirepo/commit.ts`, or any test. S13 is this task's constraint: the daemon file is untouched, and the existing caller-repo test still passes. Run `npm run test:file -- test/multirepo/store.test.ts test/mcp/daemon.test.ts` and `npm run typecheck`. S5–S11 must be green. The daemon file's existing tests, including "S5 two project stores stay isolated and only changed config reloads and closes", must still be green. The reviewer confirms S13's source half with `git diff main... -- src/mcp/daemon.ts` and expects no output. The four new `commit.test.ts` tests stay red. Do not touch them.

### Task 4. Create the workspace DB and gitignore line in commit()

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 3
**Files:** src/multirepo/commit.ts
**Covers:** S1, S2, S3, S4

Edit only `src/multirepo/commit.ts`. Do not edit `src/multirepo/schema.ts`, `src/multirepo/detect.ts`, `test/helpers/workspace-fixture.ts`, or any test.

Two additions inside `commit()`, in the order architecture.md's data flow describes.

1. Before the existing `git add` / `git commit` block, next to the current `ensureGitignored(workspaceAbs, "services/")` call, call `ensureGitignored(workspaceAbs, ".maestro/maestro.db*")` and append `{ repo: workspaceAbs, line: ".maestro/maestro.db*", added: dbGitignoreResult.added }` to `gitignoreChanges`. The snapshot of the previous `.gitignore` (`previousGitignore`, taken before either `ensureGitignored` call) stays where it is.
2. After the `try/catch` that assigns `commitSha`, and before the per-service link loop, call `openWorkspaceMainStore(workspaceAbs)` and `close()` the handle immediately. This line is outside the `try/catch`. A throw here propagates. Do not call `restoreWorkspaceFiles`. By this point `workspace.yml` is committed, so the opener's precondition holds. A second `commit()` of an unchanged plan still reaches this line; `migrate()` is a no-op and must not replace or delete the file.

`restoreWorkspaceFiles` today restores `.gitignore` only when `gitignoreResult.added` is true (`commit.ts`, the `services/` result). The fixture's `.gitignore` already contains `services/`, so that flag is false and a new `.maestro/maestro.db*` line would survive a failed commit. Widen the condition so the pre-call contents are restored when either `ensureGitignored` call added a line. One write of `previousGitignore` (or a delete when it was absent) covers both lines. Do not invent a per-line rollback and do not delete a database from the rollback path. The database is created only after `commitSha` is known, so a failed git commit never reaches that line. S2 and the existing "rolls back workspace.yml and .gitignore when the git commit fails" test both depend on this.

Do not take a migrations override into `commit()`, do not open the service store, and do not edit `src/mcp/daemon.ts`.

Run `npm run test:file -- test/multirepo/commit.test.ts` and `npm run typecheck`. S1–S4 must be green, and every pre-existing test in that file must still be green. Then run the setup command from Global constraints. All five files must be green. Do not edit any test. The reviewer runs `git diff main... -- src/mcp/daemon.ts` once more and expects no output.

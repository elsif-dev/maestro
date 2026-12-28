# Architecture: Workspace-wide state store
**Status:** Approved
**Feature:** F2 Workspace-wide state store (#487)
**PRD:** .maestro/docs/prd/2026-12-16-multi-service-projects.md@10796ba
**User-visible:** no — F2 only creates a `node:sqlite` file and its schema plus an opener function; nothing it adds is invoked from a skill, CLI flag, or MCP tool that a human drives directly in this feature. `workspace_commit`/`commit()` (F1, already shipped) is the only user-facing trigger that ends up calling into this module, and F1's own sign-off already covers that walkthrough. Every consumer that gives this store user-visible behavior (PRIME's watch loop, the admission queue, ports, task trees, stacks) is F3/F6/F7/F8/F12, out of scope here.

## Decisions

### Separate module, separate migration list, reusing an extracted `openDatabase()` — never a `Store`-typed handle
`src/store/sqlite.ts`'s `openStore(dbPath, opts)` (`sqlite.ts:381-394`) today does two things in one function: (1) open the file, apply the WAL/`synchronous=NORMAL`/`busy_timeout` PRAGMAs with `retryBusy`, and run `migrate(db)`; (2) bind a `Store`'s full set of service-table-specific methods (`ports.list`, `tasks.create`, `runs.*`, …) onto that `DatabaseSync` handle. Reusing `openStore` itself for the workspace DB — even with a `migrations` option swapped in — would still hand back something *typed* as `Store`, whose methods assume `port_assignments`, `tasks`, `runs`, etc. exist; calling any of them against the workspace DB would either throw at runtime (table doesn't exist) or, worse, silently succeed against a same-named-but-differently-shaped table if one is ever added on either side. That is exactly the cross-contamination `AGENTS.md`'s "wholly separate" rule is written to prevent, so `Store` must never be the return type for a workspace handle.

Step (1) above is extracted into its own exported function, `openDatabase`, in `src/store/sqlite.ts`:
```ts
export interface OpenDatabaseOptions {
  openDeadlineMs?: number;
  migrations?: Migration[]; // defaults to the existing service-store `migrations` list
}
export function openDatabase(dbPath: string, opts: OpenDatabaseOptions = {}): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  const deadline = Date.now() + (opts.openDeadlineMs ?? OPEN_DEADLINE_MS);
  try {
    retryBusy(db, () => db.exec("PRAGMA journal_mode = WAL"), deadline);
    retryBusy(db, () => db.exec("PRAGMA synchronous = NORMAL"), deadline);
    retryBusy(db, () => migrate(db, opts.migrations ?? migrations), deadline);
  } catch (e) {
    db.close();
    throw e;
  }
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  return db;
}
```
`openStore(dbPath, opts)` becomes a thin wrapper: it calls `openDatabase(dbPath, opts)` (passing through `openDeadlineMs`, never a `migrations` override) and then binds the existing `Store` methods onto the returned `DatabaseSync` exactly as it does today — so `openStore`'s own signature, return type and behavior are unchanged for every existing call site. This is a pure extraction: the PRAGMA sequence, `retryBusy`/`isBusy`, `OPEN_DEADLINE_MS`/`BUSY_TIMEOUT_MS` and `migrate()` itself move into `openDatabase` verbatim, with nothing re-implemented or duplicated.

`src/multirepo/workspace-migrations.ts` holds its own `Migration[]` constant, `workspaceMigrations`, with ids prefixed `ws-2026-12-...` so they can never collide with `src/store/migrations.ts`'s ids even though both lists share one `schema_migrations` table *per database file* — they never share a database file, so this is about readability and grep-ability (an id search immediately shows which schema it belongs to), not collision avoidance across files that can't collide anyway.

`src/multirepo/store.ts` calls `openDatabase(dbPath, { migrations: workspaceMigrations })` to get a raw `DatabaseSync`, then wraps it in its own `WorkspaceStore` object — `close()`, a `tx()` helper (a thin `BEGIN IMMEDIATE`/`COMMIT`/`ROLLBACK` wrapper around a callback, mirroring `migrate()`'s own transaction shape) and the minimal typed accessors this doc defines below — built entirely from this schema's nine tables, with no service-table method anywhere on it. `WorkspaceStore` and `Store` are now two independent interfaces, each built by its own module from its own `DatabaseSync` handle via the same shared `openDatabase` primitive; neither can be mistaken for the other at the type level or call either's methods against the wrong file's tables.

Rejected: writing a second, parallel open/PRAGMA/migrate function in `src/multirepo/` that duplicates this logic instead of extracting it. That would double the surface that has to stay correct for no behavioral difference, and risks the two copies drifting (e.g. a future WAL-tuning fix landing in one but not the other).

Rejected (the originally-drafted approach): widening `openStore` itself to accept a `migrations` option and returning its `Store`-typed result directly for the workspace DB. Flagged in controller review as breaking the "wholly separate" rule at the type level — `Store` binds methods for tables (`port_assignments`, `tasks`, `runs`, …) that don't exist in the workspace DB, so a workspace handle typed as `Store` would expose operations that either throw at runtime or risk silently touching the wrong schema if a same-named table is ever added on either side.

Rejected: appending workspace tables into `src/store/migrations.ts`'s own list. The PRD (F2 AC1) and `AGENTS.md` both require the workspace schema to be wholly separate so a workspace-only table can never appear in a service's own store and vice versa; one shared migration list could not guarantee that separation as the two schemas evolve independently (F6/F7/F8/F12 only ever touch the workspace list, never the service one).

### `openWorkspaceStore(cwd)`: link-resolved, valid only when the target has a `workspace.yml`
A link whose target directory exists and is a git checkout but was never actually committed as a workspace (F1's `commit()` never ran there, or the directory is an unrelated repo someone pointed a link at by hand) is the "exists but its target is missing or isn't a workspace" case the task calls out — and the fix is to check for the one file that `commit()` is the sole writer of: `.maestro/workspace.yml` (F1, `commit.ts`'s `workspaceYmlPath`). Checking for that file rather than merely a `.git` marker is what keeps `openWorkspaceMainStore`/`openWorkspaceStore` from ever creating a `maestro.db` inside a repo that isn't actually a workspace.
```ts
function isWorkspaceCheckout(dir: string): boolean {
  return existsSync(join(resolve(dir), ".maestro", "workspace.yml"));
}

export function openWorkspaceStore(cwd: string, warn: (message: string) => void = defaultWarn): WorkspaceStore | undefined {
  const main = findMainCheckout(cwd);              // src/config/checkout.ts:5-23
  const link = readWorkspaceLink(main);             // src/multirepo/link.ts
  if (link === undefined) return undefined;          // no link file: not part of any workspace, quietly
  if (!isWorkspaceCheckout(link)) {                   // link target missing, not a git checkout, or has no workspace.yml
    warn(`workspace link ${main} -> ${link} does not resolve to a committed workspace; falling back to local behavior`);
    return undefined;
  }
  return openWorkspaceMainStore(link);                // valid link: open (creating/migrating if this is the first touch since F1's commit) and return it
}

export function openWorkspaceMainStore(workspaceMainCheckout: string): WorkspaceStore {
  const abs = resolve(workspaceMainCheckout);
  if (!isWorkspaceCheckout(abs)) {
    throw new ConfigError([`${abs}: no .maestro/workspace.yml; run /maestro:configure to commit it as a workspace first`]);
  }
  const dbPath = join(abs, ".maestro", "maestro.db");
  const db = openDatabase(dbPath, { migrations: workspaceMigrations });
  return buildWorkspaceStore(db); // close(), tx(), and the minimal typed accessors below
}
```
`openWorkspaceStore` never searches anywhere except `findMainCheckout(cwd)` → that checkout's own `.maestro/workspace.link` (reusing F1's `readWorkspaceLink`, which already implements "never searches elsewhere") — matching the PRD's F2 AC3 verbatim. Once a link is confirmed to point at a real, committed workspace, `openWorkspaceMainStore` opens (creating and migrating on first touch if nothing has opened this workspace's store yet) the DB there — so a workspace whose `commit()` ran before F2 shipped, or whose `maestro.db` was deleted by hand, still gets a working store lazily on the next call, with no separate "initialize" step required. A link that resolves to a real git checkout but has no `workspace.yml` is treated exactly like a missing link (`undefined`), but with a `warn()` call first — this doc reuses whatever warning sink F1 already has available to its core functions, i.e. a plain `console.warn`-backed default, overridable by the caller as a `(message: string) => void` argument so `src/multirepo/*` stays `process.env`/global-free (mirroring F7's own PRD wording: "falls back to its own local, per-repo allocation and warns that the linked workspace is missing"). This check is proportionate rather than exhaustive: it does not re-run `assertWorkspaceShape` (F1, `commit.ts:90-107`, a write-time validation for `commit()` itself, e.g. the `*-workspace` basename convention) or validate `workspace.yml`'s contents against `WorkspaceConfigSchema` — "has a `workspace.yml` file" is the cheap, reliable signal that `commit()` actually ran here at least once, which is all a read-time store-open needs to know.

`openWorkspaceMainStore` is the second opener the task calls for: PRIME and setup run *at* the workspace main checkout, which carries no link file of its own (only *services* get linked, per F1) — so `openWorkspaceStore` would incorrectly return `undefined` if called from there. `openWorkspaceMainStore` takes the workspace main checkout directly and skips link resolution, but applies the same `workspace.yml` precondition — called directly (not through a link) it has no "fall back quietly" option, so a missing `workspace.yml` is a caller error and it throws `ConfigError` (the same error type `findCheckouts` already throws for "not inside a git checkout", `src/config/checkout.ts:3,20`) rather than silently creating a DB somewhere that was never committed as a workspace. F3's PRIME bootstrap and `commit()`'s own creation hook (below) both call this one, not `openWorkspaceStore`; `commit()`'s own call happens only after `workspace.yml` has just been written and committed, so the precondition is already satisfied by construction.

Rejected: one function with an `isWorkspaceRoot` boolean flag. Two named functions with different, non-overlapping failure semantics (quiet `undefined` vs. a store that always opens or throws) are clearer at every call site than a shared signature whose behavior silently pivots on a caller-supplied flag.

Rejected: checking only `isValidGitMarker(join(link, ".git"))` (the originally-drafted approach) instead of `workspace.yml`'s presence. A `.git`-only check passes for *any* git checkout a link happens to point at, workspace or not, which is exactly the "wrong-but-present target" gap controller review flagged — it would let `openWorkspaceMainStore` create a `maestro.db` inside an unrelated repo. Checking for `workspace.yml` costs one more `existsSync` and closes that gap outright, since `workspace.yml` only exists where F1's `commit()` actually ran.

### Idempotent creation hook inside `commit()`: gitignore line committed with `workspace.yml`, the DB itself created after
`src/multirepo/commit.ts`'s `commit()` gains two new steps. The `.gitignore` line for `.maestro/maestro.db*` is added **before** the existing `git add`/`git commit --only -- workspace.yml .gitignore` block, in the same place `services/`'s own gitignore entry is already added (`commit.ts`, just before the staged-changes check and `git add`):
```ts
const gitignoreResult = ensureGitignored(workspaceAbs, "services/");
const dbGitignoreResult = ensureGitignored(workspaceAbs, ".maestro/maestro.db*"); // NEW — added alongside services/, before the commit below
const gitignoreChanges: CommitResult["gitignoreChanges"] = [
  { repo: workspaceAbs, line: "services/", added: gitignoreResult.added },
  { repo: workspaceAbs, line: ".maestro/maestro.db*", added: dbGitignoreResult.added }, // NEW
];
// ...unchanged staged-changes check, git add, git commit --only -- workspaceYmlPath gitignorePath, rev-parse HEAD...
```
A `.gitignore` line needs no DB to exist — it is just text — so there is no ordering conflict with creating the DB itself only after the commit succeeds (next paragraph). This also means `commit()`'s existing rollback path, `restoreWorkspaceFiles` (`commit.ts:226-245`), already covers it for free: that function restores `.gitignore` to exactly its pre-call content (or deletes it if it didn't exist before) whenever the git commit fails, and it already treats the whole `.gitignore` file as one unit rather than per-line, so a failed commit leaves no trace of either the `services/` or `.maestro/maestro.db*` addition. The workspace main checkout is no longer left dirty immediately after a successful `/maestro:configure` run the way an uncommitted gitignore edit would leave it.

After the git commit succeeds (`commitSha` is known), `commit()` still creates the DB itself, exactly as before:
```ts
openWorkspaceMainStore(workspaceAbs); // creates/migrates .maestro/maestro.db; closed immediately, no handle kept
```
`openWorkspaceMainStore` is reused rather than re-implemented: it already creates the file, applies every workspace migration via `migrate()` (through `openDatabase`), and is the same function every other consumer uses to open the same DB — there is exactly one code path that knows how to produce a valid `maestro.db` at this path. The returned `WorkspaceStore`'s underlying `DatabaseSync` handle is closed right away (`store.close()`); `commit()` is a one-shot CLI/MCP call, not a long-lived process, so holding the handle across the rest of `commit()` would outlive any use for it.

**Why the DB itself is still created after the git commit, not before:** `commit()`'s existing rollback path (`restoreWorkspaceFiles`, `commit.ts:226-245`) reverts `workspace.yml` and `.gitignore` content but has no equivalent "delete the half-created DB" step. Creating the store *before* the git commit and having the git commit then fail would leave an orphaned `maestro.db` with no corresponding `workspace.yml` commit — exactly the scenario the task calls out to avoid. Creating it *after* the git commit succeeds means a failed commit (caught by the existing try/catch around `git add`/`git commit`/`rev-parse`) never reaches the store-creation line at all, so there is nothing to roll back on that path.

**Why the `.gitignore` line is different:** unlike the DB file itself, a `.gitignore` *line* needs nothing else to exist first — it's added, staged and committed in the same block that already handles `services/`, landing in the exact same commit as `workspace.yml`, so a successful `/maestro:configure` run leaves the workspace main checkout clean (no uncommitted `.gitignore` edit) immediately afterward. This is unlike F1's per-service `.maestro/workspace.link` gitignore entries (`commit.ts:276-277`), which are deliberately left uncommitted in *service* repos because `commit()` never runs `git commit` inside a service checkout at all (see F1's own Rejected note on that point) — the workspace repo's own `.gitignore`, by contrast, is already the repo `commit()` is committing to, so there's no reason to leave this one line behind for the human to commit separately.

**Re-running `commit()` is idempotent:** `openWorkspaceMainStore` on a second run opens the same file, `migrate()` is a no-op over an already-fully-applied schema (`sqlite.ts:281-284`), and `ensureGitignored` is a no-op once either line already exists (`gitignore.ts:7`) — so a second `commit()` run produces no new commit at all when nothing changed, exactly as the unchanged `workspace.yml`/`services/` idempotence already works today. **Re-detect survives:** nothing in F1's `detect()`/diff logic touches `.maestro/maestro.db` at all — it is gitignored, so it is invisible to every git-based check `detect()` performs, and no migration or table in this doc's schema is ever read or written by `detect()`/`commit()` beyond this one creation call. The project-registry, admission-queue, ports, task-tree and stack rows this store defines are additive content that detection's re-run (adding/removing services under `services/`) never needs to touch or reconcile; a project or stack row referencing a service path that re-detect later removes from `workspace.yml` is a cross-cutting concern for whichever of F3/F7/F12 reads that row, not something F2's schema or F1's `commit()` resolves today — noted under Risks.

Rejected: creating the store as its own separate setup step the skill calls explicitly (e.g. a `workspace_store_init` MCP tool triggered by the skill after `workspace_commit` succeeds). That would add a second user-visible step to F1's already-approved, already-signed-off walkthrough for a single feature that only needs the DB to exist by the time *any* workspace-aware tool first calls `openWorkspaceStore`/`openWorkspaceMainStore` — and since both openers already call `openDatabase`, which already creates-and-migrates a missing file on first open (this is exactly how the *service* store already behaves today), the store would get created lazily on first real use regardless. Doing it explicitly inside `commit()` instead means the DB exists and the `.gitignore` entry is already committed and visible in the commit summary at setup time, rather than silently appearing the first time PRIME or a service lead happens to touch it — which is more honest about what `commit()` actually leaves on disk, and keeps "did setup finish cleanly" answerable from one `CommitResult` rather than two.

Rejected (the originally-drafted approach): leaving the `.maestro/maestro.db*` gitignore line uncommitted, like the per-service link-file entries. Flagged in controller review as leaving the workspace main checkout dirty immediately after setup for no reason — the line needs no DB to exist, F1 already deliberately commits the workspace's own `.gitignore` in the same `commit()` call, and the existing rollback already restores `.gitignore` wholesale on a failed commit, so there is no rollback-safety argument (unlike the DB file itself) for leaving it uncommitted.

### Schema: five table groups (nine `CREATE TABLE` statements), one migration, CAS-friendly admission queue and ports
All nine tables below — grouped into the five areas the task names: project registry, controller admission queue, ports, workspace task trees, and workspace stacks — ship in a single migration, `ws-2026-12-16-initial`, in `workspace-migrations.ts`. One migration is enough because nothing here needs independent versioning yet — a later migration only needs to append, never touch this one, per the append-only rule.

```sql
-- Project registry: one row per project `start_work` creates (F4).
CREATE TABLE projects (
  id                  TEXT PRIMARY KEY,
  branch              TEXT NOT NULL UNIQUE,
  services             TEXT NOT NULL,              -- JSON string[] of service paths, proposed/confirmed by the project lead (F4)
  dependency_order     TEXT,                        -- JSON string[] snapshot of the contract's providers-first order (F5); NULL until pinned
  contract_path        TEXT,                        -- absolute path to contract.md in the docs home (F5); NULL until drafted
  landing_cursor       TEXT,                        -- service path the landing cursor currently points at (F10); NULL until landing starts
  archive_state        TEXT NOT NULL DEFAULT 'active' CHECK (archive_state IN ('active', 'archived')),
  branch_collision     TEXT,                        -- JSON {service, detail} report (F8/F9), NULL when none
  worktree             TEXT,                        -- project worktree's absolute path, for PRIME's removal step (F4)
  lead_session         TEXT,                        -- project lead's current ListAgents-recoverable session id (F8's stale-name fallback)
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);

-- Controller admission queue: one row per claim or wait (F6).
CREATE TABLE admission_queue (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  checkout    TEXT NOT NULL,
  role        TEXT NOT NULL,
  project_id  TEXT REFERENCES projects (id),        -- NULL for an ordinary, non-project member-repo controller
  state       TEXT NOT NULL CHECK (state IN ('queued', 'granted', 'released')),
  requested_at INTEGER NOT NULL,
  granted_at   INTEGER,
  released_at  INTEGER,
  version      INTEGER NOT NULL DEFAULT 0            -- CAS token: every state transition does `UPDATE ... WHERE id = ? AND version = ?` then bumps it
);
CREATE INDEX admission_queue_pending ON admission_queue (requested_at) WHERE state = 'queued';

-- Ports, keyed by (repo, branch, service), extending the service store's (branch, service) uniqueness with a repo axis (F7).
CREATE TABLE ports (
  repo        TEXT NOT NULL,
  branch      TEXT NOT NULL,
  service     TEXT NOT NULL,
  port        INTEGER NOT NULL,
  project_id  TEXT REFERENCES projects (id),         -- NULL for ordinary (non-project) member-repo work; scopes F7's cross-service discovery
  assigned_at INTEGER NOT NULL,
  PRIMARY KEY (repo, branch, service),
  UNIQUE (port)
);

-- Workspace task trees: one subtree per involved service, created on contract approval (F8). Mirrors
-- src/store/migrations.ts's task_trees/tasks/task_deps/task_events/task_cursors family, plus project_id.
CREATE TABLE workspace_task_trees (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects (id),
  title       TEXT NOT NULL,
  worktree    TEXT,
  issue_ref   TEXT,
  created_at  INTEGER NOT NULL,
  closed_at   INTEGER
);
CREATE TABLE workspace_tasks (
  id         TEXT PRIMARY KEY,
  tree_id    TEXT NOT NULL REFERENCES workspace_task_trees (id),
  parent_id  TEXT REFERENCES workspace_tasks (id),
  title      TEXT NOT NULL,
  body       TEXT,
  body_path  TEXT,
  state      TEXT NOT NULL CHECK (state IN ('open','in_progress','done','failed','cancelled')),
  assignee   TEXT,
  created_by TEXT NOT NULL,
  note       TEXT,
  note_by    TEXT,
  position   INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX workspace_tasks_tree ON workspace_tasks (tree_id, parent_id, position);
CREATE TABLE workspace_task_deps (
  task_id    TEXT NOT NULL REFERENCES workspace_tasks (id),
  depends_on TEXT NOT NULL REFERENCES workspace_tasks (id),
  PRIMARY KEY (task_id, depends_on)
);
CREATE TABLE workspace_task_events (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  tree_id    TEXT NOT NULL,
  task_id    TEXT,
  run_id     TEXT,
  actor      TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('created','claimed','state','note','edited','released','rebound','tree_closed')),
  from_state TEXT,
  to_state   TEXT,
  note       TEXT,
  at         INTEGER NOT NULL
);
CREATE TABLE workspace_task_cursors (
  consumer TEXT PRIMARY KEY,
  seq      INTEGER NOT NULL
);

-- Workspace stacks: one row per running or starting stack (F12).
CREATE TABLE stacks (
  repo            TEXT NOT NULL,
  branch          TEXT NOT NULL,
  service         TEXT NOT NULL,
  supervisor_pid  INTEGER NOT NULL,
  lease_id        INTEGER NOT NULL,
  last_active_at  INTEGER NOT NULL,
  started_at      INTEGER NOT NULL,
  PRIMARY KEY (repo, branch, service)
);
```

Naming choices explained:
- `projects`/`admission_queue`/`ports`/`stacks` (no `workspace_` prefix) versus `workspace_task_trees`/`workspace_tasks`/... (prefixed): the task-tree family's name would otherwise collide verbatim with the service store's own `task_trees`/`tasks`/`task_deps`/`task_events`/`task_cursors` tables — harmless across two different database *files*, but confusing in code and tests that may have both a `Store` and a workspace `Store` handle open side by side (F8 tests do, per the Supporting tasks table). `projects`, `admission_queue`, `ports` and `stacks` have no same-named counterpart in `src/store/migrations.ts` (the service store's own `ports` table is named `port_assignments`, not `ports` — see Reuse), so no prefix is needed there for readability, and the PRD/F3-F12 prose already calls these "the project registry," "the controller admission queue," "ports" and "workspace stack rows" without a `workspace_` prefix, so the table names track the PRD's own vocabulary where it's unambiguous and only prefix where it would otherwise clash.
- `ports.project_id` and `admission_queue.project_id` are both nullable `REFERENCES projects (id)`, not a required column, because F6 and F7 both explicitly describe "ordinary (non-project) member-repo" callers alongside project callers (PRD F6 AC1, F7 AC2) — the same table serves both, distinguished by whether `project_id` is set.
- `ports` adds a `repo` column the service store's `port_assignments` doesn't have, per the task's instruction ("mirroring `port_assignments` plus repo"); its primary key is `(repo, branch, service)` instead of `port_assignments`'s `(branch, service)`, since the workspace pool spans every member service's repo, not just one repo's own branches.
- `admission_queue.version` is this schema's CAS token, modeled on `merge_queue_lock`'s single-row optimistic pattern (`store/migrations.ts:268-273`) and `lease/db.ts`'s state+identity-column style (`lease/db.ts:48-58`): every transition (`queued`→`granted`, `granted`→`released`) is an `UPDATE admission_queue SET state = ?, version = version + 1, ... WHERE id = ? AND version = ?`, and a 0-row update means someone else already moved it — the same compare-and-swap shape `merge_queue_lock`'s heartbeat already uses, generalized to a per-row version instead of a singleton row because this queue has many concurrent rows, not one.
- No `CHECK` ties `admission_queue.granted_at`/`released_at` to `state` the way `lease/db.ts`'s schema does (`CHECK ((state='queued' AND granted_at IS NULL) OR ...)`) — deliberately omitted here because F6's actual grant/release code (not in scope for F2) is what will decide the exact transition rules; adding the CHECK now would bake in an invariant this doc can't yet fully justify without F6's design in hand. This is flagged under Risks.

Minimal typed accessors (only what's needed to prove the schema compiles, migrates, and holds a round-tripped row — F3/F6/F7/F8/F12 add real behavior and any further accessors they need):
```ts
// src/multirepo/store.ts
export type ProjectRow = { id: string; branch: string; services: string[]; archiveState: "active" | "archived"; createdAt: number; updatedAt: number };
export type AdmissionQueueRow = { id: number; checkout: string; role: string; projectId: string | null; state: "queued" | "granted" | "released"; requestedAt: number; version: number };
export type WorkspacePortRow = { repo: string; branch: string; service: string; port: number; projectId: string | null };
export type WorkspaceStackRow = { repo: string; branch: string; service: string; supervisorPid: number; leaseId: number; lastActiveAt: number };

export interface WorkspaceStore {
  close(): void;
  tx<T>(fn: () => T): T; // BEGIN IMMEDIATE / COMMIT / ROLLBACK wrapper, mirroring migrate()'s own transaction shape
  insertProject(row: Omit<ProjectRow, "createdAt" | "updatedAt">): void; // enough for tests to prove the table round-trips; F4 adds the real create path
  getProject(id: string): ProjectRow | undefined;
  insertAdmissionClaim(row: Pick<AdmissionQueueRow, "checkout" | "role" | "projectId">): AdmissionQueueRow; // F6 adds claim/grant/release/CAS logic
  listAdmissionQueue(): AdmissionQueueRow[];
  insertPort(row: WorkspacePortRow): void; // F7 adds allocation/discovery logic
  listPorts(repo?: string): WorkspacePortRow[];
  insertStack(row: Omit<WorkspaceStackRow, "startedAt">): void; // F12 adds supervisor/lease logic
  listStacks(): WorkspaceStackRow[];
}
function buildWorkspaceStore(db: DatabaseSync): WorkspaceStore { /* binds the methods above onto db; no service-table method anywhere */ }
```
`WorkspaceStore` is a wholly distinct interface from the service store's `Store` (`src/store/store.ts`), built by its own `buildWorkspaceStore` function in `src/multirepo/store.ts`, never by `openStore`. Both ultimately wrap a `DatabaseSync` obtained from the same shared `openDatabase` primitive (see the module-placement decision above), but `openStore` keeps building and returning `Store` exactly as it does today, and `buildWorkspaceStore` independently builds `WorkspaceStore` from the nine tables this doc defines — there is no shared return type, no shared builder, and no method that exists on both, so a workspace handle can never expose a service-table-specific operation (`ports.list`, `tasks.create`, etc., `store/store.ts:340-341` and friends) or vice versa, at the type level as well as at the schema level.

Rejected: a richer accessor surface now (CAS grant/release helpers for F6, port allocation for F7, task-tree helpers for F8, lease/supervisor bookkeeping for F12). The task is explicit that F2 only creates the store and schema; every one of those behaviors belongs to its own feature's own architecture doc, which can design its exact locking, retry and allocation semantics against a schema that's already settled rather than one F2 would otherwise have to half-guess.

## Reuse

- `migrate`, `retryBusy`/`isBusy`, `SCHEMA_VERSION_SENTINEL` and the WAL/`synchronous=NORMAL`/`busy_timeout` open sequence, all from `src/store/sqlite.ts:263-394` — extracted into the new, exported `openDatabase` alongside the existing `openStore`, which becomes a thin caller of it (see the module-placement decision above); none of this logic is duplicated or re-implemented.
- `findMainCheckout(cwd)` (`src/config/checkout.ts:5-23`) for resolving the calling repo's own main checkout before reading its link file — the exact function the PRD F2 AC3 names.
- `readWorkspaceLink` (`src/multirepo/link.ts`) from F1, unchanged, for resolving the link target; `isValidGitMarker` (`src/multirepo/git-marker.ts`) is not used — see the `openWorkspaceStore` decision above for why the `workspace.yml`-presence check replaces a plain `.git`-marker check.
- `ensureGitignored` (`src/multirepo/gitignore.ts`) from F1, unchanged, for the `.maestro/maestro.db*` line, called alongside the existing `services/` call rather than after.
- `ConfigError` (`src/config/schema.ts:87-91`), already used by `findCheckouts` (`src/config/checkout.ts:3,20`) for an analogous "caller asked for something that isn't there" case, reused by `openWorkspaceMainStore` for a missing `workspace.yml`.
- The `merge_queue`/`merge_queue_lock` CAS/heartbeat pattern (`src/store/migrations.ts:251-275`) and `lease/db.ts`'s state-machine `CHECK` style (`src/lease/db.ts:48-65`) as the template for `admission_queue`'s version column and state constraint, per the task.
- The `task_trees`/`tasks`/`task_deps`/`task_events`/`task_cursors` family (`src/store/migrations.ts:197-247`) as the structural template for `workspace_task_trees`/`workspace_tasks`/`workspace_task_deps`/`workspace_task_events`/`workspace_task_cursors`, plus the new `project_id` column, per the task.
- `port_assignments` (`src/store/migrations.ts:186-195`) as the structural template for `ports`, plus the new `repo` column, per the task.
- **None exist for:** a project-registry table (new concept, `projects`), a workspace stack-row table (new concept, `stacks`), or a second, parallel migration list/opener pointed at a different on-disk path from the same process — `src/store/sqlite.ts` has never before been asked to open two differently-schema'd databases in one codebase, so `workspace-migrations.ts` and the two openers in `src/multirepo/store.ts` are net new.

## Interfaces

```ts
// src/multirepo/workspace-migrations.ts
export const workspaceMigrations: Migration[]; // ids prefixed "ws-2026-12-..."; Migration type reused from src/store/migrations.ts

// src/multirepo/store.ts
export function openWorkspaceStore(cwd: string, warn?: (message: string) => void): WorkspaceStore | undefined;
export function openWorkspaceMainStore(workspaceMainCheckout: string): WorkspaceStore; // throws ConfigError when workspace.yml is absent
export type ProjectRow = { /* see Decisions */ };
export type AdmissionQueueRow = { /* see Decisions */ };
export type WorkspacePortRow = { /* see Decisions */ };
export type WorkspaceStackRow = { /* see Decisions */ };
export interface WorkspaceStore { /* see Decisions */ }

// src/store/sqlite.ts (additive: new exported function, openStore's own signature unchanged)
export interface OpenDatabaseOptions {
  openDeadlineMs?: number;
  migrations?: Migration[]; // defaults to the existing service-store `migrations` list
}
export function openDatabase(dbPath: string, opts?: OpenDatabaseOptions): DatabaseSync; // NEW: extracted open/PRAGMA/migrate sequence
export function openStore(dbPath: string, opts?: OpenOptions): Store; // unchanged signature and behavior; now calls openDatabase internally

// src/multirepo/commit.ts (two new steps inside the existing commit() body)
// — no new exported function; CommitResult.gitignoreChanges gains one more entry (".maestro/maestro.db*") for workspaceAbs,
//   added and committed alongside the existing "services/" entry, and the DB itself is still created after the git commit.
```
No new CLI subcommand or MCP tool: F2 ships no user-facing surface of its own (see the header's `User-visible: no`). `openWorkspaceStore`/`openWorkspaceMainStore` are called by `commit()` (this doc) and will be called by F3/F6/F7/F8/F12's own core functions from inside their own modules — none of that call-site wiring is part of this doc.

## Data flow

1. `/maestro:configure` runs against a workspace repo and calls `workspace_commit` (F1, unchanged entry point).
2. `commit()` additionally calls `ensureGitignored(workspaceAbs, ".maestro/maestro.db*")` alongside its existing `services/` call, before the staged-changes check, so both lines land in the same `git add`/`git commit --only -- workspace.yml .gitignore` block as `workspace.yml` itself (F1's existing commit step, now covering one more line).
3. `commit()`'s existing `workspace.yml` write + git commit proceeds exactly as before, now also committing the `.maestro/maestro.db*` gitignore line.
4. **New step, after the commit succeeds:** `commit()` calls `openWorkspaceMainStore(workspaceAbs)` — `workspace.yml` was just committed, so the precondition always holds here — which creates `.maestro/maestro.db` if absent and runs every not-yet-applied migration in `workspaceMigrations` via the shared `openDatabase`/`migrate()`; the returned handle is closed immediately.
5. `commit()` continues into its existing per-service link-file loop and returns `CommitResult` as before, now including the DB's committed gitignore entry.
6. Later, independently of `commit()`: any workspace-aware tool in a linked service repo calls `openWorkspaceStore(cwd)`. It resolves `findMainCheckout(cwd)`, reads that checkout's `.maestro/workspace.link`, and — only if the linked path has its own `.maestro/workspace.yml` — calls `openWorkspaceMainStore` on it, opening (and lazily creating/migrating, if nothing has touched this workspace's store yet) the same DB `commit()` already ensured exists. A tool running directly at the workspace main checkout (PRIME, F3's bootstrap) calls `openWorkspaceMainStore` on its own cwd instead, skipping link resolution but applying the same `workspace.yml` precondition.
7. Every workspace-aware tool from step 6 reads/writes rows in `projects`, `admission_queue`, `ports`, `workspace_task_trees`/`workspace_tasks`/..., or `stacks` — all defined by this doc's single migration — through whatever typed accessor its own feature (F3/F4/F6/F7/F8/F9/F10/F12) adds to `WorkspaceStore`.
8. The MCP daemon's own project-context resolution (`src/mcp/daemon.ts`) and the service `Store`/`src/store/migrations.ts` are never touched by any of the above; a workspace lookup is always an *additional* call a tool's own handler makes internally, never a substitute for how the daemon resolves `getCtx()` against the caller's own repo.

## Failure handling

- **No link file at all:** `openWorkspaceStore` returns `undefined` with no warning — this is the expected, common case for a repo that never joined a workspace (PRD F2 AC3, "falls back to its own local, single-repo behavior with no error").
- **Link file present, target path doesn't exist, isn't a git checkout, or has no `.maestro/workspace.yml`:** `openWorkspaceStore` returns `undefined` after calling the caller-supplied `warn()` (or a default `console.warn`-backed one) naming the link — the task's "per the PRD risks, fall back and warn" instruction, matching F7's identically-worded fallback for ports. This closes the "wrong-but-present target" gap directly: a link pointing at some other git repo that was never committed as a workspace (no `workspace.yml` there) is treated exactly like a missing link, with a warning, rather than silently creating a `maestro.db` inside an unrelated repo. It does **not** throw, since every consumer (F6/F7/F12) is documented to keep working locally in this case.
- **`openWorkspaceMainStore` called directly against a checkout with no `.maestro/workspace.yml`** (PRIME or setup pointed at the wrong directory, or a workspace `commit()` never actually ran there): throws `ConfigError`, since this entry point has no link file to quietly fall back from — a caller invoking it directly is explicitly claiming "this is a workspace main checkout," and a missing `workspace.yml` means that claim is false. `commit()`'s own call never hits this path, since it only calls `openWorkspaceMainStore` immediately after `workspace.yml`'s own commit succeeds.
- **Migration failure on an existing, partially-migrated `maestro.db`:** `migrate()`'s existing transactional behavior (`BEGIN IMMEDIATE` / rollback on any failing statement, `sqlite.ts:286-344`) applies unchanged via `openDatabase` — a failing workspace migration rolls back that migration's own statement and throws, leaving `schema_migrations` exactly as it was before the attempt, for either schema.
- **Concurrent `commit()` calls (two people running `/maestro:configure` against the same workspace at once):** still out of scope, per F1's own stated risk ("no lock around `commit()`'s workspace-repo commit"); `openWorkspaceMainStore`'s own `migrate()` call (via `openDatabase`) does take a `BEGIN IMMEDIATE` write lock on the DB for the duration of applying migrations, so two concurrent first-time `commit()` calls can't corrupt the schema itself (one's `migrate()` blocks or busy-retries against the other's), but nothing stops two concurrent `commit()` calls from otherwise racing on `workspace.yml`'s git commit exactly as F1 already documents.
- **`commit()`'s store-creation step itself throwing** (e.g. disk full, permissions): this doc deliberately does **not** wrap it in `commit()`'s existing `restoreWorkspaceFiles`/rollback machinery (`commit.ts:226-245`), because by the point it runs, `workspace.yml`'s own git commit (now including the `.maestro/maestro.db*` gitignore line) has already succeeded — there is nothing left to roll back to, and rolling back a successful git commit would contradict the "no orphan DB" ordering this doc chose specifically to avoid needing any rollback here. A throw here propagates as `commit()`'s own failure to the caller with `workspace.yml` already committed; a human re-running `commit()` with the same plan after fixing the underlying cause (e.g. freeing disk space) hits the idempotent no-op git-commit path (both gitignore lines already present, no new commit needed) and retries only the store-creation step, per the idempotence argument in Decisions.

## Risks

- **`admission_queue`'s CAS shape is provisional.** The `version` column and the deliberately-omitted `CHECK` tying `state` to `granted_at`/`released_at` are this doc's best guess at what F6's actual grant/release transitions will need; F6 may find it needs additional columns (e.g. a `priority` or `heartbeat_at` akin to `lease/db.ts`'s own richer schema) that this migration doesn't yet anticipate. Since migrations are append-only, F6 adding columns later is expected and safe, but the *initial* shape should be sanity-checked against F6's actual design before F6 starts building against it.
- **`ports.project_id`-scoped discovery (F7 AC4: "a service outside the project cannot be discovered this way even if it shares the workspace") depends on F7 writing every project-scoped port row with `project_id` set correctly.** This schema makes that possible (the column exists and is indexable) but enforces nothing — a bug in F7's own write path could leave `project_id` NULL for a project-scoped port and silently widen its visibility. Not addressable at the schema level without knowing F7's exact allocation call sites; flagged for F7's own test coverage.
- **Re-detect (F1) and this store's rows can drift.** As noted in Decisions, F1's `commit()` re-running after services are added/removed to `workspace.yml` never reconciles `projects.services`, `ports`, or `stacks` rows that mention a now-removed service path. This is out of scope for F2 (which only creates the store) and likely out of scope for F1 (which doesn't know this schema exists), so it's effectively an open question for whichever of F6/F7/F9/F12 first has to decide what "a project references a service workspace.yml no longer lists" means in practice — recommended as a question to raise explicitly when F9 (per-service worktrees) is designed, since F9 is the feature that actually opens worktrees against `projects.services`.
- **No lock around the workspace DB's own creation versus F1's `commit()` git-commit atomicity**, beyond `migrate()`'s own transactional guarantee — see Failure handling. Accepted for the same reason F1 already accepts an equivalent gap for `workspace.yml` itself: this is a one-time, human-driven setup step, not a concurrent hot path.

# Architecture: Workspace-wide state store
**Status:** Draft
**Feature:** F2 Workspace-wide state store (#487)
**PRD:** .maestro/docs/prd/2026-12-16-multi-service-projects.md@10796ba
**User-visible:** no — F2 only creates a `node:sqlite` file and its schema plus an opener function; nothing it adds is invoked from a skill, CLI flag, or MCP tool that a human drives directly in this feature. `workspace_commit`/`commit()` (F1, already shipped) is the only user-facing trigger that ends up calling into this module, and F1's own sign-off already covers that walkthrough. Every consumer that gives this store user-visible behavior (PRIME's watch loop, the admission queue, ports, task trees, stacks) is F3/F6/F7/F8/F12, out of scope here.

## Decisions

### Separate module, separate migration list, reusing `migrate()`
`src/multirepo/store.ts` exposes `openWorkspaceStore(cwd)` and `openWorkspaceMainStore(workspaceMainCheckout)`. Both resolve a workspace main checkout's absolute path and call `openStore(join(workspaceMainCheckout, ".maestro", "maestro.db"))` from `src/store/sqlite.ts:381-394`, but passing a **second, optional migrations list argument** — `openStore(dbPath, opts)` does not currently take one, so this decision requires widening its signature to `openStore(dbPath, opts?: OpenOptions & { migrations?: Migration[] })`, defaulting to the existing `migrations` from `src/store/migrations.ts` so every existing call site is unaffected. `migrate(db, list)` (`src/store/sqlite.ts:278`) already takes an explicit list; threading it through `openStore` is the only change needed to the service-store code path, and it is purely additive (a new optional field).

`src/multirepo/workspace-migrations.ts` holds its own `Migration[]` constant, `workspaceMigrations`, with ids prefixed `ws-2026-12-...` so they can never collide with `src/store/migrations.ts`'s ids even though both lists share one `schema_migrations` table *per database file* — they never share a database file, so this is about readability and grep-ability (an id search immediately shows which schema it belongs to), not collision avoidance across files that can't collide anyway. `openWorkspaceStore`/`openWorkspaceMainStore` call `openStore(dbPath, { migrations: workspaceMigrations })`.

Rejected: writing a second, parallel `openStore`-like function in `src/multirepo/` that duplicates WAL/synchronous/busy_timeout/`migrate()`-retry setup. That logic (`retryBusy`, `isBusy`, the open-time PRAGMA sequence, `OPEN_DEADLINE_MS`/`BUSY_TIMEOUT_MS`) is subtle concurrency-safety code already covered by the service store's own tests; forking it would double the surface that has to stay correct for no behavioral difference.

Rejected: appending workspace tables into `src/store/migrations.ts`'s own list. The PRD (F2 AC1) and `AGENTS.md` both require the workspace schema to be wholly separate so a workspace-only table can never appear in a service's own store and vice versa; one shared migration list could not guarantee that separation as the two schemas evolve independently (F6/F7/F8/F12 only ever touch the workspace list, never the service one).

### `openWorkspaceStore(cwd)`: link-resolved, returns `undefined` on no link, warns and falls back on a stale link
```ts
export function openWorkspaceStore(cwd: string): Store | undefined {
  const main = findMainCheckout(cwd);              // src/config/checkout.ts:5-23
  const link = readWorkspaceLink(main);             // src/multirepo/link.ts
  if (link === undefined) return undefined;          // no link file: not part of any workspace, quietly
  if (!isValidGitMarker(join(link, ".git"))) {        // link target missing or not a git checkout at all
    warn(`workspace link ${main} -> ${link} does not resolve to a workspace; falling back to local behavior`);
    return undefined;
  }
  return openWorkspaceMainStore(link);
}

export function openWorkspaceMainStore(workspaceMainCheckout: string): Store {
  const dbPath = join(resolve(workspaceMainCheckout), ".maestro", "maestro.db");
  return openStore(dbPath, { migrations: workspaceMigrations });
}
```
`openWorkspaceStore` never searches anywhere except `findMainCheckout(cwd)` → that checkout's own `.maestro/workspace.link` (reusing F1's `readWorkspaceLink`, which already implements "never searches elsewhere") — matching the PRD's F2 AC3 verbatim. A link pointing at a path whose `.git` marker doesn't validate (missing directory, or present but not a git checkout — reusing F1's `isValidGitMarker` from `src/multirepo/git-marker.ts`) is the "exists but its target is missing or isn't a workspace" case named in the task: it is treated exactly like no link at all (`undefined`), but with a `warn()` call first — this doc reuses whatever warning sink F1 already has available to its core functions, i.e. a plain `console.warn`-wrapped helper taking `(message: string) => void` as an argument so `src/multirepo/*` stays `process.env`/global-free (mirroring F7's own PRD wording: "falls back to its own local, per-repo allocation and warns that the linked workspace is missing"). It does **not** further check that the resolved path looks like a `*-workspace` directory or has a `services/` folder — `assertWorkspaceShape` (F1, `commit.ts:90-107`) is a write-time validation for `commit()`, not a read-time gate for every store open; a link that resolves to a git checkout but was, say, manually pointed at the wrong repo is a misconfiguration this doc does not attempt to detect beyond "does `.git` exist there," matching the proportionate effort PRD F7 itself describes for the analogous ports case.

`openWorkspaceMainStore` is the second opener the task calls for: PRIME and setup run *at* the workspace main checkout, which carries no link file of its own (only *services* get linked, per F1) — so `openWorkspaceStore` would incorrectly return `undefined` if called from there. `openWorkspaceMainStore` takes the workspace main checkout directly and skips link resolution entirely; F3's PRIME bootstrap and `commit()`'s own creation hook (below) both call this one, not `openWorkspaceStore`.

Rejected: one function with a `isWorkspaceRoot` boolean flag. Two named functions with different, non-overlapping failure semantics (quiet `undefined` vs. a store that always opens or throws) are clearer at every call site than a shared signature whose behavior silently pivots on a caller-supplied flag.

### Idempotent creation hook inside `commit()`, after the git commit, not before
`src/multirepo/commit.ts`'s `commit()` gains exactly one new step, inserted immediately after the existing git-commit block (after line ~263, where `commitSha` is already known) and before the per-service link-file loop:
```ts
openWorkspaceMainStore(workspaceAbs); // creates/migrates .maestro/maestro.db; closed immediately, no handle kept
const gi = ensureGitignored(workspaceAbs, ".maestro/maestro.db*");
gitignoreChanges.push({ repo: workspaceAbs, line: ".maestro/maestro.db*", added: gi.added });
```
`openWorkspaceMainStore` is reused rather than re-implemented: it already creates the file, applies every workspace migration via `migrate()`, and is the same function every other consumer uses to open the same DB — there is exactly one code path that knows how to produce a valid `maestro.db` at this path. The returned `Store`'s underlying `DatabaseSync` handle is closed right away (`store.close()` — see Reuse for where that method already exists on `Store`/`openStore`'s return value); `commit()` is a one-shot CLI/MCP call, not a long-lived process, so holding the handle across the rest of `commit()` would outlive any use for it.

**Why after, not before:** `commit()`'s existing rollback path (`restoreWorkspaceFiles`, `commit.ts:226-245`) only reverts `workspace.yml` and `.gitignore` content — it never deletes a file it didn't create, and it has no equivalent "delete the half-created DB" step. Creating the store *before* the git commit and having the git commit then fail would leave an orphaned `maestro.db` with no corresponding `workspace.yml` commit — exactly the scenario the task calls out to avoid. Creating it *after* the git commit succeeds means a failed commit (caught by the existing try/catch around `git add`/`git commit`/`rev-parse`) never reaches the store-creation line at all, so there is nothing to roll back on that path. The `.gitignore` entry for `maestro.db*` is **not** folded into the same `git commit --only -- workspace.yml .gitignore` call higher up in `commit()`, because at that point in the function the store (and therefore the certainty that a `.gitignore` entry is even needed) doesn't exist yet; instead it rides along as a second, independent `ensureGitignored` call appended to the same `gitignoreChanges` array the per-service loop already builds, and is committed together with everything else the **caller** is expected to commit as part of the same `/maestro:configure` session — see the sub-decision below on where that leaves the `.gitignore` commit.

**Where the `.gitignore` line lands:** `ensureGitignored(workspaceAbs, ".maestro/maestro.db*")` only writes the working-tree `.gitignore` file; it does not stage or commit it. This mirrors the existing per-service `.maestro/workspace.link` gitignore entries (`commit.ts:276-277`), which are also written but deliberately left uncommitted in *service* repos. For the *workspace* repo specifically, though, the workspace's own `.gitignore` **is** already staged-and-committed earlier in the same `commit()` call (the `workspaceYmlPath`/`gitignorePath` `git add` + `git commit --only` block at `commit.ts:247-263`) — but that commit already happened by the time the store-creation step runs, so this second `.gitignore` write to the same file lands in the *working tree only*, uncommitted, exactly like the per-service entries. This is a deliberate, minimal choice: folding the DB's own `.gitignore` line into the *same* commit as `workspace.yml` would mean either (a) always expecting a store to exist before `workspace.yml` is committed, which would force the before-commit ordering this doc rejects above for rollback-safety reasons, or (b) a second, separate `git add`+`git commit --only` call purely for one `.gitignore` line, adding another commit to workspace main for every `commit()` run. `CommitResult.gitignoreChanges` already surfaces this entry (`repo: workspaceAbs, line: ".maestro/maestro.db*", added`) so the commit summary (`mockups/09-commit-success.txt`'s per-repo `.gitignore` section, F1) can tell the human it's there and uncommitted, the same way it already reports the workspace's own `services/` entry's commit state versus a service's `.maestro/workspace.link` entry's uncommitted state side by side.

**Re-running `commit()` is idempotent:** `openWorkspaceMainStore` on a second run opens the same file, `migrate()` is a no-op over an already-fully-applied schema (`sqlite.ts:281-284`), and `ensureGitignored` is a no-op once the line exists (`gitignore.ts:7`). **Re-detect survives:** nothing in F1's `detect()`/diff logic touches `.maestro/maestro.db` at all — it is gitignored, so it is invisible to every git-based check `detect()` performs, and no migration or table in this doc's schema is ever read or written by `detect()`/`commit()` beyond this one creation call. The project-registry, admission-queue, ports, task-tree and stack rows this store defines are additive content that detection's re-run (adding/removing services under `services/`) never needs to touch or reconcile; a project or stack row referencing a service path that re-detect later removes from `workspace.yml` is a cross-cutting concern for whichever of F3/F7/F12 reads that row, not something F2's schema or F1's `commit()` resolves today — noted under Risks.

Rejected: creating the store as its own separate setup step the skill calls explicitly (e.g. a `workspace_store_init` MCP tool triggered by the skill after `workspace_commit` succeeds). That would add a second user-visible step to F1's already-approved, already-signed-off walkthrough for a single feature that only needs the DB to exist by the time *any* workspace-aware tool first calls `openWorkspaceStore`/`openWorkspaceMainStore` — and since both openers already call `openStore`, which already creates-and-migrates a missing file on first open (this is exactly how the *service* store already behaves today), the store would get created lazily on first real use regardless. Doing it explicitly inside `commit()` instead means the DB (and its `.gitignore` entry) exists and is visible in the commit summary at setup time, rather than silently appearing the first time PRIME or a service lead happens to touch it — which is more honest about what `commit()` actually leaves on disk, and keeps "did setup finish cleanly" answerable from one `CommitResult` rather than two.

### Schema: five additive tables, one migration, CAS-friendly admission queue and ports
All six tables below ship in a single migration, `ws-2026-12-16-initial`, in `workspace-migrations.ts`. One migration is enough because nothing here needs independent versioning yet — a later migration only needs to append, never touch this one, per the append-only rule.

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
  insertProject(row: Omit<ProjectRow, "createdAt" | "updatedAt">): void; // enough for tests to prove the table round-trips; F4 adds the real create path
  getProject(id: string): ProjectRow | undefined;
  insertAdmissionClaim(row: Pick<AdmissionQueueRow, "checkout" | "role" | "projectId">): AdmissionQueueRow; // F6 adds claim/grant/release/CAS logic
  listAdmissionQueue(): AdmissionQueueRow[];
  insertPort(row: WorkspacePortRow): void; // F7 adds allocation/discovery logic
  listPorts(repo?: string): WorkspacePortRow[];
  insertStack(row: Omit<WorkspaceStackRow, "startedAt">): void; // F12 adds supervisor/lease logic
  listStacks(): WorkspaceStackRow[];
}
```
`WorkspaceStore` is a distinct type from the service store's `Store` (`src/store/store.ts`), even though both are returned by the same underlying `openStore()`/`DatabaseSync` plumbing — `openWorkspaceStore`/`openWorkspaceMainStore` return `WorkspaceStore`, not `Store`, so a caller can never accidentally call a service-store-only method (`ports.list`, `tasks.create`, etc., `store/store.ts:340-341` and friends) against a workspace handle, or vice versa, at the type level. This means `openStore()`'s own return type must also widen to be generic enough to back both call sites (see Interfaces) — it already returns a plain object of closures built from the same `db` handle, so this is a type-level split (two narrower interfaces, `Store` and `WorkspaceStore`, both implemented by the same builder shape) rather than a runtime behavior change to `openStore` beyond the new `migrations` option above.

Rejected: a richer accessor surface now (CAS grant/release helpers for F6, port allocation for F7, task-tree helpers for F8, lease/supervisor bookkeeping for F12). The task is explicit that F2 only creates the store and schema; every one of those behaviors belongs to its own feature's own architecture doc, which can design its exact locking, retry and allocation semantics against a schema that's already settled rather than one F2 would otherwise have to half-guess.

## Reuse

- `openStore`, `migrate`, `retryBusy`/`isBusy`, `SCHEMA_VERSION_SENTINEL` and the WAL/`synchronous=NORMAL`/`busy_timeout` open sequence, all from `src/store/sqlite.ts:263-394` — widened by one optional `migrations` field on `OpenOptions`, otherwise untouched.
- `findMainCheckout(cwd)` (`src/config/checkout.ts:5-23`) for resolving the calling repo's own main checkout before reading its link file — the exact function the PRD F2 AC3 names.
- `readWorkspaceLink`/`isValidGitMarker` (`src/multirepo/link.ts`, `src/multirepo/git-marker.ts`) from F1, unchanged, for resolving and sanity-checking the link target.
- `ensureGitignored` (`src/multirepo/gitignore.ts`) from F1, unchanged, for the `.maestro/maestro.db*` line.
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
export function openWorkspaceMainStore(workspaceMainCheckout: string): WorkspaceStore;
export type ProjectRow = { /* see Decisions */ };
export type AdmissionQueueRow = { /* see Decisions */ };
export type WorkspacePortRow = { /* see Decisions */ };
export type WorkspaceStackRow = { /* see Decisions */ };
export interface WorkspaceStore { /* see Decisions */ }

// src/store/sqlite.ts (widened, additive)
export interface OpenOptions {
  openDeadlineMs?: number;
  migrations?: Migration[]; // NEW: defaults to the existing service-store `migrations` list
}
export function openStore(dbPath: string, opts?: OpenOptions): Store; // unchanged signature shape, new optional field only

// src/multirepo/commit.ts (one new step inside the existing commit() body, after the git commit)
// — no new exported function; CommitResult.gitignoreChanges gains one more entry for workspaceAbs.
```
No new CLI subcommand or MCP tool: F2 ships no user-facing surface of its own (see the header's `User-visible: no`). `openWorkspaceStore`/`openWorkspaceMainStore` are called by `commit()` (this doc) and will be called by F3/F6/F7/F8/F12's own core functions from inside their own modules — none of that call-site wiring is part of this doc.

## Data flow

1. `/maestro:configure` runs against a workspace repo and calls `workspace_commit` (F1, unchanged entry point).
2. `commit()` validates everything and performs its existing `workspace.yml` write + git commit (F1, unchanged through that point).
3. **New step:** `commit()` calls `openWorkspaceMainStore(workspaceAbs)`, which creates `.maestro/maestro.db` if absent and runs every not-yet-applied migration in `workspaceMigrations` via the shared `migrate()`; the returned handle is closed immediately. `commit()` then calls `ensureGitignored(workspaceAbs, ".maestro/maestro.db*")`, appending the result to `CommitResult.gitignoreChanges`.
4. `commit()` continues into its existing per-service link-file loop and returns `CommitResult` as before, now including the DB's gitignore entry.
5. Later, independently of `commit()`: any workspace-aware tool in a linked service repo calls `openWorkspaceStore(cwd)`. It resolves `findMainCheckout(cwd)`, reads that checkout's `.maestro/workspace.link`, and — if present and resolving to a real git checkout — calls `openWorkspaceMainStore` on the linked path, reusing the same DB `commit()` already created. A tool running directly at the workspace main checkout (PRIME, F3's bootstrap) calls `openWorkspaceMainStore` on its own cwd instead, skipping link resolution.
6. Every workspace-aware tool from step 5 reads/writes rows in `projects`, `admission_queue`, `ports`, `workspace_task_trees`/`workspace_tasks`/..., or `stacks` — all defined by this doc's single migration — through whatever typed accessor its own feature (F3/F4/F6/F7/F8/F9/F10/F12) adds to `WorkspaceStore`.
7. The MCP daemon's own project-context resolution (`src/mcp/daemon.ts`) and the service `Store`/`src/store/migrations.ts` are never touched by any of the above; a workspace lookup is always an *additional* call a tool's own handler makes internally, never a substitute for how the daemon resolves `getCtx()` against the caller's own repo.

## Failure handling

- **No link file at all:** `openWorkspaceStore` returns `undefined` with no warning — this is the expected, common case for a repo that never joined a workspace (PRD F2 AC3, "falls back to its own local, single-repo behavior with no error").
- **Link file present, target path doesn't exist or isn't a git checkout:** `openWorkspaceStore` returns `undefined` after calling the caller-supplied `warn()` (or a default `console.warn`-backed one) naming the stale link — the task's "per the PRD risks, fall back and warn" instruction, matching F7's identically-worded fallback for ports. It does **not** throw, since every consumer (F6/F7/F12) is documented to keep working locally in this case.
- **Link file present, target resolves to a git checkout that happens not to be a real workspace** (e.g., pointed at an unrelated repo by hand-editing or a stale copy): not specially detected by this doc — `openWorkspaceMainStore` will happily create-and-migrate a `maestro.db` at `<that repo>/.maestro/maestro.db`, which is likely harmless (an unrelated repo gets an unexpected, gitignored DB file) but is not caught as an error. Flagged under Risks; F1's own `assertWorkspaceShape` validation exists only inside `commit()`'s write path, not as a general-purpose "is this really a workspace" read-time check any opener could call cheaply.
- **Migration failure on an existing, partially-migrated `maestro.db`:** `migrate()`'s existing transactional behavior (`BEGIN IMMEDIATE` / rollback on any failing statement, `sqlite.ts:286-344`) applies unchanged — a failing workspace migration rolls back that migration's own statement and throws, leaving `schema_migrations` exactly as it was before the attempt, for either schema.
- **Concurrent `commit()` calls (two people running `/maestro:configure` against the same workspace at once):** still out of scope, per F1's own stated risk ("no lock around `commit()`'s workspace-repo commit"); `openWorkspaceMainStore`'s own `migrate()` call does take a `BEGIN IMMEDIATE` write lock on the DB for the duration of applying migrations, so two concurrent first-time `commit()` calls can't corrupt the schema itself (one's `migrate()` blocks or busy-retries against the other's), but nothing stops two concurrent `commit()` calls from otherwise racing on `workspace.yml`'s git commit exactly as F1 already documents.
- **`commit()`'s store-creation step itself throwing** (e.g. disk full, permissions): this doc deliberately does **not** wrap it in `commit()`'s existing `restoreWorkspaceFiles`/rollback machinery (`commit.ts:226-245`), because by the point it runs, `workspace.yml`'s own git commit has already succeeded — there is nothing left to roll back to, and rolling back a successful git commit would contradict the "no orphan DB" ordering this doc chose specifically to avoid needing any rollback here. A throw here propagates as `commit()`'s own failure to the caller with `workspace.yml` already committed; a human re-running `commit()` with the same plan after fixing the underlying cause (e.g. freeing disk space) hits the idempotent no-op git-commit path and retries only the store-creation step, per the idempotence argument in Decisions.

## Risks

- **A link pointing at a non-workspace git checkout is not specially detected.** `openWorkspaceMainStore` will create a `maestro.db` at any git checkout it's pointed at, workspace or not; this is accepted as proportionate to F7's own equally loose "warn and fall back" standard for the one case that's actually required (a *missing* target), but a *wrong-but-present* target is a gap this doc does not close. Worth checking during build whether any F3/F6/F7/F12 consumer wants a cheap additional check (e.g., "does `workspace.yml` exist at this path") before trusting a resolved link.
- **`admission_queue`'s CAS shape is provisional.** The `version` column and the deliberately-omitted `CHECK` tying `state` to `granted_at`/`released_at` are this doc's best guess at what F6's actual grant/release transitions will need; F6 may find it needs additional columns (e.g. a `priority` or `heartbeat_at` akin to `lease/db.ts`'s own richer schema) that this migration doesn't yet anticipate. Since migrations are append-only, F6 adding columns later is expected and safe, but the *initial* shape should be sanity-checked against F6's actual design before F6 starts building against it.
- **`ports.project_id`-scoped discovery (F7 AC4: "a service outside the project cannot be discovered this way even if it shares the workspace") depends on F7 writing every project-scoped port row with `project_id` set correctly.** This schema makes that possible (the column exists and is indexable) but enforces nothing — a bug in F7's own write path could leave `project_id` NULL for a project-scoped port and silently widen its visibility. Not addressable at the schema level without knowing F7's exact allocation call sites; flagged for F7's own test coverage.
- **Re-detect (F1) and this store's rows can drift.** As noted in Decisions, F1's `commit()` re-running after services are added/removed to `workspace.yml` never reconciles `projects.services`, `ports`, or `stacks` rows that mention a now-removed service path. This is out of scope for F2 (which only creates the store) and likely out of scope for F1 (which doesn't know this schema exists), so it's effectively an open question for whichever of F6/F7/F9/F12 first has to decide what "a project references a service workspace.yml no longer lists" means in practice — recommended as a question to raise explicitly when F9 (per-service worktrees) is designed, since F9 is the feature that actually opens worktrees against `projects.services`.
- **No lock around the workspace DB's own creation versus F1's `commit()` git-commit atomicity**, beyond `migrate()`'s own transactional guarantee — see Failure handling. Accepted for the same reason F1 already accepts an equivalent gap for `workspace.yml` itself: this is a one-time, human-driven setup step, not a concurrent hot path.

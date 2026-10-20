# Maestro Worktrees Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A run can get its own git worktree and branch, shown as its own
mux workspace, and concluded by one Maestro commit with the worktree
removed and the branch kept.

**Architecture:**

- `src/worktree/worktree.ts` does all git work (add, link, commit,
  remove) the same way under every mux.
- `Multiplexer` gains an optional `"worktree"` capability
  (`openWorktree`, `closeWorktree`) and `HostOpts.workspace`; herdr and
  cmux implement it, `none` does not.
- `launch.ts` creates the worktree before inserting the run; a new
  `src/worktree/finish.ts` commits and removes it after every conclusion,
  and a sweep on each dispatch catches crashed finishes.

**Tech Stack:** TypeScript (Node ≥ 24.16), `node:test`, git. No new
dependencies.

**Spec:** `docs/superpowers/specs/2026-10-19-maestro-worktrees-design.md`.
Read it with this plan.

## Global Constraints

- **Code rules** (`AGENTS.md`): erasable TypeScript only; relative
  imports end in `.ts`; no new dependencies; `process.env` only in
  `src/config/` and `src/runner/` — the worktree module takes `env`.
- **Tests** never call a real model CLI, herdr or cmux. Git is real, in
  temp repos. `makeProject()` repos have no commit: worktree tests first
  run `git commit --allow-empty -qm init` (with `-c user.name=t -c
  user.email=t@t`) via a new `commitInit(root)` helper in
  `test/helpers/project.ts`.
- **Names, exactly:** path `<main>/.maestro/worktrees/<run-id>`; branch
  `maestro/<run-id>`; commit message `maestro: <role> run <id>: <label>`
  then a blank line and `Maestro-Run: <id>`; mux label
  `<role>: <label>`; stale finish claim `600_000` ms.
- **Git:** never `--force`, never `--no-verify`, never delete a branch.
  Every git call is `execFileSync("git", ["-C", dir, …], { env, encoding:
  "utf8", stdio: ["ignore", "pipe", "pipe"] })`.
- **Commits:** end with the trailer lines in `AGENTS.md`.

## Review Focus

1. **The dispatcher's cwd is a subdirectory that is untracked or ignored**
   (so it does not exist in the worktree). The run's cwd is the worktree
   root, not a missing path (Task 7).
2. **The worker leaves untracked new files and an ignored build output**
   (e.g. `dist/`). The new files are in the commit; the ignored output
   does not block `git worktree remove` — if Step 0 shows it does, the
   worktree is kept with a `kept_reason`, never force-removed (Tasks 2, 8).
3. **The run's label contains a newline, quotes or a leading `-`.** The
   commit message and mux label carry it verbatim and git/herdr/cmux
   never read it as a flag (Tasks 2, 5, 6).
4. **Two `wait` callers conclude the same worktree run at once.** One
   commit, one removal, and both get the final report (Task 8).
5. **The worker itself committed on the branch and left nothing
   uncommitted.** No Maestro commit, `commit: null`, worktree removed,
   the worker's commits on the branch (Task 8).

---

### Task 1: Probe the unverified facts (no product code)

**Files:**
- Create: `docs/research/2026-10-19-worktree-mux-probe.md`
- Modify: `docs/superpowers/specs/2026-10-19-maestro-worktrees-design.md` (only where findings differ)

- [ ] **Step 1:** Run every probe in the spec's "Step 0" against a
  throwaway repo under the scratch dir: herdr with `--session
  maestro-probe`, cmux in a throwaway workspace. Also record whether
  `git worktree remove` refuses when only ignored files (e.g. `dist/`)
  or a symlink excluded from the index remain.
- [ ] **Step 2:** Write the findings as a table (fact, command, output),
  as `docs/research/2026-10-19-herdr-adapter-probe.md` does. Note every
  JSON key the adapters will read.
- [ ] **Step 3:** Correct the spec where a finding differs, and update
  the fake herdr/cmux expectations named in Tasks 5–6 to match.
- [ ] **Step 4:** Remove the probe workspaces, session state and repo.
  Commit the research note and any spec change.

### Task 2: Git worktree module

**Files:**
- Create: `src/worktree/worktree.ts`
- Test: `test/worktree/worktree.test.ts`
- Modify: `test/helpers/project.ts` (add `commitInit`)

**Interfaces:**
- Produces:
  ```ts
  export class WorktreeError extends Error {} // name "WorktreeError"; message = git's stderr, trimmed
  export type Worktree = { path: string; branch: string; base: string; links: string[] };
  export const worktreePath: (main: string, runId: string) => string;
  export function headOf(checkout: string, env: Record<string, string>): string; // full sha
  export function isDirty(checkout: string, env: Record<string, string>): boolean;
  export function addWorktree(main: string, runId: string, base: string, linkPaths: string[], env: Record<string, string>): Worktree;
  export function readdWorktree(main: string, w: Worktree, linkPaths: string[], env: Record<string, string>): Worktree;
  export function commitAll(w: Worktree, message: string, env: Record<string, string>): string | null;
  export function removeWorktree(main: string, w: Worktree, env: Record<string, string>): void;
  export function commitMessage(role: string, runId: string, label: string): string;
  ```

- [ ] **Step 1: Write the failing tests** in `test/worktree/worktree.test.ts`:
  - `addWorktree makes maestro/<id> at base`: after `commitInit`,
    `addWorktree(root, "r1", headOf(root, env), [], env)` →
    `path === join(root, ".maestro/worktrees/r1")`, `branch ===
    "maestro/r1"`, `git -C path rev-parse HEAD` equals base.
  - `addWorktree from a linked worktree`: run from inside a second
    worktree's HEAD as base; branch head equals that HEAD.
  - `addWorktree throws WorktreeError when the path exists`.
  - `links`: with `node_modules/x` in root, `addWorktree(…, ["node_modules", "missing"], env)`
    → `links` deep-equals `["node_modules"]`, `lstat` is a symlink to
    `join(root, "node_modules")`.
  - `commitAll commits new and changed files, never links`: write
    `a.txt`, → returns a sha; `git show --name-only` lists `a.txt` and not
    `node_modules`; message body equals `commitMessage("ts-writer", "r1",
    "fix \"x\"\n-y")` and ends `Maestro-Run: r1`.
  - `commitAll returns null when clean`.
  - `commitAll throws WorktreeError when a pre-commit hook exits 1`
    (write `.git/hooks/pre-commit` in the main repo, mode 0755).
  - `removeWorktree with a link present`: path gone, `git branch --list
    maestro/r1` still lists it.
  - `removeWorktree throws when an untracked file remains`.
  - `readdWorktree restores the path at the branch's head`.
  - `isDirty` true with an untracked file, false when clean.
- [ ] **Step 2:** Run `node --test test/worktree/worktree.test.ts`.
  Expected: FAIL, module not found.
- [ ] **Step 3: Implement** `src/worktree/worktree.ts` as the spec's
  "New module" and "Linked paths" sections say. Exclusions are
  `:(exclude,top)<p>` per link after `-- .`; staged-change check is
  `git diff --cached --quiet` (exit 1 = changes). `commitMessage` is
  `` `maestro: ${role} run ${runId}: ${label}\n\nMaestro-Run: ${runId}` ``
  with the label's newlines kept; pass the message with `-m` as one argv
  word, never through a shell.
- [ ] **Step 4:** Run the test file. Expected: PASS. Run `npm run typecheck`.
- [ ] **Step 5: Commit.**

### Task 3: Config — role `worktree` and `worktree_links`

**Files:**
- Modify: `src/config/schema.ts` (RoleObject, RoleSchema, `Config` type, top-level schema near `docs_paths`)
- Modify: `.maestro/config.yml`, `.maestro/roles/ts-writer.md`, `.maestro/roles/docs-writer.md` (front matter), `.gitignore`
- Test: `test/config/load.test.ts`, `test/config/repo-config.test.ts`

**Interfaces:**
- Produces: `Role.worktree: boolean`; `Config.worktree_links: string[]`.

- [ ] **Step 1: Write the failing tests:** `worktree` defaults to
  `false`; `worktree: true` with `access: read` fails with path
  `roles.<name>.worktree` and message `only applies to docs or write
  access`; `worktree_links` defaults to `[]` and rejects `/abs` and
  `../x` with the existing RelPath message; this repo's config has
  `worktree: true` on `ts-writer` and `docs-writer`, false on the others,
  and `worktree_links` equal to `["node_modules"]`.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3: Implement** with `z.boolean(BOOL_MSG).default(false)` and
  `z.array(RelPath).default([])`. Set the repo config, the two roles, and
  add `.maestro/worktrees/` to `.gitignore`.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5: Commit.**

### Task 4: Store column and report field

**Files:**
- Modify: `src/store/migrations.ts` (append migration), `src/store/store.ts` (`Run.worktree`), `src/store/sqlite.ts` (`RUN_COLS`, `RUN_JSON`)
- Modify: `src/dispatch/report.ts` (`Report.worktree`, `REPORT_KEYS`, `buildReport`)
- Create: `src/worktree/state.ts`
- Test: `test/store/sqlite.test.ts`, `test/dispatch/launch-wait.test.ts`

**Interfaces:**
- Consumes: `Worktree` (Task 2).
- Produces (`src/worktree/state.ts`):
  ```ts
  export type WorktreeFinish = { commit: string | null; removed: boolean; kept_reason?: string };
  export type WorktreeState = Worktree & { mux: MuxName; ref: unknown | null; finishing_at?: number; finished?: WorktreeFinish };
  export type ReportWorktree = { branch: string; base: string; commit: string | null; removed: boolean; kept_reason?: string; path?: string; pending?: true };
  export function reportWorktree(w: WorktreeState | undefined): ReportWorktree | null;
  ```
  `Run.worktree?: WorktreeState`; `Report.worktree: ReportWorktree | null`.

- [ ] **Step 1: Write the failing tests:** a run inserted with
  `worktree` reads back deep-equal and `casRun` can set and compare it;
  an old DB at the previous `user_version` migrates with
  `worktree` absent; `buildReport` gives `worktree: null` for a run
  without one, `{ branch, base, commit: null, removed: false, pending:
  true }` for one not finished, and for a finished kept one includes
  `kept_reason` and `path`.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3: Implement.** Migration is
  `ALTER TABLE runs ADD COLUMN worktree TEXT;`. `buildReport` sets
  `worktree: reportWorktree(run.worktree)`.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5: Commit.**

### Task 5: Mux capability and herdr

**Files:**
- Modify: `src/mux/mux.ts`, `src/mux/herdr.ts`, `test/helpers/fake-herdr.ts`
- Test: `test/mux/herdr.test.ts`

**Interfaces:**
- Produces (`src/mux/mux.ts`): `Capability` adds `"worktree"`;
  `HostOpts.workspace?: unknown`;
  `openWorktree?(o: { path: string; label: string; mainCheckout: string }): Promise<unknown>`;
  `closeWorktree?(ref: unknown): Promise<"closed" | "gone">`.
- herdr ref: `{ session: string | null; workspace: string }`.

- [ ] **Step 1: Extend the fake** with `worktree open` (records
  `{path, cwd, label}`, creates a workspace, returns the JSON shape Task
  1 recorded) and `workspace close` (removes it; unknown id → Task 1's
  error JSON). Add it to `fake-herdr.test.ts`'s coverage.
- [ ] **Step 2: Write the failing tests:**
  - `openWorktree passes path, cwd, label and --no-focus` with label
    `-x: "y"` arriving as one argv word after `--label`; resolves to
    `{ session, workspace }`.
  - `host with workspace creates the workers tab there` and never
    calls `workspace create`.
  - `closeWorktree returns closed, then gone`.
  - `closeWorktree throws MuxUnavailable when the server is down`.
  - `capabilities has worktree`.
- [ ] **Step 3:** Run them. Expected: FAIL.
- [ ] **Step 4: Implement.** In `host()`, when `h.workspace` is a valid
  herdr workspace ref, use its `workspace` instead of the `workspace()`
  lookup; everything after is unchanged.
- [ ] **Step 5:** Run `npm test`. Expected: PASS.
- [ ] **Step 6: Commit.**

### Task 6: cmux capability

**Files:**
- Modify: `src/mux/cmux.ts`, `test/helpers/fake-cmux.ts`
- Test: `test/mux/cmux.test.ts`, `test/mux/none.test.ts`

**Interfaces:**
- Consumes: Task 5's interface. cmux ref: `{ workspace: string }`.

- [ ] **Step 1: Extend the fake** with `workspace create --name
  --correlation-key` returning a fresh id per key, and the close command
  Task 1 recorded.
- [ ] **Step 2: Write the failing tests:** `openWorktree` creates a
  workspace named `<label>` with a lowercase-UUID key that differs on
  each call; `host` with `workspace` creates its `workers` screen in that
  workspace and never calls `ensureWorkspace`'s create; `closeWorktree`
  returns `"closed"` then `"gone"`; `noneMux().capabilities` lacks
  `"worktree"` and it has no `openWorktree`.
- [ ] **Step 3:** Run them. Expected: FAIL.
- [ ] **Step 4: Implement.** Pass the cwd flag only if Task 1 found one.
- [ ] **Step 5:** Run `npm test`. Expected: PASS.
- [ ] **Step 6: Commit.**

### Task 7: Dispatch creates the worktree; CLI and MCP flags

**Files:**
- Modify: `src/dispatch/launch.ts` (`DispatchOpts.worktree`, `dispatch`, `hostAttempt`)
- Modify: `src/cli/args.ts`, `src/cli/main.ts`, `src/mcp/tools.ts`
- Test: `test/dispatch/worktree.test.ts` (new), `test/cli/cli.test.ts`, `test/cli/mcp.test.ts`

**Interfaces:**
- Consumes: Tasks 2–6.
- Produces: `DispatchOpts.worktree?: boolean`. A worktree run has
  `run.worktree` set before `insertRun`, and every `host()` of its
  attempts gets `workspace: run.worktree.ref` when non-null.

- [ ] **Step 1: Write the failing tests** (`makeProject` + `commitInit`,
  a fake runtime that writes `out.txt` in its cwd):
  - `a worktree role runs in its own worktree`: run's `cwd` and
    `checkout` equal `worktreePath(root, id)`; the fake's recorded cwd is
    that path; `out.txt` is absent from `root`.
  - `the dispatcher's subdirectory is kept`: dispatch from tracked
    `root/sub` → cwd `<wt>/sub`; from untracked `root/tmpdir` → cwd
    `<wt>`.
  - `--no-worktree / worktree:false overrides the role`, and
    `worktree:true` on a role without the flag creates one.
  - `two concurrent worktree runs get separate paths and branches`.
  - `a failing git worktree add records no run` (pre-create the path) →
    rejects with `WorktreeError` and the store has no run row.
  - `openWorktree failing falls back`: a mux whose `openWorktree` throws
    → run stored with `ref: null`, host called without `workspace`.
  - `a fallback attempt reuses the run's worktree and workspace ref`.
  - `none mux: no openWorktree call, ref null`.
  - CLI: `--worktree` and `--no-worktree` parse; both → exit 2 with
    `use --worktree or --no-worktree, not both`. A dirty dispatcher
    checkout prints `maestro: uncommitted changes in <checkout> are not
    in the worktree` to stderr and the dispatch proceeds.
  - MCP: `dispatch` with `worktree: true` passes it through.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3: Implement.** In `dispatch`, after `settle` and `newRunId`:
  effective flag = `o.worktree ?? role.worktree`; `base =
  headOf(checkoutOf(o.cwd))`; `addWorktree(cfg.mainCheckout, id, base,
  cfg.worktree_links, ctx.env)`; open the workspace on
  `resolveMux(ctx, o.mux ?? ctx.mux.name)` when it has the capability
  (catch, log `maestro: could not open a workspace for <path>: <msg>` to
  stderr, `ref: null`); set `run.checkout`, `run.cwd`, `run.worktree`.
  The dirty warning is the CLI's job (`main.ts`, via `isDirty`), not
  `dispatch`'s.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5: Commit.**

### Task 8: Finish and sweep

**Files:**
- Create: `src/worktree/finish.ts`
- Modify: `src/dispatch/launch.ts` (`concludeHostFailure`, `dispatch` sweep), `src/dispatch/wait.ts` (`conclude`, `step`)
- Test: `test/dispatch/worktree.test.ts`

**Interfaces:**
- Consumes: Tasks 2, 4, 5. `Ctx` from `launch.ts`.
- Produces:
  ```ts
  /** Idempotent; never throws. Updates run.worktree.finished and the stored report's worktree. */
  export async function finishWorktree(ctx: Ctx, runId: string): Promise<void>;
  /** Finishes every concluded run whose worktree has no `finished`. */
  export async function sweepWorktrees(ctx: Ctx): Promise<void>;
  ```

- [ ] **Step 1: Write the failing tests:**
  - `a dirty run is committed and removed`: the report's `worktree` has
    `commit` = the branch head, `removed: true`, no `pending`; the path
    is gone; the branch exists with `out.txt` in it.
  - `a clean run makes no commit and is removed` (`commit: null`).
  - `a run whose worker committed itself`: `commit: null`, branch keeps
    the worker's commit (Review Focus 5).
  - `a rejecting pre-commit hook keeps the worktree`: `removed: false`,
    `kept_reason` = the hook's first stderr line, `path` set, files still
    there.
  - `failed, stopped and timed-out runs are finished` (one each).
  - `two concurrent waits finish once`: exactly one Maestro commit on the
    branch; both reports' `worktree` equal (Review Focus 4).
  - `a stale finishing_at is retried`, `a fresh one is not`.
  - `the sweep finishes a concluded run with no finished` on the next
    `dispatch`.
  - `closeWorktree is called with the stored ref` and its failure does
    not stop the removal.
  - `ignored build output` (Review Focus 2): with `dist/` ignored and
    present, the result matches what Task 1 recorded — removed, or kept
    with a `kept_reason`; never forced.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3: Implement.** Claim with `casRun(id, { worktree: cur },
  { worktree: { ...cur, finishing_at: now } })` where `cur` has no
  `finished` and no fresh `finishing_at`. Then commit → close (catch) →
  remove; on a throw store `removed: false` with the first line of the
  message and skip later steps. Write `finished` and the report's
  `worktree` in one `tx`. Call it after `finishNotice` in `wait.ts`
  (`conclude` and `step`) and at the end of `concludeHostFailure`; make
  `concludeHostFailure` async and await it. `step` returns the report as
  re-read after the finish. Call `sweepWorktrees` at the start of
  `dispatch`.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5: Commit.**

### Task 9: Resume

**Files:**
- Modify: `src/dispatch/resume.ts`
- Test: `test/dispatch/worktree.test.ts`

**Interfaces:**
- Consumes: `readdWorktree` (Task 2), `WorktreeState` (Task 4).

- [ ] **Step 1: Write the failing tests:**
  - `resuming a finished worktree run re-adds it from the branch`: the
    child's `worktree` has the same path and branch, a fresh `ref`, no
    `finished`; the child's cwd contains the parent's `out.txt`; the
    child concludes with its own commit on the same branch.
  - `resuming a kept worktree reuses it as is` (no `git worktree add`).
  - `resuming a run without a worktree stays in its cwd`.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3: Implement.** Re-add when `parent.worktree.finished?.removed`,
  reuse when it was kept; open the workspace as Task 7 does.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5: Commit.**

### Task 10: Live check and docs

**Files:**
- Modify: `README.md`, `docs/setup.md`, `plugin/skills/maestro-dispatch/SKILL.md`, `AGENTS.md`
- Create: `docs/research/2026-10-19-worktrees-verification.md`

- [ ] **Step 1:** `npm run build`, then from inside herdr dispatch two
  `ts-writer` runs at once on the `free-cloud` tier, each told to create
  one distinct file and run `npm test`. Check each appears as its own
  herdr workspace, `npm test` runs (linked `node_modules`), and each
  concludes with branch `maestro/<id>` holding one Maestro commit, the
  worktree and workspace gone. Repeat with `--mux cmux` and `--mux none`.
- [ ] **Step 2:** Record commands and outputs in the verification note.
  Delete the test branches afterwards.
- [ ] **Step 3:** Write the docs the spec's "Docs" section lists.
- [ ] **Step 4:** Run `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit.**

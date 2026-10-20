# Maestro worktrees: design (spec 2.3)

Status: design approved in conversation 2026-10-19; awaiting written-spec
review. Builds on spec 2.1 (`2026-10-19-maestro-mux-agents-design.md`) and
spec 2.2 (`2026-10-19-maestro-herdr-adapter-design.md`).

## Goal

A run can get a git worktree of its own, so workers that write can run in
parallel without touching each other's files or the dispatcher's checkout.
Maestro makes and removes the worktree with git, the same way under every
multiplexer. The multiplexer only decides how the worktree is shown: herdr,
this repo's multiplexer, gives it a workspace of its own; cmux and `none`
just run the worker in the directory.

When the run concludes, Maestro commits whatever the worker left, removes
the worktree and its workspace, and keeps the branch. The report names the
branch, its base and the commit, so the controller reviews
`git diff <base>..<branch>` and merges it.

**Done means:**
- the automated tests below pass;
- a live run in this repo under herdr: two `ts-writer` runs dispatched at
  once each appear as their own herdr workspace, edit files without
  seeing each other's changes, and conclude with a branch
  `maestro/<run-id>` holding one Maestro commit each, their worktrees and
  workspaces gone;
- the same with `--mux none`.

## Scope

**In scope:** the role flag and dispatch overrides, worktree creation,
reuse across attempts and resume, the conclusion commit and removal, the
sweep, the `worktree` mux capability for herdr, the store column,
the report field, and the docs below.

**Out of scope:**
- A cmux workspace per worktree. This repo uses herdr; cmux keeps hosting
  workers in its shared `workers` workspace, with the worktree as cwd.
- Merging branches, or deleting them. Branches are never deleted.
- Dev stacks, ports, setup commands or other per-worktree setup beyond
  `worktree_links` (Shin's `bin/dev-start`).
- Adopting worktrees Maestro did not make.
- A `maestro worktree` command. Nothing needs manual cleanup in the
  normal path; a kept worktree is removed with plain `git worktree remove`.

## Step 0: probe (before any code)

Record findings in `docs/research/2026-10-19-worktree-mux-probe.md`, then
correct this spec where they differ.

- herdr 0.9.1: the JSON of `herdr worktree open --path <p> --cwd <main>
  --label <l> --no-focus` (which key holds the workspace id; whether it
  creates a root tab), what it does when `<p>` is already open, and
  `herdr workspace close <id>`: its output, whether it asks for
  confirmation when panes are live, and its error for an unknown id.
- `git worktree add` / `remove` when the path is under `.maestro/` of the
  main checkout, from inside a linked worktree.

Done: findings in the research note; this spec reflects them.

## Design

### Opting in

- `RoleObject` gains `worktree: z.boolean(BOOL_MSG).default(false)`.
  `RoleSchema` rejects `worktree: true` with `access: read`
  (`path: ["worktree"]`, "only applies to docs or write access").
- `DispatchOpts` gains `worktree?: boolean`. Unset means the role's value.
- CLI: `--worktree` and `--no-worktree` on `dispatch`, in `parseArgs` and
  the usage text. Giving both is a usage error (exit 2).
- MCP: the `dispatch` tool gains an optional boolean `worktree`.
- `resume` takes no flag: a run that had a worktree resumes in one, and a
  run that did not stays in its cwd.
- This repo sets `worktree: true` on `ts-writer` and `docs-writer`, and
  `.gitignore` gains `.maestro/worktrees/`.

### Where and from what

| | Value |
|---|---|
| Path | `<main checkout>/.maestro/worktrees/<run-id>` |
| Branch | `maestro/<run-id>` |
| Base | `git rev-parse HEAD` in the dispatcher's checkout (`checkoutOf(cwd)`) |

- Run ids are already unique and filesystem-safe, so names never collide.
- A run dispatched from inside another run's worktree bases on that
  worktree's HEAD.
- Uncommitted changes in the dispatcher's checkout are not carried over.
  Dispatch says so on stderr (CLI) when the checkout is dirty, and goes on.
- The run's `cwd` is the worktree, plus the dispatcher's cwd relative to
  its checkout when that subdirectory exists in the worktree, else the
  worktree root. `run.checkout` is the worktree root, so runtime
  sandboxing (Claude's `--add-dir`, docs paths) applies to it unchanged.

### Linked paths

A fresh worktree has none of the main checkout's ignored files, so for
example `npm test` has no `node_modules`.

- The config gains a top-level `worktree_links: RelPath[]`, default `[]`.
  This repo sets `worktree_links: [node_modules]`.
- After `git worktree add`, Maestro symlinks each listed path to the same
  path in the main checkout (`<worktree>/<p>` → `<main>/<p>`), creating
  parent directories. A path missing from the main checkout, or already
  present in the worktree (it is tracked), is skipped.
- Git does not match a symlink against a directory pattern like
  `node_modules/`, so `commitAll` excludes every linked path with an
  `:(exclude,top)<p>` pathspec, and `removeWorktree` deletes the links it
  made before `git worktree remove`.
- The links made are stored in `WorktreeState.links`.

### New module: `src/worktree/worktree.ts`

Plain git through `execFileSync`, with `env` passed in (no `process.env`).

```ts
export type Worktree = { path: string; branch: string; base: string; /** Symlinks Maestro made, relative to path. */ links: string[] };
export type WorktreeState = Worktree & {
  mux: MuxName;
  /** The mux's workspace ref, or null when it has none or opening failed. */
  ref: unknown | null;
  /** Claimed by a finisher; one older than ten minutes counts as unclaimed. */
  finishing_at?: number;
  /** Set once the run's finish has run. */
  finished?: { commit: string | null; removed: boolean; kept_reason?: string };
};

export function addWorktree(main: string, runId: string, base: string, linkPaths: string[], env): Worktree;
/** Re-adds the path from the existing branch (resume), linking again. */
export function readdWorktree(main: string, w: Worktree, linkPaths: string[], env): Worktree;
/** Stages everything and commits when anything changed; returns the sha or null. */
export function commitAll(w: Worktree, message: string, env): string | null;
export function removeWorktree(main: string, w: Worktree, env): void;
```

- `addWorktree` runs `git -C <main> worktree add -b <branch> <path> <base>`.
  Any git failure throws `WorktreeError` with git's stderr.
- `commitAll` runs `git -C <path> add -A -- . <exclusions for links>`, then, when
  `git diff --cached --quiet` reports changes, `git commit -m <message>`.
  The message is `maestro: <role> run <id>: <label>` and ends with the
  trailer `Maestro-Run: <id>`. Commit hooks run; signing follows the
  repo's config. It never passes `--no-verify`.
- `removeWorktree` unlinks `links`, then runs
  `git -C <main> worktree remove <path>` (no `--force`), so git itself refuses if anything is still uncommitted.

### Store

- Migration: `ALTER TABLE runs ADD COLUMN worktree TEXT` (JSON, nullable).
- `Run` gains `worktree?: WorktreeState`, read and written like `report`.

### Dispatch

In `launch.ts`, when the effective `worktree` is true, after routing
resolves and before the run row is inserted:

1. `addWorktree(main, runId, base)`. On failure, dispatch throws and
   records nothing; the CLI exits 1 with git's message.
2. If the attempt's mux has the `worktree` capability, call
   `openWorktree({ path, label: "<role>: <label>", mainCheckout })`. If
   that throws, log one line to stderr and store `ref: null`; the worker
   is then hosted in the shared `workers` workspace as today.
3. Insert the run with `cwd`, `checkout` and `worktree` set.

Every attempt of the run (fallbacks, reruns) is hosted with
`HostOpts.workspace = run.worktree.ref` when it is non-null.

### Resume

Resuming a run with a worktree, after its finish removed the worktree:

- `readdWorktree` runs `git worktree add <path> <branch>` (same path, same
  branch), then `openWorktree` again. The child run records the same
  `Worktree` with a fresh `ref` and no `finished`.
- If the parent's worktree was kept and still exists, the child reuses it
  as is.

### Finishing

`finishWorktree(ctx, runId)` runs right after every compare-and-set that
sets `concluded_at`: `launch.ts:200`, `wait.ts:150` and `wait.ts:220`.

1. Load the run. Return if it has no worktree or `finished` is set.
2. `commitAll`. Then `closeWorktree(ref)` when `ref` is non-null (errors
   logged, never fatal). Then `removeWorktree`.
3. Store `finished`. If the commit or the removal throws, keep the
   worktree and store `removed: false` with `kept_reason` set to the
   error's first line. Later steps are skipped, so nothing is removed
   while uncommitted work is in it.
4. Write `finished` into the stored report's `worktree` field.

Claiming is its own compare-and-set (no `finished`, and no
`finishing_at` or one older than ten minutes → `finishing_at` = now), so two processes concluding the same run finish it
once, and a crashed finisher is retried.

**Sweep.** Each dispatch, like `expireOverdue`, calls `finishWorktree` for
every concluded run whose worktree has no `finished`. So a finisher that
crashed, or a runner killed before conclusion, is cleaned up on the next
dispatch.

### Report

`Report` gains:

```ts
worktree: null | {
  branch: string;
  base: string;
  /** The Maestro commit, or null when the worker left nothing uncommitted. */
  commit: string | null;
  removed: boolean;
  /** Present when removed is false. */
  kept_reason?: string;
  /** Present when removed is false. */
  path?: string;
  /** True until the finish has run. */
  pending?: true;
};
```

The report is built before the finish runs, so it starts as
`{ branch, base, commit: null, removed: false, pending: true }`; step 4
replaces it. `wait` returns the report after the finish,
so a waiting caller always sees the final `worktree`.

### Multiplexer capability

`src/mux/mux.ts`:

```ts
export type Capability = "agent" | "notify" | "worktree";

export type HostOpts = { …; /** A ref from openWorktree: host in that workspace. */ workspace?: unknown };

export interface Multiplexer {
  …
  /** Opens a workspace for a worktree; resolves to a JSON-serialisable ref. */
  openWorktree?(o: { path: string; label: string; mainCheckout: string }): Promise<unknown>;
  /** Closes it. "gone" when it was already closed. Throws MuxUnavailable when it cannot tell. */
  closeWorktree?(ref: unknown): Promise<"closed" | "gone">;
}
```

**herdr.**
- `openWorktree`: `herdr worktree open --path <path> --cwd <mainCheckout>
  --label <label> --no-focus` (with `--session` as spec 2.2 says). It
  resolves to `{ session, workspace }`, `workspace` being
  `.result.workspace.workspace_id`. herdr gives the new workspace a root
  tab `1` with a shell pane, which stays a plain shell as in spec 2.2.
  Opening an already-open path returns `already_open: true` with the same
  workspace, relabelled. If the main checkout has no workspace, herdr
  opens one for it too.
- `host()` with `workspace` set uses that workspace instead of step 1 of
  spec 2.2's `host()`. Slots, the `workers` tabs and the launch script
  work as before. The slot namespace is already per workspace.
- `closeWorktree`: `herdr workspace close <workspace>` (`{"type":"ok"}`,
  no confirmation even with live panes). `workspace_not_found` returns
  `"gone"`; `server_not_running` throws `MuxUnavailable`. Maestro never calls `herdr worktree remove`,
  because git removes the checkout.

**cmux and none.** No capability. The worker runs in the worktree
directory.

A mux that lacks the capability is never asked: dispatch checks
`capabilities.has("worktree")`.

## Errors

| Situation | Result |
|---|---|
| `git worktree add` fails (bad base, path exists) | Dispatch fails, exit 1, nothing recorded |
| `openWorktree` fails | Logged; hosted in the shared `workers` workspace; run unaffected |
| `closeWorktree` fails | Logged; the workspace is left; git removal still runs |
| The commit fails (hook rejects it) | Worktree kept, `kept_reason` = the hook's first line |
| `git worktree remove` refuses | Worktree kept, `kept_reason` set |
| The finisher crashes | The next dispatch's sweep finishes it |

## Tests

Real git in temp repos, as `test/config/checkout.test.ts` does. A fake
`herdr` executable on `PATH` that log their argv and print
canned JSON, as the existing adapter tests do. No real mux and no model
CLI.

- Links: `node_modules` in the main checkout is linked into a new
  worktree; a missing source is skipped; the link is never committed;
  removal succeeds with the link present.
- Schema: `worktree_links` defaults to `[]` and rejects absolute and
  `..` paths; `worktree` defaults to false; `true` on a read role is
  rejected; this repo's config loads with it on the two writer roles.
- CLI: `--worktree` and `--no-worktree` override the role; both at once
  is exit 2. MCP `dispatch` passes `worktree` through.
- `addWorktree` makes `maestro/<id>` at the caller's HEAD, from the main
  checkout and from a linked worktree; it throws when the path exists.
- Dispatch with a worktree: the run's `cwd` and `checkout` are the
  worktree (keeping the dispatcher's subdirectory); the worker's edits
  never show in the dispatcher's checkout.
- Two concurrent worktree runs get separate paths and branches.
- Finish: a dirty worktree is committed with the message and trailer,
  then removed, and the branch remains. A clean one makes no commit and
  is still removed. A rejecting pre-commit hook keeps the worktree with
  `kept_reason`. Finish runs once when two concluders race. A failed,
  stopped or timed-out run is finished too.
- Sweep: a concluded run with no `finished` is finished on the next
  dispatch.
- Resume: the worktree is re-added from the branch, and the child sees
  the parent's commit.
- herdr: `openWorktree` argv; `host()` with `workspace` creates the
  `workers` tab in that workspace; `closeWorktree` returns `"gone"` for an
  unknown workspace; a failing `openWorktree` falls back to the shared
  workspace.
- cmux and none: no `openWorktree` call; the worker runs in the worktree.
- Report: `worktree` is `null` without a worktree, and filled after the
  finish with a worktree.

## Docs

- `README.md` and `docs/setup.md`: the role flag, the overrides, where
  worktrees and branches go, and how to review and merge a run's branch.
- `plugin/skills/maestro-dispatch/SKILL.md`: when to pass `worktree`, and
  that the report's `branch` and `base` are what to review.
- `AGENTS.md`: under "Dispatching work", writer roles run in worktrees;
  review with `git diff <base>..<branch>` and merge the branch.

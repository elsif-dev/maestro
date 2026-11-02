# QA Plan: T131 kickoff and wrapup skills resume all worktrees

**Status:** Approved
**Task:** T131 Kickoff and wrapup skills: resume all worktrees at session start, shut them down and summarise the work at session end (#131)
**PRD:** issue #131@8ae54e434ddf29820e73a3087440b695d923f75a

## Acceptance criteria

- AC1: Enumerate worktrees by joining `git worktree list` with the store's worktree/mux records (branch, issue, workspace, live-controller).
- AC2: Kickoff reopens each worktree via `start --reopen`, skipping any whose controller is already live, with a "pick up where you left off" prompt.
- AC3: Kickoff resumes the merge-queue driver when entries are queued.
- AC4: Kickoff records a kickoff marker (time + main sha) through a new append-only migration.
- AC5: Kickoff and wrapup are scoped to the current repo only.
- AC6: Wrapup messages each live controller to reach a safe point, waiting up to a configurable timeout (default 10 minutes).
- AC7: Wrapup stops runs that have not reached a safe point by the timeout, with a recorded reason.
- AC8: Wrapup commits a dirty worktree's leftovers as `wip: wrapup <date>` on its own branch (never main, never pushed) and keeps it, flagged in the summary.
- AC9: Wrapup stops serve/proxy, the merge-queue driver (new stop operation) and remaining runs, and closes mux workspaces.
- AC10: Wrapup removes a worktree only if it is merged and clean.
- AC11: The summary covers data since the kickoff marker: costs, merged PRs, closed issues, filed bugs, and open work/blockers per worktree.
- AC12: The summary is written to `.maestro/docs/sessions/YYYY-MM-DD-HHMM.md` and as a short digest comment on each touched open issue.
- AC13: Both `/maestro:kickoff` and `/maestro:wrapup` skills exist and pass the skill test suite.
- AC14: `maestro session kickoff` / `maestro session wrapup` and matching MCP tools exist.
- AC15: Tests never call a real model CLI, a real herdr/cmux session, or a real `gh` call.

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | Worktree enumeration joins `git worktree list` with the store's worktree/mux records, producing branch, issue ref, workspace and a live-controller flag per worktree; a worktree with no store record still appears with `live controller: false` | AC1 | automated | n | `test/session/enumerate.test.ts` — porcelain/store join, missing-record case, live-controller detection |
| S2 | Kickoff reopens, via the existing `start --reopen` path, every worktree whose controller is not already running, sending a "pick up where you left off" prompt; a worktree whose controller is already live is left untouched and not double-started | AC2 | automated | n | `test/session/kickoff.test.ts` — reopen-vs-skip matrix, prompt content assertion |
| S3 | Kickoff resumes the merge-queue driver only when the queue has entries; an empty queue leaves the driver untouched | AC3 | automated | n | `test/session/kickoff.test.ts` — queue resume conditional, using a fake `ensureQueueDriver` |
| S4 | Kickoff records a kickoff marker (timestamp + main checkout sha) through a new append-only migration; the marker is persisted and readable back for wrapup to use as its "since" point | AC4 | automated | n | `test/store/migrations.test.ts` — new migration id applies cleanly; `test/session/kickoff.test.ts` — marker write/read round-trip |
| S5 | Kickoff and wrapup operate only on the current repo's main checkout; worktrees belonging to a different `mainCheckout` are neither enumerated nor acted on | AC5 | automated | n | `test/session/kickoff.test.ts` and `test/session/wrapup.test.ts` — multi-repo isolation case |
| S6 | Wrapup messages each worktree's live controller to reach a safe point (commit or report) and waits up to a configurable timeout (default 10 minutes) before moving on | AC6 | automated | n | `test/session/wrapup.test.ts` — safe-point message dispatch and fake-clock timeout bound |
| S7 | When the safe-point timeout elapses with a run still live, wrapup stops it with a recorded reason; a controller that reaches its safe point before the timeout is not force-stopped | AC7 | automated | n | `test/session/wrapup.test.ts` — timeout-triggers-stop vs in-time-safe-point cases, asserting `stop()` reason |
| S8 | On a worktree left dirty after the safe point, wrapup commits the leftovers as `wip: wrapup <date>` on that worktree's own branch — never `main`, never pushed — keeps the worktree, and flags it in the summary | AC8 | automated | n | `test/session/wrapup.test.ts` — dirty-tree WIP commit, branch/push guards, summary flag |
| S9 | Wrapup stops each worktree's serve/proxy server, the merge-queue driver via its new stop operation, and any still-live runs, then closes each worktree's mux workspace | AC9 | automated | n | `test/session/wrapup.test.ts` — fan-out over fake `stopServe`/driver-stop/`stop`/mux-close calls; `test/queue/driver.test.ts` — new driver stop operation |
| S10 | Wrapup removes a worktree only when its branch is merged into its target and the tree is clean; a merged-but-dirty or unmerged-but-clean worktree is kept | AC10 | automated | n | `test/session/wrapup.test.ts` — merged+clean / merged+dirty / unmerged+clean removal matrix |
| S11 | The wrapup summary covers only data since the kickoff marker: costs (via `costRows` with `since`), merged PRs, closed issues, filed bugs, and open work/blockers, broken down per worktree | AC11 | automated | n | `test/session/wrapup.test.ts` — summary assembly against fake tracker/cost/store data bounded by the marker |
| S12 | The summary is written to a dated doc at `.maestro/docs/sessions/YYYY-MM-DD-HHMM.md` and a short digest comment is posted on each open issue touched during the session | AC12 | automated | n | `test/session/wrapup.test.ts` — doc path/filename and content; per-issue comment calls on a fake tracker |
| S13 | `plugin/skills/kickoff/SKILL.md` and `plugin/skills/wrapup/SKILL.md` exist, each with valid frontmatter, and every `maestro ...` command they reference resolves against `USAGE` | AC13 | automated | n | `test/skills.test.ts` — both skills present and pass the existing command-reference checks |
| S14 | `maestro session kickoff` / `maestro session wrapup` CLI subcommands and their matching MCP tools exist and produce equivalent results for the same scenario | AC14 | automated | n | `test/cli/cli.test.ts` — session kickoff/wrapup CLI behavior; `test/mcp/server.test.ts` — matching MCP tools |
| S15 | The full suite exercises kickoff/wrapup using fakes for git, store, tracker, mux and the queue driver; no test starts a real model CLI, a real herdr/cmux session or a real `gh` call | AC15 | automated | n | `npm run test:quiet` — full suite; `test/session/*.test.ts` sources must use injected fakes only |
| S16 | Run kickoff then wrapup end-to-end against a scratch multi-worktree sandbox and judge: a stopped worktree is reopened with a sensible "pick up where you left off" prompt, an already-live worktree is skipped, the queue driver only resumes/stops when warranted, a dirty branch gets a kept local `wip:` commit, serve/proxy/workspaces are closed, a merged+clean worktree is removed, and the session doc plus per-issue digest comments read sensibly | AC2 | manual | y | Manual CLI review — use the sign-off steps below |

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|
| S16 | n/a (CLI) | Run the setup command below to build a scratch main checkout plus two worktrees (one with a live fake controller, one stopped and dirty) and a fake tracker. Run `maestro session kickoff` and judge: the stopped worktree reopens with a "pick up where you left off" prompt; the live worktree is skipped; the queue driver resumes only if the printed queue has entries. Make an edit in the dirty worktree, then run `maestro session wrapup --timeout 1m` (or the scaffold's shortened timeout) and judge: the safe-point message is sent, the dirty worktree gets a local `wip: wrapup <date>` commit on its own branch (never `main`, never pushed) and is kept, serve/proxy/queue driver stop, the mux workspace closes, a merged+clean worktree (set up by the scaffold) is removed, and `.maestro/docs/sessions/<date>.md` plus the fake tracker's per-issue comments summarise the session sensibly. | none | Scratch worktrees, fake controller/mux session, fake tracker issues seeded by the setup script |

### Seed data and fixtures

The setup script creates a scratch main checkout with: one worktree whose fake controller is reported live, one worktree that is stopped and will be left dirty by the reviewer, and one worktree that is already merged and clean (to exercise removal). It seeds a fake tracker with at least one open issue and one merged PR touched during the scratch session, and queues one merge-queue entry so the driver-resume path is visible. No real GitHub, herdr/cmux session, or model CLI is used; mux and tracker calls are faked.

### Accounts

None. Sign-off runs entirely against local scratch fixtures; no provider login is required.

### Flags and config

`maestro session kickoff` and `maestro session wrapup [--timeout <duration>]` (a short timeout keeps the manual run quick). Both commands and their MCP equivalents operate only on the scratch repo passed as `cwd`.

### Services

None. No ports, live MCP server, or network service is needed for this CLI sign-off; the queue driver and controllers are faked by the setup script.

### Stubs and reset

Tests use fake clocks, a fake mux (`findController`/`openWorktree`/`closeWorkspace`), a fake tracker, and an injected queue-driver double. The manual sign-off uses the setup script's own scratch main checkout and worktrees, which are disposable. Re-run setup to recreate the scratch state; remove only that scratch directory after review.

### Setup command

`node scripts/qa-session.ts`

The planned helper creates or resets its own temporary scratch main checkout and worktrees (live, dirty, and merged+clean), seeds a fake tracker and a queued merge-queue entry, and prints the `maestro session kickoff`/`wrapup` commands to run against it. It must be idempotent, touch no user data, and invoke no real model CLI, herdr/cmux session, or `gh` call.

## Risk areas

- Kickoff must never re-start a controller that is already live; detecting "live" wrong in either direction causes duplicate sessions or silently skipped work.
- The safe-point timeout and the eventual `stop()` must agree on run identity; stopping the wrong run, or stopping before the timeout, would kill in-progress work that was about to reach a safe point.
- The dirty-branch WIP commit must target only the worktree's own branch and must never touch `main` or push — a bug here could pollute or publish unfinished work.
- Worktree removal must check both "merged" and "clean" independently; removing a merged-but-dirty worktree would discard uncommitted work, and the merge check (`isMergedByMergeTree`-style) must not false-positive on a branch that only looks like a no-op merge.
- The kickoff marker is the sole boundary for the wrapup summary's "since" data (costs, PRs, issues, bugs); a missing or stale marker would make the summary cover the wrong range or the entire project history.
- Stopping serve/proxy, the merge-queue driver, and mux workspaces must be fault-isolated per worktree — one worktree's stop failure should not block cleanup of the others.
- Scope must stay repo-local: marker storage, enumeration, and the summary doc/comments must not cross into other repos' `mainCheckout`s sharing the same store.

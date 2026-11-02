# Plan: kickoff and wrapup skills: resume all worktrees at session start, shut them down and summarise the work at session end
**Status:** Draft
**Task:** T131 Kickoff and wrapup skills: resume all worktrees at session start, shut them down and summarise the work at session end (#131)
**PRD:** .maestro/docs/features/tasks/T131-kickoff-and-wrapup-skills-resume-all/qa-plan.md@b6fc526

## Global constraints

- Follow `AGENTS.md`: Node >=24.16, ESM, erasable TypeScript, `.ts` relative imports, no new dependencies, no real model CLI, herdr/cmux session or `gh` call in tests. Only `src/config/` and `src/runner/` may read `process.env`. Migrations in `src/store/migrations.ts` are append-only `{ id, sql }` entries; never edit, reorder, remove or reuse an id. New id: `2026-11-02-session-markers`.
- Work test first. Task 1 writes every automated test and fixture named below. They must compile and load, then fail for missing behavior; only minimal type stubs are allowed. Later workers make their assigned assertions pass without weakening them.
- Target files with `npm run test:file -- <files>` and finish with `npm run test:quiet`; read actual totals and failures. Never use bare `node --test`. Workers do not commit; the controller reviews each diff and commits per task with a `Task N:` subject and the required `AGENTS.md` trailers.
- **Code/skill split (resolves issue #131's open question):** `SendMessage`/`ListAgents` are herdr-native, session-to-session tools only a live Claude skill can call, and controllers started by `start --reopen` are plain mux panes, not store `runs` — so a CLI process cannot address or wait on them directly. But the maestro inbox already delivers a message to `controller:<checkout>` and relies on the *recipient's own* hook (`src/inbox/nudge.ts`) to notice it on its next tool call or prompt, regardless of who sent it or whether the sender is itself a tracked run. `send()` (`src/inbox/inbox.ts`) only allows a worker's own controller or a controller's own worker as a target, so Task 4 adds a narrow, un-exported-to-CLI primitive that writes a message straight to `controller:<checkout>` for any live checkout. That makes the whole safe-point handshake — message, wait, stop, WIP commit, service/driver/mux teardown, removal, summary — a single server-side `maestro session wrapup` call; the `plugin/skills/wrapup` skill becomes a thin wrapper that runs it and relays the result. Kickoff needs no messaging at all (`start --reopen` already starts a fresh controller), so `plugin/skills/kickoff` is thinner still. **Rejected:** modelling controllers as store `runs` so `dispatch/stop.ts` could target them, and/or requiring the skill to drive `SendMessage`/`ListAgents` itself and call back into staged CLI phases — both add a new run kind or a multi-step CLI protocol for no behavior the direct-recipient inbox write doesn't already give us, and the skill-driven version cannot be exercised by `npm run test:quiet` (fakes have no live Claude session to send through).
- `maestro session kickoff [--json]` and `maestro session wrapup [--timeout DURATION] [--json]` are the only new CLI commands, with matching `session_kickoff` / `session_wrapup` MCP tools (S14). Both operate only on `ctx.cfg.mainCheckout`'s own worktrees (AC5) — enumeration starts from that checkout's own `git worktree list`, so a store shared with another repo's worktrees never surfaces here.
- Costs stay bounded by the marker without a `costRows` signature change: pass `new Date(marker.createdAt).toISOString()` as `since`. Closed-issues and filed-bugs queries stay on the existing `IssueTracker.search` without an interface change: `github.ts`'s `search()` only strips `repo:`/`org:`/`user:` qualifiers out of `q.text` and otherwise passes it straight into GitHub's search syntax, so `closed:>=<date>` / `created:>=<date>` qualifiers already work through the existing `text` field. Merged PRs have no tracker equivalent, so Task 8 adds one function to `src/pr/github-pr.ts`.
- Worktree removal reuses `removeNamedWorktree` (`src/worktree/manage.ts`) as-is; Task 7 only exports its private `isMerged` check so wrapup can decide *whether* to call it, never duplicates the dirty/branch/mux-close logic it already has.

## Waves

- **Wave 1:** Task 1 alone. Verify expected failing output before implementation.
- **Wave 2:** Tasks 2, 3, 4, 5 and 8 in parallel: store/migration, enumeration, inbox, queue-driver-stop and tracker-activity/PR-listing touch disjoint production files.
- **Wave 3:** Tasks 6 and 7 in parallel after the Wave 2 interfaces: kickoff and wrapup orchestration are disjoint files.
- **Wave 4:** Task 9 alone: CLI and MCP surface needs both Wave 3 orchestrators.
- **Wave 5:** Tasks 10, 11 and 12 in parallel: skills, the manual sign-off setup script, and documentation are disjoint files, all built on Task 9's command/tool names.
- **Wave 6:** Task 13 verifies the full suite; the controller then runs the manual S16 sign-off.

### Task 1. Write failing automated tests and fixtures

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/session/enumerate.test.ts, test/session/kickoff.test.ts, test/session/wrapup.test.ts, test/store/migrations.test.ts, test/queue/driver.test.ts, test/cli/cli.test.ts, test/mcp/server.test.ts, test/skills.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15

Write every automated case in the QA plan against fakes only (fake clock, fake `Multiplexer` with `findController`/`alive`/`close`/`closeWorktree`, a fake `IssueTracker`, a fake `DriverDeps`, and a temporary sqlite store): worktree enumeration joining `git worktree list --porcelain` output with `muxState` records and a missing-record case (S1); reopen-vs-skip matrix and prompt content, conditional queue resume, marker write/read round-trip, and multi-repo isolation for kickoff (S2–S5); safe-point message dispatch and fake-clock timeout bound, timeout-triggers-stop vs in-time-safe-point, dirty-tree WIP commit with branch/push guards, fan-out over fake `stopServe`/driver-stop/`stop`/mux-close, and the merged/clean removal matrix for wrapup (S6–S10); summary assembly bounded by the marker and the dated doc/per-issue-comment output (S11, S12); the new `kickoff`/`wrapup` skills passing the existing command-reference checks (S13); CLI and MCP parity for `session kickoff`/`session wrapup` (S14). Add the new migration id to `test/store/migrations.test.ts`'s applies-cleanly list and a driver-stop-operation case to `test/queue/driver.test.ts` (both feed S9). Use minimal compile/load stubs only where necessary. Run targeted tests and record that failures arise from missing behavior, not syntax, imports or fixture errors. S15 is complete only after Task 13's full run.

### Task 2. Add the kickoff marker migration and store methods

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** 1
**Files:** src/store/migrations.ts, src/store/store.ts, src/store/sqlite.ts
**Covers:** S4

Append migration `2026-11-02-session-markers` creating an append-only `session_markers(id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, main_sha TEXT NOT NULL)` table. Add `Store.session.recordKickoff({ createdAt, mainSha })` (insert) and `Store.session.latestKickoff()` (most recent row, or `undefined` before any kickoff) to the interface and the sqlite implementation. Preserve every earlier migration. Make the migration and store round-trip tests pass.

### Task 3. Enumerate worktrees against the main checkout

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** 1
**Files:** src/session/enumerate.ts
**Covers:** S1, S5

Add `listWorktrees(ctx)`, scoped to `ctx.cfg.mainCheckout`: run `git worktree list --porcelain` there, join each entry on its `ctx.store.muxState.get("worktree", path)` record (branch, stored `issue` ref, mux kind and ref), and resolve `live: boolean` via `ctx.mux.findController({ cwd: path, label: "controller" })`. A worktree with no store record still appears, with `live: false` and no issue. Return nothing for worktrees whose stored record names a different `mainCheckout` (defensive; this store is per-repo today, but kickoff/wrapup must never assume that forever).

### Task 4. Add a direct-to-controller inbox notification

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** 1
**Files:** src/inbox/inbox.ts
**Covers:** none — internal primitive; exercised through Task 7's wrapup tests

Add `notifyController(store, checkout, kind, body, now, runsDir): { id }` beside `send`/`askQuestion`: it writes a message straight to `controllerRecipient(checkout)` without requiring the target to be a tracked `run`, reusing `storeBody`/`insertMessage` exactly as `send` does. Do not change `send`'s existing validation; this is a separate, narrower primitive for exactly the case `send` cannot express (a controller's own session, looked up by checkout, not by run id).

### Task 5. Add a merge-queue driver stop operation

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** 1
**Files:** src/queue/ops.ts, src/queue/driver.ts
**Covers:** S9

Add `queueStop(ctx, o?: { reason?: string })` to `src/queue/ops.ts`: if no lock, or the lock is already `legacy`, no-op. Otherwise stop the lock's `run_id` via `dispatch/stop.ts`'s `stop()` when present (fault-isolated — a stop failure does not block clearing the lock), best-effort close the lock's `pane_ref` through `ctx.mux.close`, and set the lock to `{ state: "legacy", generation: generation + 1, heartbeat_at: ctx.now() }`, preserving `driver_pid`/`driver_start` like `queueDriverConclude`'s cleared branch. Unlike `queueDriverConclude`, never re-arm a `continue` generation — queued entries are left queued for the next `queue resume` (from kickoff or a human). Make the new driver-stop-operation case pass.

### Task 6. Implement kickoff orchestration

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** 1, 2, 3
**Files:** src/session/kickoff.ts
**Covers:** S2, S3, S4, S5

Add `kickoff(ctx)`: call `listWorktrees` (Task 3); for each entry with `live: false`, call `startWork(ctx, { branch, reopen: true, prompt })` (`src/worktree/manage.ts`) with a "pick up where you left off" prompt that names the branch and, when present, the stored issue ref — skip (do not call `startWork`) any entry with `live: true`. Call `ensureQueueDriver(ctx)` (`src/queue/driver.ts`) only when `queueStatus(ctx).entries` has at least one `queued` entry. Finish by calling `ctx.store.session.recordKickoff({ createdAt: ctx.now(), mainSha: headOf(ctx.cfg.mainCheckout, ctx.env) })` (Task 2). Return the per-worktree reopen/skip results and the marker. Make the kickoff reopen/skip, queue-resume-conditional, marker-round-trip and multi-repo-isolation tests pass.

### Task 7. Implement wrapup orchestration

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** 1, 2, 3, 4, 5, 8
**Files:** src/session/wrapup.ts, src/worktree/manage.ts
**Covers:** S5, S6, S7, S8, S9, S10, S11, S12

Add `wrapup(ctx, o?: { timeoutMs?: number })` (default 600_000 ms). Export `isMerged` from `src/worktree/manage.ts` (no behavior change) for reuse here. For every entry from `listWorktrees` (Task 3) with `live: true`, call `notifyController` (Task 4) asking it to reach a safe point (commit or report) and stop; poll `ctx.mux.alive`/`findController` against `ctx.clock`/`sleep` until the pane is gone or the timeout elapses. For any pane still alive at the timeout, stop that checkout's active runs via `dispatch/stop.ts`'s `stop()` with a recorded reason (e.g. `"wrapup timeout"`) and close the pane via `ctx.mux.closeWorktree`/`close`. For every worktree (live or not): if `git status --porcelain` is dirty, commit the leftovers as `wip: wrapup <date>` on that worktree's own branch — guard explicitly against `main`/the configured base and never push — and keep it, flagging it in the result. Then, fault-isolated per worktree (one failure must not block the rest): call `stopServe(ctx, { branch })` (`src/serve/lifecycle.ts`), call `queueStop(ctx, { reason: "wrapup" })` (Task 5) once for the whole session (not per worktree), stop any still-active runs, and close the mux workspace. Remove a worktree only when `isMerged` is true and it is clean (reuse `removeNamedWorktree`; skip and flag merged-but-dirty or unmerged-but-clean worktrees instead of calling it). Call `buildSummary`/`writeSummary` (Task 8) with the marker read via `ctx.store.session.latestKickoff()`. Make the safe-point, timeout-stop, dirty-WIP, fan-out-stop and removal-matrix tests pass.

### Task 8. Add time-bounded summary data and merged-PR listing

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** 1
**Files:** src/session/activity.ts, src/session/summary.ts, src/pr/github-pr.ts
**Covers:** S11, S12

In `github-pr.ts`'s `prClient`, add `listMergedSince(since: string): Promise<Pull[]>` using the existing `ghApi`/`ghJson` search helpers (`is:pr is:merged merged:>=<since>` scoped to the client's repo) — no change to the `Pull`/`GhPull` shapes. Add `src/session/activity.ts` with `sessionActivity(ctx, sinceIso)`, composing: `requireTracker(ctx.cfg, { env: ctx.env }).search({ text: \`closed:>=${sinceIso}\`, state: "closed" })` for closed issues, the same with `kind: "bug"` and `text: \`created:>=${sinceIso}\`, state: "all"` for filed bugs, and `listMergedSince(sinceIso)` for merged PRs — each call fault-isolated (a tracker/gh failure degrades that section to empty plus a noted error, it never throws the whole summary away). Add `src/session/summary.ts` with `buildSummary(ctx, { marker, worktrees, wrapupResult })` assembling `costRows(ctx.store, { since: new Date(marker.createdAt).toISOString(), by: "tier" })`, `sessionActivity`'s result, and each worktree's open work/blockers (open questions via `openQuestions`, still-active runs via `store.listRuns({ active: true })`) into one Markdown document, and `writeSummary(ctx, summary)` writing it to `.maestro/docs/sessions/<created-at>.md` (`YYYY-MM-DD-HHMM`, from `marker.createdAt`) and posting a short digest comment on each open issue touched (merged PRs, closed issues, filed bugs, or an open worktree's claimed issue) via `tracker.comment(ref, body)`. Make the summary-assembly and doc/comment tests pass.

### Task 9. Wire session kickoff/wrapup into the CLI and MCP server

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** 6, 7
**Files:** src/cli/args.ts, src/cli/main.ts, src/mcp/tools.ts
**Covers:** S14

Add `session kickoff [--json]` and `session wrapup [--timeout DURATION] [--json]` to `USAGE` and `SPECS` (parse `--timeout` as a duration string, e.g. `10m`/`600s`, into milliseconds; reject an unparsable value with `UsageError`), and handle the `case "session"` branch in `main.ts` calling `kickoff`/`wrapup` (Tasks 6, 7) and printing JSON or a short human summary. Register matching `session_kickoff` and `session_wrapup` MCP tools in `tools.ts` with the same shapes, `session_wrapup`'s input accepting an optional `timeout_ms`. Make the CLI and MCP parity tests pass.

### Task 10. Write the kickoff and wrapup skills

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** 9
**Files:** plugin/skills/kickoff/SKILL.md, plugin/skills/wrapup/SKILL.md
**Covers:** S13

Write `plugin/skills/kickoff/SKILL.md`: at session start, in the main checkout, call `session_kickoff` (MCP) or `maestro session kickoff` (CLI) and report which worktrees were reopened, which were already live and skipped, and whether the queue driver was resumed. Write `plugin/skills/wrapup/SKILL.md`: at session end, call `session_wrapup`/`maestro session wrapup` (accepting an optional shorter `--timeout` from the user), then report per worktree: any kept `wip: wrapup` commit, any controller/run stopped past the timeout, services/driver/workspaces closed, any worktree removed, and the summary doc path, pointing the user at it for merged PRs, closed issues, filed bugs and remaining blockers. Keep both under the required frontmatter; name only commands that resolve against `USAGE`. Make `test/skills.test.ts`'s existing checks pass for both new files.

### Task 11. Build the manual sign-off scratch setup

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** 9
**Files:** scripts/qa-session.ts
**Covers:** S16 (manual)

Model this on `scripts/qa-tune.ts`: wipe and recreate only its own OS temp directory (`maestro-qa-session`) as a scratch `git init` main checkout with minimal `.maestro/config.yml`, then create two real worktrees under it (one left clean, one the reviewer will dirty) plus a third worktree whose branch is fast-forward-merged into the scratch main branch and left clean (for the removal case). Seed the store directly (via `openStore`) with: a fake-live `muxState`/mux record for one worktree (so a fake `Multiplexer` reports it live — document that the printed commands assume the scratch session's own fake mux, since no real herdr/model CLI runs here), a queued merge-queue entry, and a fake `IssueTracker`-backed open issue plus one already-merged PR fixture the summary can report on. Print the exact `cd <scratch> && maestro session kickoff` and `maestro session wrapup --timeout 1m` invocations to run. It must be idempotent and invoke no real model CLI, herdr/cmux session or `gh` call. Run it once and confirm the printed invocations are reachable; the controller judges S16 manually per the qa-plan's sign-off steps.

### Task 12. Document session kickoff/wrapup

**Role:** tech-writer
**Tier:** pool
**Wave:** 5
**Depends on:** 9
**Files:** docs/setup.md
**Covers:** none — documentation only

Add a short section explaining `maestro session kickoff`/`wrapup` and their MCP tools: what kickoff reopens and resumes, what wrapup messages, waits for, stops, commits, removes and summarises, the default and configurable wrapup timeout, and where the session summary doc and per-issue digest comments land. Cross-reference the existing merge-queue and worktree sections rather than restating them.

### Task 13. Verify integrated automated suite

**Role:** qa
**Tier:** pool
**Wave:** 6
**Depends on:** 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12
**Files:** none
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15

Run targeted tests with `npm run test:file -- <files>` and the full suite once with `npm run test:quiet`; read actual totals and failures. Confirm every `test/session/*.test.ts` source uses injected fakes only — no real model CLI, herdr/cmux session or `gh` call — and that the migration remains append-only. Report any failures to the controller for the owning task to fix, without weakening assertions. S16 remains the controller's manual sign-off via Task 11's script.

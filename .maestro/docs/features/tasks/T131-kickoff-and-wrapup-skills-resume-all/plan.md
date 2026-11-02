# Plan: kickoff and wrapup skills: resume all worktrees at session start, shut them down and summarise the work at session end
**Status:** Draft
**Task:** T131 Kickoff and wrapup skills: resume all worktrees at session start, shut them down and summarise the work at session end (#131)
**PRD:** .maestro/docs/features/tasks/T131-kickoff-and-wrapup-skills-resume-all/qa-plan.md@b6fc526

## Global constraints

- Follow `AGENTS.md`: Node >=24.16, ESM, erasable TypeScript, `.ts` relative imports, no new dependencies, no real model CLI, herdr/cmux session or `gh` call in tests. Only `src/config/` and `src/runner/` may read `process.env`. Migrations in `src/store/migrations.ts` are append-only `{ id, sql }` entries; never edit, reorder, remove or reuse an id. New id: `2026-11-02-session-markers`.
- Work test first. Task 1 writes every automated test and fixture named below. They must compile and load, then fail for missing behavior; only minimal type stubs are allowed. Later workers make their assigned assertions pass without weakening them.
- Target files with `npm run test:file -- <files>` and finish with `npm run test:quiet`; read actual totals and failures. Never use bare `node --test`. Workers do not commit; the controller reviews each diff and commits per task with a `Task N:` subject and the required `AGENTS.md` trailers.
- **Revised code/skill split.** A blocking server-side handshake cannot work: the controller hook only fires on `PostToolUse`/`UserPromptSubmit` (`plugin/hooks/hooks.json`; `pendingReminder` in `src/inbox/nudge.ts`), so an idle controller never sees a store-written message until it happens to call a tool — there is no "notify when idle" in the inbox. `SendMessage`'s `notify_when_idle: true` is the only thing that reaches an idle session, and only a live skill can call it. The contract is three thin, bounded primitives, sequenced by the skill:
  - `session kickoff`: one call — enumerate, reopen eligible worktrees, resume the queue if entries are queued, write a marker. Nothing here waits on another session.
  - `session wrapup --phase prepare`: one call, writes nothing destructive — returns each eligible worktree's controller session name and pane id, its issue, a tri-state live/absent/unknown controller status, and its active run ids.
  - The **skill**, not the CLI, sends each live controller a safe-point request via `SendMessage` with `notify_when_idle: true`, waits for idle notices or replies up to a configurable timeout (default 10 minutes), and narrates progress in the conversation. The skill decides when the wait is over (reply, idle notice, or timeout).
  - `session wrapup --phase finalize [--timeout-reached]`: one call — stops remaining runs with a recorded reason; closes each live controller's pane, then re-reads its tri-state status to confirm it is `absent` before reading `git status` for that worktree (an unverified exit skips the WIP commit for that worktree and flags it, rather than risking a commit mid-write); commits worktree leftovers as `wip: wrapup <date>` on the worktree's own branch (refusing `main`/the configured base or a detached `HEAD`, never pushing); stops serve/proxy, the merge-queue driver (new stop op) and workspaces; removes only worktrees verified merged and clean; gathers and renders the summary; posts digests on touched open issues. Every step returns a per-worktree, per-step `{ ok | skipped | failed, reason? }` so one failure never blocks the rest, and every step is idempotent on retry via a session-step ledger (Task 2) — re-running `finalize` after a partial failure repeats nothing already recorded done.
  Matching MCP tools (`session_kickoff`, `session_wrapup` with a `phase`/`timeout_reached` input) mirror the same three calls; none of them block on another session, so all stay within normal MCP timeouts. **Rejected (the original plan's choice):** a single blocking `session wrapup` that messages controllers itself through the inbox and waits inside one CLI call — unworkable against an idle controller, and untestable without a live Claude session to answer the wait.
- **Tri-state liveness, not boolean.** `herdr.ts`'s `findController` (`src/mux/herdr.ts:186`) maps every `HerdrCallError` to `undefined`, collapsing "definitely gone" (`kind: "gone"`) and "herdr call failed for some other reason" (`kind: "error"`) into the same "absent" result. Task 3 fixes this to a tri-state `"live" | "absent" | "unknown"` on the `Multiplexer` interface; `"unknown"` must make kickoff skip reopening that worktree and make wrapup skip every destructive step for it (stop, WIP commit, teardown, removal).
- **Eligibility is per-worktree, not per-repo.** The stored worktree record (`Saved` in `src/worktree/manage.ts:16`) carries no `mainCheckout` field, and `loadConfig` (`src/config/load.ts:98`) already resolves one store per main checkout — there is no cross-repo data to guard against, and `git worktree list` run from `ctx.cfg.mainCheckout` only ever lists that repo's own worktrees. Drop the earlier plan's defensive multi-repo check. What enumeration must do instead: exclude the main checkout itself from the list; and for every other entry, report it (branch, issue if known, tri-state liveness) but mark it ineligible for reopen/removal when it is a detached `HEAD`, sits outside `namedWorktreePath`'s convention, or has no `muxState` record.
- **Summary data sources, corrected signatures.** `costRows(cfg, store, o)` takes `cfg` first (`src/costs/table.ts:46`) — not `costRows(store, o)`. `IssueTracker.search` (`src/tracker/github.ts:256`) caps at 50 results per call with no pagination; closed-issues and filed-bugs summary queries pass an explicit `limit: 50` and document that cap in `docs/setup.md` rather than adding pagination (keeps every call inside normal MCP timeouts). Merged PRs have no tracker equivalent: search `search/issues` for `is:pr is:merged merged:>=<date>` to get **numbers only**, then fetch each through `prClient(...).get(n)` (`src/pr/github-pr.ts`'s existing `pulls/{n}` call, since `toPull` needs `head`/`base` that `search/issues` doesn't return — `github-pr.ts:38`), capped at 2 pages (100 PRs) for the same timeout reason. Map a merged PR to a worktree by `head` (`branch`) against each worktree's recorded branch; map an issue to a worktree by the worktree's stored `issue` ref; before posting a digest comment on any touched issue, fetch it and confirm `state === "open"`.
- **Session marker, extended for idempotency.** `session_markers` gains `started_at`, `finished_at` and a `state` (`'kicked_off' | 'finalizing' | 'finalized'`) instead of one timestamp, plus a companion append-only `session_steps` ledger keyed by `(session_id, step, key)` that `finalize` consults before repeating any non-idempotent action (a WIP commit, a stop, a removal, an issue comment).
- Worktree removal reuses `removeNamedWorktree` (`src/worktree/manage.ts`) as-is; Task 8 only exports its private `isMerged` check so wrapup can decide *whether* to call it, never duplicates the dirty/branch/mux-close logic it already has.

## Waves

- **Wave 1:** Task 1 alone. Verify expected failing output before implementation.
- **Wave 2:** Tasks 2, 3, 4 and 5 in parallel: store/migration, the mux tri-state fix, queue-driver-stop and tracker-activity/PR-listing touch disjoint production files.
- **Wave 3:** Task 6 alone: enumeration needs Task 3's fixed `Multiplexer` interface before it can type-check against it.
- **Wave 4:** Tasks 7 and 8 in parallel after Task 6: kickoff and wrapup are disjoint files, both consuming enumeration.
- **Wave 5:** Task 9 alone: the CLI and MCP surface needs both Wave 4 orchestrators.
- **Wave 6:** Tasks 10, 11 and 12 in parallel: skills, the in-process sign-off harness, and documentation are disjoint files, all built on Task 9's command/tool names.
- **Wave 7:** Task 13 verifies the full suite; the controller then runs the manual S16 sign-off.

### Task 1. Write failing automated tests and fixtures

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/session/enumerate.test.ts, test/session/kickoff.test.ts, test/session/wrapup.test.ts, test/store/migrations.test.ts, test/queue/driver.test.ts, test/mux/herdr.test.ts, test/cli/cli.test.ts, test/mcp/server.test.ts, test/skills.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15

Write every automated case against fakes only (fake clock, a fake `Multiplexer` with tri-state `findController`/`alive`/`close`/`closeWorktree`, a fake `IssueTracker` and `prClient`, a fake `DriverDeps`, and a temporary sqlite store). Enumeration (S1, S5): `git worktree list --porcelain` joined with `muxState`, tri-state liveness including an `"unknown"` case from a herdr-call-error that is not `kind: "gone"`, the main checkout excluded, and detached/unnamed-path/no-store-record worktrees reported but flagged ineligible. Herdr (S1): a unit case on `findController` itself proving `"gone"` maps to `"absent"` and any other `HerdrCallError` maps to `"unknown"`, not `"absent"`. Kickoff (S2–S4): reopen-vs-skip matrix including a skip for `"live"` and `"unknown"`, prompt content, conditional queue resume, and marker write/read. Wrapup prepare (S6): returns controller session name/pane id, issue, tri-state status and active run ids, writes nothing. Wrapup finalize (S6–S10): timeout-reached-stop vs already-settled, the close-then-reconfirm-absent ordering gating the WIP commit (including an `"unknown"`-after-close case that skips the commit and flags it), branch/push guards, fan-out over fake `stopServe`/driver-stop/`stop`/mux-close with one forced per-worktree failure proving the others still complete, the merged/clean removal matrix, and calling `finalize` twice to prove the session-step ledger makes the second call a no-op (no duplicate commit, stop or issue comment) (S4, S9). Summary/activity (S11, S12): `costRows(cfg, store, {...})` argument order, the explicit 50-result cap, merged-PR number-search-then-fetch and its 2-page cap, PR-head-to-worktree-branch and issue-ref-to-worktree mapping, and skipping a comment on an issue that is no longer open. Migration (S4): the new id applies cleanly and old rows still load; add a driver-stop-operation case to `test/queue/driver.test.ts` (S9). Skills (S13) and CLI/MCP parity (S14) per the new phase contract. Use minimal compile/load stubs only where necessary. Run targeted tests and record that failures arise from missing behavior, not syntax, imports or fixture errors. S15 is complete only after Task 13's full run.

### Task 2. Extend the session marker migration and store methods

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** 1
**Files:** src/store/migrations.ts, src/store/store.ts, src/store/sqlite.ts
**Covers:** S4

Append migration `2026-11-02-session-markers` creating `session_markers(id INTEGER PRIMARY KEY AUTOINCREMENT, main_sha TEXT NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER, state TEXT NOT NULL DEFAULT 'kicked_off' CHECK (state IN ('kicked_off','finalizing','finalized')))` and an append-only `session_steps(session_id INTEGER NOT NULL REFERENCES session_markers(id), step TEXT NOT NULL, key TEXT NOT NULL, completed_at INTEGER NOT NULL, PRIMARY KEY (session_id, step, key))`. Add to `Store`: `session.start({ mainSha, startedAt }): number` (inserts, returns the new id), `session.latest(): SessionMarker | undefined`, `session.setState(id, state, finishedAt?)`, `session.stepDone(id, step, key): boolean`, `session.recordStep(id, step, key, at)`. Preserve every earlier migration. Make the migration-applies-cleanly and store round-trip tests pass.

### Task 3. Fix mux controller detection to a tri-state

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** 1
**Files:** src/mux/mux.ts, src/mux/herdr.ts
**Covers:** S1

Change `Multiplexer.findController`'s return type from `Promise<unknown | undefined>` to `Promise<{ state: "live"; ref: unknown } | { state: "absent" } | { state: "unknown" }>`. In `herdr.ts`, map a found pane to `"live"`, a `HerdrCallError` with `kind: "gone"` to `"absent"`, and any other `HerdrCallError` (or a caught non-`HerdrCallError` that is not rethrown — keep rethrowing genuine `MuxUnavailable`/unexpected errors) to `"unknown"` instead of folding it into `"absent"`. Make the new herdr tri-state unit case pass.

### Task 4. Add a merge-queue driver stop operation

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** 1
**Files:** src/queue/ops.ts, src/queue/driver.ts
**Covers:** S9

Add `queueStop(ctx, o?: { reason?: string })` to `src/queue/ops.ts`: if no lock, or the lock is already `legacy`, no-op. Otherwise stop the lock's `run_id` via `dispatch/stop.ts`'s `stop()` when present (fault-isolated — a stop failure does not block clearing the lock), best-effort close the lock's `pane_ref` through `ctx.mux.close`, and set the lock to `{ state: "legacy", generation: generation + 1, heartbeat_at: ctx.now() }`, preserving `driver_pid`/`driver_start` like `queueDriverConclude`'s cleared branch. Unlike `queueDriverConclude`, never re-arm a `continue` generation — queued entries are left queued for the next `queue resume` (from kickoff or a human). Make the new driver-stop-operation case pass.

### Task 5. Add time-bounded summary data and merged-PR listing

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** 1
**Files:** src/session/activity.ts, src/session/summary.ts, src/pr/github-pr.ts
**Covers:** S11, S12

In `github-pr.ts`'s `prClient`, add `listMergedSince(since: string): Promise<Pull[]>`: call `search/issues` for `repo:<repo> is:pr is:merged merged:>=<since>` to collect PR numbers only (paginating `page`/`per_page=50` up to 2 pages, 100 PRs, then stopping — document this cap), then resolve each number through the existing `get(n)` (the `pulls/{n}` endpoint `toPull` needs for `head`/`base`). Add `src/session/activity.ts` with `sessionActivity(ctx, sinceIso)` composing, each fault-isolated so one failure degrades only its own section: `requireTracker(ctx.cfg, { env: ctx.env }).search({ text: \`closed:>=${sinceIso}\`, state: "closed", limit: 50 })` for closed issues, the same with `kind: "bug"`, `text: \`created:>=${sinceIso}\`, state: "all", limit: 50` for filed bugs, and `listMergedSince(sinceIso)` for merged PRs. Add `src/session/summary.ts` with `mapToWorktrees(activity, worktrees)` (a merged PR's `branch` against each worktree's recorded branch; an issue ref against each worktree's stored `issue`), `buildSummary(ctx, { marker, worktrees, finalizeResult })` using `costRows(ctx.cfg, ctx.store, { since: new Date(marker.startedAt).toISOString(), by: "tier" })` plus the mapped activity and each worktree's open work/blockers (open questions via `openQuestions`, active runs via `store.listRuns({ active: true })`), and `writeSummary(ctx, summary)` writing `.maestro/docs/sessions/<YYYY-MM-DD-HHMM>.md` from `marker.startedAt`, appending `-2`, `-3`, etc. on a filename collision. Add `postDigests(ctx, activity)` fetching each touched issue first and posting a comment only when it is still `open`. Make the summary-assembly, mapping, pagination-cap and open-check tests pass.

### Task 6. Enumerate worktrees with tri-state eligibility

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** 1, 3
**Files:** src/session/enumerate.ts
**Covers:** S1, S5

Add `listWorktrees(ctx)`: run `git worktree list --porcelain` in `ctx.cfg.mainCheckout`, exclude the entry for the main checkout itself, and for every other entry resolve its `muxState` record (branch, stored `issue`, mux ref) and tri-state liveness via the fixed `ctx.mux.findController({ cwd: path, label: "controller" })` (Task 3). Return one entry per worktree with `{ path, branch, issue?, status: "live" | "absent" | "unknown", eligible: boolean, reason? }`: `eligible` is `false` (with a `reason` of `"detached"`, `"not-named"` or `"no-record"`) for a detached `HEAD`, a path outside `namedWorktreePath`'s convention, or a path with no `muxState` row; otherwise `true`. Never throw for an ineligible entry — report it. Make the enumeration join, tri-state and eligibility tests pass.

### Task 7. Implement kickoff

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** 2, 6
**Files:** src/session/kickoff.ts
**Covers:** S2, S3, S4

Add `kickoff(ctx)`: call `listWorktrees` (Task 6); for each `eligible` entry with `status: "absent"`, call `startWork(ctx, { branch, reopen: true, prompt })` (`src/worktree/manage.ts`) with a "pick up where you left off" prompt naming the branch and, when present, the stored issue ref. Skip (no `startWork` call) any entry that is `"live"`, `"unknown"`, or ineligible. Call `ensureQueueDriver(ctx)` (`src/queue/driver.ts`) only when `queueStatus(ctx).entries` has at least one `queued` entry. Finish by calling `ctx.store.session.start({ mainSha: headOf(ctx.cfg.mainCheckout, ctx.env), startedAt: ctx.now() })` (Task 2). Return the per-worktree reopen/skip results and the new session id. Make the kickoff reopen/skip (including the unknown-skips case), queue-resume-conditional and marker-write tests pass.

### Task 8. Implement wrapup prepare and finalize

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** 2, 4, 5, 6
**Files:** src/session/wrapup.ts, src/worktree/manage.ts
**Covers:** S6, S7, S8, S9, S10

Export `isMerged` from `src/worktree/manage.ts` (no behavior change) for reuse here. Add `wrapupPrepare(ctx)`: call `listWorktrees` (Task 6); for each eligible entry return `{ path, branch, issue?, status, controller: { session, pane } | undefined, activeRunIds }` (the controller session/pane identity and active runs under that checkout — nothing is written). Add `wrapupFinalize(ctx, o: { timeoutReached: boolean })`, reading the latest `ctx.store.session.latest()` and setting its state to `"finalizing"`: for each prepared worktree, run every step through the session-step ledger (Task 2) — `store.session.stepDone(id, step, key)` first, `recordStep` after success — covering: if `status` was `"live"` and `o.timeoutReached`, stop its active runs via `dispatch/stop.ts`'s `stop()` with reason `"wrapup timeout"` and close its pane (`ctx.mux.closeWorktree`/`close`); re-resolve `findController` for that worktree and only read `git status --porcelain` and make a `wip: wrapup <date>` commit (refusing `main`/the configured base or a detached `HEAD`, never pushing, flagging it kept) when the re-check reports `"absent"` — an `"unknown"`/`"live"` re-check skips the commit and flags it as unverified; `stopServe(ctx, { branch })`; still-active runs not already stopped; closing the mux workspace. Call `queueStop(ctx, { reason: "wrapup" })` (Task 4) once for the whole session, not per worktree, through the same ledger keyed by the session id. Remove a worktree only when `isMerged` is true and it is clean (reuse `removeNamedWorktree`; skip and flag merged-but-dirty or unmerged-but-clean worktrees instead of calling it). Call `buildSummary`/`writeSummary`/`postDigests` (Task 5), then `store.session.setState(id, "finalized", ctx.now())`. Every per-worktree, per-step result is `{ ok | skipped | failed, reason? }`, and one worktree's failure must not stop the loop over the rest. Make the prepare-shape, timeout-stop, close-then-reconfirm-before-commit, branch/push-guard, fan-out-with-one-forced-failure, removal-matrix and double-finalize-is-a-no-op tests pass.

### Task 9. Wire session kickoff/wrapup into the CLI and MCP server

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** 7, 8
**Files:** src/cli/args.ts, src/cli/main.ts, src/mcp/tools.ts
**Covers:** S14

Add `session kickoff [--json]` and `session wrapup --phase prepare|finalize [--timeout-reached] [--json]` to `USAGE` and `SPECS`, handled in a new `case "session"` in `main.ts` calling `kickoff` (Task 7), `wrapupPrepare` or `wrapupFinalize` (Task 8) by `--phase`, and printing JSON or a short human summary. Register a `session_kickoff` MCP tool and a `session_wrapup` MCP tool taking `phase: "prepare" | "finalize"` and an optional `timeout_reached` boolean, calling the same three functions. Make the CLI and MCP parity tests pass.

### Task 10. Write the kickoff and wrapup skills

**Role:** dev
**Tier:** pool
**Wave:** 6
**Depends on:** 9
**Files:** plugin/skills/kickoff/SKILL.md, plugin/skills/wrapup/SKILL.md
**Covers:** S6, S13

Write `plugin/skills/kickoff/SKILL.md`: at session start, in the main checkout, call `session_kickoff` (MCP) or `maestro session kickoff` (CLI) and report which worktrees were reopened, which were already live or of unknown status and skipped, and whether the queue driver was resumed. Write `plugin/skills/wrapup/SKILL.md`: at session end, call `session wrapup --phase prepare`; for every worktree reported `"live"`, send its controller one `SendMessage` with `notify_when_idle: true` asking it to reach a safe point (commit or report) and stop, then wait for idle notices or replies up to a configurable timeout (default 10 minutes, overridable by the user), narrating progress; once every controller has responded or the timeout elapses, call `session wrapup --phase finalize` with `--timeout-reached` set accordingly, and report per worktree: any kept `wip: wrapup` commit (or an unverified-exit flag), any run/controller stopped past the timeout, services/driver/workspaces closed, any worktree removed, and the summary doc path, pointing the user at it for merged PRs, closed issues, filed bugs and remaining blockers. Keep both under the required frontmatter; name only commands that resolve against `USAGE`. Make `test/skills.test.ts`'s existing checks, plus the new phase-contract content checks from Task 1, pass for both files.

### Task 11. Build the in-process sign-off harness

**Role:** dev
**Tier:** pool
**Wave:** 6
**Depends on:** 9
**Files:** scripts/qa-session.ts
**Covers:** none — manual sign-off harness, judged by the controller (S16)

Model the scratch repo setup on `scripts/qa-tune.ts` (its own disposable OS temp directory, `git init`, minimal `.maestro/config.yml`), but call the real session handlers in-process — `kickoff`, `wrapupPrepare`, `wrapupFinalize` (Tasks 7, 8) — against a `Ctx` built from that scratch repo with an **injected fake** `Multiplexer` (reporting one worktree live, one absent, one unknown), a fake clock, and a fake `IssueTracker`/`prClient`, never a standalone CLI invocation a human would run separately (a separate process cannot see the injected fakes). Create three real worktrees under the scratch main checkout (one to stay clean, one for the reviewer to dirty, one already merged and clean for the removal case), seed one queued merge-queue entry and one open issue plus one already-merged PR fixture. Print each phase's result object as it calls them, and the scratch repo's path, so the reviewer can inspect worktrees and `.maestro/docs/sessions/*.md` directly afterward. It must be idempotent on rerun and invoke no real model CLI, herdr/cmux session or `gh` call. Run it once and confirm every phase's printed result is reachable; the controller judges S16 manually per the qa-plan's sign-off steps.

### Task 12. Document session kickoff/wrapup

**Role:** tech-writer
**Tier:** pool
**Wave:** 6
**Depends on:** 9
**Files:** docs/setup.md
**Covers:** none — documentation only

Add a short section explaining `maestro session kickoff`/`session wrapup --phase prepare|finalize` and their MCP tools: what kickoff reopens and resumes; what prepare reports; what the wrapup skill does between prepare and finalize (`SendMessage` with `notify_when_idle`, the default and configurable timeout); what finalize stops, commits, removes and summarises, including the close-then-reconfirm ordering before any WIP commit; the documented 50-result/2-page caps on summary queries; and where the session summary doc and per-issue digest comments land. Cross-reference the existing merge-queue and worktree sections rather than restating them.

### Task 13. Verify integrated automated suite

**Role:** qa
**Tier:** pool
**Wave:** 7
**Depends on:** 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12
**Files:** none
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15

Run targeted tests with `npm run test:file -- <files>` and the full suite once with `npm run test:quiet`; read actual totals and failures. Confirm every `test/session/*.test.ts` source uses injected fakes only — no real model CLI, herdr/cmux session or `gh` call — and that the migration remains append-only. Report any failures to the controller for the owning task to fix, without weakening assertions. S16 remains the controller's manual sign-off via Task 11's harness.

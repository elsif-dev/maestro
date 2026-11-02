# Plan: kickoff and wrapup skills: resume all worktrees at session start, shut them down and summarise the work at session end
**Status:** Draft
**Task:** T131 Kickoff and wrapup skills: resume all worktrees at session start, shut them down and summarise the work at session end (#131)
**PRD:** .maestro/docs/features/tasks/T131-kickoff-and-wrapup-skills-resume-all/qa-plan.md@77d5317

## Global constraints

- Follow `AGENTS.md`: Node >=24.16, ESM, erasable TypeScript, `.ts` relative imports, no new dependencies, no real model CLI, herdr/cmux session or `gh` call in tests. Only `src/config/` and `src/runner/` may read `process.env`. Migrations in `src/store/migrations.ts` are append-only `{ id, sql }` entries; never edit, reorder, remove or reuse an id. New id: `2026-11-02-session-markers`.
- Work test first. Task 1 writes every automated test and fixture named below. They must compile and load, then fail for missing behavior; only minimal type stubs are allowed. Later workers make their assigned assertions pass without weakening them.
- Target files with `npm run test:file -- <files>` and finish with `npm run test:quiet`; read actual totals and failures. Never use bare `node --test`. Workers do not commit; the controller reviews each diff and commits per task with a `Task N:` subject and the required `AGENTS.md` trailers.
- **Safe-point ack (decided, not reopened).** The wrapup skill resolves each controller's Claude session name via `ListAgents`, matched by worktree name/checkout; missing or ambiguous resolution is outcome `unreachable`, handled exactly like a timeout. It sends `SendMessage` with `notify_when_idle: true` whose text tells the controller to reply `SAFE: <one-line status>`. Per controller the outcome is `safe` (a `SAFE:` reply, carrying the status text), `idle` (an idle notice with no reply — treated as safe, flagged "no status"), `timeout` (neither within the configurable wait, default 10 minutes), or `unreachable`. This lives entirely in Task 10's skill prose; no CLI/MCP primitive sends `SendMessage` or resolves `ListAgents`.
- **Phase binding, not a global flag.** `wrapup --phase prepare` returns a `sessionId`, a `prepareId` (correlates one prepare call's pane snapshot to the finalize call that follows it) and each eligible worktree's pane identity, alongside its issue and active run ids. `wrapup --phase finalize` takes `--session <id>` (required) and a per-worktree outcome map — repeatable `--outcome <worktree>=safe|idle|timeout|unreachable[:status]`, or the same as a JSON file or MCP object — instead of the earlier single `--timeout-reached` flag. Finalize never trusts prepare's snapshot for liveness: it re-resolves each worktree's pane identity itself. A worktree marked `safe`/`idle` whose pane is still live gets its pane closed and the closure confirmed; a worktree marked `timeout`/`unreachable` gets its active runs stopped, then its pane closed, both confirmed — the outcome only changes *which* steps run before closing, never whether closing is confirmed.
- **Per-worktree gating and ordering (resolves the plan/qa-plan drift the review flagged).** Within one worktree, finalize does, strictly in order: (1) stop every run that writes in that checkout and verify each one actually stopped; (2) verify the controller pane is gone (closing it first if still live); (3) only then — `git status` → `wip: wrapup <date>` commit → `stopServe` → workspace close → merged+clean removal check. `ctx.mux`'s tri-state (Task 3) already turns a herdr `"gone"`/other error into `absent`/`unknown`; enumeration and every finalize re-check additionally catch a thrown `MuxUnavailable` and treat it as `unknown` too, per worktree — it must never abort the whole call. If step (1) or (2) cannot be verified (still `live`, or `unknown` for any reason including `MuxUnavailable`), finalize skips every one of step (3)'s actions for that worktree and flags it; the only "cleanup" `unknown` ever gets is being reported. This rule is restated, not contradicted, wherever it recurs below.
- **Idempotency ledger with an exclusive lock.** `session_markers` gains a lease-style lock (`lock_owner`, `lock_expires_at`) acquired via `store.tx` (`BEGIN IMMEDIATE`) so two concurrent `finalize`/`summary` calls for the same session (e.g. a retried skill call) never interleave. `session_steps` rows move `started` → `done` | `failed`, written *before* the external action (`started`) and after it settles. On a retry, a step still `started` is reconciled by detecting its real effect instead of blindly re-running: a WIP commit by checking that worktree's `HEAD` commit message for a `wip: wrapup <session-id>` trailer (not just the date, so retries across the same day don't collide); an issue comment by listing that issue's comments for a hidden `<!-- maestro-session:<id> -->` marker; the summary doc by its already-resolved path existing. The session's `state` becomes `finalized` only when no step is `failed` or `started`; otherwise it is `partial`, and a retry resumes only the steps still `failed`/`started`.
- **Bounded, cursor-driven calls.** `kickoff`, `finalize` and `summary` each do a bounded amount of work per call — a work budget read from `Clock` (about 90s), checked between items — and return `{ done: boolean, next?: cursor }`; the skill calls again with `next` until `done`, the same shape `merge_queue_wait` already uses for its own polling loop. `prepare` stays a single call (it is read-only and cheap). The summary marks which sections hit their cap (50 issues, 100 PRs over 2 pages) so the doc and digests never imply completeness past that bound.
- **Dependency injection.** The three phase handlers (and `enumerate`) take an explicit `SessionDeps` (`src/session/deps.ts`, Task 6): `{ mux, tracker, prClient, queueDriver: { status, resume, stop }, git, clock }`. `buildDeps(ctx)` in the same file builds the real one from `Ctx`; the CLI/MCP layer (Task 9) is the only production caller of `buildDeps`. `scripts/qa-session.ts` (Task 11) builds its own fake `SessionDeps` directly and never goes through `buildDeps`.
- **Queue-driver stop verifies identity first.** Before signalling anything, `queueStop` (Task 4) checks the lock's `driver_pid`/`driver_start` against the live process the same way `ensureQueueDriver`'s `defaults().processAlive` already does (`src/queue/driver.ts`), so a reused pid is never mistaken for the driver; it reports its own outcome (`stopped` | `already_gone` | `unknown`) rather than assuming success.
- Summary data sources: `costRows(cfg, store, o)` takes `cfg` first (`src/costs/table.ts:46`). `IssueTracker.search` (`src/tracker/github.ts:256`) caps at 50 per call with no pagination, so closed-issues/filed-bugs queries pass an explicit `limit: 50` and the summary flags when 50 came back (likely truncated). Merged PRs have no tracker equivalent: search `search/issues` for `is:pr is:merged merged:>=<date>` for numbers only, then fetch each through `prClient.get(n)` (`toPull` needs `head`/`base` that search doesn't return — `src/pr/github-pr.ts:38`), capped at 2 pages (100 PRs).
- Worktree removal reuses `removeNamedWorktree` (`src/worktree/manage.ts`) as-is; Task 8 only exports its private `isMerged` check so finalize can decide *whether* to call it.

## Waves

- **Wave 1:** Task 1 alone. Verify expected failing output before implementation.
- **Wave 2:** Tasks 2, 3, 4 and 5 in parallel: store/migration (marker, lock, ledger), the mux tri-state fix, queue-driver-stop and tracker-activity/PR-listing touch disjoint production files.
- **Wave 3:** Task 6 alone: enumeration and `SessionDeps` need Task 3's fixed `Multiplexer` interface before they can type-check against it.
- **Wave 4:** Tasks 7 and 8 in parallel after Task 6: kickoff and wrapup (prepare/finalize/summary) are disjoint files, both consuming enumeration and `SessionDeps`.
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

Write every automated case against fakes only (fake clock, a fake `Multiplexer` with tri-state `findController`/`alive`/`close`/`closeWorktree` including a case that throws `MuxUnavailable`, a fake `IssueTracker`/`prClient` with a comments-listing fake, a fake `DriverDeps`-style process-identity checker, and a temporary sqlite store). Enumeration (S1, S5): porcelain/store join, tri-state liveness, a `MuxUnavailable` throw converted to `unknown` rather than aborting the call, main-checkout exclusion, detached/not-named/no-record eligibility flags. Herdr (S1): `"gone"` maps to `absent`, any other herdr call error maps to `unknown`. Kickoff (S2–S4): reopen-vs-skip matrix (live/unknown/ineligible), prompt content, conditional queue resume, marker write, and the `{ done, next }` cursor loop over more worktrees than one budgeted call covers. Wrapup prepare (S6): returns `sessionId`, `prepareId` and per-worktree pane identity/issue/status/active runs, writes nothing. Wrapup finalize (S6–S10): the four-outcome map (`safe`/`idle`/`timeout`/`unreachable`) driving which pre-close steps run but not whether closure is confirmed; the stop-then-verify-runs, then verify-pane-gone, then git-status/commit/serve-stop/workspace-close/removal ordering, with a case where step 1 or 2 can't be verified (including a `MuxUnavailable` re-check) skipping every step-3 action and flagging it; branch/base/detached-`HEAD` commit refusal; the exclusive lock rejecting a second concurrent `finalize` call for the same session; a `started`-but-uncommitted-effect step reconciling correctly on retry (commit trailer lookup, hidden-marker comment lookup, doc-path existence) without duplicating it; a forced per-worktree failure proving the rest still complete; and the session ending `partial` vs `finalized`. Queue stop (S9): process-identity verification before signalling, and each of its three outcomes. Summary phase (S11, S12): its own `--phase summary` call, `costRows(cfg, store, o)` argument order, the 50/100 caps with their truncation flag, PR-head/issue-ref-to-worktree mapping, and skipping a comment on a closed issue. Migration (S4): the new id applies cleanly, old rows still load. Skills (S13) and CLI/MCP parity (S14) per the three-phase, outcome-map, cursor-looped contract. Use minimal compile/load stubs only where necessary. Run targeted tests and record that failures arise from missing behavior, not syntax, imports or fixture errors. S15 is complete only after Task 13's full run.

### Task 2. Extend the session marker migration with a lock and a step ledger

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** 1
**Files:** src/store/migrations.ts, src/store/store.ts, src/store/sqlite.ts
**Covers:** S4

Append migration `2026-11-02-session-markers` creating `session_markers(id INTEGER PRIMARY KEY AUTOINCREMENT, main_sha TEXT NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER, state TEXT NOT NULL DEFAULT 'kicked_off' CHECK (state IN ('kicked_off','finalizing','partial','finalized')), lock_owner TEXT, lock_expires_at INTEGER)` and `session_steps(session_id INTEGER NOT NULL REFERENCES session_markers(id), step TEXT NOT NULL, key TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('started','done','failed')), started_at INTEGER NOT NULL, finished_at INTEGER, reason TEXT, PRIMARY KEY (session_id, step, key))`. Add to `Store`: `session.start({ mainSha, startedAt }): number`, `session.get(id)`/`session.latest()`, `session.setState(id, state, finishedAt?)`, `session.acquireLock(id, owner, now, leaseMs): boolean` (CAS: succeeds if unlocked, expired, or already held by `owner`), `session.releaseLock(id, owner)`, `session.stepState(id, step, key): 'started' | 'done' | 'failed' | undefined`, `session.stepStarted(id, step, key, at)`, `session.stepDone(id, step, key, at)`, `session.stepFailed(id, step, key, at, reason)`. Preserve every earlier migration. Make the migration-applies-cleanly and store round-trip (marker, lock CAS, step transitions) tests pass.

### Task 3. Fix mux controller detection to a tri-state

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** 1
**Files:** src/mux/mux.ts, src/mux/herdr.ts
**Covers:** S1

Change `Multiplexer.findController`'s return type from `Promise<unknown | undefined>` to `Promise<{ state: "live"; ref: unknown } | { state: "absent" } | { state: "unknown" }>`. In `herdr.ts`, map a found pane to `"live"`, a `HerdrCallError` with `kind: "gone"` to `"absent"`, and any other `HerdrCallError` to `"unknown"` instead of folding it into `"absent"` — keep rethrowing a genuine `MuxUnavailable`/unexpected error so callers (Task 6) decide how to treat it. Make the herdr tri-state unit case pass.

### Task 4. Add a merge-queue driver stop operation with identity verification

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** 1
**Files:** src/queue/ops.ts, src/queue/driver.ts
**Covers:** S9

Add `queueStop(ctx, deps?: Pick<DriverDeps, "processAlive">, o?: { reason?: string }): Promise<{ outcome: "stopped" | "already_gone" | "unknown" }>` to `src/queue/ops.ts`. No lock, or a lock already `legacy`, is `already_gone`. Otherwise verify the lock's `driver_pid`/`driver_start` against the live process using the same check `defaults().processAlive` performs in `src/queue/driver.ts`, before stopping the lock's `run_id` via `dispatch/stop.ts`'s `stop()` when present (fault-isolated — a stop failure does not block clearing the lock) and best-effort closing the lock's `pane_ref` through `ctx.mux.close`; a process check that can't confirm liveness (platform without `/proc`, or the process gone before the check) reports `"unknown"` rather than assuming the stop worked. Set the lock to `{ state: "legacy", generation: generation + 1, heartbeat_at: ctx.now() }`, preserving `driver_pid`/`driver_start`, and never re-arm a `continue` generation — queued entries stay queued for the next `queue resume`. Make the identity-verification and three-outcome tests pass.

### Task 5. Add time-bounded summary data, merged-PR listing and comment lookup

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** 1
**Files:** src/session/activity.ts, src/session/summary.ts, src/pr/github-pr.ts
**Covers:** S11, S12

In `github-pr.ts`'s `prClient`, add `listMergedSince(since: string): Promise<Pull[]>`: search `search/issues` for `repo:<repo> is:pr is:merged merged:>=<since>` for PR numbers only (2 pages of `per_page=50`, stopping there even if more remain), then resolve each through the existing `get(n)` (the `pulls/{n}` call `toPull` needs for `head`/`base`). Add `src/session/activity.ts` with `sessionActivity(ctx, sinceIso)` composing, each fault-isolated: closed issues and filed bugs via `requireTracker(...).search({ text: \`closed:>=${sinceIso}\` or \`created:>=${sinceIso}\`, state, limit: 50 })`, and merged PRs via `listMergedSince`; each result notes `truncated: boolean` when the cap was reached. Add `hasSessionComment(ctx, ref, sessionId): Promise<boolean>` listing an issue's comments (`issues/{n}/comments` via the existing `ghApi`/`ghJson` helpers) and checking for a `<!-- maestro-session:<id> -->` marker — used by Task 8's idempotent `postDigests` retry. Add `src/session/summary.ts` with `mapToWorktrees(activity, worktrees)` (a merged PR's `branch` against each worktree's recorded branch; an issue ref against each worktree's stored `issue`), `buildSummary(ctx, { marker, worktrees, outcomes })` using `costRows(ctx.cfg, ctx.store, { since: new Date(marker.startedAt).toISOString(), by: "tier" })` plus the mapped, truncation-flagged activity and each worktree's open work/blockers, `writeSummary(ctx, summary)` writing `.maestro/docs/sessions/<YYYY-MM-DD-HHMM>.md` (appending `-2`, `-3`, ... on a collision), and `postDigests(ctx, activity, sessionId)` embedding the hidden marker, fetching each touched issue first and posting only when still `open` and not already (per `hasSessionComment`) commented. Make the mapping, pagination/truncation and open-check/idempotent-comment tests pass.

### Task 6. Enumerate worktrees with tri-state eligibility and session dependency injection

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** 1, 3
**Files:** src/session/enumerate.ts, src/session/deps.ts
**Covers:** S1, S5

Add `src/session/deps.ts`: the `SessionDeps` type (`{ mux, tracker, prClient, queueDriver: { status, resume, stop }, git, clock }`) and `buildDeps(ctx): SessionDeps` assembling the real instances from `Ctx` (`ctx.mux`, `requireTracker(ctx.cfg, { env: ctx.env })`, `prClient({ repo, env: ctx.env })`, `{ status: () => queueStatus(ctx), resume: () => ensureQueueDriver(ctx), stop: () => queueStop(ctx) }`, the `git` helper from `src/worktree/worktree.ts`, and `{ now: ctx.now, sleep }`). Add `listWorktrees(deps, cfg, env)` to `enumerate.ts`: run `git worktree list --porcelain` in `cfg.mainCheckout`, exclude the main checkout itself, and for every other entry resolve its `muxState`-equivalent record and tri-state liveness via `deps.mux.findController({ cwd: path, label: "controller" })`, catching a thrown `MuxUnavailable` and mapping it to `status: "unknown"` rather than letting it abort the whole enumeration. Return `{ path, branch, issue?, status: "live" | "absent" | "unknown", eligible: boolean, reason? }` per worktree — ineligible (`reason: "detached" | "not-named" | "no-record"`) for a detached `HEAD`, a path outside `namedWorktreePath`'s convention, or one with no stored record. Make the enumeration join, tri-state, `MuxUnavailable`-to-`unknown` and eligibility tests pass.

### Task 7. Implement cursor-driven kickoff

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** 2, 6
**Files:** src/session/kickoff.ts
**Covers:** S2, S3, S4

Add `kickoff(deps, ctx, o?: { cursor?: string }): Promise<{ done: boolean; next?: string; reopened: ...; skipped: ...; sessionId?: number }>`. On the first call (`!o?.cursor`), call `listWorktrees` (Task 6) and `ctx.store.session.start({ mainSha: deps.git(ctx.cfg.mainCheckout, ctx.env, "rev-parse", "HEAD"), startedAt: deps.clock.now() })`, recording the id for every subsequent call to return. Process eligible `absent` worktrees in order, calling `startWork(ctx, { branch, reopen: true, prompt })` (`src/worktree/manage.ts`) with a "pick up where you left off" prompt naming the branch and, when present, the stored issue ref; skip (no call) any `live`, `unknown`, or ineligible entry. Stop and return `{ done: false, next }` once the work budget (from `deps.clock`) is spent with worktrees remaining; resume from `next` on the following call. Call `ensureQueueDriver` (via `deps.queueDriver.resume()`) only once, when all worktrees are processed and `deps.queueDriver.status().entries` has at least one `queued` entry, then return `{ done: true, sessionId }`. Make the reopen/skip matrix (including unknown-skips), prompt content, queue-resume-conditional, marker-write and cursor-loop tests pass.

### Task 8. Implement wrapup prepare, finalize and summary phases

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** 2, 4, 5, 6
**Files:** src/session/wrapup.ts, src/worktree/manage.ts
**Covers:** S6, S7, S8, S9, S10, S11, S12

Export `isMerged` from `src/worktree/manage.ts` (no behavior change) for reuse here. Add `wrapupPrepare(deps, ctx)`: call `listWorktrees`; for each eligible entry return `{ path, branch, issue?, status, pane, activeRunIds }`, plus a fresh `sessionId` (from `ctx.store.session.latest()`) and a `prepareId` correlating this snapshot — nothing is written. Add `wrapupFinalize(deps, ctx, o: { sessionId: number; outcomes: Record<string, "safe" | "idle" | "timeout" | "unreachable">; cursor?: string }): Promise<{ done: boolean; next?: string; results: Record<string, { ok: true } | { skipped: true; reason: string } | { failed: true; reason: string } }>`. First call `ctx.store.session.acquireLock(sessionId, owner, deps.clock.now(), leaseMs)`, failing fast if another finalize holds it; set the marker's state to `"finalizing"`. Re-enumerate pane identity per worktree (never trust `prepare`'s snapshot). Per worktree, strictly in order, each guarded by the step ledger (`stepState` → skip if `"done"`, reconcile if `"started"`, else `stepStarted` before acting and `stepDone`/`stepFailed` after): (1) for `timeout`/`unreachable` outcomes, stop that checkout's active runs via `stop()` with reason `"wrapup timeout"` or `"wrapup unreachable"` and verify each is stopped; (2) close the pane if still live and re-resolve its tri-state status to confirm `absent`; if (1) or (2) cannot be verified as settled (still `live`, or `unknown` including a `MuxUnavailable` re-check), record that worktree `skipped` and move on — none of step (3) runs for it; (3) otherwise, read `git status`, commit `wip: wrapup <session-id> <date>` on the worktree's own branch (refusing `main`/the configured base or a detached `HEAD`, never pushing — a retry reconciles a `started` commit step by checking `HEAD`'s message for that trailer before committing again), `stopServe`, close the workspace, and check `isMerged` + clean before calling `removeNamedWorktree`. Call `queueStop` (Task 4, via `deps.queueDriver.stop()`) once per session through the same ledger. Respect the work budget, returning `{ done: false, next }` mid-loop; when every worktree and the queue stop are `done`/`failed`, set the marker to `"finalized"` if nothing is `failed`/`started`, else `"partial"`, release the lock, and return `{ done: true, results }`. Add `wrapupSummary(deps, ctx, o: { sessionId: number; cursor?: string })`, its own bounded/cursor call: build and write the summary and post digests (Task 5's `buildSummary`/`writeSummary`/`postDigests`, idempotent via the step ledger and `hasSessionComment`), returning `{ done, next?, docPath? }`. Make the prepare-shape, four-outcome-map, ordering-and-gating (including the `MuxUnavailable` re-check case), lock-rejects-concurrent-finalize, ledger-reconciliation-on-retry, forced-per-worktree-failure, removal-matrix, `partial`-vs-`finalized` and summary-phase tests pass.

### Task 9. Wire session kickoff/wrapup phases into the CLI and MCP server

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** 7, 8
**Files:** src/cli/args.ts, src/cli/main.ts, src/mcp/tools.ts
**Covers:** S14

Add `session kickoff [--cursor C] [--json]` and `session wrapup --phase prepare | --phase finalize --session ID (--outcome W=safe|idle|timeout|unreachable[:status])... [--cursor C] | --phase summary --session ID [--cursor C] [--json]` to `USAGE`/`SPECS` (accept the outcome map equivalently as `--outcomes-file F` for a JSON object), handled in a new `case "session"` in `main.ts` calling `buildDeps(ctx)` (Task 6) once per invocation and then `kickoff`/`wrapupPrepare`/`wrapupFinalize`/`wrapupSummary` (Tasks 7, 8), printing JSON or a short human summary including `done`/`next`. Register `session_kickoff` and `session_wrapup` MCP tools (the latter taking `phase`, `session_id`, `outcomes`, `cursor`) calling the same functions with the same real `buildDeps(ctx)`. Make the CLI and MCP parity tests pass.

### Task 10. Write the kickoff and wrapup skills

**Role:** dev
**Tier:** pool
**Wave:** 6
**Depends on:** 9
**Files:** plugin/skills/kickoff/SKILL.md, plugin/skills/wrapup/SKILL.md
**Covers:** S6, S13

Write `plugin/skills/kickoff/SKILL.md`: at session start, in the main checkout, call `session_kickoff`/`maestro session kickoff`, looping on `next` until `done`, and report which worktrees were reopened, which were `live`/`unknown`/ineligible and skipped, and whether the queue driver was resumed. Write `plugin/skills/wrapup/SKILL.md`: call `session wrapup --phase prepare`; for each worktree reported `live`, resolve its controller's session via `ListAgents` (by worktree name/checkout — missing or ambiguous is outcome `unreachable`) and send it one `SendMessage` with `notify_when_idle: true` whose text asks it to reach a safe point and reply exactly `SAFE: <one-line status>`; wait up to a configurable timeout (default 10 minutes, overridable) narrating progress, classifying each controller `safe` (got the `SAFE:` reply), `idle` (an idle notice with no reply — treat as safe, flag "no status"), `timeout`, or `unreachable`; call `session wrapup --phase finalize --session <id>` with that outcome map, looping on `next` until `done`; then `session wrapup --phase summary --session <id>`, looping the same way; report per worktree any kept `wip: wrapup` commit or unverified-exit flag, any run/controller stopped, services/driver/workspaces closed, any worktree removed, and the summary doc path (noting any truncated section), pointing the user at it for merged PRs, closed issues, filed bugs and remaining blockers. Keep both under the required frontmatter; name only commands that resolve against `USAGE`. Make `test/skills.test.ts`'s existing checks, plus the new phase-contract and `SAFE:`-protocol content checks from Task 1, pass for both files.

### Task 11. Build the in-process sign-off harness

**Role:** dev
**Tier:** pool
**Wave:** 6
**Depends on:** 9
**Files:** scripts/qa-session.ts
**Covers:** none — manual sign-off harness, judged by the controller (S16)

Model the scratch repo setup on `scripts/qa-tune.ts` (its own disposable OS temp directory, `git init`, minimal `.maestro/config.yml`), but build a fake `SessionDeps` directly (never `buildDeps`) and call the real `kickoff`, `wrapupPrepare`, `wrapupFinalize`, `wrapupSummary` (Tasks 7, 8) in-process against a `Ctx` from that scratch repo. Create three real worktrees under the scratch main checkout (one to stay clean, one for the reviewer to dirty, one already merged and clean for the removal case), a fake mux reporting one `live`, one `absent`, one `unknown`, one queued merge-queue entry, one open issue and one already-merged PR fixture whose head matches a worktree's branch. Pause between `kickoff`, `prepare` and `finalize` (a stdin prompt, or a `--step` flag with progress persisted in the scratch dir) so the reviewer can dirty the designated worktree before `finalize` runs; print each phase's result object (looping any `{ done: false, next }` itself) and the scratch repo's path. It must be idempotent on rerun and invoke no real model CLI, herdr/cmux session or `gh` call. Run it once end to end and confirm every phase's printed result is reachable; the controller judges S16 manually per the qa-plan's sign-off steps.

### Task 12. Document session kickoff/wrapup

**Role:** tech-writer
**Tier:** pool
**Wave:** 6
**Depends on:** 9
**Files:** docs/setup.md
**Covers:** none — documentation only

Add a short section explaining `maestro session kickoff` and `session wrapup --phase prepare|finalize|summary` and their MCP tools: what kickoff reopens and resumes; what prepare reports; the wrapup skill's `ListAgents`/`SendMessage`/`SAFE:` reply protocol and the four outcomes between prepare and finalize; what finalize's per-worktree ordering (stop-and-verify runs, verify pane gone, then git status/commit/serve-stop/workspace-close/removal) means for a worktree that can't be verified; the exclusive lock and step-ledger idempotency; the `{ done, next }` cursor loop; the documented 50-result/2-page summary caps and their truncation flag; and where the session summary doc and per-issue digest comments land. Cross-reference the existing merge-queue and worktree sections rather than restating them.

### Task 13. Verify integrated automated suite

**Role:** qa
**Tier:** pool
**Wave:** 7
**Depends on:** 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12
**Files:** none
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15

Run targeted tests with `npm run test:file -- <files>` and the full suite once with `npm run test:quiet`; read actual totals and failures. Confirm every `test/session/*.test.ts` source uses injected fakes only — no real model CLI, herdr/cmux session or `gh` call — and that the migration remains append-only. Report any failures to the controller for the owning task to fix, without weakening assertions. S16 remains the controller's manual sign-off via Task 11's harness.

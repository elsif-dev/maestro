# QA Plan: T131 kickoff and wrapup skills resume all worktrees

**Status:** Draft
**Task:** T131 Kickoff and wrapup skills: resume all worktrees at session start, shut them down and summarise the work at session end (#131)
**PRD:** .maestro/docs/features/tasks/T131-kickoff-and-wrapup-skills-resume-all/plan.md@89c0c8a

## Acceptance criteria

- AC1: Enumerate worktrees by joining `git worktree list` with the store's worktree/mux records, resolving each controller to a tri-state `live` / `absent` / `unknown` (a herdr `"gone"` error maps to `absent`; any other herdr call error maps to `unknown`, never `absent`).
- AC2: Kickoff reopens each eligible worktree whose controller is `absent` via `start --reopen`, with a "pick up where you left off" prompt; it skips any worktree whose controller is `live` or `unknown`.
- AC3: Kickoff resumes the merge-queue driver when entries are queued.
- AC4: Kickoff records a session marker — session id, main sha, `started_at`, `finished_at` and `state` — through a new append-only migration, plus a companion `session_steps` idempotency ledger.
- AC5: Eligibility is per-worktree, scoped by verified git paths: the main checkout is excluded from enumeration; a detached-HEAD worktree, one outside the named-worktree path convention, or one with no store record is still reported, but is never reopened or removed.
- AC6: `session wrapup --phase prepare` is non-destructive and returns each eligible worktree's controller identity, tri-state status and active run ids; the wrapup skill then sends each `live` controller a `SendMessage` with `notify_when_idle: true` and waits up to a configurable timeout (default 10 minutes).
- AC7: `session wrapup --phase finalize [--timeout-reached]` stops runs that have not reached a safe point by the timeout, with a recorded reason.
- AC8: Finalize closes a live controller's pane, then re-resolves its tri-state status and only commits worktree leftovers as `wip: wrapup <date>` when that re-check reports `absent`; an `unknown` or `live` re-check skips the commit and flags it as unverified. The commit always refuses `main`/the configured base branch and a detached `HEAD`, and never pushes.
- AC9: Finalize stops serve/proxy, the merge-queue driver (new stop operation) and remaining runs, and closes mux workspaces, with per-worktree/per-step failure isolation (one worktree's or step's failure does not block the rest) and idempotent retry — calling finalize twice records no duplicate commit, stop or issue comment.
- AC10: Wrapup removes a worktree only if it is verified merged and clean.
- AC11: The summary covers data since the kickoff marker — costs via `costRows(cfg, store, o)`, merged PRs (number-search then fetch, capped at 2 pages), closed issues and filed bugs (capped at 50 each) — mapping a merged PR's head to a worktree's branch and an issue ref to a worktree's stored issue, and open work/blockers per worktree.
- AC12: The summary is written to a collision-safe `.maestro/docs/sessions/YYYY-MM-DD-HHMM.md` (appending `-2`, `-3`, ... on a filename clash), and a digest comment is posted on each touched issue only after confirming it is still open.
- AC13: Both `plugin/skills/kickoff/SKILL.md` and `plugin/skills/wrapup/SKILL.md` exist and pass the skill test suite, including the phase-contract content checks.
- AC14: `maestro session kickoff` and `maestro session wrapup --phase prepare|finalize [--timeout-reached]`, plus matching `session_kickoff`/`session_wrapup` MCP tools, exist.
- AC15: Tests never call a real model CLI, a real herdr/cmux session, or a real `gh` call.

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | Worktree enumeration joins `git worktree list` with the store's worktree/mux records and resolves tri-state liveness; `findController` itself maps a `"gone"` herdr error to `absent` and any other herdr call error to `unknown`, not `absent` | AC1 | automated | n | `test/session/enumerate.test.ts` — porcelain/store join and tri-state liveness; `test/mux/herdr.test.ts` — gone-vs-other-error unit case |
| S2 | Kickoff reopens, via `start --reopen`, every eligible worktree whose controller is `absent`, sending a "pick up where you left off" prompt; worktrees whose controller is `live` or `unknown`, and ineligible entries, are skipped and not double-started | AC2 | automated | n | `test/session/kickoff.test.ts` — reopen-vs-skip matrix covering live, unknown and ineligible skips, prompt content assertion |
| S3 | Kickoff resumes the merge-queue driver only when the queue has at least one queued entry; an empty queue leaves the driver untouched | AC3 | automated | n | `test/session/kickoff.test.ts` — queue resume conditional, using a fake `ensureQueueDriver` |
| S4 | Kickoff records a session marker (session id, main sha, `started_at`, `state: "kicked_off"`) through the new migration; the marker and its `session_steps` ledger round-trip through the store | AC4 | automated | n | `test/store/migrations.test.ts` — new migration id applies cleanly, old rows still load; `test/session/kickoff.test.ts` — marker write/read round-trip |
| S5 | Enumeration excludes the main checkout itself; a detached-`HEAD` worktree, one outside the named-worktree path convention, and one with no `muxState` record are each reported with their liveness but flagged ineligible for reopen or removal | AC5 | automated | n | `test/session/enumerate.test.ts` — main-checkout exclusion, detached/not-named/no-record eligibility flags |
| S6 | `wrapup --phase prepare` returns each eligible worktree's controller session/pane identity, issue, tri-state status and active run ids without writing anything; the wrapup skill sends one `SendMessage` with `notify_when_idle: true` per `live` controller and waits for idle notices or replies up to a configurable timeout (default 10 minutes) | AC6 | automated | n | `test/session/wrapup.test.ts` — prepare shape and no-write assertion; `test/skills.test.ts` — wrapup skill's `SendMessage`/`notify_when_idle`/timeout content |
| S7 | `wrapup --phase finalize --timeout-reached` stops a worktree's still-active runs with reason `"wrapup timeout"`; finalize without `--timeout-reached` (or a worktree that already settled) does not force-stop it | AC7 | automated | n | `test/session/wrapup.test.ts` — timeout-reached-stop vs already-settled cases, asserting `stop()`'s reason |
| S8 | Finalize closes a `live` controller's pane, then re-resolves its status; only an `absent` re-check reads `git status` and commits leftovers as `wip: wrapup <date>` on the worktree's own branch (never `main`/the configured base, never a detached `HEAD`, never pushed); an `unknown` or `live` re-check skips the commit and flags it unverified instead of risking a commit mid-write | AC8 | automated | n | `test/session/wrapup.test.ts` — close-then-reconfirm ordering, unknown-after-close skip+flag, branch/base/detached-`HEAD` refusal |
| S9 | Finalize fans out over `stopServe`, the new queue-driver stop operation, remaining `stop()` calls and mux workspace close, with one worktree's forced step failure proving the others still complete; calling finalize a second time repeats no already-recorded step (no duplicate commit, stop or comment) via the session-step ledger | AC9 | automated | n | `test/session/wrapup.test.ts` — fan-out with one forced per-worktree failure; double-finalize-is-a-no-op case; `test/queue/driver.test.ts` — new driver-stop-operation case |
| S10 | Finalize removes a worktree only when it is verified merged and clean; a merged-but-dirty or unmerged-but-clean worktree is skipped and flagged instead of removed | AC10 | automated | n | `test/session/wrapup.test.ts` — merged+clean / merged+dirty / unmerged+clean removal matrix |
| S11 | The summary composes costs via `costRows(cfg, store, o)` (correct argument order) since the marker's `started_at`, merged PRs via number-search then per-number fetch capped at 2 pages, and closed issues/filed bugs each capped at 50, mapping a merged PR's head to a worktree's branch and an issue ref to a worktree's stored issue | AC11 | automated | n | `test/session/wrapup.test.ts` — `costRows` argument order, pagination/result caps, PR-head/issue-ref-to-worktree mapping |
| S12 | The summary doc is written to `.maestro/docs/sessions/YYYY-MM-DD-HHMM.md`, appending `-2`, `-3`, etc. on a filename collision; a digest comment is posted on a touched issue only after re-fetching it and confirming it is still open | AC12 | automated | n | `test/session/wrapup.test.ts` — summary filename collision handling; open-check-before-posting case |
| S13 | `plugin/skills/kickoff/SKILL.md` and `plugin/skills/wrapup/SKILL.md` exist with valid frontmatter, every `maestro ...` command they reference resolves against `USAGE`, and the wrapup skill's prepare/send-message/wait/finalize phase contract is present | AC13 | automated | n | `test/skills.test.ts` — both skills present, command-reference checks, phase-contract content checks |
| S14 | `maestro session kickoff` and `maestro session wrapup --phase prepare\|finalize [--timeout-reached]`, plus `session_kickoff`/`session_wrapup` MCP tools, exist and produce equivalent results for the same phase and inputs | AC14 | automated | n | `test/cli/cli.test.ts` — session kickoff/wrapup CLI phases; `test/mcp/server.test.ts` — matching MCP tools |
| S15 | The full suite exercises kickoff/prepare/finalize using fakes for git, store, mux, tracker, PR client and the queue driver; no test starts a real model CLI, a real herdr/cmux session or a real `gh` call | AC15 | automated | n | `npm run test:quiet` — full suite; `test/session/*.test.ts` sources must use injected fakes only |
| S16 | Run `kickoff`, `wrapupPrepare` and `wrapupFinalize` in-process against a scratch repo with one worktree reported live, one absent and one unknown, and judge each phase's printed result: the absent worktree reopens with a sensible "pick up where you left off" prompt while the live and unknown ones are skipped; the queue driver resumes/stops only when warranted; a dirtied worktree gets a kept local `wip:` commit only after its controller re-checks absent; serve/proxy/queue driver/workspaces stop; a merged+clean scratch worktree is removed; and the session doc plus per-issue digest comments read sensibly | AC9 | manual | y | Manual review of `scripts/qa-session.ts`'s printed output — use the sign-off steps below |

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|
| S16 | n/a (CLI) | Run the setup command below. It is an in-process harness, not a CLI to drive by hand: it builds a scratch main checkout and three worktrees (one reported `live`, one `absent`, one `unknown` by an injected fake `Multiplexer`), seeds one queued merge-queue entry, one open issue and one already-merged PR fixture, then calls the real `kickoff`, `wrapupPrepare` and `wrapupFinalize` functions against that scratch `Ctx` and prints each phase's result object plus the scratch repo's path. Judge the printed kickoff result (absent worktree reopened with the pick-up prompt; live/unknown skipped; queue driver resumed since an entry is queued), dirty the designated scratch worktree yourself, re-run the harness's finalize step and judge the printed result (dirty worktree's `wip: wrapup <date>` commit kept only once its controller re-check is `absent`; serve/proxy/queue driver stop; the merged+clean scratch worktree removed), then open `.maestro/docs/sessions/<date>*.md` under the printed scratch path and the fake tracker's recorded comment calls, and judge that they summarise the session sensibly. | none | Scratch main checkout and three worktrees, fake `Multiplexer`, fake `IssueTracker`/`prClient`, one queued merge-queue entry — all built by the harness |

### Seed data and fixtures

`scripts/qa-session.ts` creates its own disposable scratch main checkout (`git init` plus a minimal `.maestro/config.yml`, modeled on `scripts/qa-tune.ts`) with three real worktrees: one left clean for the `live` case, one for the reviewer to dirty for the `absent`-after-close commit case, and one pre-merged and clean for the removal case. It seeds an injected fake `Multiplexer` reporting those three statuses, one queued merge-queue entry, a fake `IssueTracker` with one open issue, and a fake `prClient` with one already-merged PR fixture whose head matches one worktree's branch. No real GitHub, herdr/cmux session, or model CLI is used anywhere in the harness.

### Accounts

None. Sign-off runs entirely in-process against the harness's fakes and scratch repo; no provider login is required.

### Flags and config

The harness takes no CLI flags itself; it calls `kickoff`, `wrapupPrepare` and `wrapupFinalize` directly with a `Ctx` built from the scratch repo and injected fakes, printing each result. There is no standalone `maestro session ...` CLI invocation to run separately against those fakes — a separate process cannot see them.

### Services

None. No ports, live MCP server, or network service is needed; the mux, tracker and PR client are all injected fakes inside the harness process.

### Stubs and reset

The harness's fake clock, fake `Multiplexer` (tri-state `findController`, `close`, `closeWorktree`), fake `IssueTracker`/`prClient`, and the scratch sqlite store are all owned by `scripts/qa-session.ts` and are disposable. Re-run the harness to recreate the scratch state; remove only the printed scratch directory after review.

### Setup command

`node scripts/qa-session.ts`

Builds the scratch main checkout and three worktrees, seeds the fakes and fixtures described above, calls the real `kickoff`/`wrapupPrepare`/`wrapupFinalize` in-process, and prints each phase's result object plus the scratch repo's path for manual inspection. It must be idempotent on rerun and invoke no real model CLI, herdr/cmux session, or `gh` call.

## Risk areas

- Collapsing `unknown` into `absent` (or vice versa) anywhere — reopen, the pre-stop check, or the post-close re-check — causes a duplicate controller, a skipped safe-point commit, or a destructive action against a worktree whose true state was never confirmed.
- The close-then-reconfirm ordering before a WIP commit is the only guard against committing mid-write; a re-check that runs before the pane actually closes, or that treats `unknown` as good enough, risks a corrupt commit.
- The WIP commit's branch/base/detached-`HEAD` refusal and never-push guarantee are the only thing stopping wrapup from polluting or publishing `main` or a shared branch.
- Idempotent retry depends entirely on the `session_steps` ledger; a step recorded done too early (before it actually succeeded) silently drops that action on a later finalize, while one recorded too late duplicates a commit, stop or issue comment.
- Per-worktree/per-step failure isolation must hold under a forced failure — one worktree's stop, commit or removal failure must never leave another worktree's steps unexecuted or the session marker stuck in `"finalizing"`.
- Worktree removal must independently verify merged and clean; a merge-check false positive on a no-op-looking merge, or acting on staleness in the clean check, risks discarding uncommitted work.
- The summary's pagination caps (50 per tracker search, 2 pages / 100 PRs) are documented limits, not defects — a summary spanning a very long session will silently miss older items past the cap, which the digest and doc should not misrepresent as complete.
- Posting a digest comment on an issue that has since closed would be a stale write; the open-check before posting is the only guard.
- Eligibility (main-checkout exclusion, detached/not-named/no-record flags) is derived from `git worktree list` run against `ctx.cfg.mainCheckout` — a stale or wrong `mainCheckout` would misreport every worktree's eligibility at once.

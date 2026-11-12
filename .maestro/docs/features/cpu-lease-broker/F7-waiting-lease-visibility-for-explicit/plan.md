# `waiting_lease` visibility for explicit-tool requests in `status`/`wait` build plan

**Status:** Approved
**Feature:** F7 `waiting_lease` visibility for explicit-tool requests in `status`/`wait` (#192)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@1611527
**Architecture:** .maestro/docs/features/cpu-lease-broker/F7-waiting-lease-visibility-for-explicit/architecture.md@754e163
**UX:** .maestro/docs/features/cpu-lease-broker/F7-waiting-lease-visibility-for-explicit/ux.md@f23969d
**QA plan:** .maestro/docs/features/cpu-lease-broker/F7-waiting-lease-visibility-for-explicit/qa-plan.md@aee08f0

## Global constraints

- Work test first. Task 1, alone in wave 1, writes failing tests for every automated QA scenario S1–S12 before production or documentation changes. Name each new test `F7 S<n> …`. Each named S4 and S6 test includes a live hosted explicit-row positive control that is red against current code. Preservation clauses in those tests may already pass; record them as green in the failure inventory and keep them. Every other new scenario assertion should be red. Record the observed failure for each scenario and keep those assertions while implementing. S13 is manual. No credentials, accounts, feature flags, daemons, or external services are required.
- Follow AGENTS.md: Node `>=24`, ESM, erasable TypeScript, `.ts` relative imports, and no new dependencies. Only `src/config` and `src/runner` read `process.env`. `src/lease/pause.ts` and `src/dispatch` receive `env`, the lease path, the clock, and `LeaseDeps` from those callers. Unit tests and the MCP S12 test use a fake clock, injected `LeaseDeps` (`procStart`, `bootId`, `HostProbe`), and temporary project stores and `leases.db` files. The CLI S12 check is the exception: `maestro()` spawns the CLI (`test/cli/cli.test.ts:641`), and `buildCtx` uses `Date.now` plus `realProbe` (`src/cli/context.ts:17-22`), so that check uses a real live holder and a bounded elapsed-time assertion. No test starts a model CLI, cmux, herdr, or a real mux session, and no test reads the real user home.
- Leave `leases.db` at `PRAGMA user_version=1` and `lease_meta` minor 2 (bug #218). Add no lease-schema migration and no `lease_meta` bump. Project migrations stay append-only: the new id is `2026-11-12-explicit-lease-pause`, and it is the last `{ id, sql }` entry on the merged tree. On this branch the tail is `2026-11-10-command-samples`. Sibling `feat/193` (F8, #193) already appends `2026-11-11-cohorts` after that id and plans `2026-11-11-load-failure`. F7 appends after whichever of those are on main at merge. Do not hard-pin the predecessor, edit older ids, or reorder them. If that F7 id is already taken, pick a new unused id and still append it last.
- `feat/193` also edits `src/dispatch/status.ts`, `wait.ts`, `stop.ts`, `src/runner/run.ts`, `src/lease/wait.ts`, `gate.ts`, `report.ts`, and `src/store/sqlite.ts`. Whoever merges second rebases onto the other and keeps its own migration last. F7's finish account inside `conclude` runs before F8's load-verdict finalizer when that finalizer wraps `buildReport`. F7 adds optional `RunOpts.leaseDeps` and does not add `RunOpts.hostProbe`. When F8's `RunOpts.hostProbe` is present, the pause deps use that same injected probe. F7 does not edit `src/dispatch/stop.ts`, `src/dispatch/resume.ts`, `src/dispatch/report.ts`, `src/lease/db.ts`, `src/lease/explicit.ts`, `src/lease/wait.ts`, `src/lease/gate.ts`, `src/mcp/worker.ts`, or `src/mcp/tools.ts`.
- Preserve the approved contract in `architecture.md@754e163` and `ux.md@f23969d`. Persisted `runs.status` stays hosted. `status` overlays `waiting_lease` from live queued `kind='explicit'` rows for that run's latest launched attempt, using F6's one snapshot and F1's field names. `input_required` keeps its status and `open_questions`. After grant, release, cancel, expiry, or reclaim, the next status shows the persisted status and copies no receipt onto the row. Grant leaves the row in `holders` (`src/lease/db.ts:229`). Release of that granted row deletes it and writes a `released` receipt (`src/lease/db.ts:415-418`). `wait` stays a pending id with no countdown. The pause extends `deadline_at` and `lease_wait_ms` for the union of queued explicit time; `lease_pause_accounted_until` survives the close so a stale snapshot cannot add `now - enqueued_at` again. `finish: true` never opens a pause.
- Each task runs `npm run test:file -- <files>` for the tests it covers and reads the output. A task that edits `src/` also runs `npm run typecheck`. After Tasks 3–5, the last code tasks, the controller acquires a CPU lease and runs `npm run test:quiet` once. Never invoke bare `node --test`. `Tier: pool` means omit a tier override. The controller reviews each diff with `git diff` and the reviewer role before commit. Tasks in the same wave have disjoint Files lists and do not depend on each other.

## Waves

Wave 1 is Task 1 only. Its new S1–S3, S5, and S7–S12 assertions should be red against the current code, while every pre-existing test stays green. Each named S4 and S6 test is red because it contains a live hosted explicit-row positive control; preservation clauses in those tests may already pass, and the failure inventory says which. Wave 2 is Task 2, the store columns, the appended migration, and `accountExplicitPause`. Wave 3 runs four file-disjoint tasks: Task 3 (status overlay), Task 4 (`wait` and `conclude`), Task 5 (runner tick and finish), and Task 6 (tech-writer, `docs/setup.md` only). Tasks 3–5 depend on Task 2. Task 6 depends on Task 1. After Tasks 3–5 have landed, the controller runs the full-suite gate under a CPU lease. Wave 4 is Task 7, the S13 fixture, which depends on Tasks 3–5 and does not change `src/`.

### Task 1. Write failing automated scenario tests

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/dispatch/status.test.ts, test/lease/explicit-pause.test.ts, test/dispatch/lease-wait.test.ts, test/runner/lease.test.ts, test/store/migrations.test.ts, test/cli/cli.test.ts, test/mcp/server.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12

Write at least one `F7 S<n>` test for each automated scenario. Use `test/helpers` project fixtures, an injected fake clock, fake `HostProbe`, fake `procStart` and `bootId`, and temporary `leases.db` plus a temporary project store. Append to the existing files. Create `test/lease/explicit-pause.test.ts` as new. Do not change production code, docs, or assertions outside these tests. A missing `src/lease/pause.ts` export is reached with a dynamic import inside the new S2 test so the rest of the suite still loads. Do not add a static import of that module to an existing test file. Keep the current per-run status, prefix-wait, runner, migration, CLI, and MCP tests intact, including the tail pin `2026-11-10-command-samples` in `test/store/migrations.test.ts`.

- S1: one live queued explicit row on a persisted `running` run with a launched attempt. Status JSON is `waiting_lease`, `lease_waiter` `live`, the head's machine-wide position, and `lease_wait_s` from `enqueued_at` with the tenth-second rounding in `src/dispatch/status.ts`. The stored status is still `running`.
- S2: two queued explicit rows. Position is the F4 head (`priority DESC, enqueued_at ASC, id ASC`). Displayed wait uses the earlier `enqueued_at`. Two `accountExplicitPause` calls, one standing in for `wait` and one for the runner, with clocks apart, add the union once. The compare-and-set loser adds only the tail after the stored high-water mark. A caller whose snapshot still shows the row after the other caller has closed does not add `now - enqueued_at` a second time.
- S3: `wait` past `timeout_s` and past 60 seconds, with a live matching explicit row, returns the id in `pending`, writes no report and no `never_started`, and does not call `ensureWaiter`. The JSON has no countdown or remaining-budget field. The project-store update does not change `leases.db` row contents.
- S4: name `F7 S4 prefix waiting_lease stays on the F1 path` in `test/dispatch/status.test.ts` and in `test/dispatch/lease-wait.test.ts`. A persisted prefix `waiting_lease` run keeps F1's status fields, and `wait` still calls `ensureWaiter`, even when an explicit row exists. Those preservation clauses may already pass. The same named test also seeds a hosted `running` attempt with a live queued explicit row and expects the overlay on status and a pending `wait` that does not call `ensureWaiter`. That positive control is red today.
- S5: in `test/dispatch/status.test.ts` and `test/dispatch/lease-wait.test.ts`, cover grant, grant-then-release, cancel, expiry, and reclaim. Grant leaves the row in place with `state='granted'` (`readLeaseSummary` puts it in `holders` at `src/lease/db.ts:229`), so the overlay ends while the row still exists. Release then deletes that granted row and writes a `released` receipt (`releaseExplicit` at `src/lease/db.ts:415-418`). Cancel, expiry, and reclaim delete the active row and write their receipt. The next status and wait show the persisted status and omit `waiting_lease`, `lease_position`, `lease_waiter`, and any receipt field. A second queued row for the same run keeps the overlay.
- S6: name `F7 S6 controller and dead holder leave the hosted run alone` in `test/dispatch/status.test.ts` and in `test/dispatch/lease-wait.test.ts`. A controller row with `run_id` null changes no run and still appears in the machine queue. A dead explicit holder does not overlay, does not pause `wait` or the deadline, and does not call `ensureWaiter`. Those preservation clauses may already pass. The same named test also seeds a hosted run with a live queued explicit row and expects `waiting_lease` on status and a pending `wait`. That positive control is red today.
- S7: persisted `input_required` stays `input_required`, keeps `open_questions`, and gains the live lease fields.
- S8: a thrown lease snapshot sets `lease_error`, leaves the persisted status, and does not overlay. `wait` and the runner still enforce the stored deadline and do not call `ensureWaiter`.
- S9: with a queued row and the original deadline already past, one runner tick does not stop the attempt. The tick compares the deadline read back after accounting, not the `run` object from process start. `deadline_at` and `lease_wait_ms` move forward. After the row is gone, the remaining budget can time the run out. This test may wait a single real 250 ms tick, with injected `now` already past the original deadline.
- S10: `conclude` builds the report from a run re-read after the finish flush in the same transaction. `duration_s` excludes `lease_wait_ms`. A flush that happens only after `buildReport` fails. `finish: true` with a closed pause and a still-queued snapshot does not open a pause or add `now - enqueued_at`. The runner path clears the tick interval, flushes, and only then writes the exit.
- S11: `2026-11-12-explicit-lease-pause` exists, it is the last migrations entry, and `2026-11-10-command-samples` remains at an earlier index. Do not assert that `command-samples` is the immediate predecessor. Leave the pre-existing tail test green and failing this new test until Task 2 appends the id.
- S12: append blocks beside the existing status harnesses. The MCP test in `test/mcp/server.test.ts` calls status in-process with a fake clock and injected `LeaseDeps`, and it asserts the same tenth-second `lease_wait_s` as the unit tests. The CLI test in `test/cli/cli.test.ts` goes through `maestro()` (`:641`), which spawns the CLI. That process builds its own context with `Date.now` and `realProbe` (`src/cli/context.ts:17-22`) and cannot take a fake clock or injected `LeaseDeps`. Seed its queued explicit row with a real live holder: a `sleep` child whose pid, `procStart`, and boot id match the row, kept alive until the subprocess returns, then killed. Assert `lease_waiter` `live`, a numeric `lease_position`, and `lease_wait_s` within the wall time since `enqueued_at` (`lease_wait_s >= 0` and below a few seconds). Do not assert an exact fake-clock tenth. Both adapters still show the overlay fields for that hosted run. An id filter and `--active` still return arrays. Unfiltered status still returns `{ runs, machine }`.

Run `npm run test:file -- test/dispatch/status.test.ts test/lease/explicit-pause.test.ts test/dispatch/lease-wait.test.ts test/runner/lease.test.ts test/store/migrations.test.ts test/cli/cli.test.ts test/mcp/server.test.ts`. Capture the failure inventory by scenario, including which S4 and S6 clauses already pass. Do not change an expected value to match today's behavior. A named S4 or S6 test that is entirely green fails this task: its hosted explicit-row control has to be red.

### Task 2. Add the pause columns, migration, and accounting

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/store/store.ts, src/store/sqlite.ts, src/store/migrations.ts, src/lease/pause.ts, test/store/migrations.test.ts
**Covers:** S2, S11

Add nullable integer columns `lease_pause_accounted_until` and `lease_pause_attempt_n`, with no default, to `Run`, `RUN_COLS`, and one new migration object appended as the last entry of `src/store/migrations.ts`. Reuse `lease_wait_started_at` as the open-pause origin. Implement `explicitPauseView` and `accountExplicitPause` in new `src/lease/pause.ts`. The module receives the project store, the view, and `now`. It does not read `process.env` and it does not open `leases.db`.

Follow the pause decision in `architecture.md@754e163`. A pause is open only when `lease_wait_started_at` and `lease_pause_attempt_n` are both set. The high-water mark stays after close. Accounting runs through `store.tx`, re-reads the three columns, and compare-and-sets. Overlapping rows add one union. A lost compare-and-set retries once against the fresh row and adds only `max(0, now - freshMark)`. A stale non-empty snapshot whose `enqueued_at` is at or before the mark adds only that tail. A foreign or partial open pair is cleared without adding the crash tail through the new attempt's `now`. `finish: true` only settles an open pair for this attempt; it never opens. Skip persisted `waiting_lease` and attempts with no `launched_at`.

Update only the pre-existing tail assertion in `test/store/migrations.test.ts` so the last id is `2026-11-12-explicit-lease-pause`. Leave the `F7 S11` test's wording alone. On a rebase onto F8, keep `2026-11-11-cohorts` and any `2026-11-11-load-failure` entry earlier and unchanged, and keep F7 last. Run `npm run test:file -- test/lease/explicit-pause.test.ts test/store/migrations.test.ts` and `npm run typecheck`. S2 and S11 should be green. The S4 and S6 hosted positive controls, and S1, S3, S5, S7–S10, and S12, stay red until wave 3.

### Task 3. Overlay explicit waits in status

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2
**Files:** src/dispatch/status.ts
**Covers:** S1, S4, S5, S6, S7, S8, S12

Read `readLeaseSummary` once per `status` call. Unfiltered status reuses that snapshot for `machine`. Filtered status (`ids` or `--active`) uses it for the overlay and still returns `StatusRow[]`. Build `explicitPauseView` for each non-concluded run whose latest attempt has `launched_at`. For persisted `running` or `pending`, set the displayed status to `waiting_lease` and add `lease_wait_s`, `lease_position`, and `lease_waiter: "live"`. For persisted `input_required`, keep that status and `open_questions` and add the same lease fields. A persisted prefix `waiting_lease` stays on the F1 path. Concluded runs, controller rows (`run_id` null), granted rows, and dead holders (no position) do not overlay. Grant puts the row in `holders` (`src/lease/db.ts:229`), so the overlay ends on that read. After `releaseExplicit` deletes the granted row (`src/lease/db.ts:415-418`), the next status still shows the persisted status and still copies no receipt. Do not read `explicit_receipt` and do not add a receipt, deadline, or remaining-budget field.

A missing `leases.db` is an empty snapshot and creates no file. A thrown snapshot on a non-concluded hosted run sets `lease_error` to the same path-bearing text F6 uses for `machine.error` and does not overlay. This task does not write the project store and does not write `leases.db`. CLI `json(io, status(...))` and MCP `return status(getCtx(), o)` already pass the result through, so S12 needs no `src/cli` or `src/mcp` edit. Run `npm run test:file -- test/dispatch/status.test.ts test/cli/cli.test.ts test/mcp/server.test.ts` and `npm run typecheck`. S1, S6, S7, and S12 should be green, along with the status halves of S4, S5, and S8. Leave the `wait` and runner assertions unchanged.

### Task 4. Keep explicit waits pending and flush before the report

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2
**Files:** src/dispatch/wait.ts
**Covers:** S3, S4, S5, S6, S8, S10

On the path where the latest attempt has `launched_at`, a `pid`, and no `exit_code`, read one lease snapshot, build the view, and call `accountExplicitPause` before the deadline comparison at `src/dispatch/wait.ts:316`. Do not call it on the unhosted prefix branch (`:301`) or the pid-less `never_started` branch (`:312`). When the view is non-empty, return without a report so the id stays in `pending`, and do not compare the deadline on that poll. When the view is empty, compare `store.getRun(id).deadline_at` from after the account, not the `run` captured at `step` entry (`:286`). A dead holder leaves the view empty: `F7 S6 controller and dead holder leave the hosted run alone` in `test/dispatch/lease-wait.test.ts` requires no pause and no `ensureWaiter`, and the existing exit and pane-closed paths run. Grant and the following release both leave that view empty, so `wait` stops treating the run as a lease wait and does not copy a receipt. A snapshot error does not pause and does not call `ensureWaiter`. The account writes project-store columns only.

`conclude` (`:200-208`) re-reads the run inside its `store.tx`, runs `accountExplicitPause` with `finish: true` when the pause is still open, and only then calls `buildReport` on that fresh row. `store.tx` joins an open transaction (`src/store/sqlite.ts:286-300`). If F8's load-verdict finalizer is already wrapped around `buildReport`, this finish account stays before that finalizer. Do not change `buildReport`'s duration formula and do not flush from `src/dispatch/stop.ts`. Run `npm run test:file -- test/dispatch/lease-wait.test.ts` and `npm run typecheck`. S3 should be green, along with the wait halves of S4, S5, S6, S8, and S10.

### Task 5. Pause the runner deadline from the tick

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2
**Files:** src/runner/run.ts
**Covers:** S8, S9, S10

On the existing 250 ms tick (`POLL_MS` at `src/runner/run.ts:20` and `:451`), before the deadline comparison, read `readLeaseSummary` with the runner's existing `env` and call `accountExplicitPause`. Then load `deadline_at` with `store.getRun(runId)` and compare that value. The `run` closed over at `runAttempt` entry stays stale for the whole attempt. While the view is non-empty, do not request a timeout stop. On a snapshot error, skip accounting and enforce the stored deadline. A missing database is an empty queue. Do not expire, reclaim, or delete explicit rows.

`RunOpts` gains optional `leaseDeps` so tests inject `procStart`, `bootId`, and `now`. Production builds those deps from `procStart`, `bootId`, and the runner clock. `LeaseDeps.hostProbe` reuses the single `realHostProbe()` the runner already constructs (`:17`). Do not add `RunOpts.hostProbe`. `src/lease/pause.ts` receives the path and deps and does not read `process.env`.

Inside `finish` (`:388-417`), set `finished` and `clearInterval` (`:390-391`) before `accountExplicitPause(..., { finish: true })`, and do that before both `writeExit` calls (`:409`, `:416`). `finish: true` must not reopen a cleared pause. Run `npm run test:file -- test/runner/lease.test.ts` and `npm run typecheck`. S9 and the runner halves of S8 and S10 should be green. After Tasks 3–5 are all present, the controller acquires a CPU lease and runs `npm run test:quiet`.

### Task 6. Document hosted explicit waits

**Role:** tech-writer
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1
**Files:** docs/setup.md
**Covers:** S1, S3, S5, S6, S7, S12

Replace the F7 deferral in the explicit-tool paragraph of `docs/setup.md` (the sentence that says run-level status and wait overlays are handled separately). Say that a hosted run is shown as `waiting_lease` with `lease_position`, `lease_wait_s`, and `lease_waiter: "live"` while one of its explicit leases is queued, and that `wait` leaves that run pending with no countdown. Say that grant, release, cancel, expiry, and reclaim drop the overlay on the next status and show the persisted run status, and that the receipt stays on `lease_poll`. Say that `input_required` keeps that status and its open questions while the lease fields are attached, and that a controller row with no run does not change a run's status. Keep the filtered status array and the unfiltered `{ runs, machine }` contract as F6 documented them. Do not edit `docs/superpowers/` or any plugin or skill file. This task does not run the test suite.

### Task 7. Add the S13 sign-off fixture

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 3, Task 4, Task 5
**Files:** scripts/signoff/f7-explicit-wait.ts
**Covers:** S13

Add `scripts/signoff/f7-explicit-wait.ts` with subcommands `seed`, `cancel <lease-id>`, and `reset`. Model the path guards on `scripts/signoff/f6-lease-holder.ts`. The root is `/tmp/maestro-f7-signoff`. Require `MAESTRO_HOME` to resolve to `/tmp/maestro-f7-signoff/home`. Refuse when it is unset, when the path is a symlink, when the resolved path is outside that root, or when it is under the real `~/.maestro` (bug #218). Ignore no other home: a wrong `MAESTRO_HOME` is a refusal, not a fallback. Write a marker `/tmp/maestro-f7-signoff/.f7-explicit-wait-marker` with value `f7-explicit-wait-v1`, and refuse `reset` of an existing tree whose marker is missing or wrong. `reset` on an already absent root exits 0.

`seed` resets first, then creates the home at mode `0700` and one disposable checkout. `git init` plus one commit, with a script-local author, makes the checkout a git toplevel. Give it a `.maestro/config.yml` in the shape of `scripts/signoff/f6-lease-setup.sh` (version 1, `multiplexer: none`, a `signoff` tier, and a `docs` role). Open that checkout's `.maestro/maestro.db`. Insert one run with `status: "running"`, `timeout_s: 2`, `deadline_at` already in the past, role `docs`, and a launched attempt whose `pane_ref` is unset. Spawn one `sleep 600` with `{ detached: true, stdio: "ignore" }`, `unref()` it, and store its pid and `pid_start` so `String(pid_start) === procStart(pid)` from `src/runner/procs.ts`. Record the pid file under the throwaway root. On any failure after the spawn, kill that child.

Consume capacity with `admit` from `src/lease/db.ts`: width `1`, cap `1`, proof from `newProof()`, and the sleep as the prefix holder. Pass a stub `HostProbe` (`load1` returns `0`, `cores` returns `2`, `freeMemBytes` returns `8 * 1024 ** 3`) so host load cannot queue that prefix. Then create the queued explicit row only through `createWorkerServer` (`src/mcp/worker.ts`) and its `lease_acquire` tool, using `mintToken` (`src/inbox/tokens.ts`) for that run and `InMemoryTransport` the way `test/mcp/lease-tools.test.ts` does. Pass the same stub probe, real `procStart` and `bootId`, cap `1`, and an empty size reader. The worker owner path stores `run_id` and `attempt_n` from the live attempt. Do not insert a lease row with SQL, do not call `admitExplicit` directly, and do not use the controller server (`run_id` would be null). Do not spawn a model CLI or the runner. Persist the worker token under the throwaway root at mode `0600` so `cancel` can open the same worker server. Print the run id and the queued lease id. Do not print the token.

`cancel <lease-id>` loads that token and calls the worker `lease_cancel` tool. `reset` kills only the recorded sleep when its start token still matches, then removes `/tmp/maestro-f7-signoff`. It does not signal an unmatched pid.

Prove the fixture with `MAESTRO_HOME=/tmp/maestro-f7-signoff/home` and `MAESTRO_LEASE_CAPACITY=1`. Run `seed` twice and require one live sleep afterward. From the disposable checkout, run `node <worktree>/src/cli/bin.ts status <run-id>` and require `waiting_lease`, `lease_waiter` `live`, numeric `lease_position` and `lease_wait_s`, with the stored run still `running`. Run `wait <run-id> --for 5` and require the id in `pending` with no report. Run `cancel <lease-id>`, then status again, and require persisted `running` without the lease fields. A later `wait` may report `timeout`; that is not a fixture failure. Run `reset` twice and require the second exit 0, the temp root gone, and the real home untouched. Also require a non-zero exit when `MAESTRO_HOME` is unset and when it points at the real home, with neither tree changed. This task does not edit `src/` and does not run `npm run test:quiet`.

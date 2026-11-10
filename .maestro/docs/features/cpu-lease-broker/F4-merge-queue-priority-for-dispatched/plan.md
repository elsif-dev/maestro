# Merge-queue priority build plan

**Status:** Approved
**Feature:** F4 Merge-queue priority for dispatched heavy commands (#189)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@2051c66
**Architecture:** .maestro/docs/features/cpu-lease-broker/F4-merge-queue-priority-for-dispatched/architecture.md@f953383
**UX:** none — architecture `User-visible: no`; no CLI argument, MCP field, or output format changes, and no sign-off
**QA plan:** .maestro/docs/features/cpu-lease-broker/F4-merge-queue-priority-for-dispatched/qa-plan.md@24ac84b

## Global constraints

- Work test first. Task 1 writes a test for every automated scenario S1–S10 before production code changes. Later tasks make the still-red tests pass and leave Task 1's assertions in place. Preserve the approved PRD, architecture, and QA contracts. Strings this plan quotes are the contract; copy them exactly.
- Follow AGENTS.md. Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties). Relative imports end in `.ts`. No new runtime or dev dependencies. `process.env` is read only in `src/config/` and `src/runner/` (and the existing out-of-process OpenCode entry point). Everything else receives `env`, a clock, and any probe as arguments.
- Migrations in `src/store/migrations.ts` are append-only `{ id, sql }` entries. The only new id is `2026-11-10-run-lease-priority`, appended after the current tail `2026-11-07-run-lease-wait`. Do not edit, reorder, remove, or reuse an id. If another branch has already appended past that tail when this task starts, append after the new tail with a distinct id and do not claim `2026-11-10-run-lease-priority` when that id is taken. The lease database does not use this migration and does not change format version.
- Tests never touch the real `~/.maestro`, a real model CLI, or a real cmux or herdr session. Use `makeProject` (its `ctx.env.HOME` is the temp repo), the fake clock, `noneMux` / `inertMux`, and injected lease deps. Point lease opens at that temp home. Each implementing task runs `npm run test:file -- <files>` (never bare `node --test`) and reads the result. A task that changes `src/` also runs `npm run typecheck`.
- `Tier: pool` means omit a tier override so routing balances runtimes. Tasks in one wave are independent and have disjoint Files lists. The controller reviews each diff with the reviewer role before commit. Name every new F4 test `F4 S<n> …` so it does not collide with older tests whose titles already start with `S<n>`.
- No seeding, accounts, credentials, feature flags, or services. Do not create `.maestro/signoff/*.local.json`. The QA setup command stays `npm ci`. There is no manual sign-off task.
- Sibling-owned lines, from the architecture Risks. Preserve the merged #204 fix: `leaseThenHost` still `casRun`s `status: "waiting_lease"` with `deadline_at: null` and keeps the already accrued `lease_wait_ms` (`src/lease/gate.ts` around the re-admission comment). Do not change F2's fit predicate or the `deps.fits` call shape in `admit` / `promote`, and do not rework `deps()` in `gate.ts` beyond reading the run's priority. Do not edit `src/lease/size.ts` or the `sizePrefix` call; F3 owns sizing and may append its own store migration. Do not change `promote()`'s break or the `priority DESC, enqueued_at ASC, id ASC` walk. F4 passes integer priority `0` or `1` into the existing admission path and does not add aging, preemption, or a second queue.

## Waves

Wave 1 is Task 1 alone. Wave 2 builds the run-column migration and the merge-queue host-prefix rejection in parallel: the migration touches only the project store, and the rejection touches `src/dispatch/launch.ts` plus config validation. Wave 3 is the trusted priority plumbing. It reads the new column and edits `src/dispatch/launch.ts` again, so it waits until both wave-2 tasks have landed. It must keep Task 3's rejection ahead of worktree creation, run insertion, and lease opening. Dependencies, rather than task number alone, determine readiness. Task 4 is the last code task; `npm run test:quiet` is green after it.

No throwaway accounts, seed scripts, or sign-off fixtures are required. S1–S10 are automated and not user-facing.

### Task 1. Write failing automated scenario tests

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/mcp/worker.test.ts, test/mcp/server.test.ts, test/dispatch/lease.test.ts, test/lease/db.test.ts, test/queue/driver.test.ts, test/dispatch/launch.test.ts, test/config/schema.test.ts, test/dispatch/lease-wait.test.ts, test/dispatch/resume-stop.test.ts, test/store/migrations.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10

Write one failing `test()` per automated scenario, titled `F4 S<n> <short name>`, in the file the QA plan names. S2 and S7 are two tests each, with the titles below, because the QA plan names two files. Use `makeProject`, `fakeClock`, `noneMux` or `inertMux`, and injected lease deps. Do not open the developer's real home, and do not spawn a model CLI or a mux. Do not change production code. A missing column, a failing assertion, or a dispatch that still ignores priority is the expected red result. Do not edit `src/lease/db.ts` to force a failure.

S3, S4, and S5 assert the ordered walk already in `src/lease/db.ts` (`priority DESC, enqueued_at ASC, id ASC`, promote until the first row that does not fit, no aging). Those three tests are expected to pass once written. Record them as already green. S1, S2, S6, S7, S8, S9, and S10 fail against this tree. Run `npm run test:file --` with every file listed here, record red or already-green against each scenario id, and give the controller that inventory.

Read a lease row's priority with `SELECT priority FROM lease` through `DatabaseSync`. Do not extend `readPrefixRow`. Leave every existing F1 test and the migration tail pins alone; Task 2 moves those pins.

**Execution:** Task 1 stays the only wave-1 plan task. The controller may dispatch these file-disjoint sub-briefs in parallel, then combine the failure inventory. Sub-briefs do not edit each other's files.

- **1a — store default:** `test/store/migrations.test.ts`. `F4 S10 existing runs default to routine lease priority`. Open a database migrated through `2026-11-07-run-lease-wait` only, insert a run, apply the appended migration, and assert `lease_priority` is `0`. Then round-trip through `openStore`: `insertRun` with `lease_priority: 1` reads back `1`, and an insert that omits the field reads back `0`. This fails while the id and the `Run` / `RUN_COLS` mapping are absent.
- **1b — admission order:** `test/lease/db.test.ts`, using the existing `setup()` and `request()` helper. `F4 S3 priority waiter passes older and newer routine waiters`: cap `1`, one granted holder, then an older routine (`priority: 0`), a priority waiter (`priority: 1`), and a newer routine. Advance the fake clock between admits. `release` the holder and `poll`. The priority row is `granted`; both routines stay `queued`. `F4 S4 equal-priority FIFO and non-fitting priority head blocks later rows`: equal priority grants in `enqueued_at` then `id` order, including two admits at the same clock value. A second case copies the F1 S8 injected `fits`: a granted holder, a priority head whose width does not fit, and a later narrower routine that would fit. After the holder is released, both queued rows stay queued. `F4 S5 repeated priority admissions do not age routine waiters`: with one routine queued, admit several later priority rows while advancing the clock well past any wait bound. On release, the priority rows grant in FIFO order and the routine is still queued. No test sets an aging or fairness column.
- **1c — trusted dispatch and generic callers:** `test/mcp/worker.test.ts`, `test/mcp/server.test.ts`, `test/dispatch/lease.test.ts`. `F4 S1 queue-worker dispatch persists priority for allowed children` follows the existing queue-worker fixture in `test/mcp/worker.test.ts` (token, running lock, claimed owner worktree). Dispatch `qa` and `reviewer` only through that worker tool. Both persisted runs have `lease_priority` `1`. Give `qa` a real host prefix (`test: true` with `workflow.test_command` set, docs or write access) and assert the prefix lease row's `priority` is `1`. A child with no prefix stores `1` and has no lease row. The worker tool's input schema has no `priority` or `leasePriority` property. A refused role or cwd creates no run. `F4 S2 generic dispatch schema and tag stay routine` in `test/mcp/server.test.ts`: generic MCP `dispatch` `inputSchema.properties` has no `priority` or `leasePriority`, and `SPECS.dispatch` in `src/cli/args.ts` has no `priority` key. Dispatching with `tags.queue_child_of` leaves `lease_priority` `0`. `F4 S2 caller tag does not elevate admission` in `test/dispatch/lease.test.ts`: with cap `1` and an older routine waiter already queued, a generic `dispatch` that carries `queue_child_of` and a host prefix stays `priority` `0` and does not pass that older waiter. Then `dispatch` with `leasePriority: 2` throws `UsageError` `lease priority must be 0 or 1` and inserts no run. Follow the F1 lease test's injected deps, `spawnWaiter`, and `stop` cleanup. Do not pass `leasePriority` through the MCP tools.
- **1d — session, rejection, recovery, resume:** `test/queue/driver.test.ts`, `test/dispatch/launch.test.ts`, `test/config/schema.test.ts`, `test/dispatch/lease-wait.test.ts`, `test/dispatch/resume-stop.test.ts`. `F4 S6 queue session unleased and child heavy prefix leased`: drive `runQueueDriver` with the injected-deps shape used in `test/queue/session.test.ts`, but call the real `dispatch` for the session. The recorded options are `role: "merge-queue"`, no `setup`, no `test`, and no `leasePriority`. The session run's `lease_priority` is `0` and it has no prefix lease row. End the driver by making the injected `wait` drop the lock out of `launching` / `running`. In the same test, dispatch a `qa` child with a host prefix through the queue-worker MCP tool and assert that child's lease row `priority` is `1`. `F4 S7 merge-queue host prefix rejected before run creation`: `dispatch` of `merge-queue` with `setup: true` or `test: true` while that command is configured, and with `worktree: true`, throws `UsageError` `merge-queue cannot run a host prefix; the merge-queue session is never leased` before any run row, worktree, or `leases.db` exists. The same error is thrown when the loaded role's `prepare` is set and no setup or test flag is passed. `F4 S7 merge-queue prepare rejected`: `loadConfig` throws `ConfigError` whose messages include `config.yml: roles.merge-queue.prepare: the merge-queue session is never leased` for a committed `merge-queue.prepare` patch, and `config.local.yml: roles.merge-queue.prepare: the merge-queue session is never leased` for a local overlay that only adds `prepare`. Another role's `prepare` still loads. An empty `merge-queue.prepare` still loads. `F4 S8 ensureWaiter recovery preserves priority and wait bound`: a `waiting_lease` run with `lease_priority: 1` and a stored `lease_wait_until`, whose prefix row is missing or whose holder is dead, is recovered through `ensureWaiter`. The new row's `priority` is `1` and its `wait_until` equals the original `lease_wait_until`. Recovery does not call `hostAttempt` and does not move the bound forward. `F4 S9 resume inherits parent lease priority`: `resume` of a concluded priority run copies `1` onto the new run and its prefix lease row; `resume` of a routine run, including one whose tags contain `queue_child_of`, stores `0` on the new run and lease row.

### Task 2. Persist lease priority on the run

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/store/migrations.ts, src/store/sqlite.ts, src/store/store.ts, test/store/migrations.test.ts
**Covers:** S10

Append migration `2026-11-10-run-lease-priority` with `ALTER TABLE runs ADD COLUMN lease_priority INTEGER NOT NULL DEFAULT 0`. Do not rebuild `runs`. Existing rows become `0` through that default. Add optional `lease_priority?: number` on `Run`. Add `lease_priority` to `RUN_COLS` so `insertRun` and `casRun` accept it. `SELECT *` already returns the column; `fromRow` keeps numeric `0`. A missing in-memory field stays absent. Do not open `leases.db` from the project store. Do not set the `rebuildingRuns` path; that stays tied to `2026-11-07-run-lease-wait`.

In `test/store/migrations.test.ts`, point the F1 lease-wait rebuild at `2026-11-07-run-lease-wait` by id instead of `migrations.at(-1)` and `slice(0, -1)`. Update the tail test so the last id is `2026-11-10-run-lease-priority` and the id before it is `2026-11-07-run-lease-wait`. Update the merge-queue stall test's end-relative indexes so `2026-11-02-merge-queue-stall` and `2026-11-02-session-markers` still match. If the tail moved before this task, retarget those pins at the ids, not at a guessed offset.

`F4 S10` goes green here. Later F4 tests stay red except S3–S5, which were already green, and any S2 assertion that only needed the default `0`. Run `npm run test:file -- test/store/migrations.test.ts test/store/sqlite.test.ts` and `npm run typecheck`.

### Task 3. Reject a merge-queue host prefix

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/dispatch/launch.ts, src/config/schema.ts
**Covers:** S7

In `dispatch`, immediately after the unknown-role and setup/test access checks, and before `pick`, `resolveQueueGitPaths`, worktree creation, `insertRun`, and `checkLease` / `openLease`: when `role.name === MERGE_QUEUE_ROLE` and `hasHostPrefix` is true for that role plus the setup and test tags this call would persist, throw `UsageError` with `merge-queue cannot run a host prefix; the merge-queue session is never leased`. `hasHostPrefix` already treats a non-empty `prepare`, a configured setup command with `setup: "true"`, and a configured test command with `test: "true"` as a prefix. A merge-queue dispatch with no prefix is unchanged. This throw leaves no run row, no worktree, and no lease file.

In `ConfigSchema.superRefine`, after roles are keyed by name, when `name === MERGE_QUEUE_ROLE` and `prepare` is a non-empty array, add a custom issue at path `["roles", name, "prepare"]` with message `the merge-queue session is never leased`. `RoleSchema` cannot see the role name, so the check does not go there. `loadConfig` already parses committed and merged local config through `ConfigSchema`, which is why both sources fail. An empty or absent `prepare` is valid. Do not reject `prepare` on any other role. Do not edit the committed `.maestro/config.yml` or `agents/agents.yml`; the built-in merge-queue role has no `prepare`.

Both `F4 S7` tests go green. Do not write `lease_priority` in this task. Run `npm run test:file -- test/dispatch/launch.test.ts test/config/schema.test.ts --test-name-pattern 'F4 S7'` and `npm run typecheck`.

### Task 4. Plumb priority from the queue worker through admission

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2, Task 3
**Files:** src/dispatch/launch.ts, src/dispatch/resume.ts, src/lease/gate.ts, src/mcp/worker.ts
**Covers:** S1, S2, S3, S4, S5, S6, S8, S9

Export `ROUTINE_LEASE_PRIORITY = 0` and `MERGE_QUEUE_LEASE_PRIORITY = 1` from `src/dispatch/launch.ts` as numeric constants, not an enum. Add `leasePriority?: number` to `DispatchOpts`. The generic MCP schema in `src/mcp/tools.ts` and the CLI spec in `src/cli/args.ts` neither gain a field nor forward one. Do not read `queue_child_of`, a role name, or any tag to choose priority.

At the start of `dispatch`, beside Task 3's merge-queue rejection and still before worktree creation and `insertRun`: when `leasePriority` is present and is not `0` or `1`, throw `UsageError` with `lease priority must be 0 or 1` and insert nothing. Keep Task 3's host-prefix throw where it is. An omitted option stores `ROUTINE_LEASE_PRIORITY`. Write the validated value on the new `Run` as `lease_priority` before `insertRun`, including when the run has no host prefix.

In the queue-worker `dispatch` handler in `src/mcp/worker.ts`, set `leasePriority` to `MERGE_QUEUE_LEASE_PRIORITY` on the internal options only after `lockedQueueRun`, the `qa` / `reviewer` allowlist, `claimedEntry`, and `entryCwd` have all succeeded. The tool input schema gains no priority field. `queue_child_of` remains the lineage tag and is not an input to this assignment.

Change `leaseThenHost` to `leaseThenHost(ctx, run, attempt, preflightBusy = false)`. Remove the priority parameter. Read priority from `run.lease_priority`, using `0` when the field is absent or not `1`. Pass that integer to `admit`. Update the calls at `src/dispatch/launch.ts` and `src/dispatch/resume.ts` so the busy flag stays the preflight argument: `leaseThenHost(ctx, run, first, leasePreflightBusy)`. `src/dispatch/wait.ts` already calls `leaseThenHost(ctx, run, a)` and is not edited. Preserve the #204 `casRun` that clears `deadline_at` and keeps accrued `lease_wait_ms`.

`ensureWaiter` passes the same run priority into `admit` and still copies `run.lease_wait_until` onto the new row. It does not recompute the bound from `ctx.now()` or from `lease_max_wait_s`, and it does not call `hostAttempt`.

`resume` copies `parent.lease_priority` onto the new run before `insertRun`. Absent means `0`. A parent value other than `0` or `1` throws `lease priority must be 0 or 1` before insert. Do not infer priority from the copied tags. The queue worker's own session stays `0` because its dispatch omits `leasePriority`.

Do not edit `src/lease/db.ts`. S3, S4, and S5 stay as Task 1 wrote them and stay green. Re-run them here. S1, S2, S6, S8, and S9 go green here. S7 stays green.

This is the last code task. Run `npm run test:file -- test/mcp/worker.test.ts test/mcp/server.test.ts test/dispatch/lease.test.ts test/lease/db.test.ts test/queue/driver.test.ts test/dispatch/launch.test.ts test/dispatch/lease-wait.test.ts test/dispatch/resume-stop.test.ts --test-name-pattern 'F4 S'` and `npm run typecheck`. Then run `npm run test:quiet`. The full suite is green here.

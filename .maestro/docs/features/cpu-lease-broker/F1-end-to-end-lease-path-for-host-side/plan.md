# End-to-end lease path build plan

**Status:** Approved
**Feature:** F1 End-to-end lease path for host-side heavy commands (#186)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@2051c66
**Architecture:** .maestro/docs/features/cpu-lease-broker/F1-end-to-end-lease-path-for-host-side/architecture.md@cf7d8a5
**UX:** .maestro/docs/features/cpu-lease-broker/F1-end-to-end-lease-path-for-host-side/ux.md@e16bb95
**QA plan:** .maestro/docs/features/cpu-lease-broker/F1-end-to-end-lease-path-for-host-side/qa-plan.md@39b0eba

## Global constraints

- Work test first. Task 1 writes a failing test for every automated scenario S1–S21 before production code changes. Later tasks make those tests pass by fixing the implementation. Leave the new assertions as Task 1 wrote them. Preserve the approved PRD, architecture, UX copy, and QA contracts. Approved strings are quoted in the tasks below; copy them exactly, including the `maestro: ` prefix where the UX line has it.
- Follow AGENTS.md. Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties). Relative imports end in `.ts`. No new runtime or dev dependencies. `process.env` is read only in `src/config/` and `src/runner/` (and the existing out-of-process OpenCode entry point). Everything else receives `env`, a clock, and any probe as arguments. `src/lease/` takes a path or `{ env, homedir }` and never reads `process.env`.
- Migrations in `src/store/migrations.ts` are append-only. The only new id is `2026-11-07-run-lease-wait`, appended after `2026-11-02-session-markers`. Do not edit, reorder, remove, or reuse an id. The lease database does not use `schema_migrations` and does not reuse a project migration id.
- Spike #197 constraints, measured for this design: pre-create `leases.db` with `openSync(path, "a", 0o600)` before the first `DatabaseSync`; on every open, chmod `leases.db`, `-wal`, and `-shm` to `0600` when they exist and are wider, and chmod the directory to `0700` when it is wider, before `DatabaseSync`. Open a new `DatabaseSync(path, { timeout: 0 })` per operation, set `journal_mode = WAL` and `synchronous = NORMAL` only after the version check allows it, then `BEGIN IMMEDIATE`, commit, and close. Never hold a connection across a poll sleep, a `wait` tick, or a `status` return. Retry the whole open-to-commit sequence when `errcode & 0xff === 5`, close, sleep a flat jitter of 1–50 ms, and stop when elapsed time passes 5 s. Do not call the project store's `isBusy`. SQL stays within SQLite 3.53.0 (the oldest bundled library in the spike); `STRICT` is allowed. The state directory must be a local filesystem or the open fails closed.
- Tests never touch the real `~/.maestro`, a real model CLI, or a real cmux or herdr session. Use `makeProject` (its `ctx.env.HOME` is the temp repo), the fake clock, `noneMux` / `inertMux`, and an injected `fits`. Point `MAESTRO_HOME` at a temp directory when a test opens `leases.db`. Each implementing task runs `npm run test:file -- <files>` (never bare `node --test`) and reads the result. A task that changes `src/` also runs `npm run typecheck` when it changes a signature or a stored type.
- The full suite is red after Task 1 by design: every new `F1 S<n>` test fails until the later task that covers it. Each later task's gate is its own covered scenarios, plus the previously green tests, via `npm run test:file` on the test files that task touches. Those files introduce no new failures outside the F1 scenarios a later task still owns. `npm run test:quiet` is green after Task 9, the last code task, and before Task 10 starts.
- Every terminal path clears `runs.lease_wait_until`. That includes stop, max-wait, timeout, `lease busy`, `lease lost`, `lease wider than capacity`, waiter-spawn failure, and any other conclusion. Grant clears it too. A path that leaves the column set on an ended run is wrong.
- `src/runtimes/env.ts` stays an allowlist with no new names. Lease variables are written onto the attempt env after that allowlist and removed before `exec`. F11 owns `docs/setup.md`; this feature does not edit it. Do not add a broker daemon, a load or memory probe, sample storage, or an opt-out flag.
- `Tier: pool` means omit a tier override so routing balances runtimes. Tasks in one wave are independent and have disjoint Files lists. The controller reviews each diff with the reviewer role before commit. Name every new F1 test `F1 S<n> …` so it does not collide with older tests whose titles already start with `S<n>`.

## Waves

Wave 1 is Task 1 alone. Wave 2 builds the lease database, config, and the runs migration in parallel; those three touch disjoint files, and the lease module does not import config so the database task can land beside the config task. Wave 3 adds the prefix shell and the runner hand-off adopt, still disjoint. Wave 4 is the waiter process, which registers `_lease-wait` on the CLI files the shell task already edited. Wave 5 is `leaseThenHost` for dispatch and resume, which calls the waiter's hand-off helper. Wave 6 is the wait, stop, status, and ask surface. Wave 7 is the repeatable manual-sign-off setup. The report formula lands in the migration task, in `src/dispatch/report.ts`, because the waiter and dispatch both emit terminal reports before the status surface exists. Dependencies, rather than the wave number alone, determine readiness.

### Task 1. Write failing automated scenario tests

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/lease/db.test.ts (new), test/dispatch/lease.test.ts (new), test/config/load.test.ts, test/dispatch/lease-wait.test.ts (new), test/runner/lease.test.ts (new), test/dispatch/prepare.test.ts, test/dispatch/stop.test.ts (new), test/dispatch/launch.test.ts (new), test/dispatch/status.test.ts, test/dispatch/wait.test.ts (new)
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15, S16, S17, S18, S19, S20, S21

Write one failing `test()` per automated scenario, titled `F1 S<n> <short name>`, in the file the QA plan names. S10, S12, and S21 are two tests each, with the titles below, because later tasks turn the halves green at different times. Use `makeProject`, `fakeClock`, `noneMux` or `inertMux`, and an injected `fits`. Do not open the developer's real home, and do not spawn a model CLI or a mux. Do not change production code to make the tests pass. A missing module, a failing assertion, or an unimplemented export is the expected result. `test/config/load.test.ts` already has a test titled `S5: loads with defaults`; leave it, and name the new test `F1 S9`. Put the new dispatch tests in the new files the QA plan names (`test/dispatch/launch.test.ts`, `test/dispatch/stop.test.ts`, `test/dispatch/wait.test.ts`), not in `launch-wait.test.ts` or `resume-stop.test.ts`.

Assert the architecture's assumption checks inside these tests: two admissions with `cap = 1` yield one granted and one queued row, and a repeat with the cap unset yields two granted rows; a live head that does not fit the free capacity stays queued while a narrower row behind it is not granted; an injected width greater than `cap` inserts no row and reports `lease wider than capacity`; a changed `procStart`, a missing pid, or a different `boot_id` deletes the holder and grants the next live queued row in that transaction; a dead waiter at the head is deleted and not granted; `user_version = 2` throws and leaves the file bytes unchanged; a database pre-created at `0600` still has `leases.db`, `-wal`, and `-shm` at `0600` after a grant. Run `npm run test:file --` with every file listed here, record the failure against each scenario id, and give the controller that inventory.

**Execution:** Task 1 stays the only wave-1 plan task. The controller may dispatch these file-disjoint sub-briefs in parallel, then combine the failure inventory. Sub-briefs do not edit each other's files.

- **1a — lease database:** `test/lease/db.test.ts`. Cover S1, S2, S3, S4, S5, S8, and `F1 S10 busy retry`. Inject the mount table, boot id, and clock. Drive admission in-process. Assert permissions, format version, busy retry of the whole operation until the 5 s budget, FIFO, and the wider-than-cap rejection. Assert adopt against Task 2's `UPDATE`: a new pid whose `procStart` differs from the previous holder is written, and a null `procStart` writes nothing. Assert `readPrefixRow` selects `kind = 'prefix'` and returns `{ id, state, holderPid, holderStart, bootId, proof, waitUntil }`, and returns `undefined` when that prefix row is absent.
- **1b — config and prefix shell:** `test/config/load.test.ts`, `test/dispatch/prepare.test.ts`. Cover S9 (`F1 S9`), S13, and S17. S9 expects `ConfigError` whose message is `MAESTRO_LEASE_CAPACITY must be a positive integer; got "0"` when the env value is `0`, and expects CLI exit 2 with no `leases.db` created. S13 and S17 `spawnSync` the prefix the way the existing prepare test does.
- **1c — dispatch, waiter, and runner:** `test/dispatch/lease.test.ts`, `test/dispatch/lease-wait.test.ts`, `test/runner/lease.test.ts`. Cover S6, S7, `F1 S10 busy admission`, S11, `F1 S12 runner adopt`, `F1 S12 hand-off expiry`, S15, `F1 S21 ask`, and `F1 S21 resume`. S7 and S11 and S15 call in-process `leaseWait` with the fake clock and a fake sleep. S6, S10's admission half, and S21 drive `dispatch`, `ask`, and `resume`. `leaseWait` does not promote or host until `readPrefixRow` shows the prefix row and `holderPid` / `holderStart` equal the child. If that transfer does not land within 5 s on the fake clock, it returns without hosting. The attempt env's lease id and proof come from that row. The waiter process env has neither. After a grant, and again immediately before `hostAttempt`, it re-reads `stop_requested_at` and, when that flag is set, releases by proof and does not host.
- **1d — launch, stop, status, and wait surfaces:** `test/dispatch/launch.test.ts`, `test/dispatch/stop.test.ts`, `test/dispatch/status.test.ts`, `test/dispatch/wait.test.ts`. Cover S14, S16, S18, S19, and S20. Assert the UX JSON shapes and the omission rules for `lease_position`, `lease_waiter`, and `lease_error`. S14 records `stop_requested_at` on the unlaunched latest attempt, snapshots the waiter's holder pid and start, deletes the prefix row, then signals only when `procStart` of that pid still equals the snapshot. S20 reclaims a dead waiter's prefix row, then the respawned waiter keeps the original `wait_until` copied from `runs.lease_wait_until`. The replacement leaves `lease_wait_started_at` unchanged and does not call `hostAttempt`.

### Task 2. Open the lease database and admit under a capacity cap

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/lease/db.ts (new), src/lease/size.ts (new), src/runner/procs.ts
**Covers:** S1, S2, S3, S4, S5, S8, S10

Implement `src/lease/db.ts` and `src/lease/size.ts` as the architecture's file-level changes specify: path open, format version, permissions, mount check, busy retry, the admission transaction, adopt, and release in `db.ts`; `DEFAULT_LEASE_WIDTH = 1`, `DEFAULT_LEASE_RSS_BYTES = 0`, and `sizePrefix` in `size.ts`. Add `bootId()` beside `procStart` in `src/runner/procs.ts`. `bootId()` reads `/proc/sys/kernel/random/boot_id` and returns null when the file is missing. Admission and poll fail closed on a null boot id, with the UX boot-id string. Take an absolute database path, or `{ env, homedir }` resolved through a path argument the caller supplies. Do not import `src/config/`. Config parsing lands in Task 3; Task 8 passes `leaseDbPath` and `cfg.leaseCapacity` in.

`LEASE_FORMAT_VERSION` is `1`. Version `0` with no `lease` table creates the schema and sets `user_version = 1` in the same `IMMEDIATE` transaction. Version `0` with a `lease` table already present fails closed. A version greater than `1` fails closed and writes nothing, including no `journal_mode` change. Use the architecture's `lease` table and the four UX open-failure strings (newer version, partial version-0, boot id, non-local mount). Resolve the longest matching mount in `/proc/mounts`. Types `nfs`, `nfs4`, `cifs`, `smb3`, `fuse.sshfs`, and `fuse.rclone` fail closed. An unreadable `/proc/mounts` fails closed with type `unknown`.

`fits` ignores `rssBytes`. An undefined cap returns true. A positive integer cap returns `sum(live.width) + request.width <= cap`. Accept an optional `fits` override so tests can inject a head that does not fit. The transaction reclaims dead holders, walks `priority DESC, enqueued_at ASC, id ASC`, and grants the head while it fits. A request with `width` greater than the cap inserts no row and returns `lease wider than capacity`. A legal cap is at least 1; `0` is rejected in Task 3 before this module opens a file. Busy retry wraps the whole operation and surfaces the busy error after 5 s.

`adopt` does not compare the new pid with the previous holder's start. It reads `procStart(pid)` for the pid being adopted and reads the current boot id. Both must be non-null. It then writes that pid, that start, and that boot id in one statement: `UPDATE lease SET holder_pid = ?, holder_start = ?, boot_id = ? WHERE id = ? AND state = 'granted' AND proof = ?`. Zero rows changed is failure (CLI exit 1). A check that the previous holder is still the caller is a different function, `compareAndSetHolder` or `conditionalRelease`, not this `WHERE`. The CLI contract in the architecture is the same write: the holder becomes `N` with `procStart(N)` and the current boot id.

Export this surface from `src/lease/`. `src/lease/size.ts` exports `DEFAULT_LEASE_WIDTH`, `DEFAULT_LEASE_RSS_BYTES`, and `sizePrefix`. `src/lease/db.ts` exports the functions below. Later tasks call these and do not open `leases.db` themselves. `status` uses `classify`. The waiter uses `readPrefixRow` for holder identity, proof, and `waitUntil`, because `poll` returns only state and id. Inject dependencies; this module does not read `process.env`, the clock, `/proc`, or the mounts file except through the injected functions.

```ts
type LeaseDeps = {
  env: Record<string, string>;
  homedir: () => string;
  now: () => number;
  procStart: (pid: number) => string | null;
  bootId: () => string | null;
  readMounts: () => string | null;
  fits: (live: { width: number; rssBytes: number }[], request: { width: number; rssBytes: number }, cap: number | undefined) => boolean;
};
type Holder = { pid: number; start: string; bootId: string };
type AdmitRequest = {
  runId: string; attemptN: number; checkout: string;
  commands: { kind: "setup" | "prepare" | "test"; command: string }[];
  width: number; rssBytes: number; priority: number;
  holder: Holder; proof: string; waitUntil: number | null;
};
function openLease(dbPath: string, deps: LeaseDeps): void; // creates, checks version, mode, and mount; throws the UX string on failure
function admit(dbPath: string, deps: LeaseDeps, request: AdmitRequest, cap: number | undefined):
  | { ok: "granted"; id: number } | { ok: "queued"; id: number; position: number } | { ok: "rejected"; reason: "lease wider than capacity" };
function poll(dbPath: string, deps: LeaseDeps, key: { runId: string; attemptN: number }, cap: number | undefined):
  | { state: "granted"; id: number } | { state: "queued"; id: number; position: number } | { state: "missing" };
function readPrefixRow(dbPath: string, deps: LeaseDeps, runId: string, attemptN: number):
  | { id: number; state: "queued" | "granted"; holderPid: number; holderStart: string; bootId: string; proof: string; waitUntil: number | null }
  | undefined;
function adopt(dbPath: string, deps: LeaseDeps, id: number, proof: string, pid: number): { updated: boolean };
function release(dbPath: string, deps: LeaseDeps, proof: string): { deleted: boolean };
function conditionalRelease(dbPath: string, deps: LeaseDeps, id: number, holder: Holder): "released" | "not-holder" | "gone";
function compareAndSetHolder(dbPath: string, deps: LeaseDeps, id: number, from: Holder, to: Holder): "transferred" | "miss";
function deleteByRun(dbPath: string, deps: LeaseDeps, runId: string, attemptN: number): { deleted: boolean };
function classify(dbPath: string, deps: LeaseDeps, runId: string, attemptN: number):
  | { waiter: "live"; position: number } | { waiter: "dead" } | { error: string };
```

`openLease` is the pre-insert check. `admit` is the one immediate transaction (reclaim, walk, insert granted or queued). `poll` is the waiter's transaction: reclaim, maybe promote this row, and do not insert. It does not return the holder, the proof, or `waitUntil`. `readPrefixRow` is a read of the single `kind = 'prefix'` row for `(runId, attemptN)`. It does not reclaim, promote, delete, or spawn. No such row is `undefined`. The waiter calls it for the startup barrier, for `waitForAdopt`'s holder check, and for the proof it writes onto the attempt env. The spawn env carries no proof. `release` deletes by proof and reports `deleted: false` when the row is already gone; the CLI still exits 0. `conditionalRelease` deletes only while `holder_pid` and `holder_start` still match `holder`, and returns `gone` when the row is already absent. `compareAndSetHolder` is the dispatcher and waiter transfer: `UPDATE` the three holder columns to `to` only `WHERE` they still equal `from`. `deleteByRun` deletes the prefix row for that attempt. `classify` is a read transaction for `status`: it does not delete and does not spawn; a missing row or a dead holder is `waiter: "dead"` with no position; an open failure is `error` with the UX string, including the database path. `cap` is the caller's `cfg.leaseCapacity`. Task 3's `leaseDbPath(env, homedir)` supplies `dbPath`; this module does not import `src/config/`.

`F1 S10 busy retry` in `test/lease/db.test.ts` goes green here. `F1 S10 busy admission` stays red until Task 8. Run `npm run test:file -- test/lease/db.test.ts --test-name-pattern 'F1 S'` and `npm run typecheck`.

### Task 3. Parse lease home, capacity, and max wait

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/config/home.ts (new), src/config/schema.ts, src/config/merge.ts, src/config/load.ts
**Covers:** S9

Add `leaseDbPath(env, homedir)` and the `MAESTRO_LEASE_CAPACITY` parser in `src/config/home.ts`. `load.ts` reads `MAESTRO_HOME`, `HOME`, and `MAESTRO_LEASE_CAPACITY` from the env it already uses and passes them in. The path is `$MAESTRO_HOME/.maestro/leases.db` when `MAESTRO_HOME` is set, otherwise `$HOME/.maestro/leases.db`, otherwise `homedir()` from `src/config/` joined with `.maestro/leases.db`. Unset capacity leaves `leaseCapacity` absent on the loaded `Config`. A value that is not a base-10 integer greater than or equal to 1, including `0`, throws `ConfigError` from `loadConfig` before any lease file is opened. The message matches the `MAESTRO_PORTS_RANGE` shape: `MAESTRO_LEASE_CAPACITY must be a positive integer; got "0"` when the raw value is `0` (`JSON.stringify` of the raw string). It is not a yaml key. CLI exit 2 is the existing `ConfigError` path.

Add optional `lease_max_wait_s` as a positive integer with no default on `ConfigSchema` and `LocalConfigSchema`, next to `default_timeout_min` on the committed schema. `mergeConfig` copies it when the local overlay sets it. Do not edit the committed `.maestro/config.yml`. `leaseCapacity` exists only on the loaded object.

Run `npm run test:file -- test/config/load.test.ts --test-name-pattern 'F1 S9'` and the rest of `test/config/load.test.ts` so the existing `S5:` default-load test still passes. Run `npm run typecheck`.

### Task 4. Store lease-wait columns and map lease results

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/store/migrations.ts, src/store/sqlite.ts, src/store/store.ts, src/dispatch/report.ts, src/dispatch/wait.ts, src/runner/run.ts, src/inbox/inbox.ts, test/store/migrations.test.ts, test/dispatch/launch-wait.test.ts
**Covers:** none

Append migration `2026-11-07-run-lease-wait`. SQLite cannot drop `NOT NULL` with `ALTER`, and `deadline_at` is `INTEGER NOT NULL` in `2026-10-16-initial`, so rebuild `runs` the way `2026-10-16-attempts-nullable-launched-at` rebuilt `attempts`. Copy the current columns by name from `RUN_COLS` in `src/store/sqlite.ts`: `id`, `role`, `requested_tier`, `label`, `tags`, `brief_path`, `checkout`, `cwd`, `timeout_s`, `deadline_at`, `created_at`, `status`, `parent_run_id`, `concluded_at`, `report`, `worktree`, `task_tree`, `tier_reason`, `controller`. Leave existing `deadline_at` values in place, set `lease_wait_ms` to 0, and leave `lease_deadline_remaining_ms`, `lease_wait_started_at`, and `lease_wait_until` null. Recreate index `runs_active` on `concluded_at`. New columns: `deadline_at INTEGER` nullable, `lease_wait_ms INTEGER NOT NULL DEFAULT 0`, `lease_deadline_remaining_ms INTEGER`, `lease_wait_started_at INTEGER`, `lease_wait_until INTEGER` nullable epoch milliseconds. Rebase the copy list if `runs` gains a column before this task. Update `test/store/migrations.test.ts` where it pins the last id `2026-11-02-session-markers`.

`RunStatus` gains `"waiting_lease"`. `Run.deadline_at` becomes optional. Add `lease_wait_ms`, `lease_deadline_remaining_ms`, `lease_wait_started_at`, and `lease_wait_until` on `Run`. Grant, stop, max-wait, and conclusion set `lease_wait_until` null. This task only adds the column. `FinalStatus` becomes `Exclude<RunStatus, "pending" | "running" | "waiting_lease">`. `input_required` stays inside `FinalStatus`. Map read and write of the new columns in `sqlite.ts`. Do not open `leases.db` from the project store.

In `src/dispatch/report.ts`, insert `lease_wait_s` immediately after `duration_s` in `REPORT_KEYS`. `duration_s` becomes `max(0, round((end - created_at - lease_wait_ms) / 100) / 10)`. `lease_wait_s` is that same rounding of `lease_wait_ms`. `outcomeOf` maps `lease wait exceeded`, `lease busy`, `lease lost`, and `lease wider than capacity` to `error` before the generic stop handling. `resultOf` returns those four stop reasons verbatim, with no `killed: ` prefix. Update the existing report-key order assertion in `test/dispatch/launch-wait.test.ts` so `lease_wait_s` sits after `duration_s`.

`deadline_at` is now optional, and `strict` typecheck must stay green. In `src/dispatch/wait.ts` and `src/runner/run.ts`, skip the deadline stop when `deadline_at` is null or undefined. In `src/inbox/inbox.ts`, keep today's `Math.min` behavior when `deadline_at` is a number by substituting a non-expiring bound when it is absent. Task 6 adds runner adopt on `src/runner/run.ts`. Task 9 replaces the inbox bound with `InboxError` and adds the `waiting_lease` branch in `src/dispatch/wait.ts`. This task does not spawn a waiter, admit a lease, or throw on ask.

Run `npm run test:file -- test/store/migrations.test.ts test/store/sqlite.test.ts test/dispatch/launch-wait.test.ts` and `npm run typecheck`. F1 scenario tests stay red.

### Task 5. Bracket the prefix shell and add `_lease adopt|release`

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2
**Files:** src/dispatch/prepare.ts, src/cli/args.ts, src/cli/main.ts
**Covers:** S13, S17

In both `SCRIPT` and `TEST_SCRIPT`, when `MAESTRO_LEASE_ID` is set in the outer shell, run the architecture's bracket and leave the existing loop inside it. Adopt with `maestro _lease adopt --pid $$` first. Failure appends `maestro prepare failed (exit 127): lease adopt` and exits 127, before any setup, prepare, or test command. Trap a release on `EXIT`. After the command loop, release. A non-zero release exits 127 and does not `exec`. On success, clear the trap, unset `MAESTRO_LEASE_ID`, `MAESTRO_LEASE_PROOF`, `MAESTRO_LEASE_NODE`, and `MAESTRO_LEASE_MAIN`, then `exec` the worker. The inner command subshells unset those four names together with `MAESTRO_RUN_TOKEN`. Invoke adopt and release through `MAESTRO_LEASE_NODE` and, when `ctx.self` has a second element, `MAESTRO_LEASE_MAIN`, so the prefix does not depend on `PATH`. When `MAESTRO_LEASE_ID` is unset, the scripts keep today's behavior so the existing prepare tests stay green.

Register hidden `maestro _lease adopt --pid N` and `maestro _lease release` in `src/cli/args.ts` and `src/cli/main.ts`, same class as `_run` and `_queue-drive`, omitted from the user-facing help list. They read `MAESTRO_LEASE_ID` and `MAESTRO_LEASE_PROOF` from the injected env, open the lease database, and do not call `loadConfig`. Adopt calls Task 2's `adopt`: exit 0 when one `UPDATE` writes holder pid `N`, `procStart(N)`, and the current boot id; exit 1 when zero rows match. It does not compare `procStart(N)` with the previous holder's start. Release calls Task 2's `release` and exits 0 when the row is already gone. Task 7 adds `_lease-wait` to these same CLI files in a later wave.

`sizePrefix` from Task 2 is the widest-command reduction. S17 asserts one bracket around the whole prefix and release before `exec`. Run `npm run test:file -- test/dispatch/prepare.test.ts` and `npm run typecheck`.

### Task 6. Adopt the grant in the runner before the prefix spawns

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2, Task 4
**Files:** src/runner/run.ts
**Covers:** S12

In `runAttempt`, before `spawn` of the prefix, call Task 2's `adopt` for the runner's own pid. That writes this pid, `procStart` of this pid, and the current boot id, and it fails when `procStart` is null. Zero rows means the grant is gone: set `exit_code` 127 and `stop_reason` `lease lost`, clear `runs.lease_wait_until`, and do not spawn the prefix. On `child.on("exit")`, call Task 2's `release` by proof. A second release is a no-op when the shell already deleted the row, and it deletes the row when the prefix dies without running release. Keep Task 4's null-deadline guard: a null `deadline_at` does not time the run out. The 5 s hand-off poll is Task 7 (`waitForAdopt` in `src/lease/wait.ts`). This task turns `F1 S12 runner adopt` green and leaves `F1 S12 hand-off expiry` red.

Run `npm run test:file -- test/runner/lease.test.ts --test-name-pattern 'F1 S12 runner'` and `npm run typecheck`.

### Task 7. Run the detached `_lease-wait` process

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 2, Task 3, Task 4, Task 5, Task 6
**Files:** src/lease/wait.ts (new), src/cli/args.ts, src/cli/main.ts
**Covers:** S11, S12, S15

Add `leaseWait` and `waitForAdopt` in `src/lease/wait.ts`. Register hidden `maestro _lease-wait <run>` next to Task 5's `_lease` commands. It loads the run from the main checkout's store and exits 0 immediately when the run is missing, concluded, not `waiting_lease`, or the latest attempt is already launched. Otherwise it runs `leaseWait`. Tests call `leaseWait` in-process with the fake clock and a fake `sleep`. Production sleep is `setTimeout`. The poll delay starts at 50 ms, doubles, and caps at 1 s, with full jitter. Each iteration closes the database before sleeping.

Before any promotion or hosting, the child runs a startup barrier. Each check calls `readPrefixRow` and then closes the database. The row must exist and `holderPid` / `holderStart` must equal the child's own pid and `procStart`. The bound is 5 s on `ctx.now()` (`HOLDER_TRANSFER_WAIT_MS`). If that transfer never lands, `leaseWait` returns and the process exits 0 without promoting and without hosting. It does not delete the row. Task 8's compare-and-set miss path stays as in the architecture: the dispatcher kills this child and runs admission again.

Each poll after the barrier is one immediate transaction: reclaim, maybe promote this row, then sleep with the connection closed. Between polls, `readPrefixRow` supplies `waitUntil`. On grant, arm `deadline_at` from `lease_deadline_remaining_ms` or else `timeout_s * 1000`, add `grant_now - lease_wait_started_at` into `lease_wait_ms`, clear those two columns, and clear `runs.lease_wait_until`. Patch the attempt env from `readPrefixRow`: `MAESTRO_LEASE_ID` is the row id and `MAESTRO_LEASE_PROOF` is the row proof, plus the `ctx.self` path. The waiter was spawned without those names. Its process env is not the source. Then re-read `stop_requested_at`, and re-read it again immediately before `hostAttempt`. `hostAttempt` already refuses to launch when any attempt has that flag. If it is set, release by the proof from `readPrefixRow` (`release`; a missing row is success) and do not host. Task 9 records the flag before it deletes the lease row, so this check sees a stop that raced the grant. A budget `<= 0` clears `runs.lease_wait_until`, concludes `timeout`, and does not host. Hitting `waitUntil` deletes the row, records `stop_reason` `lease wait exceeded`, clears `runs.lease_wait_until`, and concludes `error`. A config change after enqueue does not move `wait_until`. A single busy spike logs the UX busy sentence and retries on the next backoff; it does not fail a run that is already queued.

`waitForAdopt` polls `readPrefixRow` with no transaction held until `holderPid` is no longer the caller, or the attempt has an exit code, or 5 s (`ADOPT_WAIT_MS`) have passed on `ctx.now()`. If the holder is still the caller, release only while the holder is still the caller, and record a host failure when the attempt has not ended. A release that matches zero rows means the runner already adopted. `F1 S12 hand-off expiry` drives this helper and then the runner, and goes green here together with `F1 S12 runner adopt`.

S15's terminal report uses Task 4's verbatim result and the duration formula. The waiter writes `stop_reason` `lease wait exceeded` and folds the open wait into `lease_wait_ms` before conclude. Run `npm run test:file -- test/dispatch/lease-wait.test.ts test/runner/lease.test.ts --test-name-pattern 'F1 S'` and `npm run typecheck`.

### Task 8. Gate dispatch and resume through `leaseThenHost`

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 2, Task 3, Task 4, Task 5, Task 7
**Files:** src/lease/gate.ts (new), src/dispatch/launch.ts, src/dispatch/resume.ts, src/cli/main.ts
**Covers:** S6, S10, S16, S19, S21

Add `leaseThenHost(ctx, run, attempt, priority = 0)` and `ensureWaiter` in `src/lease/gate.ts`. `dispatch`, `resume`, and `wait`'s fallback host (Task 9 calls `ensureWaiter`) use this gate instead of a direct `hostAttempt` after insert. Priority is stored and otherwise unused; F1 always passes 0. `Ctx` gains optional `spawnWaiter`. The default spawns `[...ctx.self, "_lease-wait", runId]` with `ctx.env` minus `MAESTRO_RUN_TOKEN`, `cwd` the dispatch cwd, `detached: true`, stderr appended to `<runsDir>/<runId>.lease-wait.log`, and returns `{ pid }`. That env does not carry `MAESTRO_LEASE_ID` or `MAESTRO_LEASE_PROOF`. The child reads both from `readPrefixRow`.

Check mount, boot id, and format version before `insertRun`. A definitive failure throws the matching UX string and leaves no run row. `dispatch` has already created the worktree, and `finishWorktree` does not remove it when no run row exists, so this throw calls `removeWorktree` on the worktree just added. A pre-insert read that stays busy for the whole 5 s, and an admission write that stays busy for the whole 5 s, conclude the existing run `error` with result `lease busy`, spawn no waiter, and finish the worktree. When the CLI prints that report, stderr is `maestro: lease database <db> remained busy beyond the 5s retry budget; inspect for another active Maestro process, then retry dispatch.` Write that line once; the CLI already prefixes some thrown errors with `maestro: `. Open-failure throws use the same rule so stderr equals the UX line. `F1 S10 busy admission` asserts the report and that diagnostic.

Empty prefix: unchanged insert as `pending` with `deadline_at = now + timeout_s * 1000`, then `hostAttempt`. No lease row. `reusableTestLog` with no setup command and no role prepare acquires no lease. Setup or role prepare still running takes one lease whose `commands` are only those commands, released before `exec`.

Immediate grant: insert the run as `waiting_lease` with `deadline_at` null, `lease_wait_started_at` set, and `lease_wait_ms` 0, plus the unlaunched attempt. Admit `granted` with the dispatcher as holder, width 1, priority 0, `wait_until` null. Update the run to `pending`, set `deadline_at` from the full `timeout_s`, and clear `lease_wait_started_at` and `lease_wait_until` without adding to `lease_wait_ms`. Patch the attempt env with the proof and the `ctx.self` path. `hostAttempt`, then `waitForAdopt`. Detached dispatch returns today's `{ run_id }` object, plus `warning` when today's path sets one, and no `status` field.

Queued: the same insert. Admit `queued`, with `wait_until = enqueue_now + lease_max_wait_s * 1000` when that config is set. Write that same value, or null when the config is absent, to `runs.lease_wait_until` on this first enqueue. Spawn the waiter and `compareAndSetHolder` from the dispatcher to the child. `to` is the child pid, that child's own `procStart` (non-null), and the current boot id (non-null). The child does not promote or host until Task 7's barrier sees that holder. If the compare-and-set misses, kill the child and admit again. If spawn throws, or the dispatcher throws before the compare-and-set, `conditionalRelease` only while the holder is still the dispatcher, then conclude the run `error`, clear `runs.lease_wait_until`, and `finishWorktree`. Do not leave the run at `waiting_lease` and do not return the queued JSON. Detached dispatch returns `{ "run_id": "<id>", "status": "waiting_lease", "lease_position": <n> }`, keeping `warning` when present, and prints nothing on stderr. `lease_position` is the 1-based index among live queued rows in that same transaction. Attached dispatch calls `wait` and stays on today's return path until Task 9 teaches `wait` about `waiting_lease`.

`ensureWaiter`, which Task 9 calls, uses that same spawn and `compareAndSetHolder`, including the spawn-failure conclude. It runs only when `status` is `waiting_lease`, the latest attempt is unlaunched, `stop_requested_at` is unset, and no live prefix row exists for `(run_id, attempt_n, 'prefix')`. A dead holder is not live. Reclaim it inside the admission transaction and insert only when no row remains. `UNIQUE (run_id, attempt_n, kind)` rejects a second insert; the loser kills the child it spawned. `ensureWaiter` does not call `hostAttempt`, so recovery never hosts twice.

Readmission does not write `lease_wait_started_at` and does not recompute `wait_until` from `ctx.now()` or from the current `lease_max_wait_s`. It copies `runs.lease_wait_until` onto the new lease row, including after an earlier admission has reclaimed the dead waiter's row. A config change after the original enqueue does not move that bound. Immediate grant clears `runs.lease_wait_until`. Conclusions this task writes (`lease busy`, `lease wider than capacity`, and waiter-spawn failure) clear it too. Task 7 clears it on grant and max-wait. Task 9 clears it on stop.

Wider than the cap: the admission transaction inserts no lease row. Conclude `error` with `stop_reason` and result `lease wider than capacity`, and `finishWorktree`. No waiter. If the dispatcher throws while an immediate grant's provisional holder is still itself, `conditionalRelease` that row. That is not the waiter-spawn conclude.

`resume` of a run still in `waiting_lease` (attempt not exited) throws `UsageError` with `run <id> is still waiting for a lease` and leaves the queue row. Resume of a concluded run builds a new run through `leaseThenHost` and does not copy the parent's `deadline_at`. `F1 S21 resume` goes green here. `F1 S21 ask` stays red until Task 9.

Run `npm run test:file -- test/dispatch/lease.test.ts test/dispatch/launch.test.ts --test-name-pattern 'F1 S(6|10|16|19|21 resume)'` and `npm run typecheck`. `F1 S21 ask` stays red until Task 9.

### Task 9. Surface waiting_lease on wait, stop, status, and ask

**Role:** dev
**Tier:** pool
**Wave:** 6
**Depends on:** Task 4, Task 7, Task 8
**Files:** src/dispatch/wait.ts, src/dispatch/stop.ts, src/dispatch/status.ts, src/inbox/inbox.ts, src/cli/main.ts
**Covers:** S7, S14, S18, S20, S21

`wait`, when `status` is `waiting_lease`, leaves the run in `pending`. It does not call `hostAttempt`, does not apply the 60 s never-started check, does not apply the deadline stop, and does not flip `pending` to `running`. The return stays `{ "reports": [], "pending": ["<id>"], "questions": [], "tasks": [] }` when nothing else wakes the wait, and the CLI exit stays 3. If the queue row is missing, or its holder is dead, and the run is still `waiting_lease` with an unlaunched latest attempt and no `stop_requested_at`, call `ensureWaiter` from Task 8. `status` does not spawn. Fallback attempts go through `leaseThenHost`. Keep Task 4's null-deadline guard for runs that are not in this state.

`stop` of a `waiting_lease` run whose latest attempt is unlaunched does these steps in order. First, compare-and-set `stop_requested_at` on that unlaunched latest attempt in the project store. Second, re-read the attempt. If it is now launched, leave this queued path and use today's `stopAttempt` path, which also deletes the prefix row by `(run_id, attempt_n)`. Third, if it is still unlaunched, `readPrefixRow` and snapshot `holderPid` and `holderStart`. A missing row has no snapshot. Fourth, `deleteByRun` for that attempt. A missing row is success, because the waiter may already have released by proof. Fifth, signal with `signalGroup` only when the snapshot exists and `procStart(holderPid)` still equals the snapshotted `holderStart` (`SIGTERM`, then `SIGKILL` after 1 s, the same shape as `stopAttempt`). Sixth, clear `lease_wait_until`, add the open wait into `lease_wait_ms`, record the user stop and exit 137, `concludeRun`, and `finishWorktree`. The hosted `stopAttempt` path also sets `lease_wait_until` null. The waiter, after grant and again immediately before `hostAttempt`, sees `stop_requested_at` and releases by proof instead of hosting. CLI and MCP return `{ "stopped": ["<id>"], "unknown": [], "already_ended": [] }`. CLI writes `Stopped run <id> while it was waiting for a host lease; queue entry removed.` to stderr. Stdout stays the JSON object. A later status is `stopped`. `stop` of an already hosted attempt keeps today's `stopAttempt` path and also deletes the lease row by `(run_id, attempt_n)`. The holder that is not this run stays untouched.

`status` JSON, for CLI and MCP, adds these fields only while `status` is `waiting_lease`. `lease_wait_s` is the elapsed open wait from `lease_wait_started_at`, rounded to tenths like `duration_s`. `lease_position` is the 1-based index among live queued rows, present only when this row is one of those live rows. `lease_waiter` is `"live"` or `"dead"`. A dead or missing waiter omits `lease_position`. When the lease-database read fails, `lease_error` is that message, including the database path, and `lease_position` and `lease_waiter` are omitted; the run and `lease_wait_s` are still returned. A status read does not delete a row and does not spawn a waiter. `status --active` already lists `concluded_at` null, which includes `waiting_lease`.

`ask` while `status` is `waiting_lease` or `deadline_at` is null throws `InboxError` and does not flip the run to `input_required`. Replace Task 4's non-expiring bound with that throw.

When a command prints a terminal report whose result is `lease wait exceeded`, stdout is the report JSON and stderr is `Run <id> failed: lease wait exceeded after <lease_wait_s>s. Increase lease_max_wait_s or stop dispatching while host capacity is occupied.` Render the seconds to one decimal, as in `5.0s`. Match that line once. Task 8 already writes the busy and open-failure stderr lines.

S7 passes once a granted waiter's stored `lease_wait_ms` and `deadline_at` flow through Task 4's report. This is the last code task. Run `npm run test:file` on the test files this task touches (`test/dispatch/lease.test.ts`, `test/dispatch/lease-wait.test.ts`, `test/dispatch/stop.test.ts`, `test/dispatch/status.test.ts`, `test/dispatch/wait.test.ts`) so the F1 scenarios and the previously green tests in those files pass. Then run `npm run test:quiet` and `npm run typecheck`. The full suite is green here, before Task 10 starts. No new failure sits outside the F1 scenarios.

### Task 10. Commit the idempotent F1 sign-off setup

**Role:** dev
**Tier:** pool
**Wave:** 7
**Depends on:** Task 9
**Files:** scripts/signoff/f1-lease-setup.sh (new)
**Covers:** S22, S23, S24

Start only after Task 9 has left `npm run test:quiet` green. This task does not change production code and does not re-open the suite. No accounts or credentials are needed. Do not create `.maestro/signoff/*.local.json`, and do not write a password, token, or login. S22–S24 use `Login: none`.

Add `bash scripts/signoff/f1-lease-setup.sh [--reset] --profile immediate|queued|max-wait`. The script prepares a marker-guarded throwaway root and does not dispatch a run. Default root is `$TMPDIR/maestro-f1-lease-signoff`. Refuse a root that exists without the marker file, a marker whose contents are not `f1-lease-signoff-v1`, or a root that resolves to the real home or the source checkout. `--reset` deletes only that marker-verified root and recreates it. Two `--reset` runs of the same profile leave the same ready files. A run without `--reset` on an existing marker root reprints the paths and rewrites the profile files below, and does not delete a lease database the operator already created.

Inside the root, create `home/` for `MAESTRO_HOME` and `checkout/` as a git repository `loadConfig` will accept, with `multiplexer: none`, one priced tier that has no health URL, and `workflow.setup_command: sleep 120`. Built-in `write` and `docs` roles come from the package agents. Write `env.sh` that exports `MAESTRO_HOME` to `home/`, puts a shim on `PATH` that runs `node <this-repo>/src/cli/bin.ts`, and for `queued` and `max-wait` exports `MAESTRO_LEASE_CAPACITY=1`. For `immediate`, `env.sh` unsets `MAESTRO_LEASE_CAPACITY`. For `max-wait` only, write `checkout/.maestro/config.local.yml` with `lease_max_wait_s: 5`. The other profiles omit that key. Print the checkout path, `MAESTRO_HOME`, and which profile was written.

The operator sources `env.sh`, then follows the QA plan: detached dispatch of the built-in `write` or `docs` role with `setup: true`, and `maestro stop` while setup is still inside `sleep 120`, so the worker process never starts. Reset is `maestro stop` on those runs and `--reset` of this script. No model CLI, no mux, and no service is required. Run the script twice per profile and confirm the second `--reset` recreates the same layout.

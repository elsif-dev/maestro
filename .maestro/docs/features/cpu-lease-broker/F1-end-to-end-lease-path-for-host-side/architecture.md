# Architecture: End-to-end lease path for host-side heavy commands
**Status:** Approved
**Feature:** F1 End-to-end lease path for host-side heavy commands (#186)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@2051c669c34ae83a437a3d10d6630522b948be7f
**User-visible:** yes — a queued detached dispatch adds `waiting_lease` and `lease_position`, and `status` JSON adds `lease_position`, `lease_wait_s`, `lease_waiter`, and `lease_error` while a run is queued.

Sign-off needs no accounts, no services, and no model CLI. Use a throwaway directory as `MAESTRO_HOME` (the lease file is `$MAESTRO_HOME/.maestro/leases.db`) and a checkout whose `workflow.setup_command` is `sleep`. Flags: `MAESTRO_LEASE_CAPACITY=1` in the environment of every `maestro` process for the queued scenarios (unset it for the immediate-grant scenario); `lease_max_wait_s` only in `.maestro/config.local.yml` for the max-wait scenario. Stubs: none on the manual path. A write or docs role can take `setup: true`; stop that run while the prefix is still inside `sleep` and the worker process never starts. Automated tests keep using `makeProject` (its `ctx.env.HOME` is the temp repo), the fake clock, the fake mux, and an injected `fits`. Reset: `maestro stop` the runs, then delete the throwaway `MAESTRO_HOME`. A dead holder's row disappears on the next admission or waiter poll.

Reach these manual states:

- **Immediate grant.** Leave `MAESTRO_LEASE_CAPACITY` unset. Dispatch one setup run. `status` stays `pending` then `running` and never shows `waiting_lease`. Stop it during `sleep`.
- **Queued.** Capacity `1` (a positive integer; `0` is a config error and is not a scenario). Dispatch A detached with setup (`sleep 120`) so it holds the slot. Dispatch B detached with setup. B's dispatch JSON is `{ "run_id": "<id>", "status": "waiting_lease", "lease_position": 1 }` and prints nothing on stderr. `maestro status B` shows `waiting_lease`, `lease_position` 1, and a rising `lease_wait_s`. `maestro wait B --for 2` returns B in `pending` and does not report `never_started` or `timeout`.
- **Stop while queued.** `maestro stop B` returns `{ "stopped": ["<id>"], "unknown": [], "already_ended": [] }`, drops B's queue row, and leaves A's sleep running. A later status of B is `stopped`. Then stop A.
- **Max wait.** Set `lease_max_wait_s: 5` in `config.local.yml`, capacity `1`, A sleeping, B queued. B concludes within a few seconds of that bound with result `lease wait exceeded` and status `error`. Stop A afterwards.
- **Reuse.** Covered by automated tests (below). The manual path does not need a second attempt.

## Decisions

### A detached per-run waiter blocks for the lease
When admission does not grant, `dispatch` persists the run as `waiting_lease` and spawns `maestro _lease-wait <run>`. The child is detached (`unref`, its own session, stdio off the mux), with stderr appended to `<runsDir>/<runId>.lease-wait.log`. No pane is opened. The queue row's holder identity is that child's `(pid, procStart, boot id)`, written by compare-and-set after `spawn` returns. The waiter polls the lease database, and on grant it arms the deadline, records the wait, and calls `hostAttempt`.

The same spawn happens for an attached `dispatch` and for a fallback attempt that has to wait. The process blocked in `wait` does not also poll for the grant. Detached `dispatch` returns before any `wait`, which is why the waiter cannot be the caller's poll loop. Granted or no-lease detached dispatch keeps today's object, `{run_id}` plus `warning` when that path already sets one. Queued detached dispatch adds fields only: `{ "run_id": "<id>", "status": "waiting_lease", "lease_position": <n> }`, and still keeps `warning` when present. No stderr notice. Verified: there is no general scheduler, and `dispatch` returns `{ run_id, warning? }` on `o.detach` before `wait` (`src/dispatch/launch.ts`). `lease_position` is the same 1-based machine-wide index `status` shows.

The waiter exits when the hosted attempt's runner has adopted the grant, when the attempt has already ended, when `stop` has been recorded, or when it concludes the run itself (max wait). A second `_lease-wait` for a run that is no longer `waiting_lease`, or whose latest attempt is already launched, exits 0 without hosting.

Rejected: blocking inside the MCP tool call or the `dispatch` process until the lease is free. That call returns before `wait` on the detached path, and holding it open would stall the worker's MCP server the same way F5 is forbidden to. Also rejected: a broker daemon. The PRD forbids a long-running service; liveness plus the waiter is the substitute.

### The lease database is a separate per-user file
Any Maestro process opens one SQLite file per Unix user through `node:sqlite`:

- Directory: `$MAESTRO_HOME/.maestro` when `MAESTRO_HOME` is set in the injected env, otherwise `$HOME/.maestro`, otherwise `homedir()` from `src/config/`. Mode `0700` after create (chmod when an existing directory is wider).
- File: `leases.db` in that directory. Create it with `openSync(path, "a", 0o600)` before the first `DatabaseSync`. On every open, if `leases.db`, `-wal`, or `-shm` exists and is not mode `0600`, chmod it to `0600` before `DatabaseSync`. Verified by [spike #197](spike-197-sqlite-wal.md): `node:sqlite` creates the database with the process umask, and `-wal`/`-shm` copy the database file's mode, so a chmod after `DatabaseSync` does not fix sidecars that were already created as `0644`.
- `src/lease/` takes `{ env, homedir }` and never reads `process.env`. Only `src/config/` and `src/runner/` read `process.env` today; `load.ts` already uses the `homedir()` pattern at the Codex-home line. `MAESTRO_HOME` and `HOME` are read there and passed in.
- Format is `PRAGMA user_version`. `LEASE_FORMAT_VERSION` is `1`. A version of `0` with no `lease` table creates the schema and sets `user_version = 1` in the same `IMMEDIATE` transaction as `CREATE TABLE`. A version of `0` with a `lease` table already present fails closed. A version greater than `1` fails closed with a typed error and writes nothing, including no `journal_mode` change. This database does not use `schema_migrations` and does not reuse an id from `src/store/migrations.ts`.
- Every operation opens its own `DatabaseSync(path, { timeout: 0 })`, sets `journal_mode = WAL` and `synchronous = NORMAL` only after the version check allows it, runs `BEGIN IMMEDIATE`, commits, and closes. No connection is held across a poll sleep, a `wait` tick, or a `status` return. The spike measured a pinned read transaction growing the WAL without bound, and measured per-operation connections keeping it at the checkpoint size.
- Busy retry wraps the whole open, pragma, `BEGIN IMMEDIATE`, work, and `COMMIT` sequence. Retry when `errcode & 0xff === 5` (so `SQLITE_BUSY_RECOVERY` and `SQLITE_BUSY_SNAPSHOT` count). Close, sleep a flat jitter of 1–50 ms, and stop when elapsed time passes 5 s (the same budget as the project store's open deadline). Then surface the busy error. Do not call the project store's `isBusy` (that helper also treats result code 6 and message text).

The filesystem under the state directory must be local. Resolve the longest matching mount in `/proc/mounts`. Types `nfs`, `nfs4`, `cifs`, `smb3`, `fuse.sshfs`, and `fuse.rclone` fail closed before `DatabaseSync`. If `/proc/mounts` cannot be read, fail closed. The spike did not cover NFS or SMB; a WAL file needs shared memory on one kernel.

Schema (SQLite 3.53.0, the oldest bundled library in the spike; no features newer than that). `STRICT` is older than 3.53 and is used so a bad width cannot land as text:

```sql
CREATE TABLE lease (
  id            INTEGER PRIMARY KEY,
  run_id        TEXT NOT NULL,
  attempt_n     INTEGER NOT NULL,
  checkout      TEXT NOT NULL,
  commands      TEXT NOT NULL,
  width         INTEGER NOT NULL,
  rss_bytes     INTEGER NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('queued', 'granted')),
  priority      INTEGER NOT NULL DEFAULT 0,
  kind          TEXT NOT NULL DEFAULT 'prefix',
  enqueued_at   INTEGER NOT NULL,
  granted_at    INTEGER,
  holder_pid    INTEGER NOT NULL,
  holder_start  TEXT NOT NULL,
  boot_id       TEXT NOT NULL,
  proof         TEXT NOT NULL,
  wait_until    INTEGER,
  UNIQUE (run_id, attempt_n, kind)
);
```

`commands` is a JSON array of `{ "kind": "setup" | "prepare" | "test", "command": "<normalized>" }`. Normalization is trim plus collapse of internal whitespace. `proof` is 32 random bytes, hex. Queue order is `priority DESC, enqueued_at ASC, id ASC`.

Rejected: storing leases in `<checkout>/.maestro/maestro.db`. Projects on one machine would not see each other's reservations, and that file's migrations are append-only and shared by every worktree of one checkout only. Also rejected: a lock directory or the serve daemon. The discovery notes settled on one SQLite file and no daemon.

### Admission re-reads and inserts inside one immediate transaction
`fits` is a function called inside that transaction after liveness reclaim:

```ts
type FitGrant = { width: number; rssBytes: number };
function fits(live: FitGrant[], request: FitGrant, cap: number | undefined): boolean;
```

F1's body ignores `rssBytes`. When `cap` is `undefined`, it returns `true`. When `cap` is a positive integer, it returns `sum(live.width) + request.width <= cap`. `cap` is `cfg.leaseCapacity`, set by `loadConfig` from `MAESTRO_LEASE_CAPACITY` in the injected env. Unset leaves it undefined. A value that is not a base-10 integer greater than or equal to 1, including `0`, is a `ConfigError` from `loadConfig` before any lease file is opened. CLI exit 2. The message follows the `MAESTRO_PORTS_RANGE` shape in `src/config/load.ts`: `maestro: MAESTRO_LEASE_CAPACITY must be a positive integer; got "0"` when the env value is `0` (`JSON.stringify` of the raw string). It is not a `config.yml` key. Production leaves it unset, so F1 does not apply a load term, a memory term, or a slot policy. The finite cap is how tests and sign-off make admission fail. F2 replaces this function with the PRD's single predicate `max(load1, Σ reserved widths) + request <= threshold` plus the free-memory check, in this same call site, and deletes `MAESTRO_LEASE_CAPACITY` rather than reinterpreting it as the threshold.

The transaction, retried on busy as above:

1. Read every `lease` row.
2. Delete rows whose holder is dead (granted holders are reclaimed; queued holders are dropped and are not granted).
3. Re-read. Walk the live queue in order (`priority DESC, enqueued_at ASC, id ASC`). This is strict head-of-line FIFO within a priority. Grant the current head (`granted_at` set, holder unchanged) while `fits` still allows it; that grant counts toward the next head. Stop at the first live head that does not fit. Do not grant a later row in that priority while an earlier live row stays queued. A wide head therefore holds narrower requests behind it until it fits. That wait is the FIFO.
4. For a new request: if `cap` is set and `request.width > cap`, insert nothing (the reject below). Otherwise insert `granted` when it fits, or `queued` when it does not. A queued row is one that fits the whole cap once enough granted width frees. For a poll: do not insert; the caller's row may already have been promoted in step 3.
5. Commit.

`MAESTRO_LEASE_CAPACITY=0` cannot be the cap that makes a width-1 head unfit forever, because `loadConfig` rejects `0`. F1's real prefix width is always 1, and a legal cap is at least 1, so every real F1 request fits the whole cap. The walk still stops on a head that does not fit the capacity still free. That head can fit later, once a granted row is released. A request that cannot fit even an empty cap is not inserted, so it never becomes that head.

Two admissions cannot both observe spare capacity and both commit when `cap` is finite, because the second transaction's re-read sees the first commit. When `cap` is unset, both may commit, which is unlimited capacity and not a race. The exclusion test uses `cap = 1`.

A queued insert's first holder is the dispatcher's `(pid, procStart, boot id)`. `dispatch` then spawns the waiter and compare-and-sets the holder to the child, matching the dispatcher's pid and start. If that compare-and-set misses, the child is killed and admission runs again. If spawning throws, or the dispatcher throws before the compare-and-set, a `finally` deletes the row only while the holder is still the dispatcher. A granted insert uses the same provisional holder; the runner adopts it before the dispatcher returns (hand-off below).

Rejected: a fixed production slot count, including a global mutex of one heavy command. That is the ticket counter discovery rejected, and it would idle the machine until F2. Also rejected: checking capacity outside the write transaction. The PRD's race is two readers both seeing spare capacity. Also rejected: skipping a non-fitting head to grant a narrower row behind it. That would starve the wider request, which this queue does not do.

### A request wider than the whole capacity is rejected at admission
F1 does not queue a request whose `width` is greater than the configured `cap`. The admission transaction inserts no row. The run, already inserted as `waiting_lease` by the flow below, is concluded `error` with `stop_reason` and report `result` exactly `lease wider than capacity`, and `finishWorktree` runs. Dispatch returns that terminal report. No waiter is spawned.

This path does not run for a real F1 prefix. Width is the constant 1, and `loadConfig` only produces a cap of 1 or greater. The reject is the seam an injected width, and later a real width, uses so a request that can never be granted is not left at the head.

F2 and F3 own the policy once widths and the capacity are real. They may keep this reject or replace it with a clamp, and they do that at admission, before the row is queued. They must not enqueue a request that cannot fit the whole capacity. F1's promotion walk stays strict head-of-line and will still stop on a head that does not fit the capacity still free. The admission rule is what keeps that head from being a request that cannot fit the whole cap.

Rejected: clamping `width` down to `cap` and granting that smaller reservation. The stored width would no longer be the command's width, and a grant would claim capacity the command was not sized to. Also rejected: inserting the over-wide request as `queued` and letting the head-of-line stop block the queue. A head that can never fit would hold every later request forever. That is the review finding this decision closes.

### One lease covers the whole prefix and ends before the worker
The prefix is the host shell `withPrepare` builds in `src/dispatch/prepare.ts`: the setup command when the run's setup tag is set and `workflow.setup_command` is configured, then the role's `prepare` commands, then the test command when the test tag is set. Verified: `buildAttempt` passes that list, and omits the test command when `reusableTestLog` returns a log (`launch.ts`). `withPrepare` returns the worker argv unchanged when that list is empty and there is no test command.

A lease is taken only when that list is non-empty. One row covers it. Width is the max of the per-command widths, not the sum. In F1 every command has `DEFAULT_LEASE_WIDTH = 1` and `DEFAULT_LEASE_RSS_BYTES = 0`, so the request is `{ width: 1, rssBytes: 0 }`. `sizePrefix(commands)` is the function F3 replaces with median CPU ratio and median peak RSS; the max reduction stays. RSS is stored so F2 can read it and is not consulted by `fits`.

The shell releases before `exec` of the worker. Both `SCRIPT` and `TEST_SCRIPT` gain the same bracket, which runs only when `MAESTRO_LEASE_ID` is set in the outer shell:

- `adopt --pid $$` first. Failure appends a `maestro prepare failed (exit 127): lease adopt` line and exits 127. No setup, prepare, or test command has started.
- `trap` a release on `EXIT` so a failing command still releases.
- After the command loop, release. A non-zero release exits 127 and does not `exec`.
- On success, clear the trap, `unset` `MAESTRO_LEASE_ID`, `MAESTRO_LEASE_PROOF`, `MAESTRO_LEASE_NODE`, and `MAESTRO_LEASE_MAIN`, then `exec` the worker.

The inner command subshells also unset those four names together with the existing `unset MAESTRO_RUN_TOKEN`, so a setup script does not see the proof. The proof is only in the attempt env, never in argv and never in the prepare log. `workerEnv` is an allowlist (`src/runtimes/env.ts`) and does not grow new names; `leaseThenHost` writes the four variables onto the attempt env after that allowlist, and only when a lease row exists.

`adopt` and `release` are `maestro _lease adopt --pid N` and `maestro _lease release`. They open the lease database from the injected env and do not call `loadConfig`. The shell invokes them via `MAESTRO_LEASE_NODE` and, when `ctx.self` has a second element, `MAESTRO_LEASE_MAIN`, so the prefix does not depend on `PATH`. `adopt` updates the holder to the given pid only when `procStart(pid)` matches the start time it stores, `state = 'granted'`, and `proof` matches. Zero rows changed is exit 1. `release` deletes by proof and exits 0 when the row is already gone.

Rejected: one lease per command, and sizing by the sum of the commands. The PRD says the widest command, and a sum would hold capacity for work that runs only after the previous command has exited. Also rejected: holding the lease until the worker exits. The worker's lifetime is not heavy-command time, and a parent that still held it would wait on a child's lease (the nesting case the PRD dropped).

### The holder moves from the dispatcher or waiter to the prefix shell
Holder identity is always a process that dies with the work, except for the short provisional window above.

1. The grant row starts with the dispatcher pid (immediate) or the waiter pid (after the queued compare-and-set). It already counts as reserved.
2. `runAttempt`, before `spawn` of the prefix, calls `adopt` of its own pid. Zero rows means the grant is gone: the attempt ends with `exit_code` 127 and `stop_reason` `lease lost`, and the prefix is not spawned.
3. The dispatcher or waiter, after `hostAttempt` returns, polls with no transaction held until the holder pid is no longer itself, or the attempt has an exit code, or 5 s (`ADOPT_WAIT_MS`) have passed on `ctx.now()`. If the holder is still itself, it `release`s only while the holder is still itself and records a host failure when the attempt has not ended. A release that matches zero rows means the runner already adopted.
4. The prefix shell's first action adopts `$$`, which replaces the runner pid. From here a dead holder is the shell, not the runner and not the MCP server.
5. The shell releases by proof before `exec`. The runner's `child.on("exit")` path also releases by proof. That second release is a no-op when the shell already deleted the row, and it deletes the row when the prefix process dies without running release.
6. `stop` of a hosted attempt also deletes the row by `(run_id, attempt_n)` immediately, so capacity frees without waiting for the process to die. The shell's later release is a no-op.

If release never runs and the shell is still alive, the row stays reserved until that pid dies. After a successful `exec` the pid is the worker, so a skipped release would last until the worker exits. The script refuses to `exec` when release returns non-zero, which leaves the shell to exit and the pid to become reclaimable. `SIGKILL` during the prefix skips the trap; the pid is dead and the next admission or waiter poll reclaims it. Verified by the spike: a `SIGKILL` during `BEGIN IMMEDIATE` drops the SQLite lock at once, and a committed row still needs this pid check.

The dispatcher does not use its own pid as the long-term holder. The MCP server and a long-lived controller outlive the prefix, so a missed hand-off would pin the slot to the controller. The 5 s adopt bound is only the hand-off; it is not `timeout_s` and not `lease_max_wait_s`.

Rejected: leaving the dispatcher or the `maestro _run` supervisor as the holder for the whole prefix. The supervisor lives until the worker exits, so a missed shell-side release would lease the worker. Also rejected: adopting from the short-lived `_lease adopt` helper's own pid. That process exits at once and the grant would look dead while the shell is still running.

### A reused test log leases only the commands that still run
`reusableTestLog` means the test command is left out of the prefix. Verified: the test log is copied forward, and `withPrepare` is called with `testCommand === undefined` while setup and role prepare are still passed through.

- No setup command and no role prepare commands: the prefix is empty, `withPrepare` returns the worker argv, and no lease is acquired or released.
- Setup or role prepare still runs: one lease covers those commands, sized to the widest of them, and is released before `exec`. The reused test is not one of `commands` on the row.

F3's "no sample for a reused test" sits on this same split. F1 does not write samples. F8's opt-out, when it exists, skips `leaseThenHost` and is not a flag in this feature.

Rejected: skipping the lease for the whole attempt whenever the test log is reused. Setup and prepare would then run with no reservation, which is the contention this feature exists to coordinate. The PRD sentence that no lease is acquired for the reuse path is the empty-prefix case; the commands that still run are a different prefix.

### Liveness is pid, process start, and boot id
`procStart` stays `src/runner/procs.ts` (field 22 of `/proc/<pid>/stat`). This feature adds `bootId()` beside it, reading `/proc/sys/kernel/random/boot_id` and returning `null` when the file is missing. A null boot id fails the admission or poll closed (no grant, no delete). A holder is dead when `procStart(pid)` is null, when it differs from `holder_start`, or when `boot_id` differs from the current boot id. PID reuse under the same boot id is dead because the start tick differs. A changed boot id is dead even if the numeric pid and start tick collide.

Dead rows are deleted inside the admission and waiter-poll transaction, not by a timer. A dead waiter at the head is deleted and the next live queued row is the head that step 3 may mark granted. `status` classifies with the same predicate inside a short read transaction and does not delete; position skips dead rows so the number matches the next grant. The read commits and the connection closes before `status` returns.

There is no heartbeat. A row with a live pid stays reserved, including across a long `sleep` in a prefix.

Rejected: expiry by wall clock or by `timeout_s`. A paused process would lose its lease while still running, and the PRD bounds the wait by cancel and the optional max wait, not by the run deadline. Also rejected: pid alone. The kernel reuses pids, which `procStart` already exists to catch for attempt stops.

### The run deadline starts at grant time, and wait is stored apart from duration
`runs.deadline_at` becomes nullable via an append-only migration (below). It stays null for the whole `waiting_lease` interval. `timeout_s` stays the configured budget and is unchanged.

On entry to `waiting_lease`, if `deadline_at` is already set (a fallback attempt waiting again), store `lease_deadline_remaining_ms = max(0, deadline_at - now)` and set `deadline_at` null. The first wait leaves `lease_deadline_remaining_ms` null, which means the full `timeout_s`. Also set `lease_wait_started_at`.

On grant, the budget is `lease_deadline_remaining_ms` or else `timeout_s * 1000`. If that budget is `<= 0`, the run is concluded `timeout` and is not hosted. Otherwise `deadline_at = grant_now + budget`, the remaining column is cleared, and `lease_wait_started_at` is cleared. `lease_wait_ms` grows by `grant_now - lease_wait_started_at` only when the grant ends a queued wait (the waiter, or a fallback attempt that paused the deadline). An immediate grant in the same `dispatch` that inserted the run leaves `lease_wait_ms` at 0. `hostAttempt` runs only after that write, and it still compare-and-sets `launched_at`.

`lease_max_wait_s` is an optional positive integer on `ConfigSchema` and `LocalConfigSchema`, next to `default_timeout_min`, with no default. `mergeConfig` copies it when the local overlay sets it. Absent means the waiter has no time bound. When it is set, the queue row stores `wait_until = enqueue_now + lease_max_wait_s * 1000` from the dispatcher's clock. On first enqueue the dispatcher writes that same `wait_until` (null when `lease_max_wait_s` is absent) to both the lease row and `runs.lease_wait_until`, a nullable INTEGER of epoch milliseconds. `ensureWaiter` and readmission copy `runs.lease_wait_until` onto the new lease row, so a dead waiter's reclaimed row never loses or resets the bound. Grant, stop, max-wait, and conclusion clear `runs.lease_wait_until`. The waiter compares `ctx.now()` to `wait_until` between polls. Hitting it deletes the row, records `stop_reason` `lease wait exceeded`, and concludes `error`. `outcomeOf` maps `lease wait exceeded`, `lease busy`, `lease lost`, and `lease wider than capacity` to `error` before the generic stop handling, so each is `error`. `resultOf` returns that stop reason verbatim, with no `killed: ` prefix. Verified: today every stop reason is rendered `killed: …`, and an unrecognized reason becomes outcome `stopped` (`src/dispatch/report.ts`), so these four strings are a special case. A config change after enqueue does not move `wait_until`.

`duration_s` becomes `max(0, round((end - created_at - lease_wait_ms) / 100) / 10)` using the existing tenth-of-a-second rounding. The report gains `lease_wait_s` immediately after `duration_s` in `REPORT_KEYS`, the same rounding of `lease_wait_ms`. Stop and max-wait add the open wait (`now - lease_wait_started_at`) into `lease_wait_ms` before that formula, so a run that never starts still records the wait outside `duration_s`.

The runner's tick and `wait`'s deadline check treat a null `deadline_at` as "no deadline yet" and do not stop the run. `ask` while `status` is `waiting_lease` or `deadline_at` is null throws `InboxError` and does not flip the run to `input_required`.

Rejected: keeping `deadline_at` at `dispatch` time and only teaching `wait` to ignore it. The runner enforces `deadline_at` itself (`src/runner/run.ts`), and the PRD says the deadline is grant time plus `timeout_s`. A sentinel such as `0` would time out immediately. Also rejected: bounding the queue wait by `timeout_s`. That is the failure mode the feature removes.

### `waiting_lease` is a non-terminal status on the existing run surfaces
`RunStatus` gains `"waiting_lease"`. `FinalStatus` becomes `Exclude<RunStatus, "pending" | "running" | "waiting_lease">`. `input_required` stays where it is today (still inside `FinalStatus`); this feature does not reclassify it.

`wait` (`src/dispatch/wait.ts`), when `status` is `waiting_lease`:

- Leaves the run in `pending`. It does not call `hostAttempt`. The existing branch that hosts any attempt with `launched_at` unset is for a rerun whose controller died; it must not run in this state.
- Does not apply the 60 s never-started check (`launched_at + 60 s`, capped by `deadline_at + 10 s`) and does not apply the deadline stop.
- Does not flip `pending` to `running`.
- If the queue row is missing, or its holder is dead, and the run is still `waiting_lease` with an unlaunched latest attempt and no `stop_requested_at`, it spawns a replacement waiter and re-enters admission (`ensureWaiter`). That is the recovery for a killed waiter. `status` does not spawn.

`stop` of a `waiting_lease` run (latest attempt unlaunched): signal the waiter with `signalGroup` when the holder start time still matches (`SIGTERM`, then `SIGKILL` after 1 s, the same shape as `stopAttempt`), delete the queue row, record the user stop and exit 137 on the attempt, `concludeRun`, and `finishWorktree`. Conclusion happens inside `stop` because nothing else is supervising a detached queued run. CLI and MCP return the existing object `{ "stopped": ["<id>"], "unknown": [], "already_ended": [] }`. The human line for that outcome, from the approved stop screen, is `Stopped run <id> while it was waiting for a host lease; queue entry removed.` CLI writes it to stderr. Stdout, and the MCP result, stay the JSON object. It is not an extra field. A later status is `stopped`, never `waiting_lease`. `stop` of an already hosted attempt keeps today's `stopAttempt` path and additionally deletes the lease row by `(run_id, attempt_n)`.

`status` JSON (the CLI and the MCP tool both return this object; there is no separate text table) adds, only while `status` is `waiting_lease`. Approved copy is ux.md @ `e16bb95`:

- `lease_wait_s` — elapsed open wait from `lease_wait_started_at`, a number rounded to tenths like `duration_s`.
- `lease_position` — 1-based index among live queued rows in queue order. The queue is machine-wide, so a waiter from another checkout counts. Present only when this row is one of those live rows.
- `lease_waiter` — `"live"` when the holder passes the liveness check, `"dead"` when the row is missing or the holder is dead. A dead waiter omits `lease_position`.
- `lease_error` — the lease-database message when that read fails. Same strings as the open failures below, including the database path. Omit `lease_position` and `lease_waiter`. Still return the run and `lease_wait_s`.

A status read does not delete a row and does not spawn a waiter. `status --active` already lists rows with `concluded_at` null, which includes `waiting_lease`. No change to that filter.

`resume` of a run still in `waiting_lease` (attempt not exited) throws `UsageError`: `run <id> is still waiting for a lease`. Resume of a concluded run builds a new run through `leaseThenHost`. It does not copy the parent's `deadline_at`. Copied setup and test tags mean the new run leases when its own prefix is non-empty.

`leaseThenHost(ctx, run, attempt, priority = 0)` is the single gate used by `dispatch`, `resume`, and `wait`'s fallback `host`. Priority is stored and otherwise unused; F1 always passes 0.

Worktrees stay as they are today: `dispatch` creates the worktree before the run row and before admission. A queued run can own a worktree. Stop, max-wait, and `lease lost` all `finishWorktree` on conclude.

Rejected: a parallel queue object outside `RunStatus`. `status` and `wait` already switch on the stored status, and F7 is specified to reuse this representation. Also rejected: having `status` respawn a dead waiter. `status` is a read, and a respawn belongs on `wait`, which already recovers unhosted attempts.

### Later features plug into this row and this function
F1 leaves these seams and does not implement them:

- **F2** replaces `fits` and supplies the probe. The optional probe argument is absent in F1. No `/proc/loadavg` read, no core count, no memory read. When F2's predicate can reject a request against an empty machine, F2 clamps or rejects at admission and does not enqueue a request that cannot fit the whole capacity. F1's choice for that case is the reject above.
- **F3** replaces `sizePrefix`. Samples go to the per-checkout database, not `leases.db`. The `commands` JSON and `checkout` column are the identity F3 will key on. A width F3 computes above the whole capacity uses the same admission seam: clamp or reject before queueing, never a permanent head. F1 rejects.
- **F4** passes a non-zero `priority` from the queue worker's own dispatch path into `leaseThenHost`. F1 does not read `queue_child_of` or any other tag. Grant order already sorts by `priority`, so a higher value jumps the FIFO of zeros. The merge-queue process itself is not leased; only a prefix it dispatches is.
- **F5** inserts `kind = 'explicit'` with the agent process as the holder from the start and does not spawn `_lease-wait`. Proof and `(pid, procStart, boot id)` are the same columns. The `UNIQUE (run_id, attempt_n, kind)` constraint allows that row beside a prefix row.
- **F6** reads this table for the machine-wide summary. F1's `status` adds only the per-run fields above.
- **F7** uses the same `waiting_lease` fields for an explicit-tool wait. F1 does not add a second shape.
- **F8** will skip `leaseThenHost` for the opt-out cohort. F1 has no opt-out flag.
- **F9** reads `lease_wait_s` and the `waiting_lease` intervals. F1 does not compute throughput.
- **F10** calls the same adopt and release around a hooked command, or points at F5. F1 does not add a hook.
- **F11** documents the path, the modes, the version rule, and F2's threshold in `docs/setup.md`. F1 does not edit that file.

Nesting stays out. The prefix releases before `exec`, so a child `dispatch` from the worker never waits on a lease the parent still holds. A child takes its own lease.

Rejected: implementing the load formula, the sample store, or the status summary in this feature. Each has its own issue and its own numeric rules, and folding them in would freeze F2's predicate inside F1.

## Reuse

- `hostAttempt`'s compare-and-set of `launched_at`, the stop-wins-over-rerun check, and `concludeRun` / `finishWorktree`. The lease gate runs before that compare-and-set and does not grow a second host path.
- `withPrepare`'s two shell scripts, `PREPARE_FAILED`, and the existing `unset MAESTRO_RUN_TOKEN` subshell. The lease bracket is added around that loop.
- `procStart` and `signalGroup` in `src/runner/procs.ts`. `bootId` is new beside them. Attempt stops keep using `pid_start` unchanged.
- The detached-spawn shape of the queue driver (`detached: true`, a log fd, no mux pane). Not the queue lock, the driver heartbeat, or `merge_queue_*`.
- `node:sqlite` plus WAL and `synchronous = NORMAL`, which `openStore` already uses. The lease module does not call `openStore`, `migrate`, or `isBusy`, and it does not hold the project database's connection.
- `workerEnv`'s allowlist. Lease variables are written onto the attempt afterwards and removed before `exec`.
- `makeProject`, `fakeClock`, `noneMux` / `inertMux`, and `test/dispatch/prepare.test.ts`'s `spawnSync` of the prefix. `makeProject` sets `ctx.env.HOME` to the temp repo, so a lease opened from `ctx.env` stays out of the developer's real home.
- Spike #197's measured constraints (pre-create `0600`, per-operation connections, busy retry on result code 5, SQLite 3.53.0 syntax). The spike doc is in this folder at [spike-197-sqlite-wal.md](spike-197-sqlite-wal.md).

`src/routing/probe.ts` is not a load probe. F1 does not extend it.

## Interfaces

```ts
function leaseDbPath(env: Record<string, string>, homedir: () => string): string;

function fits(live: { width: number; rssBytes: number }[], request: { width: number; rssBytes: number }, cap: number | undefined): boolean;

function sizePrefix(commands: { kind: "setup" | "prepare" | "test"; command: string }[]): { width: number; rssBytes: number; commands: { kind: string; command: string }[] };

function leaseThenHost(ctx: Ctx, run: Run, attempt: Attempt, priority?: number): Promise<"hosted" | "queued">;

function leaseWait(ctx: Ctx, runId: string, opts?: { sleep?: (ms: number) => Promise<void> }): Promise<void>;
```

`leaseWait` is what `maestro _lease-wait <run>` calls. Tests call it in-process with the fake clock and a fake `sleep`. Production `sleep` is `setTimeout`, and the poll delay starts at 50 ms, doubles, and caps at 1 s, with full jitter. Each iteration closes the database before sleeping.

Hidden CLI, same class as `_run` and `_queue-drive` (not added to the user-facing help list):

| Command | Contract |
| --- | --- |
| `maestro _lease-wait <run>` | Loads the run from the main checkout's store. Exits 0 immediately when the run is missing, concluded, not `waiting_lease`, or the latest attempt is already launched. Otherwise runs `leaseWait`. |
| `maestro _lease adopt --pid N` | Env `MAESTRO_LEASE_ID` and `MAESTRO_LEASE_PROOF`. Exit 0 when the holder is updated to `N` with `procStart(N)` and the current boot id. Exit 1 when no row matches. |
| `maestro _lease release` | Same env. Deletes by proof. Exit 0 when the row is gone, including when it was already gone. |

`Ctx` gains an optional `spawnWaiter` used by tests. The default spawns `[...ctx.self, "_lease-wait", runId]` with `ctx.env` minus `MAESTRO_RUN_TOKEN`, `cwd` the dispatch cwd (a worktree still resolves through `findMainCheckout`), `detached: true`, and stderr the lease-wait log. The default returns `{ pid }`.

Config:

- `lease_max_wait_s?: number` on the committed schema and the local overlay. Positive integer. Omitted means no bound. Do not edit the committed `.maestro/config.yml`.
- `leaseCapacity?: number` on the loaded `Config` object only, from `MAESTRO_LEASE_CAPACITY`. A positive integer, or absent when the variable is unset. `0` is a `ConfigError`. Not yaml.

Run columns, migration id `2026-11-07-run-lease-wait`, appended after the last entry in `src/store/migrations.ts` and never by editing an older id. SQLite cannot drop `NOT NULL` with `ALTER`, and `deadline_at` is `INTEGER NOT NULL` in `2026-10-16-initial`, so this migration rebuilds `runs` the way `2026-10-16-attempts-nullable-launched-at` rebuilt `attempts`. Foreign keys are not enabled in this process. Copy the current columns explicitly (`id`, `role`, `requested_tier`, `label`, `tags`, `brief_path`, `checkout`, `cwd`, `timeout_s`, `deadline_at`, `created_at`, `status`, `parent_run_id`, `concluded_at`, `report`, `worktree`, `task_tree`, `tier_reason`, `controller`), leave existing `deadline_at` values in place, set `lease_wait_ms` to 0, and leave `lease_deadline_remaining_ms`, `lease_wait_started_at`, and `lease_wait_until` null. Recreate index `runs_active` on `concluded_at`. New columns:

- `deadline_at INTEGER` (nullable)
- `lease_wait_ms INTEGER NOT NULL DEFAULT 0`
- `lease_deadline_remaining_ms INTEGER`
- `lease_wait_started_at INTEGER`
- `lease_wait_until INTEGER` (nullable, epoch ms)

`Run.deadline_at` becomes optional. Readers that assumed it was always a number are `wait`'s never-started math and deadline check, the runner tick, and `ask`'s `Math.min` with the run deadline. Each of those is named in the deadline decision.

Invariants:

- At most one `kind = 'prefix'` row per `(run_id, attempt_n)`.
- A row counts toward `fits` only while `state = 'granted'` and the holder is live, and only after the reclaim delete in that same transaction.
- `deadline_at` is null whenever `status` is `waiting_lease`.
- `launched_at` is set only after a grant has written `deadline_at`, or when the prefix was empty and the deadline was set at insert as it is today.
- The worker argv is not `exec`'d while `MAESTRO_LEASE_ID` is set.
- `user_version` is 1, or the process does not use the file.
- A lease connection is never inside a transaction across a sleep.

Boundaries: the lease module does not import `src/store/migrations.ts` or the project `Store`. The project store does not open `leases.db`. `status` may open it for a read and must still return runs when that open fails.

## Data flow

`<db>` in the messages below is `$MAESTRO_HOME/.maestro/leases.db`, or `$HOME/.maestro/leases.db` when `MAESTRO_HOME` is unset, or `homedir()/.maestro/leases.db` when neither is set.

Mount type, boot id, and format version are checked before `insertRun`. A definitive failure throws out of `dispatch` and leaves no run row. Verified: `dispatch` has already created the worktree by then (`src/dispatch/launch.ts`), and `finishWorktree` returns without removing it when no run row exists, so this throw calls `removeWorktree` on the worktree just added. CLI writes the message to stderr and exits 2. No success JSON. MCP returns the same message as a tool error. Strings, from ux.md @ `e16bb95`:

- Newer version: `maestro: lease database <db> has format version <found>, newer than supported version 1; upgrade Maestro before retrying.`
- Partial version-0 file that already has a lease table: `maestro: lease database <db> has an incomplete version-0 format; preserve or move the file, then restore a supported lease database before retrying.`
- Boot id unreadable: `maestro: cannot read the system boot id while opening lease database <db>; restore access to /proc/sys/kernel/random/boot_id and retry.`
- Non-local or unclassifiable mount: `maestro: lease database <db> is on a non-local or unverified filesystem (<type>); move MAESTRO_HOME to a local filesystem and retry.` `<type>` is the detected mount type, or `unknown` when `/proc/mounts` cannot be read or classified.

The admitting write runs after `insertRun`. The run id already exists (`newRunId`) and is what the lease row stores. If `insertRun` fails, no lease row was written. If the admission transaction commits a row and a later step throws while the holder is still the dispatcher, a `finally` deletes that row. The pre-insert read uses the same busy retry. If that read stays busy for the whole 5 s and never reaches a definitive version, mount, or boot answer, `dispatch` still inserts the run and concludes `lease busy` with no lease row. A definitive open failure never takes that path.

**Empty prefix** (no setup, no prepare, test omitted or not requested). Unchanged: insert the run as `pending` with `deadline_at = now + timeout_s * 1000`, insert the attempt, `hostAttempt`. No lease row and no lease open. Detached `dispatch` returns `{run_id}` plus `warning` when today's path sets one.

**Immediate grant.** `sizePrefix` of the real prefix. Insert the run as `waiting_lease` with `deadline_at` null, `lease_wait_started_at` set, and `lease_wait_ms` 0, and insert the unlaunched attempt. The admission transaction then inserts `granted` with the dispatcher as holder, width 1, priority 0, `wait_until` null. Update the run to `pending`, set `deadline_at` from the full `timeout_s`, and clear `lease_wait_started_at` without adding to `lease_wait_ms`. Patch the attempt env with the proof and the `ctx.self` path. `hostAttempt`. The runner adopts its own pid, then spawns the shell. The dispatcher polls until the holder is the runner or the attempt has ended, up to 5 s, then returns. The shell adopts `$$`, runs the commands, releases, unsets the proof, and `exec`s the worker. The runner's exit path releases by proof again. Detached `dispatch` returns the same `{run_id}` object as today.

**Queued.** The same `waiting_lease` insert and unlaunched attempt. The admission transaction inserts `queued`, with `wait_until` when `lease_max_wait_s` is set, holder still the dispatcher. Leave the run at `waiting_lease`. Spawn the waiter and compare-and-set the holder to the child. Detached `dispatch` returns `{ "run_id": "<id>", "status": "waiting_lease", "lease_position": <n> }`, keeping `warning` when present. `lease_position` is the 1-based index of this row among live queued rows in the machine-wide queue, taken in that same transaction. No stderr notice. Attached `dispatch` calls `wait`, which leaves the id in `pending` and returns `{ "reports": [], "pending": ["<id>"], "questions": [], "tasks": [] }` when nothing else wakes the wait. CLI exit stays 3. MCP returns that object; progress can say `<n> run(s) still going`. The waiter polls: each poll is one immediate transaction (reclaim, maybe promote this row) and then a sleep with the connection closed. On grant, arm `deadline_at`, add the wait into `lease_wait_ms`, patch the attempt env, `hostAttempt`, wait until the runner has adopted or 5 s pass, then exit.

**Busy past 5 s on that admission.** The run row already exists. Conclude `error` with `stop_reason` and result `lease busy`, add the open wait into `lease_wait_ms`, finish the worktree, and spawn no waiter. Detached and attached `dispatch` both return the terminal report (CLI exit 1). Stderr, and the MCP human diagnostic, is `maestro: lease database <db> remained busy beyond the 5s retry budget; inspect for another active Maestro process, then retry dispatch.` That sentence does not say that no run was queued.

**Wider than the cap.** The admission transaction inserts no lease row. Conclude `error` with `stop_reason` and result `lease wider than capacity`, and finish the worktree. Dispatch returns the terminal report.

**Fallback attempt.** `wait` builds the next attempt as it does today. `leaseThenHost` either hosts it or moves the run back to `waiting_lease`, pausing whatever `deadline_at` remains. The previous attempt has already exited.

**Stop while queued.** Signal the waiter, delete the row, add the open wait into `lease_wait_ms`, conclude `stopped`, finish the worktree. CLI and MCP return `{ "stopped": ["<id>"], "unknown": [], "already_ended": [] }`. CLI writes `Stopped run <id> while it was waiting for a host lease; queue entry removed.` to stderr. Stdout stays the JSON object. The waiter, if it still runs, sees `stop_requested_at` or a missing row and exits without a new admission. A later status is `stopped`.

**Max wait.** The waiter concludes `error` with `stop_reason` and result exactly `lease wait exceeded`. The report carries `lease_wait_s`, and `duration_s` excludes that wait. When a command prints that report, stdout is the report JSON and stderr is the approved screen line `Run <id> failed: lease wait exceeded after <lease_wait_s>s. Increase lease_max_wait_s or stop dispatching while host capacity is occupied.` Render the seconds to one decimal, as in `5.0s`.

**Dead waiter.** Some later admission deletes the row because the pid is dead. The run stays `waiting_lease` with `lease_wait_started_at` set. The next `wait` on that id calls `ensureWaiter`, which admits again and spawns a new child. `status` shows `lease_waiter: "dead"` and omits `lease_position` until a live row exists again. A status read does not spawn.

**Release missed, process killed.** The row remains until the next admission or waiter poll. The holder fails `procStart` or the boot id, the row is deleted, and the next live waiter is marked granted in that transaction.

## Failure handling

- **Lease database version newer than 1, partial version-0 file, unreadable boot id, or a non-local mount.** The check happens before `insertRun`, so `dispatch` throws and no run row is written. CLI stderr and MCP tool error use the four messages in Data flow, then exit 2. A waiter that later cannot open the database logs the same message and keeps polling until `wait_until` or `stop`; it does not grant without a transaction. No unlimited grant. `status` puts that same message, including `<db>`, in `lease_error`.
- **Busy past 5 s.** This is the admission write after `insertRun`, or a pre-insert read that never got a definitive version, mount, or boot answer. The run is concluded `error` with `stop_reason` and result `lease busy`, and the diagnostic is the sentence in Data flow. No waiter. A waiter's later poll treats one exhausted retry as a transient miss, logs it, and tries again on the next backoff until grant, `wait_until`, or `stop`. A single busy spike must not fail a run that is already queued.
- **`spawn` of the waiter fails.** Delete the queue row if the holder is still the dispatcher, conclude `error`, finish the worktree.
- **Adopt returns 0 rows.** The shell exits 127 before any heavy command, or the runner does that before `spawn`. `stop_reason` and report `result` are exactly `lease lost`, outcome `error`. Approved ux.md has no further sentence for this token. The runner releases by proof if it is still the holder.
- **Release returns non-zero.** The shell does not `exec`. It exits 127. The runner's exit path releases by proof again. If the process is `SIGKILL`ed first, the row stays until liveness reclaim.
- **Hand-off still on the dispatcher after 5 s.** Conditional release of that holder, then host failure if the attempt has no exit. The runner, if it adopts a moment later, sees zero rows and takes the `lease lost` path instead of running the prefix.
- **`stop` races the waiter.** `hostAttempt` already refuses to launch when any attempt has `stop_requested_at`. The waiter checks that flag again after grant and before `hostAttempt`.
- **`status` cannot open the lease database.** The run list is unchanged. `lease_error` carries the message. Elapsed wait still comes from `lease_wait_started_at` on the run.
- **Ask during `waiting_lease`.** `InboxError`. Status stays `waiting_lease`.
- **Resume of a queued run.** `UsageError`, as above. The queue row is left in place.
- **Worktree and a queue that ends.** Conclude paths call `finishWorktree`, including stop, max-wait, lease-busy, lease-lost, and a request wider than the cap. A pre-insert open failure calls `removeWorktree` instead, because no run row exists. A dirty-tree rule is unchanged because the queued run has not edited anything; finish is the same helper dispatch already uses when host fails.
- **Two waiters.** `_lease-wait` exits 0 when the attempt is already launched. `ensureWaiter` inserts only when no row exists for `(run_id, attempt_n, 'prefix')`. The unique constraint makes a double insert fail; the loser deletes its child if it spawned one.

## Risks

- **Unlimited production capacity until F2.** With `MAESTRO_LEASE_CAPACITY` unset, `fits` grants every request. Overlapping prefixes still overlap. The queue, the waiter, and `waiting_lease` are live code, and they show up only when the cap is set or when F2 replaces `fits`. Shipping F1 alone does not move the load-average outcome.
- **NFS, SMB, and other shared home filesystems.** Fail closed on the mount types above. The spike showed lock release on local Linux only. A home Maestro cannot classify still refuses to grant.
- **macOS and any host without `/proc/sys/kernel/random/boot_id`.** `bootId()` returns null and admission fails closed. The spike did not run on macOS. This is a Linux implementation until that file is readable.
- **Node 25.** Not in the spike. 24.16 through 26.13 were. The schema stays within SQLite 3.53.0 so a library in that range can read it.
- **Missed release while the holder pid stays alive.** Liveness cannot see a process that is still the worker after `exec`. The script's refusal to `exec` on a failed release is the guard. A bug that `exec`s anyway holds the slot until that pid exits, and the runner's proof release on child exit is the cleanup.
- **Dead waiter until somebody `wait`s.** A detached run whose waiter is killed stays `waiting_lease` and holds no slot once the row is reclaimed. `status` shows `lease_waiter: "dead"`. Only `wait` (or a new `stop`) acts. There is no sweeper.
- **`MAESTRO_LEASE_CAPACITY` is a test hook with production effect.** Setting a positive integer in a real environment caps prefixes by the width sum and will be removed by F2. It is not the machine-wide load threshold. `0` is a `ConfigError` and does not open the queue.
- **Adopt bound uses `ctx.now()`.** Production `now` is `Date.now`, so `wait_until` and the 5 s hand-off agree with the clock. A test that advances `fakeClock` without calling in-process `leaseWait` will not move the spawned child. Sign-off and the assumption tests call the in-process loop.
- **Rebuild of `runs`.** The new migration copies every current column by name. A column added by a migration that lands in parallel and is not in the copy list would be dropped. The copy list is the one in `RUN_COLS` today (`src/store/sqlite.ts`). Implementers rebase it if `runs` gains a column first.
- **Machine-wide position.** `lease_position` is the 1-based index of this row among live queued rows, including other checkouts and, later, F4's higher priority. A UI that calls it "position in this project" would be wrong.
- **Head-of-line wait.** A live head that fits the whole cap but not the free capacity holds every later row in its priority. That is the FIFO. F2 and F3 still have to clamp or reject, at admission, a request wider than the whole capacity.

## Assumption tests

These are the checks that pin the assumptions above. They belong with the implementation, not in this document's checklist:

- Two overlapping admissions with `cap = 1` produce one `granted` row and one `queued` row. A repeat with the cap unset produces two `granted` rows. `MAESTRO_LEASE_CAPACITY=0` throws `ConfigError` and opens no queue.
- A live head that does not fit the free capacity stays queued, and a narrower row behind it is not granted in that transaction. An injected request with `width` greater than `cap` inserts no lease row, concludes `lease wider than capacity`, and does not block a later request of width 1.
- A holder whose `procStart` changed, whose pid is gone, or whose `boot_id` differs is deleted, and the next live queued row is `granted` in that same transaction. A dead waiter at the head is deleted and not granted.
- `user_version = 2` throws and leaves the file bytes unchanged. A database pre-created at mode `0600` still has `leases.db`, `-wal`, and `-shm` at `0600` after a grant.
- A prefix `spawnSync` (the existing prepare test) with a lease id shows the heavy command running only after adopt, and shows the worker argv's environment without the proof and with the row already gone.
- Reused test log and an empty prepare list: no row. Reused test log plus a setup command: one row whose `commands` are only the setup command, released before the worker argv.
- `wait` on `waiting_lease` with the fake clock past `timeout_s` and past 60 s returns `pending` and does not write `never_started` or `timeout`.
- After grant, `deadline_at` equals the grant timestamp plus `timeout_s * 1000`, and `duration_s` excludes `lease_wait_ms`.
- `stop` during `waiting_lease` concludes `stopped`, signals a live waiter pid, leaves no queue row, and returns `{ "stopped": ["<id>"], "unknown": [], "already_ended": [] }`.
- `lease_max_wait_s` concludes `error` with result `lease wait exceeded` and does not use status `timeout` or the prefix `killed: `.
- An injected mount type of `nfs` and a null boot id each throw the matching open-failure string and insert no run row. A busy admission past 5 s concludes the existing run `lease busy` and uses the busy diagnostic.
- Detached dispatch of a queued run returns `status` `waiting_lease` and `lease_position`. Detached dispatch of a grant, and of an empty prefix, returns `{run_id}` with no `status` field.

## File-level changes

Production:

- `src/lease/db.ts` — path open, version, permissions, mount check, busy retry, the admission transaction, adopt, release.
- `src/lease/size.ts` — `DEFAULT_LEASE_WIDTH`, `DEFAULT_LEASE_RSS_BYTES`, `sizePrefix`.
- `src/lease/wait.ts` — `leaseWait`, backoff, max-wait conclusion, hand-off poll.
- `src/lease/gate.ts` — `leaseThenHost`, `ensureWaiter` (copies `runs.lease_wait_until` onto the replacement row), provisional holder compare-and-set.
- `src/config/home.ts` — `leaseDbPath(env, homedir)` and the `MAESTRO_LEASE_CAPACITY` parse. Called from `load.ts` with the injected env.
- `src/config/schema.ts`, `src/config/merge.ts`, `src/config/load.ts` — optional `lease_max_wait_s`; `leaseCapacity` on the loaded object only; `loadConfig` rejects `MAESTRO_LEASE_CAPACITY` of `0`.
- `src/runner/procs.ts` — `bootId()`.
- `src/dispatch/prepare.ts` — adopt, trap, release, unset, in both scripts.
- `src/dispatch/launch.ts` — `leaseThenHost` instead of the direct `hostAttempt` after insert; deadline null while queued.
- `src/dispatch/wait.ts` — `waiting_lease` pending path, `ensureWaiter`, fallback attempts go through the gate, deadline math tolerates null.
- `src/dispatch/stop.ts` — queued conclude plus delete; hosted delete of the lease row.
- `src/dispatch/resume.ts` — refuse a queued parent; new run goes through the gate.
- `src/dispatch/status.ts` — `lease_position`, `lease_wait_s`, `lease_waiter`, `lease_error`.
- `src/dispatch/report.ts` — `FinalStatus`, `lease_wait_s`, `duration_s` formula, and verbatim results for `lease wait exceeded`, `lease busy`, `lease lost`, and `lease wider than capacity`.
- `src/store/store.ts` — `RunStatus`, optional `deadline_at`, `lease_wait_until`, the other new fields.
- `src/store/migrations.ts` — append `2026-11-07-run-lease-wait` only, including nullable `lease_wait_until`.
- `src/store/sqlite.ts` — read and write the new columns, including `lease_wait_until`. Do not open the lease database here.
- `src/runner/run.ts` — adopt before `spawn`; release by proof on child exit; null deadline does not time out.
- `src/inbox/inbox.ts` — reject `ask` while waiting for a lease.
- `src/cli/args.ts`, `src/cli/main.ts` — `_lease-wait` and `_lease`.
- `src/runtimes/env.ts` — unchanged allowlist.

Tests: extend `test/dispatch/prepare.test.ts`, `test/dispatch/launch-wait.test.ts`, and `test/runner/run.test.ts`, plus a `test/lease/` for the transaction, liveness, version, and modes. No new runtime dependency.

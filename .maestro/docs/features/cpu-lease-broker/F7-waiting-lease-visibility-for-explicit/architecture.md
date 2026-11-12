# `waiting_lease` visibility for explicit-tool requests in `status`/`wait`
**Status:** Approved
**Feature:** F7 `waiting_lease` visibility for explicit-tool requests in `status`/`wait` (#192)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@16115275c7950a72504f2e855275886e2300e0ce
**User-visible:** yes — `status` shows a hosted run as `waiting_lease` with queue position and elapsed wait while one of its explicit leases is queued, and `wait` leaves that run pending.

The approved [ux.md](ux.md) at `f23969d` (`f23969d792aaf2701d6c24fd5d3026250863f189`) and its `mockups/` govern the JSON. It reuses F1's field names and F6's queue order. Settled there: after grant, cancel, expiry, or reclaim the next status shows the persisted run status and copies no receipt onto the row (`mockups/granted.html`, `mockups/terminal-receipt.html`); a persisted `input_required` run keeps that status and its open questions while the lease fields are attached (`mockups/input-required.html`); `wait` stays a `pending` id with no deadline countdown or remaining-budget field (`mockups/wait-pending.html`). `lease_wait_s` is the current outstanding elapsed wait. Cumulative `lease_wait_ms` stays inside report accounting. Sign-off needs a throwaway `MAESTRO_HOME`, one throwaway checkout, and `MAESTRO_LEASE_CAPACITY=1` in every participating process. Automated tests insert a hosted run whose persisted status is `running`, with a launched attempt, and a queued `kind='explicit'` row in a temporary `leases.db`. The row's holder matches an injected `(pid, procStart, boot id)`. A second live queued row (prefix or explicit) sits ahead of it so position is not always 1. A fake clock moves `now` past `timeout_s` and past 60 seconds. Use a fake `HostProbe` where admission is involved; the overlay read itself does not grant. No account, feature flag, daemon, model CLI, or cmux/herdr session is required. Reset by deleting the throwaway home. Status and wait do not delete lease rows.

Verified against this worktree, which already contains the landed F5 and F6 code. F7's three PRD criteria at `16115275` are unchanged in the working tree. `RunStatus` includes `waiting_lease`, and runs carry `deadline_at` plus `lease_wait_ms` (`src/store/store.ts:7-16`, `:31-35`). F1's gate persists `waiting_lease` and clears `deadline_at` before an unhosted prefix (`src/lease/gate.ts:163`, queued return `:182-186`). Grant adds the open prefix wait into `lease_wait_ms` (`src/lease/wait.ts:95-106`). Status adds `lease_wait_s`, `lease_position`, and `lease_waiter` only when the persisted status is `waiting_lease` (`src/dispatch/status.ts:18`, `:98-117`). `wait` calls `ensureWaiter` and returns pending only for that unhosted prefix (`src/dispatch/wait.ts:301-306`); `never_started` is the pid-less branch at `:272-281`; the deadline stop is `:316`. The runner times out only when the `run` object captured at start has `deadline_at` set (`src/runner/run.ts:347-353`), on a 250 ms tick (`:20`, `:451`). F5's service stores the owner `runId` (`src/lease/explicit.ts:81-104`). The worker owner requires persisted status `running` and uses the attempt pid (`src/mcp/worker.ts:215-231`). The controller owner sets `runId: null` (`src/mcp/tools.ts:111-115`). F6's reader classifies liveness and assigns 1-based positions (`src/lease/db.ts:195-241`, position loop `:214-231`). `classify()` is prefix-only and uses the write path (`src/lease/db.ts:345-352`). `leases.db` stays `PRAGMA user_version=1` with additive `lease_meta` minor 2 (`src/lease/db.ts:96-141`). Grant updates `state` to `granted` (`src/lease/db.ts:268`); cancel and release delete the active row and write a receipt (`:416-418`). F5's approved architecture, "Leave F7's run presentation to F7", is the row contract this design follows.

## Decisions

### Overlay `waiting_lease` in `status` and `wait` while the persisted run stays hosted

`status` and `wait` derive the presentation from the run's live queued `kind='explicit'` rows. The project store keeps `runs.status` as `running` (or `pending` or `input_required` if that is already stored). `deadline_at` stays set. F5 can keep resolving the worker holder, because acquire requires `run.status === "running"` (`src/mcp/worker.ts:220-221`). Ask keeps working, because `askQuestion` refuses only a persisted `waiting_lease` or a null deadline (`src/inbox/inbox.ts:80`).

The overlay applies to a non-concluded run whose latest attempt has `launched_at`, when at least one live queued explicit row matches that `run_id` and that attempt's `attempt_n`. For persisted `running` or `pending`, the status JSON `status` becomes `waiting_lease`. For persisted `input_required`, the status stays `input_required` and the same lease fields are added, so an open question remains visible beside `open_questions`. A concluded run is never overlaid. A persisted `waiting_lease` run stays on F1's prefix path.

`wait`'s existing branch at `src/dispatch/wait.ts:301` is unchanged and remains the only caller of `ensureWaiter`. For a hosted attempt with a matching live queued explicit row, `wait` returns without a report, so the id stays in `pending` (`src/dispatch/wait.ts:32`, `:75-76`). That poll does not host the attempt, does not mark `never_started`, and does not stop for `timeout`. The `wait` payload does not grow a status field or a deadline countdown; `status` is where `waiting_lease` appears, as with F1. UX states that choice in the poll flow and in `mockups/wait-pending.html`.

Rejected: persisting `runs.status = "waiting_lease"` for an explicit wait. That status means an unhosted prefix: `wait` would call `ensureWaiter`, and the worker could no longer acquire, poll with a holder, or ask.

### Use one live-queue snapshot for position, elapsed wait, and the machine summary

Each `status` call reads `readLeaseSummary` once (`src/lease/db.ts:195`). Unfiltered status reuses that snapshot for `machine.holders` and `machine.queue`. Filtered status (`ids` or `--active`) uses the same read for the overlay and still returns a `StatusRow[]`. A missing `leases.db` is an empty snapshot and creates no directory, file, or sidecar. An existing WAL file may gain `-wal`/`-shm` sidecars on this read, the same allowance F6 already has. The read does not call `connection()`, `classify()`, `reclaim()`, `promote()`, or `BEGIN IMMEDIATE`.

Rows come from F6's classification. Live queued rows are ordered `priority DESC, enqueued_at ASC, id ASC` (`src/lease/db.ts:170`, `:214-231`). A dead holder is `state: "released"` and has no position. The overlay keeps rows with `kind === "explicit"`, `state === "queued"`, a position, matching `run_id`, and `attempt_n` equal to the latest attempt. The head is the first of those rows. `lease_position` is that head's machine-wide 1-based position. `lease_wait_s` is `Math.round(Math.max(0, now - min(enqueued_at)) / 100) / 10`, the same tenth-second rounding as `src/dispatch/status.ts:100`. `lease_waiter` is `"live"`. No new status JSON fields are added.

Several outstanding rows produce one position (the head) and one elapsed wait (the earliest current `enqueued_at`). When the earlier row leaves and a later row remains, displayed `lease_wait_s` follows the new minimum. Cumulative `lease_wait_ms` is a separate counter and does not shrink. Controller rows (`run_id` null, `src/mcp/tools.ts:115`) match no run. They stay visible in the F6 summary and through `lease_poll`.

A dead explicit holder does not overlay and does not pause the deadline. F6 classification marks that queued row `released` and gives it no position, so the view is empty even though the row has not yet been deleted. `wait` then uses the existing exit and pane-closed paths (`src/dispatch/wait.ts:311-317`). It does not stay pending and it does not call `ensureWaiter`. F1's `lease_waiter: "dead"` means the unhosted prefix waiter can be replaced; the explicit holder is the agent process, and replacing it would re-host the run. The stale row remains until F5's next admit or poll reclaims it. F6 still lists it as `released`.

Prefix runs still use `leaseState` → `classify()` (`src/lease/db.ts:345-352`). That helper selects `kind === "prefix"` and opens the write path, so it cannot see an explicit row and must not be the overlay source.

Rejected: a second queue sort or a per-run position. Also rejected: calling `classify()` for explicit rows, matching on `run_id` alone, and showing `lease_waiter: "dead"` for a hosted run.

### After cancel, grant, expiry, or reclaim, show the persisted run status

The overlay is recomputed on the next `status` or `wait`. It follows active queued rows only.

- Cancel, release, expiry, and liveness reclaim delete the active row and write `explicit_receipt` (`src/lease/db.ts:242-258`, `:416-418`). The next read has no queued row, so the run is shown as its persisted status, normally `running`, with no `waiting_lease`, `lease_position`, or `lease_waiter`.
- Grant does not delete the row. It sets `state = 'granted'` (`src/lease/db.ts:268`) and the row stays in `holders` until release. It is no longer queued, so the overlay ends on the next read. The agent may run the command. The run can then time out on the extended deadline.
- F5 applies `wait_until` inside a write transaction (`pruneAndExpire`). Status, wait, and the runner do not expire or reclaim. A queued row past `wait_until` still overlays until that transaction deletes it. A dead holder stops overlaying as soon as classification says `released`, which can be before the delete.

`status` and `wait` do not read `explicit_receipt`. The owner reads `cancelled`, `released`, `expired`, or `reclaimed` from `lease_poll`. A second queued row for the same run keeps the overlay up after one id is cancelled. A receipt must not look like the run was stopped. F1's queued stop concludes the run as `stopped` (`src/dispatch/stop.ts:46-76`); an explicit cancel leaves the hosted worker in place.

This is the reading of PRD criterion 3, "reflect the cancelled state rather than continuing to show `waiting_lease`", and it matches the approved UX: the cancelled state is the lease request, which `lease_poll` returns. The next status/wait shows the persisted run status by dropping `waiting_lease`. The run stays hosted.

Rejected: copying the receipt onto the status row, or concluding the run. Receipts are owner-scoped, pruned after seven days, and ignored by F6. A receipt field would also be wrong while another explicit row for that run is still queued.

### Pause the run deadline for the union of queued explicit time

While the run has at least one live queued explicit row, that wait must not be what times the run out. The runner and `wait` both enforce `deadline_at`, so both honor the pause. Only one interval is open per run. Overlapping rows add wall time once.

Append one project migration, id `2026-11-12-explicit-lease-pause`, as the last `{ id, sql }` entry in `src/store/migrations.ts` at merge time. On this branch the tail is `2026-11-10-command-samples` (`src/store/migrations.ts:438`). Sibling `feat/193` (F8) has already committed `2026-11-11-cohorts` after that id and plans `2026-11-11-load-failure` after cohorts. F7 appends after whichever of those are on main when it merges. Do not hard-pin the predecessor, and do not edit, reorder, or reuse older ids. If `2026-11-12-explicit-lease-pause` is already taken, pick a new unused id and still append it last. The migration test asserts that this id is the last array entry on the merged tree and that `2026-11-10-command-samples` plus any F8 ids already present stay earlier and unchanged. It does not assert that `command-samples` is the immediate predecessor. `test/store/migrations.test.ts:284` pins today's tail and has to move with that append.

The migration adds two nullable integer columns, with no default: `lease_pause_accounted_until` (epoch ms high-water mark) and `lease_pause_attempt_n` (the attempt that owns the open pause). Add both to `RUN_COLS` (`src/store/sqlite.ts:22-26`) and to `Run` (`src/store/store.ts`). `lease_wait_started_at` is the origin while a pause is open, and null while it is closed. The high-water mark is not cleared on close: it is the floor that stops a later account from adding the same interval again. F1 already clears `lease_wait_started_at` when a prefix grant returns the run to `pending` (`src/lease/gate.ts:191`); it does not clear `lease_pause_accounted_until`. Resume does not need an edit: it inserts a new run id and attempt 1 (`src/dispatch/resume.ts:109-147`) and does not copy pause columns, so they stay null. The parent's explicit rows keep the parent's `run_id` and are not an overlay on the child.

A pause is open only when `lease_wait_started_at` and `lease_pause_attempt_n` are both set. A lone high-water mark is a closed pause, not a partial row. `accountExplicitPause(store, runId, attemptN, view, now, { finish })` runs through `store.tx`, which joins a transaction the caller already holds (`src/store/sqlite.ts:286-300`). Inside that transaction it re-reads the three columns and compare-and-sets on the values it read. It writes only those columns plus `lease_wait_ms` and `deadline_at`. It does not open `leases.db`. The `view` argument is the caller's snapshot; the function does not re-read it. UX forbids status and wait from mutating lease rows. This write is the project-store deadline, which `wait` already enforces.

Let `E` be `min(enqueued_at)` when the view is non-empty. Let `W` be the stored high-water mark. Every added slice is `max(0, now - floor)` on both `lease_wait_ms` and a non-null `deadline_at`, and the same write sets the high-water mark to `now`.

- Skip the write when persisted status is `waiting_lease` or this attempt has no `launched_at`. F1's waiter owns the prefix columns, including the add at `src/lease/wait.ts:105` and the unhosted stop add at `src/dispatch/stop.ts:67-70`.
- If the open pair is only partly set, or `lease_pause_attempt_n` is set and is not `attemptN`, clear the open pair and add nothing. Leave `W` where it is. A fallback attempt is the same run id with a new `n` (`src/dispatch/wait.ts:237-247`). Adding `now - W` here would bill the gap after the previous attempt as lease wait. The crashed attempt keeps the time through its last successful account; the tail after a crash is dropped. Then treat the pause as closed. In that same call, a non-finish account may open only a new interval (`W` null or `E > W`). It must not take the `E <= W` continuation.
- `finish: true` never opens a pause and never applies the closed-pause rules below. If the open pair matches this attempt, add the remainder through `now`, set `W` to `now`, and clear the open pair, even when the view is still non-empty. If the open pair is foreign or partial, clear it and add nothing. If the pause is already closed, write nothing.
- When the pause is closed and the view is empty, write nothing.
- When the pause is closed and the view is non-empty, one compare-and-set opens it. The floor is `W` when `W` is set and `E <= W`; otherwise the floor is `E`. The first case is a stale snapshot of an interval already counted through `W`: add only the tail after `W`, and do not add `now - E` again. The second is a new interval, including the first pause of the run (`W` null). Set the origin to `E` and the attempt to `attemptN` in that same write. Do not commit the origin first and the delta second.
- When the pause is open for `attemptN` and the view is non-empty, add only `max(0, now - W)`. Leave the origin where it is, including when another row has an earlier or later `enqueued_at`.
- When the pause is open for `attemptN` and the view is empty, add that same remainder, set `W` to `now`, and clear the open pair. A closer's `now` is already after its own snapshot missed the row. The extra time is at most one 250 ms poll, plus the gap until the next empty snapshot if a stale non-empty snapshot reopened the pair.
- On a lost compare-and-set, re-read and apply these rules once to the fresh row. Never replay a delta computed from the stale mark. If the fresh `W` is already `>= now`, stop. One retry is enough; a second conflict leaves the rest for the next caller. While the caller's view is non-empty, suppress the timeout even if this call wrote nothing.

`status` does not call this function. `wait` calls it only once the latest attempt has `launched_at`, a `pid`, and no `exit_code`, which is before the deadline comparison at `src/dispatch/wait.ts:316`. It does not call it on the unhosted prefix branch (`:301`) or the pid-less `never_started` branch (`:312`). When the view is non-empty it returns pending without that comparison. When the view is empty it compares `store.getRun(id).deadline_at` from after the account, not the `run` captured at `step` entry (`:286`). That write is required: the comparison at `:316` uses whatever deadline it is given, and a read-only `wait` would time the attempt out in the gap after the row leaves and before the runner's next tick. The runner tick calls the same account before its deadline comparison, then loads `deadline_at` with `store.getRun(runId)`. The runner's `finish` (`src/runner/run.ts:388-417`) sets `finished` and clears the tick interval (`:390-391`) before it calls the account with `finish: true`, and it does that before both `writeExit` calls (`:409`, `:416`), so no later tick runs. `conclude` (`src/dispatch/wait.ts:200-208`) re-reads the run inside its transaction, runs that finish account in the same `store.tx` when the pause is still open, and only then calls `buildReport` on the fresh row. The `run` object captured at `:286` is stale and must not be the report input. `buildReport` keeps `duration_s = max(0, round((end - created_at - lease_wait_ms) / 100) / 10)` (`src/dispatch/report.ts:164-182`). Hosted `stop` does not flush. It only signals the runner (`src/dispatch/stop.ts:78-81`); `conclude` is the backstop when the runner never reaches `writeExit`. An early flush in `stop.ts` while ticks are still running would clear the open pair and let the next tick treat a still-queued row as a new interval.

Displayed `lease_wait_s` during the overlay is the current outstanding elapsed, not `lease_wait_ms`, and neither `status` nor `wait` gains a remaining-deadline field. After the overlay ends, the status row again shows the report's cumulative `lease_wait_s`. Busy-hour accounting in the PRD already counts a run that is `running` or `waiting_lease`. This run stays persisted `running`, so a later F9 pass still includes the hour. The explicit wait sits in `lease_wait_ms`, which is the separate wait total F1 started.

Rejected: nulling `deadline_at` the way F1 does for an unhosted prefix. The worker is already hosted; `src/runner/run.ts:353` would stop enforcing a deadline, and ask would refuse. Also rejected: a read-only `wait` that leaves the extension to the runner alone, clearing the high-water mark when the pause closes, per-row counters, a `leases.db` column, a `lease_meta` minor, reusing `lease_deadline_remaining_ms` as a timestamp, and a live countdown field. Clearing the mark makes the next account, still holding the pre-close snapshot, open from `enqueued_at` and add the whole interval again. `lease_deadline_remaining_ms` is F1's remaining prefix budget (`src/lease/wait.ts:95`). Bug #218 keeps `PRAGMA user_version=1`. The approved UX already leaves the countdown off `wait`.

### Read `leases.db` on the runner tick through the runner's existing env

The pause check lives in the runner tick, which is the process that stops the attempt. `src/runner/run.ts` already snapshots `process.env` in `definedEnv` (`:66-68`) and already calls `leaseDbPath(env, homedir)` for prefix release. The tick uses that same `env` value (`RunOpts.env` when provided). `src/lease/pause.ts` receives the path and `LeaseDeps`. It does not read `process.env`. `status` and `wait` pass `ctx.env` into `leaseDbPath`, as they do today (`src/config/home.ts:4-6`). Only `src/config` and `src/runner` read `process.env`.

The tick reads every `POLL_MS` (250 ms), before the deadline comparison, via `readLeaseSummary`. There is no second timer. A slower poll would let the tick at `:353` fire on a stale deadline during a wait. After accounting, the tick loads `deadline_at` with `store.getRun(runId)` and compares that value. The `run` closed over at `runAttempt` entry stays stale for the whole attempt; writing the new deadline only in the store does not change that binding. The timeout test is a tick whose stored deadline has moved, asserting the runner does not stop on the original closed-over value.

`RunOpts` gains an optional `leaseDeps` so tests inject `procStart`, `bootId`, and `now` without `/proc` and without a model process. Production builds those deps from `procStart`, `bootId`, and the runner clock. `LeaseDeps.hostProbe` reuses the single `realHostProbe()` the runner already constructs (`src/runner/run.ts:17`). F8 plans a separate `RunOpts.hostProbe` for its timeout reading. When that option exists, the pause deps use the same injected instance. F7 does not add `RunOpts.hostProbe` itself. The shape matches the `leaseDeps` override `status` already uses (`src/dispatch/status.ts:25-30`).

On a snapshot error, the tick does not account and does not treat the run as paused. It still enforces the stored deadline. A missing database is an empty queue. The runner does not expire, reclaim, or delete explicit rows. `deleteByRun` remains prefix-only (`src/lease/db.ts:342-343`).

Rejected: reading `process.env` from `src/lease` or `src/dispatch`, opening the lease database with the write connection on each tick, and a pause interval other than the existing 250 ms tick.

## Reuse

- F6's `readLeaseSummary`, `alive()` rules, and `priority DESC, enqueued_at ASC, id ASC` positions. The overlay and the unfiltered machine summary share one snapshot.
- F1's status field names and tenth-second rounding (`lease_wait_s`, `lease_position`, `lease_waiter`, `lease_error`), the `pending` wait result, and `lease_wait_ms` as the duration exclusion.
- F5's v2 explicit row: `kind`, `run_id`, `attempt_n`, `state`, `enqueued_at`, `priority`, `id`. No change to admit, poll, cancel, release, receipts, or the worker and controller owner resolvers.
- `leaseDbPath`, the runner's `env` argument, and the injected `LeaseDeps` pattern tests already use.
- None of F1's unhosted waiter, `ensureWaiter`, or `_lease-wait` process. A hosted worker is already running, and F5 told the agent to poll.

## Interfaces

```ts
type ExplicitPauseView = {
  rows: LeaseSummaryRow[]; // live queued explicit rows for this run and attempt, summary order
  head?: LeaseSummaryRow;
  earliestEnqueuedAt?: number;
};

function explicitPauseView(summary: LeaseSummary, runId: string, attemptN: number): ExplicitPauseView;

function accountExplicitPause(
  store: Store,
  runId: string,
  attemptN: number,
  view: ExplicitPauseView,
  now: number,
  opts?: { finish?: boolean },
): void;
```

Status JSON for an overlaid hosted run uses the existing `StatusRow` (`src/dispatch/status.ts:18`): `status: "waiting_lease"` when the persisted status is `running` or `pending`; persisted `input_required` stays `input_required`. While the view is non-empty the row also has `lease_wait_s`, `lease_position`, and `lease_waiter: "live"`. It does not add a receipt, a deadline, or a remaining-budget field. A snapshot error on a non-concluded hosted run sets `lease_error` to the same path-bearing message F6 uses for `machine.error` and does not set `waiting_lease`. Unfiltered status keeps `{ runs, machine }`. Filtered status keeps `StatusRow[]`. `wait` keeps `WaitResult`.

Invariants: persisted status and `deadline_at` nullability for prefix `waiting_lease` stay as F1 defined them. `leases.db` `user_version` stays 1 and `lease_meta` stays minor 2. `lease_wait_ms` grows by each millisecond of one attempt's pause at most once. A lost compare-and-set adds only the remainder past the stored high-water mark. `lease_wait_started_at` and `lease_pause_attempt_n` are set together and cleared together; `lease_pause_accounted_until` stays after the close. A stale non-empty snapshot whose `enqueued_at` is at or before that mark adds only the tail after the mark. A watermark owned by another attempt is closed without adding through the new attempt's `now`. `finish: true` never opens a pause. `status` does not write the project store's pause columns and does not write `leases.db`. `wait`'s account write does not write `leases.db` either. Queue position is the head's position among every live queued row, prefix and explicit. The overlay's `attempt_n` is the latest attempt of this run only.

## Data flow

1. The worker calls `lease_acquire`. F5 inserts an explicit row with the run id and attempt number, or grants it. Persisted run status stays `running`.
2. `status` reads one lease snapshot. For each hosted run it builds `explicitPauseView`. A non-empty view for `running` or `pending` sets the displayed status to `waiting_lease` and fills the F1 lease fields from the head and the earliest `enqueued_at`. The unfiltered response attaches the same snapshot as `machine`.
3. Every 250 ms the runner reads that snapshot with its existing `env`, accounts the union into `lease_wait_ms` and `deadline_at`, then enforces the deadline it just read back from the store, and only when the view is empty.
4. `wait` does the same account against the project store once the attempt is launched and has a pid. It returns the id in `pending` while the view is non-empty. When the view is empty it compares the deadline read after the account. A dead holder leaves the view empty (`src/lease/db.ts:171-174`), so this poll does not stay pending. It does not enter the unhosted branch at `src/dispatch/wait.ts:301` and it does not write `leases.db`.
5. Grant, cancel, release, expiry, or reclaim changes the active queued set inside F5's existing transactions. The next status or wait sees an empty view and shows the persisted run status, with no receipt field. The account that first sees the empty view closes the open pair and leaves the high-water mark. A caller still holding the earlier snapshot adds only the tail after that mark.
6. When the attempt ends, the runner sets `finished`, clears the tick interval, flushes `finish: true`, and only then calls `writeExit`. `conclude` re-reads the run, flushes inside the same transaction if the pause is still open, and only then calls `buildReport`. `finish: true` does not open a new pause. `duration_s` excludes that `lease_wait_ms`. A new fallback attempt does not add time through the previous high-water mark. A resumed run is a new run id and does not inherit the mark either.

## Failure handling

- Missing `leases.db`: empty view, no overlay, no error, no file created. The hosted deadline applies.
- Lease snapshot throws: `status` keeps the persisted status and sets `lease_error`. `wait` and the runner do not pause and do not call `ensureWaiter`. The stored deadline still applies. Watermarks already open stay until a later successful read closes them, so a short read error cannot drop accounted time.
- `deadline_at` null on a hosted run: account still adds to `lease_wait_ms` and does not invent a deadline. The runner already skips the timeout when the deadline is absent (`src/runner/run.ts:353`).
- Compare-and-set conflict, or a snapshot taken before the other caller closed: the later writer adds only the remainder past the committed high-water mark. It does not add `now - enqueued_at` for an interval already covered by that mark. It stops when the fresh mark is already at or past its `now`.
- Runner crash: at most the time since the last tick is missing from `lease_wait_ms`. The next attempt on that run clears a foreign open pair without adding through its own `now`, and the surviving high-water mark blocks a second add of the old interval. Resume starts a new run whose pause columns are null.
- Explicit row past `wait_until`: the holder is still live, so the overlay and the pause continue until F5's write transaction deletes the row. A dead holder drops out of the view immediately, while the queued row remains until that same reclaim. This feature does not clean those rows.
- Stop of a hosted run: `deleteByRun` still deletes only the prefix row. The explicit row remains until F5 cancel, release, or holder reclaim. The runner flushes after `clearInterval` and before `writeExit`. Hosted `stop` does not flush while ticks still run. If the runner never reaches `writeExit`, `conclude` flushes inside the report transaction before `buildReport`. The concluded run is not overlaid.

## Risks

- Every live runner opens the lease database read-only every 250 ms, and every `status` call opens it once. A missing file is only a stat. An existing WAL database may touch sidecars. Tests should assert row contents and that an absent database stays absent.
- The closing tick can record up to 250 ms of extra `lease_wait_ms` and deadline extension after the queued row is gone. That keeps the lease wait from being the cause of the timeout. It can slightly shorten `duration_s`.
- F9 is not in this change. It must keep using `lease_wait_ms` for wait totals. Persisted `running` during an explicit pause still counts as a busy hour under the PRD definition. A future busy-hour reader that looked only at persisted `waiting_lease` would still count this run because it is `running`.
- F8 (`feat/193`, #193) overlaps this work. Its branch already appends `2026-11-11-cohorts` after `2026-11-10-command-samples` and its plan appends `2026-11-11-load-failure` after cohorts. That plan also edits `src/dispatch/status.ts`, `wait.ts`, `stop.ts`, `src/runner/run.ts` (a load verdict captured in `requestStop`, and `RunOpts.hostProbe`), `src/lease/wait.ts`, `gate.ts`, `report.ts`, and `sqlite.ts`, and it runs one load-verdict finalizer immediately before every `buildReport`. F7's migration stays last at merge. F7's finish account in `conclude` runs before that finalizer, and `buildReport` then reads the updated `lease_wait_ms`. F7 adds `RunOpts.leaseDeps` only; it shares F8's probe instance when `RunOpts.hostProbe` exists and does not invent a second probe option. The prefix branch, `classify()`, and the unfiltered envelope stay. Tests for prefix `waiting_lease`, `never_started`, and the machine summary need to stay green. `src/dispatch/stop.ts` is F8's file for its finalizer; F7 does not flush there.

## Assumption tests

Fake clock, injected `LeaseDeps` (`procStart`, `bootId`, `HostProbe`), and a temporary `leases.db` plus a temporary project store. No model CLI, mux, real `/proc` requirement, or real host load. Advance `now` directly in `status`, `wait`, and `accountExplicitPause`. One runner test may wait a single real 250 ms tick, with injected `now` already past the original deadline, because the tick is `setInterval` on `POLL_MS`.

Cover these cases:

- One queued explicit row on a persisted `running` run: status JSON is `waiting_lease`, `lease_waiter` `live`, head position, `lease_wait_s` from `enqueued_at`. The stored status is still `running`.
- Two queued explicit rows: position is the head in F4 order; displayed wait uses the earlier `enqueued_at`; two account calls, including one from `wait` and one from the runner with clocks apart, add the union once. The loser of the compare-and-set contributes only the remainder. A caller whose snapshot still shows the row after the other caller has closed adds only the tail after the stored high-water mark, not `now - enqueued_at` a second time.
- `wait` past `timeout_s` and past 60 seconds stays `pending`, writes no `never_started`, and does not call `ensureWaiter`. Its project-store update does not change `leases.db`. The deadline comparison uses the row read after that update, so a deadline extended in the same call is not ignored. A persisted prefix `waiting_lease` run still uses the unhosted branch. The `wait` JSON has no countdown field.
- Grant (row remains, `state='granted'`), cancel (row deleted, receipt present), expiry, and reclaim: the next status and wait show the persisted status and no `waiting_lease`, receipt, or deadline field. `input_required` stays `input_required` and keeps `open_questions` plus the lease fields.
- A controller row with `run_id` null does not change any run. It still appears in the machine queue.
- A dead holder does not overlay, does not keep `wait` pending, and does not spawn a waiter. The attempt still ends through exit or pane closure.
- A snapshot error sets `lease_error`, leaves persisted status, and the runner can still time out.
- With a queued row and the original deadline already past, the runner does not stop. The tick compares the stored deadline after the account, not the `run` object from process start. `deadline_at` and `lease_wait_ms` move forward. After the row is gone, the remaining budget applies. `duration_s` excludes `lease_wait_ms`.
- `conclude` builds the report from a run re-read after the finish flush in the same transaction. A flush that happens only after `buildReport` fails this test. `finish: true` with a null open pair and a still-queued snapshot does not open a pause or add `now - enqueued_at`.
- A second attempt on the same run, and a resume that creates a new run id, do not add the previous pause again and do not extend the new deadline by the old origin. The same-run attempt keeps the previous high-water mark and does not add the crash tail through its own `now`.

Files expected to change:

- `src/lease/pause.ts` — new view and `accountExplicitPause`.
- `src/dispatch/status.ts` — one snapshot, overlay fields, shared machine summary.
- `src/dispatch/wait.ts` — hosted explicit pending path ahead of `never_started` and the deadline stop; `conclude` re-reads and finish-flushes before `buildReport`.
- `src/runner/run.ts` — tick reads and accounts, then compares a fresh deadline; optional `leaseDeps`; `finish: true` after `clearInterval` and before `writeExit`.
- `src/store/store.ts`, `src/store/sqlite.ts`, `src/store/migrations.ts` — nullable `lease_pause_accounted_until` and `lease_pause_attempt_n`, appended last at merge.
- `docs/setup.md` — replace the F7 deferral at the explicit-tool paragraph so operators see that a hosted run shows `waiting_lease` during a queued explicit lease and returns to its persisted status when that row is gone.
- `test/lease/explicit-pause.test.ts` — new union, compare-and-set, and close-bound tests.
- `test/dispatch/status.test.ts`, `test/dispatch/lease-wait.test.ts`, `test/runner/lease.test.ts`, `test/store/migrations.test.ts`.

No edit to `src/lease/db.ts` schema, `user_version`, or `lease_meta`. No edit to `src/lease/explicit.ts`, `src/mcp/worker.ts`, or `src/mcp/tools.ts`.

# Merge-queue priority for dispatched heavy commands
**Status:** Approved
**Feature:** F4 Merge-queue priority for dispatched heavy commands (#189)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@2051c66
**User-visible:** no — this changes the internal order in which existing host-prefix leases are granted; it adds no CLI or MCP argument, response field, or output format.

F1's approved architecture and the current worktree code at `52163a0` are the baseline; the latter includes #204's fix for clearing `deadline_at` on re-admission. No F4 UX document exists. The existing F1 `ux.md` defines the `waiting_lease` and machine-wide `lease_position` presentation; F4 uses those fields unchanged. The PRD's F4 criteria and its starvation risk govern this design.

## Decisions

### Assign priority only at the trusted queue-worker dispatch boundary

Define named internal values `ROUTINE_LEASE_PRIORITY = 0` and `MERGE_QUEUE_LEASE_PRIORITY = 1`. Add `leasePriority?: number` to the internal `DispatchOpts` type. The guarded `dispatch` handler in `src/mcp/worker.ts` sets the merge-queue value after `lockedQueueRun`, role allowlist, claimed-entry, and worktree checks pass. The generic MCP `dispatch` schema and CLI dispatch options neither accept nor forward it. This field is an internal instruction from the queue worker, not a property of tags. Keep `queue_child_of` for lineage and authorization checks, without consulting it for lease priority. A generic dispatch bearing that tag remains routine.

Verified: the queue worker currently accepts only `qa` and `reviewer`, writes `queue_child_of`, then calls the internal dispatcher. Generic MCP and CLI dispatch both accept caller tags. The internal option is a code boundary, not a defense against arbitrary code executing inside Maestro's process; the trust assumption is that only the queue-worker handler sets the nonzero value.

Rejected: deriving priority from `queue_child_of`, role name, or a public `--priority`/MCP argument. Tags can be supplied by ordinary callers, a role can run outside the merge queue, and exposing the option would let them jump the queue.

### Persist priority on the run and read it at every lease admission

Append one project-store migration, `ALTER TABLE runs ADD COLUMN lease_priority INTEGER NOT NULL DEFAULT 0`, and add `lease_priority` to `Run` and the SQLite `RUN_COLS` mapping. Dispatch writes the validated internal priority on the new run before inserting its first attempt. The database default makes all existing runs routine. `leaseThenHost` takes priority from `run.lease_priority` and no longer accepts a caller-supplied priority parameter; `ensureWaiter` reads the persisted run and uses the same field when it recreates a dead waiter's lease row. Later attempts and fallback hosting therefore retain the run's priority. Use `0` only for an old in-memory run lacking the field; reject any value outside the two named priorities at the internal dispatch boundary rather than silently elevating it.

This migration belongs to the per-checkout project database; F1's machine-wide `leases.db` already has a `priority` column and needs no schema or format-version change. Append a new migration id after the current tail in `src/store/migrations.ts`. F3 #188 also plans a migration: whichever branch merges second must append a distinct id after the other's entry. Never edit or reuse a prior id.

Rejected: storing priority only in `DispatchOpts`, a tag, or the lease row. Recovery has only the run and attempt after a waiter dies; an option vanishes with the original call, a tag is caller controlled, and a reclaimed lease row is gone.

### Resume inherits the parent run's priority

`resume` creates a new run with `parent_run_id`. Copy `parent.lease_priority` to that run, defaulting to routine only for legacy rows. The resumed prefix uses the new run's stored priority, including recovery. This treats resume as continuation of the same queue-dispatched work without trusting the copied `queue_child_of` tag. The queue worker's own session remains routine. A fresh generic dispatch, even with the parent id written in a tag, remains routine.

Verified: `src/dispatch/resume.ts` copies the parent tags but currently calls `leaseThenHost(..., 0, ...)`. The decision to inherit is architectural policy; no existing code already enforces it.

Rejected: always resetting resume to routine. A queue child resuming its own test or setup would lose the dispatch priority despite having a trusted parent run row.

### Keep the existing strict priority queue and its no-bypass admission rule

The lease database sorts rows by `priority DESC, enqueued_at ASC, id ASC`. `promote()` walks live queued rows in that order and stops at the first row that does not fit. `admit()` runs promotion first, then grants a new request immediately only when no queued row remains. Thus a *queued* priority request is considered before older and newer routine waiters on every subsequent promotion. A routine request arriving while priority waits cannot jump it. Within one priority value, enqueue time and id preserve FIFO. A granted lease is never preempted: if a routine row has already been granted before the priority row is inserted, that grant completes normally. Capacity release is observed on the next admission or waiter poll, as in F1.

Verified: these order, promotion, and admission rules are in `src/lease/db.ts:113-160`. The current F1 fit predicate and sizing can leave a priority head waiting; F2's planned fit predicate and F3's planned width/RSS sizing will use the same ordered walk. The existing break then holds all later rows. F4 does not change the fit predicate, sizing, head-of-line rule, or timing. No aging or fairness bound is added.

Rejected: a second priority queue, preemption, or skipping a non-fitting head. The existing single transaction and ordering already meet the requested grant order for queued requests; those alternatives change F1 admission semantics and add complexity.

### Never lease the merge-queue session

`src/queue/driver.ts:323-325` dispatches the `merge-queue` role with no setup or test flags. Its built-in role in `agents/agents.yml:69-77` has no `prepare`, so `hasHostPrefix` is false today. The role has write access, however, and `RoleSchema` in `src/config/schema.ts` permits a configured `prepare`; a caller could also request setup/test when dispatching that role outside the driver. To preserve the absolute invariant, reject a `merge-queue` dispatch with any host prefix in `src/dispatch/launch.ts` before worktree creation, run insertion, or lease opening. Validate configured `merge-queue.prepare` as unsupported in `ConfigSchema.superRefine` after roles are keyed by name; `RoleSchema` cannot identify the role. `loadConfig` validates both committed and locally overlaid configurations through `ConfigSchema`, so this catches either source before the driver starts. The queue-worker child dispatch keeps ordinary prefix detection: only its setup, test, or role prepare commands acquire the priority lease; the child worker lifetime does not.

Rejected: assuming the built-in role can never acquire `prepare`, or merely bypassing the gate for the session. The role is configurable, and bypass would execute a configured heavy prefix without a lease.

## Reuse

- F1's `leaseThenHost`, `ensureWaiter`, `admit`, `poll`, `promote`, `waiting_lease`, liveness, wait accounting, and prefix release remain the path for priority runs.
- F1's `lease.priority` column and ordering provide the machine-wide arbitration. No daemon, table, or separate queue is needed.
- F1's run-store migration mechanism and `RUN_COLS` mapping persist the new field. The F1 UX continues to display the resulting machine-wide position.

## Interfaces

- Internal dispatch: `DispatchOpts.leasePriority?: 0 | 1` (or a validated numeric equivalent); only the queue-worker MCP handler supplies `1`. Ordinary internal callers default to `0`.
- Persisted run: `runs.lease_priority INTEGER NOT NULL DEFAULT 0`; `Run.lease_priority` and `RUN_COLS` map it. A resumed run copies the parent value.
- Lease gate: `leaseThenHost(ctx, run, attempt, preflightBusy?)` reads priority from `run`; `ensureWaiter` uses the reloaded run. Update the positional call sites in `src/dispatch/launch.ts:609` and `src/dispatch/resume.ts:145`; `src/dispatch/wait.ts:168` already omits the priority argument. Preserve #204's now-merged `casRun(... status: "waiting_lease" ...)` deadline clearing and accrued-wait behavior in `src/lease/gate.ts:160-162`.
- Public CLI and generic MCP `dispatch`: no priority input or new output. `queue_child_of` remains a tag only. Existing `status`/`wait` output continues to report the queue position that F1 computes.
- `leases.db`: unchanged `priority` field and API; values remain integer 0 or 1 for host-prefix requests.

## Data flow

1. The queue driver starts a `merge-queue` session with no host prefix, so no lease request is made. Its guarded MCP worker handler validates the claimed queue entry and dispatches a `qa` or `reviewer` child with internal priority 1.
2. `dispatch` inserts a run with `lease_priority = 1` before attempting host admission. Any routine dispatch inserts 0, regardless of tags. If the child has no host prefix, it starts without a lease; the stored value matters only if that run later needs a prefix on resume or fallback.
3. For a prefix, `leaseThenHost` reads the run value, calculates size through F1's current `sizePrefix` path (and F3's replacement when merged), and passes priority into F1's `admit`. The lease row carries the same priority while queued or granted.
4. Every admission or waiter poll reclaims dead holders and promotes queued rows in priority order. A dead queue-child waiter is recreated by `ensureWaiter` using the run's stored value and its original `lease_wait_until`; recovery does not reset wait time or promote by tag.
5. On grant, F1 starts the deadline, hosts the prefix, and releases the lease before the child worker executes. Resume creates a new run with the inherited value before repeating the same admission path.

The key invariant is `lease.priority === runs.lease_priority` for each live host-prefix lease row at admission or recovery. There is no parent-held lease and no priority state in a public input. The run-store migration is the only data migration.

## Failure handling

- Invalid internal priority or an attempted host prefix on the `merge-queue` session fails before run insertion; no lease row is created. The queue driver's existing dispatch failure handling can report a misconfigured session.
- A missing or dead waiter follows F1 recovery; it re-reads `lease_priority` from the run, never the lost lease row or tags. A duplicate recovery still relies on F1's unique `(run_id, attempt_n, kind)` lease key.
- Busy database, oversized request, stop, max wait, holder death, and proof/adoption errors retain F1 outcomes and cleanup. Priority changes ordering only; it never overrides capacity or liveness checks.
- If F3's larger priority head cannot fit while a narrower routine request could, F1's `promote()` break keeps both queued. This is an intentional consequence of strict ordering, not a reason to bypass the head.

## Risks

- **Routine starvation:** sustained merge-queue prefixes can pass routine waiters indefinitely. The PRD accepts this open risk; F4 adds no aging, quota, or fairness bound.
- **No preemption:** a routine lease granted before a priority request is queued runs to prefix completion. Priority applies at the next grant decision.
- **Admission depends on later features:** with F1's unlimited production cap, there is usually no wait to reorder. F2's capacity predicate and F3's sizing create realistic contention; tests use F1's finite-cap injection to verify ordering independently.
- **Configuration drift:** the built-in merge-queue role has no `prepare`, but project overrides can add one unless validation forbids it. The session rejection and config validation are both needed to make the invariant hold.
- **Sibling edits:** #204's waiting-status `casRun` fix is already merged at this HEAD and must be preserved. F2 #187 plans changes to the `deps.fits` calls in `admit`/`promote` and `deps()` in `gate.ts`; F3 #188 plans changes to `size.ts`, the size-prefix call, and a store migration. Rebase the run-column and gate changes around those lines without changing their behavior.

## Assumption tests and sequencing

1. In `test/lease/db.test.ts`, hold capacity with one granted row; enqueue an older routine, then a priority row, then a newer routine. On holder release and poll, assert the priority row grants first and both routines remain queued. Repeat with an additional priority head that cannot fit to pin the strict break, and verify equal-priority FIFO. Use fake clock, fake liveness, and injected capacity as F1 does.
2. In `test/mcp/worker.test.ts`, exercise the queue-worker MCP `dispatch` handler with its valid queue token and claimed entry. Assert the persisted child run and any host-prefix lease row have priority 1. Cover `qa`/`reviewer` and no-prefix child behavior.
3. Through generic MCP and CLI dispatch, supply `queue_child_of` as a tag with a heavy prefix. Assert the run and lease row stay at 0 and do not pass an older routine waiter. Confirm those schemas have no priority option. Existing `test/mcp/server.test.ts` and `test/dispatch/lease.test.ts` cover the relevant tool and host-prefix paths.
4. Kill or remove a priority waiter's lease row and invoke `ensureWaiter`; assert the new row remains priority 1 and retains the wait bound. Resume a concluded priority child and assert its new run and lease row inherit 1; resume a routine run and assert 0. Extend `test/dispatch/lease-wait.test.ts` and `test/dispatch/resume-stop.test.ts`.
5. In `test/config/schema.test.ts` or `test/config/load.test.ts`, assert a committed or local `merge-queue.prepare` override fails validation. Separately, attempt a merge-queue dispatch with setup or test and assert rejection before a run or lease row is opened. In `test/queue/driver.test.ts`, verify the normal driver starts an unleased session while its child heavy prefix is leased.

Implement the run migration and mapping before gate consumption; then wire the trusted worker option, resume, and tests. Rebase the migration id and overlapping gate lines if F2 or F3 lands first; preserve the already-merged #204 fix. No architectural choice remains open; starvation is an accepted product risk.

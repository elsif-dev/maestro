# Batch ETA in status and wait build plan

**Status:** Approved
**Feature:** F9 Batch ETA in status and wait (#248)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@01b8577
**Architecture:** .maestro/docs/features/merge-queue-batching/F9-batch-eta-in-status-and-wait/architecture.md@af31409
**UX:** .maestro/docs/features/merge-queue-batching/F9-batch-eta-in-status-and-wait/ux.md@5fb3938 (approved 11600b0; frames in `mockups/` at 5fb3938)
**QA plan:** .maestro/docs/features/merge-queue-batching/F9-batch-eta-in-status-and-wait/qa-plan.md@948c9a7

## Global constraints

- Work test first. Task 1 writes failing automated tests for every scenario S1–S19 before production implementation. S12–S19 are user-facing and automated; the sign-off script in Task 6 only builds the throwaway stores a person compares to the mockups. It does not replace those tests and it does not run them. Preserve the approved PRD, architecture, UX, and QA contracts. The controller reviews each diff with `git diff` and the `reviewer` role.
- Follow AGENTS.md: Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties), `.ts` suffixes on relative imports, no new dependencies or native modules. Only `src/config/` and `src/runner/` read `process.env`, except the existing out-of-process OpenCode plugin. Tests never call GitHub, a model CLI, or cmux. Local git already used by the replay stays allowed. `Tier: pool` means no explicit tier override.
- No migration and no new index. Do not edit `src/store/migrations.ts`. F10 already stores `duration_ms`, `claimed_at`, `closed_at`, and `qa_class` on `merge_queue_batches` in `maestro.db`. F9 adds a read, `batches.recentDurations(cap)`, and does not prune, update, or delete rows. Do not write batch durations to `leases.db`. Do not edit `src/lease/`.
- Do not edit the drain or the batch-enabled release gate. `BATCH_ENABLED` stays `false` in `src/queue/window.ts`. Tests must not assign it. Do not edit `src/queue/driver.ts`, `src/queue/queue.ts` (`claimNext`, `claimBatch`, `position`), `src/queue/batch-merge.ts`, `src/queue/stack.ts`, `src/queue/verdict.ts`, `src/config/schema.ts`, `docs/setup.md`, or `plugin/skills/merge-queue/SKILL.md`. `position()` stays the 1-based index of that PR in `mergeQueue.list({})` after dropping `bounced`, or `-1` when the PR is absent. `merge_queue.eta_fallback_s` (default 1080, integer ≥ 1) and `batch_size` (default 4) stay as F12 shipped them. An omitted `merge_queue` block loads those defaults.
- F9 adds no duration writer. `closeEmpty` and `closeTerminal` remain the only writers of `duration_ms = at - claimed_at`. The Outcome 1 replay's `now += merge` after `mergeBatch` stays harness time. Do not move it and do not treat it as a second writer.
- **Read model.** `src/queue/eta.ts` is pure: no database, no `process.env`, no `now`, no `claimed_at`, no GitHub, no dispatch, no `prMerge`, no drain import except `effectiveWindow` from `./window.ts`. `queueStatus` and the pending arm of `queueWait` share one helper in `src/queue/ops.ts`. The helper reads `mergeQueue.list`, open batches, `recentDurations(RETAINED_DURATION_CAP)`, and `ctx.cfg.merge_queue`. It does not call `ctx.now()`, `claimNext`, `claimBatch`, dispatch, or `prMerge`, and it does not insert a run, a batch, or a lease row. The same snapshot yields the same `batch_id`, `position`, and integer `eta_s`. Repeating a poll does not count `eta_s` or the human hint down. `formatEtaHint` lives in `src/queue/render.ts` and is not imported by `queueStatus` or `queueWait`.
- **Median and count.** `RETAINED_DURATION_CAP` is 20. `recentDurations` returns newest `closed_at` first, breaking ties by higher `id`, length at most `cap`. Rows past the cap stay in the table. A `duration_ms` of 0 is a sample. Null `duration_ms`, a negative `duration_ms`, an open row, and a closed row with null `qa_class` (every current `closeEmpty`) are omitted. `etaSeconds` drops negative samples before the median. No remaining sample uses `fallbackS * unfinishedBatches`. One unfinished batch of a stored 0 is `eta_s` 0, and the fallback stays unused. Unfinished count 0 returns 0 and does not consult durations or the fallback. A negative unfinished count throws. `fallbackS` that is not an integer ≥ 1 throws. `eta.ts` does not substitute a private 1080. Round once: `Math.round((medianMs * unfinishedBatches) / 1000)`. Odd counts take the middle sample. Even counts take the arithmetic mean of the two middle samples. Elapsed time of the active batch is not subtracted. The inclusive count is the 1-based index of that entry's batch id in `assignBatches(...).order`. A missing key uses 0.
- **Ids.** An open-batch membership displays `batch-<rowid>` and stays stable after claim. Every other live entry (`queued`, `integrating`, `testing`, `reviewing`, `merging`) is projected. `assignBatches` calls `effectiveWindow(remaining, batchSize, () => false)` and has no `isSolo` parameter. Status and wait do not call `labels(pr)`. While `BATCH_ENABLED` is false, each unclaimed live entry is its own window, so the id is `projected-<that entry's id>`. `projected-` and `batch-` do not collide when the digits match. A projected id may change until claim; the test of that change calls `batches.open` on entries that were projected, then reads `batch-<rowid>` again and sees the same id. Do not flip `BATCH_ENABLED` to demonstrate regrouping. If `effectiveWindow` returns an empty window for a non-empty remainder, assign `projected-<entry.id>` to each leftover, append those ids to `order`, and stop. That branch cannot fire while the flag is false (`slice(0, 1)` of a non-empty remainder is non-empty). Implement it anyway. Do not add a test that assigns the constant.
- **Surfaces.** Non-terminal status rows (`merged`, `failed`, and `dequeued` are the terminal states; `bounced` is non-terminal) gain `position`, `batch_id`, and integer `eta_s`. Members of one batch share `batch_id` and `eta_s` and keep distinct positions. Terminal rows keep today's shape, including an existing `batch_id`, `batch_progress`, or `batch_activity`, and do not gain `position` or `eta_s`. `entries` and `queue` stay the same array. A bounced status row has `position` -1, display id `batch-<rowid>` when `forEntry` finds a membership (including a closed batch) and `projected-<entry.id>` otherwise, and `eta_s` of the shared live count when that open batch still has a live member, otherwise 0. Wait does not return that row as pending. Pending wait keeps `entry_id`, `pr`, `pending`, `state`, and `position`, and always adds `batch_id` and integer `eta_s` from the same helper. `batch_activity` and `driver` stay optional. `driver` is not a substitute for `eta_s`. Terminal wait results stay exact: `merged` with `merge_sha`, `bounced` with `reason` and `next_step`, `failed` with `reason`, `dequeued` with `entry_id`, `pr`, and `state`. None of those gain `pending`, `position`, `batch_id`, or `eta_s`. A missing PR still throws `UsageError` `no merge queue entry for pr N`.
- **Text versus JSON.** `renderQueueStatus` keeps today's label, detail, padded `batch_id` column, and `(i of n)` progress. A non-terminal row then appends `position=<n>  eta_s=<seconds> (~<human>)` (two spaces, position, two spaces, integer `eta_s`, one space, hint). `formatEtaHint` pins: 0 → `(~0s)`, 20 → `(~20s)`, 40 → `(~40s)`, 60 → `(~1m)`, 90 → `(~1m 30s)`, 1080 → `(~18m)`, 3600 → `(~1h)`, 3660 → `(~1h 1m)`, 3601 → `(~1h 1s)`, 3661 → `(~1h 1m 1s)`, 90000 → `(~25h)`. Zero units are dropped. There is no day unit. JSON, `--json`, MCP `merge_queue_status`, and both wait lines (`--json` and the default `JSON.stringify` line) carry integer `eta_s` and no human string. No new tool, flag, or second wait formatter. CLI bytes stay one compact line. Mockup JSON is the field contract with whitespace added so the fields can be read; compare tokens, not illustrative entry ids 8, 12, 13, 31, 32 or batch id 17. Status text has no ANSI colour. A dead driver keeps `driver: dead (no driver); fix the cause, then run merge_queue_resume (maestro queue resume)`. An empty queue with no lock and no incident is the text `driver: idle\n` and JSON `{"entries":[],"queue":[],"lock":null,"driver":{"state":"idle"},"incident":null}`.
- **Errors.** A throw from `list` or `recentDurations` propagates from `queueStatus` and `queueWait`. Do not cache a previous ETA and do not fill 0. `cap` that is not a positive integer throws from `recentDurations`. A depth-1 read with an empty classed history returns the loaded fallback, not an exception.
- Sign-off login is `none`. No GitHub token, test account, or credential. The seed writes only under a marked directory in the OS temp dir. The only database file it creates is `<fixture>/.maestro/maestro.db`. It also writes `<fixture>/.maestro/config.yml`. It does not create or open `leases.db`, and it does not touch the operator's home database.
- Run targeted files with `npm run test:file -- <files>`, never bare `node --test`. The QA setup command is `npm run test:file -- test/queue/eta.test.ts test/queue/render.test.ts test/queue/ops.test.ts test/queue/status.test.ts test/store/batches.test.ts test/cli/queue.test.ts test/queue/batch-replay.test.ts`. After the last task, acquire the heavy-command lease, run `npm run test:quiet` once, release the lease, and report the totals. The controller schedules the cheapest-cloud-tier `qa` run before the PR.

## Waves

Wave 1 is Task 1 alone. It writes the failing S1–S19 tests in the files the QA plan names. Wave 2 is Tasks 2, 3, 4, 5, and 6 together: the store read, the pure ETA module, the status-text hint plus the two optional `StatusEntry` fields, the replay counters, and the sign-off seed. They depend only on Task 1, and their file lists are disjoint. Wave 3 is Task 7 alone. It wires the shared read helper into `queueStatus` and `queueWait` and needs the store method and `eta.ts` from wave 2, plus Task 4's optional `StatusEntry` fields in the same `src/queue/ops.ts`. Wave 4 is Task 8 alone. It checks the CLI and MCP pass-through after render and the helper exist, then runs the full suite. No two tasks in the same wave touch the same file.

### Task 1. Write failing tests for all F9 automated scenarios

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/store/batches.test.ts, test/queue/eta.test.ts (new), test/queue/render.test.ts, test/queue/ops.test.ts, test/queue/status.test.ts, test/cli/queue.test.ts, test/queue/batch-replay.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15, S16, S17, S18, S19

Add the tests named in `qa-plan.md`. Import production modules that do not exist yet (`src/queue/eta.ts`) and call `recentDurations`, `formatEtaHint`, and the new fields so the new cases fail at runtime. Do not add production stubs to hide those failures. Use `makeProject` and `fakeClock` for status and wait. Use the existing replay and `createFakeDrain` for S10. Do not call GitHub or a model CLI. Do not assign `BATCH_ENABLED`.

In `test/store/batches.test.ts`, add `F9 S1: recentDurations keeps the newest 20 classed durations and leaves leases.db untouched`. Seed closed rows through the existing `closeTerminal` writer (`duration_ms` equals `at - claimed_at`, including a span that covers qa, an inconclusive retry, and merge waits when those happen before the close — assert the column, not a new writer). Assert `recentDurations(20)` returns at most 20 values, newest `closed_at` first, tie-broken by higher `id`. A 21st classed row stays in the table. Open rows, null `duration_ms`, negative `duration_ms` (close with `at` before `claimed_at`), and a closed null `qa_class` (`closeEmpty`) are absent. `duration_ms` of 0 is retained. A non-positive `cap` throws. The query runs on the project `maestro.db`. Open a separate empty leases file beside it (the lease opener is fine) and assert that file never gains a `merge_queue_batches` table.

In `test/queue/eta.test.ts` (new):
- `F9 S1: RETAINED_DURATION_CAP is 20`.
- `F9 S2: odd and even medians, one-round product, zero sample, and unfinished count 0`. Pins: 10000, 20000, 30000 ms → median 20000 → one batch is 20 and two are 40. 10000 and 20000 → median 15000 → 15 and 30. A single 500 ms sample rounds to 1. A stored 0 with one unfinished batch is 0 and does not use the fallback. Unfinished count 0 returns 0 even when `fallbackS` would throw and the samples are unusable. A negative unfinished count throws. The function's parameter list has no `now` and no `claimed_at`.
- `F9 S4: fallback, all-negative samples, and mixed negatives`. No samples and fallback 1080 with three batches is 3240. Samples of only negatives use the fallback. Samples of -5 and 10000 keep only 10000. `fallbackS` that is not an integer ≥ 1 throws, and the module has no private 1080.
- `F9 S6: assignBatches is one entry per window and projected- does not collide with batch-`. With the production flag, three unclaimed live entries are `projected-<each id>`. `claimedBatchId` on an entry uses that `batch-<rowid>` once. The same digits do not make `projected-7` equal `batch-7`. There is no `isSolo` parameter.

In `test/queue/render.test.ts`, add `F9 S5: formatEtaHint pins, a non-terminal line ending position=1  eta_s=20 (~20s) after (1 of 2), and empty status is driver: idle`. Pin every hint in the global constraints, including 90000 → `(~25h)`. A rendered non-terminal line with progress ends with `(1 of 2)  position=1  eta_s=20 (~20s)`. `JSON.stringify` of that status object contains `"eta_s":20` and does not contain `(~`. An empty status renders `driver: idle\n` and nothing else.

In `test/queue/ops.test.ts` and `test/queue/status.test.ts`, add the named cases:
- `F9 S2: classed durations 10000 and 30000 report 20 and a null-class close does not change it`.
- `F9 S3: fakeClock.advance leaves status and wait eta_s unchanged`. Advance the clock passed as `ctx.now` between two `queueStatus` calls and between two `queueWait` calls. The integer stays the same while durations and the unfinished count stay the same.
- `F9 S4: omitted merge_queue yields 1080 and eta_fallback_s 10 yields 10`. Build the second project with `makeProject` config that sets only `merge_queue.eta_fallback_s: 10`.
- `F9 S5: non-terminal fields, terminal rows omit position and eta_s, empty store is idle` and `F9 S5: entries and queue are the same array`. One batch's members share `batch_id` and `eta_s` and keep distinct positions. `merged`, `failed`, and `dequeued` rows do not gain `position` or `eta_s`. Empty store: `entries` and `queue` are `[]`, `driver.state` is `idle`, `incident` is null.
- `F9 S6: three projected ids and a shared claimed id with a larger count behind it`. Three queued entries, no classed duration, flag false: `projected-<each entry id>` and `eta_s` 1080, 2160, and 3240. Two entries in one `batches.open` row share `batch-<rowid>` and the same `eta_s`. A queued entry behind them is `projected-<its id>` with the next count. Before `batches.open`, those entries are projected; after it, a second read keeps `batch-<rowid>`.
- `F9 S7: pending wait matches status integers and the S5 pending deepEqual gains batch_id and eta_s`. `--for 0` returns on this read. A positive `--for` that hits the deadline while the entry is still open returns that same pending object, with no spinner. The object has no human string. `driver` stays optional. `batch_activity` stays optional.
- `F9 S8: merged, bounced, failed, and dequeued deepEqual stay exact and a missing PR throws` and `F9 S8: bounced status position is -1 and its eta_s follows the live sequence`. Update the existing exact pending deepEquals in `S5: wait binds the latest entry id`, `S8: re-enqueue after terminal and dequeued entries`, and `S20: wait binds once` so they require `batch_id` `projected-<that entry id>` and integer `eta_s` 1080 (one live entry, no classed duration, omitted `merge_queue`). Keep those three fixtures single-live-entry; adding a second live entry would change the pinned `eta_s` 1080. Leave `S7: wait returns a dequeued entry immediately` and `S29: wait's terminal result` byte-exact, including the bounced wait object. A missing PR rejects with `UsageError` and message `no merge queue entry for pr N`. The bounced status row is not that wait result.
- `F9 S9: depth-1 status and wait insert no run and open no batch`. One queued entry, no classed duration, omitted `merge_queue`: `position` 1, `batch_id` `projected-<entry id>`, `eta_s` 1080. Snapshot `listRuns` and `batches.listOpen` across `queueStatus` and `queueWait`. Assert they are unchanged. Assert the calls do not reach `claimNext`, `claimBatch`, dispatch, or `prMerge`.
- `F9 S11: a store read error is not replaced with a cached ETA`. A throwing `list` or `recentDurations` rejects from both `queueStatus` and `queueWait`. The failure is the thrown error, not `eta_s` 0 and not a previously computed integer.

In `test/cli/queue.test.ts`:
- Update the anchored `#2 queued` match in `queue status without --json prints driver health before entries` so the line still contains `#2 queued` and now ends with the depth-1 suffix `position=1  eta_s=1080 (~18m)` and contains `batch_id=projected-`. Do not anchor F5's unanchored `batch_id=batch-<id>  (i of n)` matches in a way that rejects a suffix after progress. Add an assertion that the merged F5 line has no `position=` or `eta_s=`.
- `F9 S7: queue wait with and without --json is one compact JSON line with eta_s and batch_id and without a human hint`.
- `F9 S9: depth-1 text contains batch_id=projected-, position=1, and eta_s=1080 (~18m), and the #2 queued line keeps that suffix`.
- `F9 S11: dead driver text keeps the resume sentence and the ETA suffix`.
- `F9 S12` through `F9 S19` for fixtures `claimed-and-projected`, `depth-1-fallback`, `status-empty`, `wait-pending-active-batch`, `wait-pending-projected`, `wait-merged-unchanged`, `dead-driver`, and `fallback-10`, built in the test with `makeProject` (not by shelling out to the sign-off script). Match the QA tokens: shared `eta_s` 20 and `(~20s)` from classed durations 10000 and 30000; `(1 of 2)` before `position=` on the merging row; projected positions 3 and 4 at 40 `(~40s)` and 60 `(~1m)`; JSON `entries` and `queue` match; no `(~` in JSON or wait; no ANSI colour in the text; empty text is `driver: idle\n`; merged wait keys are exactly `entry_id`, `pr`, `state`, and `merge_sha`; dead-driver first line is the resume sentence and the row ends `position=1  eta_s=1080 (~18m)`; `eta_fallback_s` 10 renders `eta_s=10 (~10s)` in text only. A second poll with no store change keeps `eta_s`. For S12 and S13, call MCP `merge_queue_status` and `merge_queue_wait` through `createServer` and `InMemoryTransport` (the same pattern as `test/mcp/server.test.ts`) and assert `structuredContent` is that same object, with integer `eta_s` and no human string. History rows for the claimed fixture must not appear in `list({ all: true })`; `recentDurations` still returns both samples. The running lock has `driver_id`, state `running`, a fresh `heartbeat_at`, and no `driver_pid`.

In `test/queue/batch-replay.test.ts`, extend `S11: paired eight-entry replay proves width-four overlap throughput and QA count on a simulated clock` so each arm also exposes `setupMs` and `ciMs`. Assert solo 8 qa dispatches, setup 480000, CI 800000; batch serial 2, 120000, 800000; batch overlap 2, 120000, 200000. Change the overlap qa assertion from `<= 2` to exactly 2. Keep the elapsed equalities, overlap merges per hour ≥ 3× solo, and the serial arm missing 3×. Do not route the replay through `eta.ts`. Do not move `now += merge`.

Run `npm run test:file -- test/queue/eta.test.ts test/queue/render.test.ts test/queue/ops.test.ts test/queue/status.test.ts test/store/batches.test.ts test/cli/queue.test.ts test/queue/batch-replay.test.ts`. Report which new cases are red for missing F9 behavior and which are already green. The overlap qa count may already be 2. Do not weaken a red assertion to make this task pass.

### Task 2. Read the newest classed batch durations from the project store

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/store/store.ts, src/store/sqlite.ts
**Covers:** S1

Add `recentDurations(cap: number): number[]` to `Store.mergeQueue.batches` and implement it on the SQLite store only. There is no second store implementation. Do not edit `src/store/migrations.ts`. Do not add an index. The method runs this query on the connection that already holds `merge_queue_batches`:

```sql
SELECT duration_ms FROM merge_queue_batches
WHERE state = 'closed' AND duration_ms IS NOT NULL AND duration_ms >= 0 AND qa_class IS NOT NULL
ORDER BY closed_at DESC, id DESC
LIMIT ?
```

`cap` must be a positive integer. Any other argument throws. Do not hard-code 20 in this file. The production caller passes `RETAINED_DURATION_CAP` from Task 3. The returned array is newest first and has length at most `cap`. The method does not delete or update rows and does not open `leases.db`. Leave `open`, `closeEmpty`, `closeTerminal`, `recordQa`, and `forEntry` unchanged. `closeEmpty` rows stay out because `qa_class` is null. A negative `duration_ms` stays in the table and stays out of the result. A zero stays in the result.

Run `npm run test:file -- test/store/batches.test.ts test/store/migrations.test.ts`. The migration file is unedited; the migration test guards that. Report results. `test/queue/eta.test.ts` stays red until Task 3.

### Task 3. Implement the pure batch ETA module

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/queue/eta.ts (new)
**Covers:** S1, S2, S4, S6

Create `src/queue/eta.ts`. Erasable TypeScript. The only relative import is `effectiveWindow` from `./window.ts`. Do not import the store.

```ts
export const RETAINED_DURATION_CAP = 20;

export function medianMs(durationsMs: readonly number[]): number | undefined;

export function etaSeconds(
  durationsMs: readonly number[],
  fallbackS: number,
  unfinishedBatches: number,
): number;

export function projectedBatchId(headEntryId: number): string; // projected-<id>
export function claimedBatchId(batchRowId: number): string;    // batch-<id>

export type LiveEntry = { id: number; claimedBatchId?: string };

export function assignBatches<T extends LiveEntry>(
  liveInFifoOrder: readonly T[],
  batchSize: number,
): { order: string[]; keyByEntryId: Map<number, string> };
```

`medianMs` copies the `>= 0` finite samples, sorts ascending, and returns `undefined` when none remain. Odd length takes the middle. Even length takes the mean of the two middle samples, which may be a half millisecond. `etaSeconds` throws when `unfinishedBatches` is negative. It returns 0 when `unfinishedBatches` is 0, before it reads samples or checks `fallbackS`. Otherwise it throws when `fallbackS` is not an integer ≥ 1. When `medianMs` is `undefined`, the result is `fallbackS * unfinishedBatches`. Otherwise it is `Math.round((medianMs * unfinishedBatches) / 1000)`. No elapsed subtraction.

`assignBatches` walks `liveInFifoOrder`. An entry with `claimedBatchId` contributes that id to `order` once, on first sight, and maps the entry to it. A run of entries without `claimedBatchId` is split by repeated `effectiveWindow(remaining, batchSize, () => false)`. The projected id is `projected-<window head id>`, and every entry in that window shares it. While `BATCH_ENABLED` is false, each unclaimed entry is its own window. An empty window assigns `projected-<entry.id>` to each leftover, appends those ids, and stops. Do not copy `computeWindow`. Do not add an `isSolo` parameter.

Run `npm run test:file -- test/queue/eta.test.ts`. Ops cases that call this module through `queueStatus` stay red until Task 7.

### Task 4. Append the human ETA hint on non-terminal status text

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/queue/render.ts, src/queue/ops.ts
**Covers:** S5, S9, S11, S12, S13, S14, S18, S19

This task owns the renderer and a type-only edit. In `src/queue/ops.ts`, add optional `position?: number` and `eta_s?: number` beside the existing `batch_id` on `StatusEntry`. Do not set them here and do not change `queueWait`'s return type or behavior. Task 7 owns the writes and the required pending fields. The optional fields keep the tree typechecking before that task lands.

In `src/queue/render.ts`, export `formatEtaHint(etaS: number): string`. Zero is `(~0s)`. Any other non-negative integer splits into hours, minutes, and seconds (`floor` of `/ 3600`, the remainder `/ 60`, and the leftover seconds), drops units that are 0, joins the rest with a single space, and wraps the result as `(~<human>)`. 90000 is `(~25h)`.

`statusEntryLine` keeps today's label, detail, padded `batch_id` column, and `(i of n)` progress. When `position` and `eta_s` are both present, append `position=<n>  eta_s=<seconds> (~<human>)` with two spaces before `position=`, two spaces before `eta_s=`, and one space before the hint. Terminal rows omit the fields, so they gain no suffix. Do not route the hint through a new JSON field. Do not import `formatEtaHint` from `ops.ts`. Leave the driver line, the incident block, and `redactQueueText` in place. The dead-driver sentence already comes from `queueDriverHealth`; do not edit `src/queue/driver.ts`.

Run `npm run test:file -- test/queue/render.test.ts`. CLI cases that need `queueStatus` to fill the fields stay red until Tasks 7 and 8.

### Task 5. Record setup and CI time on the paired replay

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** test/queue/batch-replay.test.ts
**Covers:** S10

Task 1 added the S10 assertions on the existing S11 replay. Make `replay()` return `setupMs` and `ciMs` next to `elapsedMs`, `qaDispatches`, and `mergesPerHour`, without weakening those assertions. Setup included is the scripted `setup_duration_ms` already added once per qa dispatch. CI included is the check time already added: once per entry on the solo arm, `members.length` times per batch on the serial arm, and once per batch on the overlap arm. The expected sums are solo 480000 / 800000, batch serial 120000 / 800000, and batch overlap 120000 / 200000, with overlap qa count exactly 2. Keep elapsed time as the sum of the injected intervals on the local `now` counter. Do not import `eta.ts`. Do not edit `mergeBatch` or move the post-close `now += durations.merge`. Do not call GitHub or a model CLI.

Run `npm run test:file -- test/queue/batch-replay.test.ts`.

### Task 6. Seed the eight sign-off fixtures in a throwaway temp directory

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** .maestro/docs/features/merge-queue-batching/F9-batch-eta-in-status-and-wait/signoff-seed.sh (new), .maestro/docs/features/merge-queue-batching/F9-batch-eta-in-status-and-wait/signoff-seed.ts (new)
**Covers:** none

This task is the committed sign-off aid for S12–S19. It is bash plus a TypeScript helper because the shell must refuse a bad root and the helper must insert through the project store. `dev` owns both. Automated tests do not call this script; they build their own projects. Login is `none`. No account, token, or network.

`signoff-seed.sh` is executable and follows the F6 root guard. Resolve the OS temp dir physically. The fixture root is `<temp>/maestro-f9-batch-eta-signoff`. Refuse a symlink, a non-directory, a root outside that temp dir, or an existing directory whose marker file is missing or wrong. `--reset` removes only that marked root and is safe to repeat, including when the root is already gone. A setup run deletes and recreates the fixture directories inside the marked root, so a second run does not duplicate rows and does not write anywhere else. The shell does not open a database. It execs `node signoff-seed.ts`.

The helper imports `openStore` from `src/store/sqlite.ts` with a `.ts` suffix. It writes only under the marked root. For each fixture directory it writes `.maestro/config.yml` with `version: 1` and opens `.maestro/maestro.db` with the project store. Omit `merge_queue` except on `fallback-10`, which sets `merge_queue.eta_fallback_s: 10` and does not set `batch_size`. Do not create `leases.db`. Do not open the operator's home database. `BATCH_ENABLED` stays false; do not flip it. A claimed batch is an inserted `batches.open` row, not a live multi-PR claim. Illustrative mockup ids are not required.

Build these directories:

- `claimed-and-projected`. Four live entries in FIFO order: PR 482 `merging`, PR 483 `queued`, in one open batch; PR 490 `queued` and PR 491 `queued`, with no batch row. Lock: `driver_id` set, state `running`, `heartbeat_at` at seed time, no `driver_pid`. `queueDriverHealth` then reports `running` for ten minutes (`DRIVER_STALE_HEARTBEAT_MS`); the script says to re-run it when that window has passed. Also store two classed durations, 10000 ms and 30000 ms, so the median is 20 seconds. Create them with `batches.open`, `recordQa` of a non-null class, and `closeTerminal` on two sacrificial merged entries whose PRs are not 482, 483, 490, or 491. `duration_ms` is `at - claimed_at`. Close the 30000 ms row later so `recentDurations` order is newest-first `[30000, 10000]`. Those sacrificial queue rows would show up on `list({ all: true })`. After `closeTerminal`, close the store and, with `node:sqlite` on that same temp `maestro.db` only, delete those sacrificial member rows and queue rows. Deleting `merge_queue` and `merge_queue_batch_members` rows this way relies on foreign keys being off at runtime (the codebase never sets `PRAGMA foreign_keys = ON` outside the migration window); do not turn them on, and delete member rows before queue rows. Leave the closed batch rows in place. Then insert the four live entries. `list({ all: true })` is those four. `recentDurations(20)` still returns both samples.
- `depth-1-fallback`. One `queued` entry, PR 2, no batch row, no classed duration, config omits `merge_queue`. Same running lock shape.
- `status-empty`. No entries and no lock.
- `wait-pending-active-batch` and `wait-pending-projected`. Copies of the `claimed-and-projected` database and config, so each fixture has its own files.
- `wait-merged-unchanged`. That store after PR 482's latest entry is `merged` with a nonempty `merge_sha`. The other rows stay.
- `dead-driver`. One `queued` entry, no classed duration, and no lock (no `driver_id`). The driver line is the resume sentence.
- `fallback-10`. The depth-1 shape plus `eta_fallback_s: 10`.

Before the helper exits, check those invariants and print each directory plus the command prefix `HOME=<dir> MAESTRO_HOME=<dir>`. Assert the marked root contains no `leases.db`. Reset by deleting the marked root. The real home `leases.db` stays outside it.

Do not add an automated test for the script. The QA plan does not name one. Smoke it locally: run the script twice and confirm the second run replaces the same directories without touching the worktree; run `--reset` twice and confirm the second reset exits 0. Do not commit anything the script creates.

### Task 7. Attach batch id, position, and eta_s in status and pending wait

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1, Task 2, Task 3, Task 4
**Files:** src/queue/ops.ts
**Covers:** S2, S3, S4, S5, S6, S7, S8, S9, S11, S12, S13, S15, S16, S17, S19

Task 4 already added optional `position` and `eta_s` on `StatusEntry`. Implement one helper in this file, used by `queueStatus` and by the pending return of `queueWait`. It loads the FIFO entries (`list({ all: true })`, `enqueued_at` then `id`), the open batches, and `recentDurations(RETAINED_DURATION_CAP)`. It reads `ctx.cfg.merge_queue.batch_size` and `eta_fallback_s`. It does not call `ctx.now()`.

Live entries are `queued`, `integrating`, `testing`, `reviewing`, and `merging`, in that list order. Pass `{ id, claimedBatchId }` only when `forEntry` returns an id that is in the open-batch set; `claimedBatchId` is `claimedBatchId(rowId)` from `eta.ts`. Call `assignBatches`, then `etaSeconds(durations, fallbackS, order.indexOf(key) + 1)` for a key that is present and 0 for a missing key. A throw from `list` or `recentDurations` propagates. Do not catch it and do not reuse an older integer.

On `queueStatus`, keep today's `batch_id` / `batch_progress` / `batch_activity` / incident / driver envelope. For every entry whose state is not `merged`, `failed`, or `dequeued`, set `position` from `position(store, entry.pr)`, `batch_id`, and integer `eta_s`. Live entries take the id and count from `assignBatches`. A bounced row is not live: its `position` is -1; its display id is `batch-<rowid>` when `forEntry` finds a membership, including a closed batch, and `projected-<entry.id>` otherwise; its `eta_s` is the shared count when that id is in `order`, otherwise 0. Do not put `position` or `eta_s` on terminal rows. `entries` and `queue` remain the same array. An empty list skips the ETA query's row mapping and returns the existing idle envelope. Do not call `formatEtaHint`.

On `queueWait`, leave the four terminal returns unchanged, including the bounced object. The pending return still has `entry_id`, `pr`, `pending: true`, `state`, and `position`, and now requires `batch_id` and `eta_s` from this helper, computed over the whole FIFO so an entry behind the head counts the batches in front of it. Update that arm of the return type. Keep `batch_activity` and `driver` optional. Keep the existing `ensureQueueDriver` call and the `--for` deadline. `--for 0` still returns on this read. A positive `--for` still blocks until the entry is terminal or the deadline, then returns this pending object when the entry is still open. There is no spinner and no partial line. A second call with the same stored durations and the same unfinished count returns the same integer. A missing PR still throws `UsageError` `no merge queue entry for pr N`.

Do not edit `src/cli/main.ts` or `src/mcp/tools.ts` in this task. Do not edit the drain files named in Global constraints.

Run `npm run test:file -- test/queue/ops.test.ts test/queue/status.test.ts test/queue/eta.test.ts test/store/batches.test.ts`. CLI and MCP cases stay on Task 8.

### Task 8. Confirm CLI and MCP pass the ETA object through, then run the full suite

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 1, Task 2, Task 3, Task 4, Task 5, Task 6, Task 7
**Files:** src/cli/main.ts, src/mcp/tools.ts
**Covers:** S5, S7, S9, S11, S12, S13, S14, S15, S16, S17, S18, S19

`maestro queue status` already writes `renderQueueStatus` without `--json` and one `JSON.stringify` line with `--json` (`src/cli/main.ts`). `maestro queue wait` already writes one `JSON.stringify` line with and without `--json`. MCP `merge_queue_status` and `merge_queue_wait` already return `queueStatus(getCtx())` and `queueWait(getCtx(), ...)` through `guarded` (`src/mcp/tools.ts`), which puts that object in `structuredContent` and `JSON.stringify` in the text content. This task does not add a tool, a flag, or a human-duration field.

Confirm those four call sites still pass the Task 7 object through unchanged. The text path must stay on `renderQueueStatus`, so the suffix from Task 4 is what operators see. The JSON and wait paths must stay one compact `JSON.stringify` of the ops object, with integer `eta_s` and no `(~`. If a wrapper drops `batch_id`, `position`, or `eta_s`, or adds a human string, remove that wrapper. If the call sites already match this contract, leave the files unchanged. An empty diff is a valid result. Do not edit `plugin/skills/merge-queue/SKILL.md`, `docs/setup.md`, or `src/config/schema.ts`.

Run `npm run test:file -- test/cli/queue.test.ts test/queue/render.test.ts test/queue/ops.test.ts test/queue/status.test.ts`. Then run the QA setup command: `npm run test:file -- test/queue/eta.test.ts test/queue/render.test.ts test/queue/ops.test.ts test/queue/status.test.ts test/store/batches.test.ts test/cli/queue.test.ts test/queue/batch-replay.test.ts`.

After that passes, acquire the heavy-command lease (`lease_acquire` / `lease_poll` / `lease_release`) around `npm run test:quiet`, run it once, release the lease, and report the pass and failure totals to the controller.

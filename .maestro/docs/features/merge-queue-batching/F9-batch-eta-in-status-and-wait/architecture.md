# Batch ETA in status and wait
**Status:** Approved
**Feature:** F9 Batch ETA in status and wait (#248)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@01b857789c5965551eed7485433c57142c8504a4
**User-visible:** yes — operators read batch id, queue position, and ETA on `maestro queue status` text, including a human hint, and feature controllers read integer `eta_s` on status JSON and on pending `merge_queue_wait`. Approved `ux.md` @5fb3938 and the frames under `mockups/` are the sign-off pictures.

Verified in this checkout, against the approved PRD commit `01b8577`. `position` (`src/queue/queue.ts:31-35`) is the 1-based index of that PR in `mergeQueue.list({})` after dropping `bounced`, or `-1` when the PR is absent from that list. `TERMINAL` is `merged`, `failed`, and `dequeued`; `bounced` stays non-terminal in the store (`src/queue/queue.ts:12-13`, `src/store/sqlite.ts:77`). `queueStatus` (`src/queue/ops.ts:82-107`) lists every entry and already adds `batch_id: batch-<rowid>` when `batches.forEntry` finds a membership (`src/store/sqlite.ts:1080-1084`). `queueWait` (`src/queue/ops.ts:201-237`) returns `pending` only for `queued` and the active states, and that object already has `position`. `bounced`, `merged`, `failed`, and `dequeued` return before that object and have no ETA fields. `effectiveWindow` (`src/queue/window.ts:27-34`) returns `queued.slice(0, 1)` while `BATCH_ENABLED` is false (`src/queue/window.ts:2`). `claimNext` still claims one entry and does not open a batch row. `claimBatch` (`src/queue/queue.ts:76-98`) opens a row only for a window of length 2–8, and `batches.open` stores `claimed_at` as that claim time (`src/store/sqlite.ts:862`).

`duration_ms` is written only by `closeEmpty` and `closeTerminal` (`src/store/sqlite.ts:963-967`, `src/store/sqlite.ts:1007-1017`) as `at - claimed_at` on the project store `maestro.db` (`src/cli/context.ts:21`). That column is the wall interval from claim to that close call. It is not a sum of phase samples, and it is not written to `leases.db`. `leases.db` is a different file (`src/config/home.ts:4-6`); its `est_duration_ms` column (`src/lease/db.ts:73`) is a lease estimate. F10 already created `duration_ms` and the `merge_queue_batches_closed` index (`src/store/migrations.ts:522-539`). `closeEmpty` runs from `buildStack` only when every member was removed while stacking (`src/queue/stack.ts:163-164`), before `recordQa` and before `mergeBatch`. `closeTerminal` runs from `mergeBatch` after `green()` has required `qa_class === "green"` (`src/queue/batch-merge.ts:111-112`, `src/queue/batch-merge.ts:155`), so a production close through that function follows qa. `prMerge` is awaited inside that loop, so a clock that moves during the merge wait is inside `at - claimed_at`. A confirmed tree mismatch returns `stop` without `closeTerminal` (`src/queue/batch-merge.ts:136-150`), leaving the row open and `duration_ms` null. No `resolve` function exists under `src/queue/`, so F6 and F7 retests are not a separate writer. They are inside this same wall interval when the batch stays open until a later `closeTerminal` or `closeEmpty`. `merge_queue.eta_fallback_s` is already an integer ≥ 1, default 1080 (`src/config/schema.ts:45`, `src/config/schema.ts:267-273`), and `docs/setup.md` already describes it. `test/queue/batch-replay.test.ts` already runs the paired eight-entry replay on an injected clock. Approved `ux.md` and `mockups/` are commit `5fb3938`. The read-model choices below are the F9 design. The status text, the human hint, the JSON and wait integers, the stable ETA across polls, `projected-<headEntryId>`, and the empty-queue shape are the approved UX, adopted here.

## Decisions

### Read ETA from the store at status and wait time

Add a pure module `src/queue/eta.ts` and call it from `queueStatus` and from the pending return of `queueWait`. The module takes durations, the loaded fallback, the batch size, and the FIFO entries the caller already loaded. It does not open a database, does not read `process.env`, and does not call GitHub, dispatch, `prMerge`, or the drain. `queueStatus` and `queueWait` share one helper so the same store snapshot yields the same `batch_id`, `position`, and `eta_s` for a PR. The helper reads `mergeQueue.list`, open batches, `recentDurations`, and `ctx.cfg.merge_queue`. It does not insert a run, a batch, or a lease row, and it does not read `ctx.now()`. `eta_s` does not count down between polls. A repeated `queueStatus` or `queueWait` returns the same integer while the retained durations and the unfinished-batch count stay the same. Advancing the clock, or waiting between polls, changes nothing until one of those inputs changes. The human hint is a pure function of that integer, so it does not count down either.

`position` on a status row is the existing `position(store, entry.pr)` value, including `-1` for a bounced PR. Wait's pending object already uses that function; F9 does not give it a second definition. `batch_progress.member_index` stays the 1-based index inside a claimed batch and is a different number from queue `position`.

Rejected: storing `eta_s` on the entry or the batch. The number would go stale as soon as the head closed, and it would need a migration for a value the PRD defines at read time. Also rejected: computing the ETA inside the drain or by dispatching a probe qa. Also rejected: subtracting wall time since the previous poll so the figure counts down. The approved UX keeps the same integer until the stored inputs change.

### Cap retained durations at 20 with a read-time LIMIT

Export `RETAINED_DURATION_CAP = 20` from `src/queue/eta.ts`. Add `batches.recentDurations(cap)` on the project store. The production caller passes that constant. The method runs one query on the connection that already holds `merge_queue_batches`:

```sql
SELECT duration_ms FROM merge_queue_batches
WHERE state = 'closed' AND duration_ms IS NOT NULL AND duration_ms >= 0 AND qa_class IS NOT NULL
ORDER BY closed_at DESC, id DESC
LIMIT ?
```

`cap` is a positive integer; any other argument throws. The returned array is newest first and has length at most `cap`. Rows past the limit stay in the table. There is no prune job, no new index, and no migration. The existing `merge_queue_batches_closed` index remains the only closed-batch index. `duration_ms` of 0 is a real sample. A negative value is a clock rewind and is left in the table and omitted from this read.

Rejected: deleting closed rows older than 20, or adding a retention migration. F10's batch table is the history; the cap is only how far the median looks back. Also rejected: hard-coding 20 inside the SQL module so a store test cannot pass a smaller limit.

### Leave empty-stack closes out of the median

`recentDurations` requires `qa_class IS NOT NULL`. `closeEmpty` is the stack-rejection close: every member was removed for a dirty worktree or a non-trivial conflict, and `buildStack` closes the row before any qa class is stored. That `duration_ms` is claim-to-stack-rejection time. It does not include qa, an inconclusive retry, an F6 retest, an F7 retest, or a merge wait. Putting it in the median would pull ETAs down for entries that still have that work ahead. A `closeTerminal` from `mergeBatch` has a stored qa class, because `green()` requires one before either close. A later F6 or F7 close that records `real_red` or `inconclusive` and then calls `closeTerminal` is included, and its `at - claimed_at` includes the retests and merge waits that happened before that call. A close with a null class is omitted, the same way `closeEmpty` is.

The column still covers those phases for rows that reach a classed close. There is one wall clock, not a per-phase sum. F9 does not add a writer. A mismatch stop that leaves the batch open contributes no sample until some later close. That gap stays with F5 and F8.

Rejected: feeding every non-null `duration_ms` to the median, including `closeEmpty`. Those short rows are real occupancy of the head and are the wrong stand-in for an unfinished batch that still has qa and merge waits. Also rejected: a new duration column that adds phase samples, which would be a migration and a second writer on `leases.db`'s side of the product boundary.

### Multiply the full median by the inclusive unfinished-batch count

`etaSeconds(durationsMs, fallbackS, unfinishedBatches)` returns a non-negative integer. `unfinishedBatches` of 0 returns 0 and does not consult the durations or the fallback. Otherwise, when `medianMs(durationsMs)` is undefined, the result is `fallbackS * unfinishedBatches`. `fallbackS` is `ctx.cfg.merge_queue.eta_fallback_s`. The schema already supplies 1080 when the file omits `merge_queue`, and it already rejects a value below 1. `eta.ts` throws if `fallbackS` is not an integer ≥ 1 or if `unfinishedBatches` is negative. It does not substitute a private 1080.

When at least one duration remains, the median is taken in milliseconds. Sort a copy ascending. An odd count takes the middle sample. An even count takes the arithmetic mean of the two middle samples, which may be a half millisecond. `eta_s` is `Math.round((medianMs * unfinishedBatches) / 1000)`. Round the product once. A stored 0 is a real median: one unfinished batch then has `eta_s` 0, and the fallback stays unused. Nothing subtracts the active batch's elapsed time. The function has no `now` and no `claimed_at` argument.

The unfinished count is inclusive, which is the PRD's labeled assumption: a member of the active batch sees one duration, not zero. The count is the 1-based index of that entry's batch in the live sequence defined below.

Pins for tests: durations 10000, 20000, and 30000 ms have median 20000, so one batch is `eta_s` 20 and two batches are 40. Durations 10000 and 20000 have median 15000, so one batch is 15 and two batches are `Math.round(30000 / 1000)` = 30. A single 500 ms sample rounds to 1. No samples and fallback 1080 with three batches is 3240. Samples of -5 and 10000 keep only 10000. Samples of only negatives use the fallback.

Rejected: subtracting elapsed time in the active batch. The PRD states the median is coarse in that way, and a partial subtraction needs a clock the read model is not given. Also rejected: a per-PR share of the batch, or rounding each duration to seconds before the multiply. Also rejected: a second fallback constant in `eta.ts` that would ignore the operator's `eta_fallback_s`.

### Project unclaimed entries with the existing window and a separate id

Claimed identity stays `batch-<rowid>` for an entry whose `forEntry` id is an open batch. That string is stable after claim. F9 does not renumber it.

Every other live entry is unclaimed for this read. Live means `queued`, `integrating`, `testing`, `reviewing`, or `merging`. Walk those entries in `list` order (`enqueued_at`, then `id`). A run of entries that already have an open-batch id contributes that `batch-<rowid>` once, on first sight, so two open rows still get two places in FIFO order. A run of entries with no open batch is split by repeated `effectiveWindow(remaining, batchSize, () => false)`. `batchSize` is the loaded `merge_queue.batch_size`. The solo predicate is the constant false. Status and wait do not call `labels(pr)`. The solo label lives only on GitHub, and persisting it is out of scope. While `BATCH_ENABLED` is false, each unclaimed live entry is its own window, which is today's `slice(0, 1)` behavior. When a later build sets the constant, the same call groups `min(batchSize, remaining)` entries and still ignores solo labels until the real claim.

The projected id is `projected-<headEntryId>`, where `headEntryId` is that window's first entry id. The prefix cannot equal `batch-`, so an entry id and a batch rowid may share a number without sharing a string. An empty window breaks the loop by giving each leftover entry `projected-<its own id>`, so a bad `batchSize` cannot spin. Production config cannot load `batchSize` below 1.

A bounced status row is not live, so it does not add a batch to the sequence. Its display id is `batch-<rowid>` when `forEntry` finds a membership, including a closed batch, and `projected-<entry.id>` when it finds none. Its `eta_s` uses the live sequence: the shared count when that open batch still has a live member, and 0 when the id is absent from the sequence. Wait does not return this row as pending. A bounced wait result stays `{ entry_id, pr, state: "bounced", reason, next_step }`.

Projected ids may change until claim. A flag flip regroups unclaimed entries under the window head's id. A later claim replaces `projected-*` with `batch-<rowid>`, and the real window may split a solo PR that this read had grouped. Both are allowed. The read does not write the projected id.

Rejected: reusing `batch-<n>` for a projection. That string is the stored row id, and a later claim would collide with it or change its meaning. Also rejected: calling `labels(pr)` during status so the projection can see `merge-queue:solo`. That is a GitHub read on a store-only path, and it would persist nothing the next read could trust. Also rejected: copying `computeWindow` into `eta.ts` instead of calling `effectiveWindow`.

### Show the three fields on non-terminal status and on pending wait

On `queueStatus`, each entry whose state is not `merged`, `failed`, or `dequeued` gains `position`, `batch_id`, and `eta_s`. All three are present. `eta_s` is the integer from `etaSeconds`. Members of one batch share `batch_id` and `eta_s`; their `position` values still differ. Terminal rows keep today's shape, including an existing `batch_id`, `batch_progress`, or `batch_activity`, and do not gain `position` or `eta_s`. `entries` and `queue` stay the same array. The incident object is unchanged. An empty queue has no entry rows: `entries` and `queue` are `[]`, `lock` is null when no lock is stored, `incident` is null, and `driver` is `{ state: "idle" }`. That object carries no ETA.

On `queueWait`, a `pending` result still has `entry_id`, `pr`, `pending`, `state`, and `position`, and it always has `batch_id` and `eta_s` for that same helper. `batch_activity` and `driver` stay optional as they are today. The optional `driver` object is not a substitute for `eta_s`. `merged` with `merge_sha`, `bounced` with `reason` and `next_step`, `failed` with `reason`, and `dequeued` stay free of `pending`, `position`, `batch_id`, and `eta_s`. `--for 0` returns on this read. A positive `--for` still blocks until the entry is terminal or the deadline, then returns this same pending object when the entry is still open. There is no spinner and no partial line.

`renderQueueStatus` (`src/queue/render.ts:23-31`) keeps today's label, detail, padded `batch_id` column, and `(i of n)` progress. For a non-terminal row it appends `position=<n>  eta_s=<seconds> (~<human>)`: two spaces, the position token, two spaces, the integer `eta_s` token, one space, then the parenthetical hint. `batch_id` stays on the existing redaction path. The hint is status text only. Add `formatEtaHint(etaS)` beside the renderer. It accepts a non-negative integer and returns `(~<human>)`. Zero is `(~0s)`. Any other value splits into hours, minutes, and seconds (`floor` of `/ 3600`, the remainder `/ 60`, and the leftover seconds), drops units that are 0, joins the rest with a single space, and prefixes `~`. There is no day unit, so 25 hours renders as `(~25h)`. Pins: 20 → `(~20s)`, 40 → `(~40s)`, 60 → `(~1m)`, 90 → `(~1m 30s)`, 1080 → `(~18m)`, 3600 → `(~1h)`, 3660 → `(~1h 1m)`, 3601 → `(~1h 1s)`, 3661 → `(~1h 1m 1s)`. The `~` marks the coarse median, or the fallback, times the inclusive count. It is not a countdown.

`maestro queue status` without `--json` writes that text (`src/cli/main.ts:906-910`). `maestro queue status --json` and MCP `merge_queue_status` write the status object with integer `eta_s` and no human string: no `eta`, `eta_human`, or other duration text. `maestro queue wait` with and without `--json` writes one `JSON.stringify` line (`src/cli/main.ts:139`, `src/cli/main.ts:925-933`). That line is the wait object, so it keeps integer `eta_s` and does not add the hint. MCP `merge_queue_wait` returns the same object. No new tool and no second wait formatter. The pretty-printed JSON in `mockups/` is the field contract with whitespace added so the fields can be read. The CLI bytes stay one compact `JSON.stringify` line. The status text in those frames is the stdout shape, including today's column padding.

A depth-1 queue with no classed duration and an omitted `merge_queue` block has one live row: `position=1`, `batch_id=projected-<entry id>`, `eta_s=1080`, text `(~18m)`, as in `mockups/status-depth-1-fallback.txt`. A claimed batch keeps `batch-<rowid>`. Unclaimed entries in this build are `projected-<that entry's id>`, as in `mockups/status-claimed-and-projected.txt`: two members of `batch-17` share `eta_s` 20 and `(~20s)`; `projected-31` is position 3 at 40 `(~40s)`; `projected-32` is position 4 at 60 `(~1m)`. Pending wait for those PRs is the integer object in `mockups/wait-pending-active-batch.txt` and `mockups/wait-pending-projected.txt`. A later merged poll is `mockups/wait-merged-unchanged.txt`. An empty queue is `mockups/status-empty.txt`: the text is `driver: idle` and no entry line. The drain is untouched, so Outcome 4 stays one integration, one qa, one reviewer beside that qa, and one `pr_merge`. The new fields are the store read above.

A dead driver keeps today's line, `driver: dead (no driver); fix the cause, then run merge_queue_resume (maestro queue resume)`. Non-terminal rows on that status still append position, batch id, integer `eta_s`, and the human hint.

Rejected: omitting the fields on a depth-1 queue, or rendering ETA only in JSON. Operators read the text status. Also rejected: putting `(~<human>)` on the JSON object or the wait line. Those surfaces keep the integer. Also rejected: a countdown between polls, and adding `eta_s` to a terminal wait result. Callers branch on the four existing outcomes and their required fields. Also rejected: a new wait prose formatter that could drop keys the JSON line already shows.

### Record the existing overlap replay and leave that schedule in place

F5's HLD schedule is the overlap arm already in `test/queue/batch-replay.test.ts`: pre-stacked heads, one check span per batch. F9 does not choose another schedule and does not edit `mergeBatch`. Extend that S11 test so each arm returns `qaDispatches`, `setupMs`, and `ciMs` alongside `elapsedMs` and `mergesPerHour`. The fixture's injected durations stay `{ setup: 60_000, qa: 300_000, check: 100_000, merge: 10_000 }`. Setup included is the scripted `setup_duration_ms` the replay already adds once per qa dispatch. CI included is the check time it already adds: once per entry on the solo arm, `members.length` times per batch on the serial arm, and once per batch on the overlap arm. Assert:

| Arm | qa dispatches | setup ms | CI ms |
| --- | --- | --- | --- |
| Solo, window 1 | 8 | 480000 | 800000 |
| Batch serial, size 4 | 2 | 120000 | 800000 |
| Batch overlap, size 4 | 2 | 120000 | 200000 |

Keep the elapsed equalities and the assertion that overlap merges per hour are at least 3× the solo arm, and that the serial arm misses 3×. Elapsed time stays the sum of those injected intervals on the local `now` counter. The test does not call GitHub or a model CLI. The replay's post-close `now += merge` is harness time for Outcome 1. It is not a second writer of `duration_ms`, and F9 does not move it.

Rejected: a new overlap rule in F9, or treating a serial miss of 3× as success. The PRD's measurement says the HLD schedule is the one that has to hit 3×. Also rejected: starting a live observation as an acceptance gate. The PRD keeps that report beside the replay.

## Reuse

- `effectiveWindow` and `BATCH_ENABLED` in `src/queue/window.ts`. The read model calls them and does not copy the window loop. `computeWindow` stays the function tests use for enabled math; this feature's production call goes through `effectiveWindow` so the flag still forces one entry per window.
- `position` in `src/queue/queue.ts`. Status and wait both call it.
- `queueStatus`, `queueWait`, `batchDetails`, and `renderQueueStatus`. Extend the objects and append the approved status-text suffix. Leave the driver health line, the incident block, the empty-queue idle line, and the terminal wait results in place.
- `MergeQueueConfig.eta_fallback_s` and `batch_size` from the loaded config (`src/config/schema.ts`). F12's schema and `docs/setup.md` stay as written.
- F10's `merge_queue_batches.duration_ms`, `claimed_at`, `closed_at`, and `qa_class`. The new method is a read.
- F13's `createFakeDrain` (`test/helpers/fake-drain.ts`) and the existing replay. `fakeClock` (`test/helpers/project.ts:80-83`) is the clock for status and wait tests that must show a time advance does not change `eta_s`.
- The project store connection. `recentDurations` is another method on `mergeQueue.batches`, next to `forEntry` and `listOpen`.

No queue module today computes a median or an ETA. `commandSamples.medianWall` is a lease-broker sample median and is the wrong table.

## Interfaces

`src/queue/eta.ts` is erasable TypeScript: no `enum`, no `namespace`, no parameter properties. Imports of `./window.ts` use the `.ts` suffix. It does not import the store.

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

`assignBatches` calls `effectiveWindow` with `() => false`. `order` is the unfinished-batch ids from the FIFO head. `eta_s` for a key in `order` uses `order.indexOf(key) + 1`. A missing key uses 0. While `BATCH_ENABLED` is false, each unclaimed live entry is its own window, so the projected id is `projected-<that entry's id>`.

`src/queue/render.ts` exports the hint. It is not imported by `queueStatus` or `queueWait`.

```ts
export function formatEtaHint(etaS: number): string; // "(~18m)"
```

Store:

```ts
recentDurations(cap: number): number[];
```

`StatusEntry` gains optional `position?: number` and `eta_s?: number` beside the existing `batch_id`. The helper sets all three on every non-terminal status element. The pending arm of `queueWait`'s return type makes `batch_id` and `eta_s` required. The four terminal arms do not gain them.

Invariants:

- `eta_s` is an integer ≥ 0. Members of one batch share `batch_id` and `eta_s`. The same store inputs produce the same integer on every poll. The clock is not an input.
- A non-terminal status line ends with `position=<n>  eta_s=<seconds> (~<human>)`. `formatEtaHint` is that parenthetical and is absent from JSON, from MCP payloads, and from the wait line.
- A claimed id matches `batch-<digits>`. A projected id matches `projected-<digits>`. No string matches both. The digits in a projected id are an entry id, the window head's, until claim replaces the id. With `BATCH_ENABLED` false the head is that entry.
- The inclusive count for the FIFO head's batch is 1 when that batch is live.
- An empty entry list renders `driver: idle` and no `position=` or `eta_s=` token. The JSON arrays are empty.
- `recentDurations` does not delete or update rows. It does not open `leases.db`.
- `queueStatus` and the ETA helper do not insert into `runs`, `merge_queue_batches`, or the lease tables, and they do not call `claimNext`, `claimBatch`, dispatch, or `prMerge`.
- Terminal wait results stay byte-shaped as they are today: no `eta_s`, no `batch_id`, no `position`, no `pending`.
- No migration. `BATCH_ENABLED` stays false in this feature. The solo label is not stored.

## Data flow

1. Config load, unchanged, yields `merge_queue.batch_size` and `merge_queue.eta_fallback_s`. An omitted block still loads defaults 4 and 1080.
2. A batch claim stores `claimed_at`. Later `closeEmpty` or `closeTerminal` stores `duration_ms = at - claimed_at` and `closed_at` on that project-store row. F9 does not add a write on this path.
3. `queueStatus` loads every entry, the open batches, and `recentDurations(20)`. It builds the live sequence with `assignBatches`, then sets `position`, `batch_id`, and integer `eta_s` on each non-terminal row. An empty list skips that step and returns idle. `renderQueueStatus` appends `position=<n>  eta_s=<seconds> (~<human>)` on non-terminal text rows only. `--json` and the MCP tool return the object without the hint.
4. `queueWait` resolves the latest entry for the PR. A terminal state returns the existing object. A pending return builds `batch_id` and integer `eta_s` with the same helper, reading the whole FIFO so entries behind the head see the batches in front of them. The CLI writes that object as one `JSON.stringify` line. The existing `ensureQueueDriver` call and the `for` deadline stay. The helper adds no qa and no CI sleep. A second poll with the same durations and the same unfinished count returns the same `eta_s`.
5. Until claim, an unclaimed live entry's id is `projected-<headEntryId>` from `effectiveWindow`. In this build that head is the entry itself. After claim, `forEntry` plus the open row supplies `batch-<rowid>`.
6. The Outcome 1 replay keeps injecting setup, qa, and check time on its local clock and reports those sums. It does not go through `eta.ts`.

## Failure handling

- `recentDurations` or `list` throws: `queueStatus` and `queueWait` propagate the error. They do not cache a previous ETA or fill 0.
- `cap` is not a positive integer, `fallbackS` is not an integer ≥ 1, or `unfinishedBatches` is negative: the pure function throws. Loaded config cannot produce the fallback case. A depth-1 read with an empty history returns `fallbackS`, not an exception.
- `duration_ms` is null, negative, or on an open row: the median query skips it. The row remains.
- `qa_class` is null on a closed row, including every current `closeEmpty`: the median query skips it.
- No classed duration remains: `eta_s` is `eta_fallback_s` times the inclusive count. A single 0 ms sample is used as 0 and does not fall through to 1080.
- `effectiveWindow` returns an empty window for a non-empty remainder: assign `projected-<entry.id>` to each leftover entry and stop.
- Two closed rows share `closed_at`: the higher `id` is treated as newer.
- A confirmed mismatch leaves the batch open with null `duration_ms`. The median ignores it. Status still shows F5's incident. Live entries behind it do not count that open, all-terminal batch as unfinished.
- `queueWait` on a missing PR still throws `UsageError` (`no merge queue entry for pr N`) and returns no ETA object. A bounced, merged, failed, or dequeued latest entry still returns the terminal object with no ETA fields.
- A dead driver does not hide the new tokens. The status line stays `driver: dead (no driver); fix the cause, then run merge_queue_resume (maestro queue resume)`, and each non-terminal row still ends with `position=<n>  eta_s=<seconds> (~<human>)`.
- An empty queue is not an error. Text is `driver: idle` and a trailing newline. JSON is `{"entries":[],"queue":[],"lock":null,"driver":{"state":"idle"},"incident":null}` when no lock and no incident are stored.
- A label read cannot fail this path, because the path does not perform one. An unread solo label cannot be turned into an empty-list guess.

## Risks

- **Coarse median.** Elapsed time in the active batch is ignored, and 1080 seconds is the concept's unverified 18-minute figure. The inclusive count is the PRD assumption this design implements. Operators can set `eta_fallback_s`. Repeating status or wait does not count the hint or `eta_s` down, so a row can keep showing `(~18m)` after minutes of wall time. That stability is the approved UX.
- **Empty closes are dropped.** A run of stack rejections does not move the median. Later full batches keep the last classed samples, which can overstate a queue that has only been rejecting stacks. That bias is the one this cap accepts.
- **Mismatch and any unclosed F6 batch are invisible to the median.** `duration_ms` stays null while the row is open. F6 is not in `src/queue/` yet. Inclusion of a bisect or an F7 retest is true only when that future close calls `closeTerminal` or `closeEmpty` after the work, with `at` equal to that later time. F9 does not add that call.
- **Projected solo grouping.** With the flag still false, each unclaimed entry is its own window, so a solo label changes nothing this build shows. After the flag flips, this read can place a solo PR in a multi-entry `projected-<head>` until claim. Claim then uses the real label lookup and may split that window. The id change is allowed and can move `eta_s` with it.
- **Bounced status rows show `position` -1.** That is `position()`'s current result. Wait does not show those rows as pending. A reader who treats status `position` and wait `position` as the same function is right for live entries and wrong to expect a pending body for `bounced`.
- **Replay clock versus stored duration.** Outcome 1's merge increment is applied on the harness clock after `mergeBatch` returns. The stored `duration_ms` for that run uses the clock at `closeTerminal`, which is before that increment. The 3× assertion uses the harness sums, not the median of those rows.
- **Status text changes an anchored CLI assertion.** `test/cli/queue.test.ts` matches `#2 queued` at the end of the line. Non-terminal lines gain `position=<n>  eta_s=<seconds> (~<human>)`, so that assertion has to expect the suffix. F5's unanchored `batch_id=batch-<id>  (i of n)` matches still hold if the new tokens are appended after progress. Terminal merged lines stay free of `position` and `eta_s`. JSON and wait stay free of `(~`.

Key assumption tests belong in `test/queue/eta.test.ts` unless named elsewhere: odd and even medians including the 15000 ms pin; 0 ms does not select the fallback; all-negative samples do; unfinished count 0 returns 0; no `now` parameter; `RETAINED_DURATION_CAP` is 20; `projected-` and `batch-` do not collide for the same digits; `assignBatches` with the production flag returns one entry per window, and that entry's id is the `projected-` suffix; a solo predicate is not installed. `fakeClock.advance` between two `queueStatus` calls, and between two `queueWait` calls, leaves `eta_s` unchanged. `test/queue/render.test.ts` pins `formatEtaHint` for 0, 20, 40, 60, 90, 1080, 3600, 3660, 3601, and 3661.

## Testing

Tests come first. Run them with `npm run test:file -- <files>`. None of them call GitHub or a model CLI. The replay may use local git, as it already does, and still does not call GitHub.

- `test/queue/eta.test.ts` pins the median, the product rounding, the fallback, the inclusive count, and `assignBatches` on a hand-built FIFO. Pass `() => false` by construction: the function has no `isSolo` parameter.
- `test/store/batches.test.ts` seeds closed rows and asserts `recentDurations`. Newest `closed_at` wins; equal `closed_at` breaks by higher `id`. A 21st classed row stays in the table when `cap` is 20. An open row, a null `duration_ms`, a negative `duration_ms`, and a closed row with null `qa_class` (the `closeEmpty` shape) are absent from the result. The query runs on the project store. Open a separate empty leases file beside it and assert that file never gains a `merge_queue_batches` table.
- `test/queue/render.test.ts` pins `formatEtaHint` and a rendered non-terminal line that ends `position=1  eta_s=20 (~20s)` after `(1 of 2)` when progress is present. `JSON.stringify` of that status object contains `"eta_s":20` and does not contain `(~`. An empty status renders `driver: idle\n` and nothing else.
- `test/queue/ops.test.ts` and `test/queue/status.test.ts` use `makeProject` and `fakeClock`. A depth-1 queued entry with no classed duration has `position` 1, `batch_id` `projected-<id>`, and `eta_s` 1080. `listRuns` is unchanged and `listOpen` is unchanged across `queueStatus`. Three queued entries while `BATCH_ENABLED` is false have ids `projected-<each entry id>` and ETAs 1080, 2160, and 3240. Two entries in one `batches.open` row share `batch-<id>` and the same `eta_s`; a queued entry behind them has `projected-<its id>` and a larger count. Seeding classed durations 10000 and 30000 ms makes one live entry report 20. A null-class closed row does not change that. A second read after `fakeClock.advance` returns the same `eta_s`. `queueWait` for a queued PR returns pending with the same three integer values as status and no human string. `queueWait` for `merged`, `bounced`, `failed`, and `dequeued` stays the current object. Update the S5 pending `deepEqual`, which today omits `batch_id` and `eta_s`. Leave the S7 dequeued `deepEqual` and the merged `deepEqual` exact. An empty store returns `entries: []`, `queue: []`, `driver.state: "idle"`, and `incident: null`.
- `test/cli/queue.test.ts` expects the depth-1 status text to contain `batch_id=projected-`, `position=1`, and `eta_s=1080 (~18m)`. Update the anchored `#2 queued` match. The `--json` object carries integer `eta_s` and no `(~`. `queue wait` with and without `--json` prints one compact JSON line with `eta_s` and `batch_id` and without `(~`. A merged status row and a merged wait line still have no `eta_s`. An empty queue prints `driver: idle` and no entry row.
- `test/queue/batch-replay.test.ts` S11 records `qaDispatches`, `setupMs`, and `ciMs` for the solo arm, the serial arm, and the overlap arm, and asserts the table in the replay decision plus overlap ≥ 3× solo.

## Sign-off

Approved `ux.md` @5fb3938 and `mockups/` are the pictures. QA matches those frames on a throwaway project store. No GitHub token, model CLI, test account, or service.

Seed `<temp>/.maestro/maestro.db` through the project store, the same way `test/queue/status.test.ts` inserts entries. Set `HOME` and `MAESTRO_HOME` inside that temp directory. `BATCH_ENABLED` stays false; do not flip it for sign-off. Each unclaimed entry's projected id is `projected-<that entry's id>`. A claimed batch is an inserted `batches.open` row, not a live multi-PR claim. The frames' entry ids (8, 12, 13, 31, 32) and batch id 17 are illustrative. Sign-off uses whatever ids the insert assigns and checks the tokens, not those exact numbers, except where a fixture sets them.

Scenarios the plan has to make reachable, one per approved frame:

- `mockups/status-depth-1-fallback.txt`. One queued entry, no batch row, no classed duration, config omits `merge_queue`. Text ends `position=1  eta_s=1080 (~18m)` with `batch_id=projected-<entry id>`. `--json` has integer `eta_s` 1080 and no `(~`. `maestro queue wait --pr <n> --for 0` prints one compact JSON line with the same integers and no hint. No qa run is inserted by the read.
- `mockups/status-empty.txt`. No entries. Text is `driver: idle` and no row. JSON has empty `entries` and `queue`, `lock` null, `driver.state` `idle`, and `incident` null.
- `mockups/status-claimed-and-projected.txt`. Closed classed durations 10000 ms and 30000 ms, so the median is 20 seconds and the fallback is unused. One open batch with a merging member and a queued member: both `batch-<rowid>`, shared `eta_s` 20, text `(~20s)`, the merging row still showing `(i of n)` before `position=`. Two queued entries behind them: `projected-<each id>`, positions one greater each, `eta_s` 40 `(~40s)` and 60 `(~1m)`.
- `mockups/wait-pending-active-batch.txt` and `mockups/wait-pending-projected.txt`. `--for 0` on the merging PR and on the first projected PR. Each stdout line parses as the pending object for that status row: integer `eta_s`, `batch_id`, `position`, and no human string. A second poll without a store change returns the same `eta_s`.
- `mockups/wait-merged-unchanged.txt`. After the entry is `merged`, wait returns `entry_id`, `pr`, `state`, and `merge_sha` only.
- A dead driver with one queued entry. The driver line keeps the resume sentence, and the row still ends with `position=1  eta_s=1080 (~18m)` when no classed duration exists.
- The depth-1 store with `eta_fallback_s: 10` in the throwaway `.maestro/config.yml`. `eta_s` is 10 and the text hint is `(~10s)`.

Reset by deleting the temp directory. The real home `leases.db` is outside that directory. After status and the for-0 wait, the throwaway home has no `merge_queue_batches` table. Stubs are the seeded rows. The replay's 3× check is an automated test, not a manual sign-off session.

## Out of scope

- Persisting `merge-queue:solo`, on the entry or anywhere else. The read model treats every unclaimed entry as not solo. F2's claim path remains the place that reads the label, once the batch-enabled release turns the window up.
- Changing `BATCH_ENABLED`, `claimNext`, `claimBatch`, `mergeBatch`, or the F5 overlap schedule.
- A migration, a prune of `merge_queue_batches`, a new index, or any write to `leases.db`.
- Subtracting the active batch's elapsed time, counting `eta_s` down between polls, or storing `eta_s`.
- A human-duration field on JSON, on MCP, or on the wait line. The hint exists only in `maestro queue status` text.
- Closing a mismatch-stopped batch so it acquires a `duration_ms`. F5 and F8 own that row.
- Adding `eta_s`, `batch_id`, `position`, or `pending` to terminal `merge_queue_wait` results.
- Editing `docs/setup.md`, `src/config/schema.ts`, or `plugin/skills/merge-queue/SKILL.md`. F12 already documents the knob. F11 owns the skill.
- A live merges-per-hour observation. The replay remains the acceptance measurement.

## Criterion coverage

| Criterion | Test |
| --- | --- |
| A classed close stores claim-to-close wall time, the row is not a lease sample, and the retained set is the newest 20 | Existing `closeEmpty` and `closeTerminal` writers stay. `test/store/batches.test.ts` reads `recentDurations(20)`, keeps the 21st row on disk, drops null `qa_class`, and shows the leases file has no batch table. The wall interval `at - claimed_at` is the writer already at `src/store/sqlite.ts:963-967` and `1007-1017`. |
| ETA is the rolling median times the inclusive unfinished count, with no elapsed subtraction and no countdown between polls | `test/queue/eta.test.ts` pins odd, even, and 0 ms medians and the head count of 1. `test/queue/ops.test.ts` advances `fakeClock` and reads the same `eta_s` from status and from wait. |
| No retained classed duration uses `eta_fallback_s` | `test/queue/eta.test.ts` and the depth-1 ops case. A config of 10 is the sign-off knob check; an omitted block stays 1080 via the loaded schema. |
| A non-terminal status entry has batch id, queue position, and `eta_s`. Text appends `position=<n>  eta_s=<seconds> (~<human>)`. JSON has the integer only. A projected id is `projected-<headEntryId>` and may change until claim; a claimed id is `batch-<rowid>` | `test/queue/render.test.ts` for the suffix and `formatEtaHint`. `test/queue/ops.test.ts` and `test/queue/status.test.ts` for three `projected-<entry id>` values, a shared claimed id, and `position()` including a bounced `-1` on status only. `mockups/status-claimed-and-projected.txt` and `mockups/status-depth-1-fallback.txt` are the frames. |
| Pending wait gains batch id and integer `eta_s` and no human hint. Terminal wait results stay as they are. An empty queue is idle with no rows | `test/queue/ops.test.ts`: pending matches status integers; `merged`, `bounced`, `failed`, and `dequeued` deep-equal the current objects; an empty list is idle. `mockups/wait-pending-active-batch.txt`, `mockups/wait-pending-projected.txt`, `mockups/wait-merged-unchanged.txt`, and `mockups/status-empty.txt` are the frames. |
| Depth 1 still matches Outcome 4. The new fields are store reads | `queueStatus` on one queued entry leaves `listRuns` and `listOpen` unchanged and does not call `prMerge`. The drain files are not edited. |
| The Outcome 1 replay records qa-dispatch count, setup time included, and CI time included for serial and for the overlap schedule, and overlap is at least 3× solo | Extend `test/queue/batch-replay.test.ts` S11 with the table in the replay decision. |

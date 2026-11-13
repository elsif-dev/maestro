# Batch size and solo fallback
**Status:** Approved
**Feature:** F2 Batch size and solo fallback (#241)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@c28f3684c1b3bd3f345004511d57520be7de5d60
**User-visible:** no — the live drain still claims one PR, and this feature adds no screen, status field, label write, CLI flag, or skill text. Operators see no batch until the batch-enabled release.

Verified in this checkout: `QueueEntry` (`src/store/store.ts:123`) has no label field. `mergeQueue.list` returns non-terminal rows ordered by `enqueued_at`, then `id` (`src/store/store.ts:281`, `src/store/sqlite.ts:732-734`). Non-terminal includes `bounced`; `TERMINAL` is only `merged`, `failed`, and `dequeued` (`src/queue/queue.ts:13`). `claimNext` (`src/queue/queue.ts:62-71`) returns null while any entry is `integrating`, `testing`, `reviewing`, or `merging`, otherwise claims the first `queued` row, and returns null when that row's worktree is outside the run allowlist. `queueNext` (`src/queue/ops.ts:79-91`) is the drain's claim and calls that function. `mirror` and `reconcile` (`src/queue/labels.ts`) add and remove only `merge-queue` and `merge-queue:on-deck`. `prClient(...).labels(pr)` (`src/pr/github-pr.ts:208-210`) is the per-PR label read. F12 (#238, commit `efd0709`) already stores `merge_queue.batch_size` (integer 1–8, default 4) and `eta_fallback_s` (integer at least 1, default 1080) in `src/config/schema.ts`, keeps `version` at literal `1`, and covers load behavior in `test/config/load.test.ts`. There is no window, batch, or flag in `src/queue/` yet. The approved PRD text is commit `c28f368` and is not in this worktree. Choices below that are not already in the code are decisions.

## Decisions

### Compute the batch-enabled window in `src/queue/window.ts`

Add a pure function `computeWindow(queued, batchSize, isSolo)`. `queued` is the caller-supplied FIFO sequence of entries already restricted to `state === "queued"` in `mergeQueue.list` order. The function does not sort, does not read the store, and does not inspect `branch`, worktree path, or any docs marker. It walks from the front and builds a new array:

- Stop before considering another entry once the result length has reached `batchSize`.
- If `isSolo(entry)` is true and the result is still empty, the result is that one entry, then stop. A solo head is a window of one.
- If `isSolo(entry)` is true and the result already has members, stop without including that entry and without reading anything after it.
- Otherwise append the entry.

When that FIFO prefix contains no solo label, the length is `min(batchSize, queued.length)`. A solo head yields length 1. Otherwise the length is `min(batchSize, the number of queued entries before the first solo)`. Nothing after a solo moves into the gap. `batchSize` is the integer already loaded from `merge_queue.batch_size`; this function does not repeat the 1–8 schema check and does not read config. It has no verdict, red-count, or history argument, so a red cannot shrink it and a green cannot grow it past `batchSize`. `isSolo` is called only on entries the walk inspects: not on entries past `batchSize`, and not on entries behind a solo.

`hasSoloLabel(labels)` is true only when the list contains the exact string `merge-queue:solo`. `merge-queue`, `merge-queue:on-deck`, and a longer name are not that label. The module exports that string as `SOLO_LABEL`.

Rejected: folding the window into `claimNext`, skipping a docs-only PR, or shrinking `batchSize` after a red. Also rejected: a window that opens the database or calls GitHub itself.

### Hold the shipped window at one with `BATCH_ENABLED`

Export `const BATCH_ENABLED = false` from the same module. Export `effectiveWindow(queued, batchSize, isSolo)`. While the constant is false, that function returns `queued.slice(0, 1)` and does not call `isSolo` or `computeWindow`. For a non-empty queue its length is 1, whether `batchSize` is 4 or 8 and whether the head is solo. An empty queue returns an empty array. While the constant is true, `effectiveWindow` returns `computeWindow(...)`. The constant is source, not a config key, not `process.env`, and not a function argument. It becomes `true` only in the batch-enabled release: the one build that contains F3, F4, F5, F6, F7, F8, and F11 together. F10, F12, and F13 are already in that build and do not turn the window up on their own. No release sets the constant while omitting bisect (F6), reviewer removal (F7), or recovery (F8). Tests of the enabled math call `computeWindow` directly. Tests do not assign the constant.

Rejected: a `merge_queue` flag, an environment variable, or an `enabled` parameter that could turn a partial build's window up.

### Leave the live drain on today's `claimNext`

`queueNext` keeps calling `claimNext(ctx.store, ctx.now(), lock.run_allowlist ?? [])`. Neither function gains a `batchSize` parameter, and neither calls `effectiveWindow`. A stored `batch_size` of 4 or 8 does not change the claim. While any entry is active, the next call still returns null. The allowlist null and the compare-and-swap null stay as they are. This feature does not call `effectiveWindow` from the drain and does not loop `claimNext`. A multi-entry membership is F3, inside the batch-enabled release, not a second claim in F2.

Rejected: teaching `claimNext` to read `merge_queue.batch_size` in this feature. A config value would then start a multi-PR claim before bisect, reviewer removal, and recovery exist.

### Resolve `merge-queue:solo` with an injected lookup

`computeWindow` takes `isSolo` from the caller. The batch-enabled caller builds it from the existing `labels(pr)` read: `isSolo(entry)` is `hasSoloLabel` of that PR's labels. F2 does not call `labels` from `queueNext` or `claimNext`. A synchronous lookup is enough because the pure function does no I/O. The caller awaits `labels(pr)` in FIFO order, stops once the window has closed, and passes a function that throws if asked for a PR it did not read. An empty list means the read succeeded and the PR is not solo. A thrown or skipped read must not be turned into an empty list.

This feature's queue code never adds or removes `merge-queue:solo`. `definitions` in `src/queue/labels.ts` stays the two queue labels. `mirror` and `reconcile` stay structurally the same; a new test locks the preservation in.

Rejected: copying the label onto `QueueEntry` at enqueue. The row would miss a label applied later and would need a migration. Also rejected: making `mirror` own `merge-queue:solo`, which would add or strip a label the queue is forbidden to write.

### Do not migrate, extend the entry, or edit the skill

No entry in `src/store/migrations.ts`. No new `QueueEntry` field. No edit to `plugin/skills/merge-queue/SKILL.md`, `docs/setup.md`, or the F12 schema. The PRD sentence that F2 stores and validates `merge_queue.batch_size` is that landed schema plus the load tests below; this feature does not open `src/config/schema.ts`. F11 writes the batch procedure into the skill. F14 documents that a person or a controller applies `merge-queue:solo`. F9 reads `batch_size` and `eta_fallback_s` for ETA. This module does not compute an ETA, a stack, a bisect, or a merge. `eta_fallback_s` stays loaded and unused here.

Rejected: an F2 migration for a solo bit, or a skill paragraph that tells the worker to take several PRs before F6, F7, and F8 exist.

## Reuse

- F12's `MergeQueueConfig` and `MergeQueueConfigSchema` (`src/config/schema.ts:45`, `src/config/schema.ts:244-250`) and the load tests in `test/config/load.test.ts`. Add a version assertion there. Do not re-state the bounds in `window.ts`.
- `claimNext` and `queueNext`, unchanged, including the active-entry guard, the allowlist check, and the compare-and-swap.
- `mergeQueue.list` order as the caller's FIFO input. The window function does not reimplement that query.
- `prClient(...).labels` as the only label read the later caller may use. `LabelClient` in `src/queue/labels.ts` already includes `labels`.
- The recording `LabelClient` in `test/queue/labels.test.ts` (`recordingClient`). Extend it. Do not add a second fake.
- `mirror` and `reconcile` as they stand. Their desired set and removal set are only `merge-queue` and `merge-queue:on-deck`.

No existing queue type represents a window. The new module is the first one.

## Interfaces

`src/queue/window.ts` is erasable TypeScript: no `enum`, `namespace`, or parameter properties. Relative imports, if any, end in `.ts`. It imports no module. It does not read `process.env`, `Config`, or the store. No new package.

```ts
export const SOLO_LABEL = "merge-queue:solo";
export const BATCH_ENABLED = false;

export function hasSoloLabel(labels: readonly string[]): boolean;

export function computeWindow<T>(
  queued: readonly T[],
  batchSize: number,
  isSolo: (entry: T) => boolean,
): readonly T[];

export function effectiveWindow<T>(
  queued: readonly T[],
  batchSize: number,
  isSolo: (entry: T) => boolean,
): readonly T[];
```

Invariants:

- `computeWindow` returns a new array and does not mutate `queued`. Order is the input order.
- A solo entry is included only as a one-entry window when it is the first inspected entry. It is never a later member.
- Entries behind the first solo are absent, including other non-solo entries.
- Result length never exceeds `batchSize`. Depth 1 returns that one entry when it is queued.
- `effectiveWindow` while `BATCH_ENABLED` is false has length `min(1, queued.length)` and does not call `isSolo`.
- The caller passes only `queued` rows, in list order. `bounced` and active rows stay out of this argument. `claimNext` still refuses to claim while any row is active; the window function does not replace that guard.
- `batchSize` is the loaded integer 1 through 8. The function is not a second validator.
- No migration, no schema edit, and no change to `queueNext`'s return shape (`{ entry, warnings }` with one `QueueEntry` or null).

The label lookup the batch-enabled caller injects:

```ts
const isSolo = (entry: { pr: number }) => hasSoloLabel(labelsFor(entry.pr));
```

`labelsFor` is filled from `await prClient.labels(entry.pr)` (`src/pr/github-pr.ts:208-210`). It throws for a PR that was not read. This feature does not add that call to the drain.

## Data flow

1. Config load, unchanged, yields `merge_queue.batch_size` and `merge_queue.eta_fallback_s`. A file that omits `merge_queue` still loads version 1 with defaults 4 and 1080. F2 does not read `eta_fallback_s`.
2. The drain calls `queueNext`, which calls `claimNext` once. One queued entry becomes `integrating`, or the call returns null. The knob is not an input.
3. `computeWindow` and `effectiveWindow` are available to tests and to the later batch-enabled drain. This feature's drain does not call them. While `BATCH_ENABLED` is false, `effectiveWindow` selects at most the FIFO head.
4. F2 leaves `claimNext` as the one-entry claim. The batch-enabled release is the first build that may use the window for membership. F3 owns that membership. The injected lookup for that release is the `isSolo` argument above: `labels(pr)` in FIFO order, stopping when the window closes.
5. `mirror` and `reconcile` keep writing only the two queue labels after claim, update, dequeue, and stale-label repair. `merge-queue:solo` is left on the PR.

## Failure handling

- `isSolo` throws inside `computeWindow`: the exception propagates. There is no partial window and no default of "not solo".
- `effectiveWindow` while `BATCH_ENABLED` is false does not call `isSolo`. A failing label read cannot change this build's claim.
- A caller that did not read labels must throw from `labelsFor`. Returning `[]` for an unread PR would mark a migration PR batchable. An actual `labels` result of `[]` is "not solo".
- `labels(pr)` failures stay outside this feature's drain. `mirror`'s existing warning path still runs only for `merge-queue` and `merge-queue:on-deck`. A failed `labels` read inside `mirror` still removes only those two names, so it does not delete `merge-queue:solo`.
- `claimNext` still returns null when an entry is active, when the oldest queued worktree is outside the allowlist, or when the compare-and-swap loses. Those nulls stay null. F2 does not retry them into a wider window.
- Config values outside the schema never reach the window. Load still fails closed with the existing `ConfigError` for `batch_size` below 1 or above 8, a non-integer, and `eta_fallback_s` below 1.

## Risks

- **Early flag flip.** `claimNext` has no width argument, and the drain does not call `effectiveWindow`, so setting `BATCH_ENABLED` alone does not claim a second PR. Looping `claimNext`, or calling `effectiveWindow` from the drain after turning the constant on, would admit a multi-PR window before bisect (F6), reviewer removal (F7), and recovery (F8) exist. The constant stays false. Only the batch-enabled release, the build that contains F3 through F8 and F11 together, sets it to true.
- **Queued filter.** `list` includes `bounced` and active rows. A caller that passes that raw list would treat a bounced head as a member. The contract is the `queued` filter. `claimNext` remains the component that skips non-queued rows and blocks on an active row.
- **Label snapshot.** Solo state is whatever `labels(pr)` returns at the moment the future caller asks. It is not stored on the entry, so enqueue cannot freeze it. This build never asks, so a solo label does not change which single PR `claimNext` takes.
- **One-page label read.** F2 reuses `labels` as written. It does not add pagination. A solo label absent from that response would look like "not solo" once a later build starts reading. That is a property of the existing client, left as it is.
- **Shared recording fake.** `recordingClient` keeps one label array for every PR number. Preservation tests should drive one PR per client, or assert call arguments, so a second PR cannot make a removed solo look intact.
- **Unused ETA knob.** `eta_fallback_s` is on the loaded config and has no reader in this feature. F9 owns the median and the fallback. Wiring it here would show an ETA the PRD assigns to status and wait, which this feature does not change.

Assumption tests belong in `test/queue/window.test.ts` unless named elsewhere: input order kept when PR numbers are not sorted; `isSolo` not called past `batchSize` or past a solo; a throwing `isSolo` on `effectiveWindow` still returns the head; a throwing `isSolo` on `computeWindow` rejects; `hasSoloLabel` is exact; the same arguments after a stand-in red still return a full window; `BATCH_ENABLED === false`.

## Criterion coverage

Write these tests first. Run them with `npm run test:file -- <files>`. None of them call GitHub or a model CLI.

| Criterion | Test |
| --- | --- |
| Omitted `merge_queue` loads `batch_size` 4 and `eta_fallback_s` 1080; both are integers; `batch_size` below 1 or above 8, and `eta_fallback_s` below 1, are config errors; version stays 1 | Existing `test/config/load.test.ts` cases "merge queue config defaults and accepts valid bounds" and "merge queue config rejects invalid values and unknown keys". Add `version === 1` on the omitted file and on a file that sets `batch_size`. Do not add a second copy of the bound matrix. |
| Knob N with no solo in the FIFO prefix yields `min(N, queued count)`, with no growth past N and no shrink after a red | `test/queue/window.test.ts` on `computeWindow` for N of 1, 4, and 8, including a longer queue than N and a repeat call with the same arguments. |
| `batch_size` 4 or 8 with more than one PR queued still claims exactly one entry through `claimNext` | `test/queue/ops.test.ts`: two in-allowlist queued entries, `ctx.cfg.merge_queue.batch_size` set to 4 and again to 8, one `queueNext`, one `integrating` entry, the other still `queued`. Seed both PR numbers in the existing fake `gh` so `mirror` stays local. A further `queueNext` returns null while that entry is active. |
| A `merge-queue:solo` PR is a window of one, and the queue does not add or remove that label. `mirror` and `reconcile` still manage only the two queue labels | `test/queue/window.test.ts` for a solo head. `test/queue/labels.test.ts`: start `recordingClient` with `merge-queue:solo` plus the queue labels; after `mirror` and after `reconcile`, no `ensureLabel`, `addLabels`, or `removeLabel` argument is `merge-queue:solo`, and a following `labels` read still contains it. Assert call arguments. The fake's one shared label array must not be asked to track two PR numbers. |
| A later solo stops the window. Entries behind it are not pulled forward | `test/queue/window.test.ts`: batchable, batchable, solo, batchable, with N 4 or 8, returns only the two leading entries. |
| An effective window of 1, including depth 1, a solo head, and this build, keeps today's one-entry claim | `effectiveWindow` length is 1 in `test/queue/window.test.ts` for those three inputs while `BATCH_ENABLED` is false. The claim test above is the drain. Outcome 4 stays the current merge-queue skill: one integration, one qa, one reviewer in parallel with that qa, and one `pr_merge`, with no second dispatched run and no extra CI wait. This feature does not edit that skill and adds no qa timing test. |
| A docs-only PR with no solo label is eligible for the window like any other PR. There is no qa skip and no ride-along | `test/queue/window.test.ts`: an entry whose branch or worktree path looks like docs, with `isSolo` false, is inside a multi-entry window. The module has no docs parameter, no qa-skip, and no ride-along path. |

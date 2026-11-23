# Batch ETA in status and wait
**Status:** Approved
**Feature:** F9 Batch ETA in status and wait (#248)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@01b857789c5965551eed7485433c57142c8504a4
**Architecture:** .maestro/docs/features/merge-queue-batching/F9-batch-eta-in-status-and-wait/architecture.md@2fa1d8304d8565dbf8f57e2378bc61ae3551038f

## Flows

### Controller polls merge_queue_wait while pending
A feature controller calls MCP `merge_queue_wait` or `maestro queue wait --pr N [--for S] [--json]`. While the latest entry for that PR is `queued`, `integrating`, `testing`, `reviewing`, or `merging`, the result stays pending. The object keeps `entry_id`, `pr`, `pending: true`, `state`, and `position`, and adds `batch_id` and integer `eta_s`. Those three values match `merge_queue_status` for the same snapshot. Members of one claimed batch share `batch_id` (`batch-<rowid>`) and `eta_s`. Each still has its own `position`. An entry with no open batch row uses `projected-<headEntryId>`. This build keeps `BATCH_ENABLED` false, so each unclaimed entry is its own window and the head id is that entry's id. A projected id may change until claim. After claim the id is `batch-<rowid>` and stays stable.

`--for 0` returns immediately. A positive `--for` blocks until the entry is terminal or the deadline, then returns the same pending object if the entry is still open. There is no spinner and no partial line. Repeating the call does not count `eta_s` down. Moving the clock leaves `eta_s` unchanged while the stored durations and the unfinished-batch count stay the same. The CLI writes one `JSON.stringify` line with or without `--json`. That line is the JSON object, so it keeps integer `eta_s` and does not add a human duration. See PRD F9 and Outcome 5.

### Operator reads maestro queue status
`maestro queue status` prints the current driver line, then one row per entry in FIFO order (`enqueued_at`, then `id`). The row keeps today's label, detail, `batch_id` column, and `(i of n)` progress. A non-terminal row then appends `position=<n>  eta_s=<seconds> (~<human>)`. `maestro queue status --json` and MCP `merge_queue_status` return the status object: `entries` and `queue` are the same array, plus `lock`, `driver`, and `incident`. Each non-terminal element includes `position`, `batch_id`, and integer `eta_s`. Terminal elements do not gain those fields. JSON has no human-duration string. See PRD F9 and Outcome 5.

A depth-1 queue with no retained classed duration and an omitted `merge_queue` block shows one live row: `position=1`, `batch_id=projected-<entry id>`, `eta_s=1080`, text `(~18m)`. The read does not start qa or CI. An empty queue has no rows. The driver line is `driver: idle`, and `entries` and `queue` are empty arrays.

### Terminal wait results stay unchanged
When the latest entry is `merged`, wait returns `entry_id`, `pr`, `state`, and `merge_sha` only. `bounced` still returns `reason` and `next_step`. `failed` still returns `reason`. `dequeued` stays `entry_id`, `pr`, and `state`. None of those objects gain `pending`, `position`, `batch_id`, or `eta_s`. The same omission applies to terminal rows on status. See PRD F9 and Outcome 5.

### Failure and recovery
A PR with no queue entry throws the existing usage error `no merge queue entry for pr N` and returns no ETA object. If listing entries or reading durations throws, status and wait propagate that error and do not reuse an older ETA. A dead driver keeps today's line, `driver: dead (no driver); fix the cause, then run merge_queue_resume (maestro queue resume)`. Non-terminal rows on that status still show position, batch id, `eta_s`, and the human duration. Wait's optional `driver` object is unchanged and is not a substitute for `eta_s`.

## Screens and states

Identifiers, pids, and timestamps are illustrative. The claimed-batch frame uses two retained classed durations, 10000 ms and 30000 ms, so the median is 20000 ms and the 1080 s fallback is unused. `eta_s` is that median, in seconds, times the inclusive unfinished-batch count, rounded once. Text above each JSON block is the stdout of `renderQueueStatus`. The `--json` and wait blocks are the same objects the CLI writes as one `JSON.stringify` line, broken across lines so the fields can be read. `versions/` holds a byte-identical copy of each frame.

| Screen/state | Contents | Mockup |
| --- | --- | --- |
| Status, claimed batch and projected entries | Driver running. PR 482 is merging in `batch-17` (`1 of 2`) at position 1. PR 483 is queued in the same batch at position 2. Both have `eta_s` 20 (`~20s`). PR 490 and PR 491 are unclaimed, `projected-31` and `projected-32`, positions 3 and 4, `eta_s` 40 (`~40s`) and 60 (`~1m`). | `mockups/status-claimed-and-projected.txt` |
| Status, depth 1, no stored duration | One queued PR, no batch row, no classed duration, config omits `merge_queue`. `position=1`, `batch_id=projected-8`, `eta_s=1080` (`~18m`). | `mockups/status-depth-1-fallback.txt` |
| Wait pending, active-batch member | Poll `--for 0` for PR 482. Pending object matches that status row: `batch-17`, position 1, `eta_s` 20. | `mockups/wait-pending-active-batch.txt` |
| Wait pending, projected entry | Poll `--for 0` for PR 490. Pending object matches that status row: `projected-31`, position 3, `eta_s` 40. | `mockups/wait-pending-projected.txt` |
| Wait merged, unchanged | Later poll for PR 482 after merge. Object is `entry_id`, `pr`, `state`, `merge_sha` only. | `mockups/wait-merged-unchanged.txt` |
| Empty queue | No entries. `driver: idle`. Empty `entries` and `queue`. No ETA. | `mockups/status-empty.txt` |

## Accessibility

- Plain text is the primary status representation. State, batch id, position, and ETA are words or `key=value` tokens. Nothing is conveyed by colour. These frames contain no ANSI colour.
- Status text prints `eta_s` as an integer and, in the same token group, a human reading in parentheses: `eta_s=1080 (~18m)`. The `~` means the figure is the coarse median, or the fallback, times the inclusive unfinished-batch count. It does not count down.
- Human reading of integer seconds `eta_s`: `0` is `~0s`. Otherwise split into hours, minutes, and seconds, drop zero units, and join the rest with single spaces (`~20s`, `~1m`, `~1m 30s`, `~18m`, `~1h`, `~1h 1m`, `~1h 1s`, `~1h 1m 1s`).
- JSON for status, for `--json`, for MCP, and for the wait line keeps integer `eta_s` and does not include the human string. Wait has no second prose formatter.
- `batch-` versus `projected-` is spelled in the id. Position stays a number, including `-1` on a bounced status row. That row is not a pending wait result.
- Rows stay in FIFO order. Do not truncate batch ids or `merge_sha`. Copying the line preserves the tokens.
- There are no interactive controls on these surfaces.

## Assumptions

- The human parentheses are status text only. They sit after the integer `eta_s` token the renderer appends. They are not a new JSON field.
- Illustrative entry ids are 12, 13, 31, 32, and 8. The batch row id is 17. PR numbers are 482, 483, 490, 491, and 2.
- `queue` in the status object is the same array as `entries`. These frames have no terminal status row. The merged wait frame is the terminal contract.
- A bounced status row is not drawn. Its `position` is `-1`, and its `eta_s` follows the live sequence: the shared count when that open batch still has a live member, otherwise 0. Wait does not return it as pending.

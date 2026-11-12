# `waiting_lease` visibility for explicit-tool requests in `status`/`wait`
**Status:** Approved
**Feature:** F7 `waiting_lease` visibility for explicit-tool requests in `status`/`wait` (#192)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@1611527

## Flows

### Worker explicit acquire queues
A worker calls F5 `lease_acquire` for a heavy command. If the result is `queued`, the worker does not start that command; it retains the `lease_id` and polls `lease_poll`. For a hosted run's latest launched attempt, the next `status` observation overlays `status: "waiting_lease"` and adds the F1 fields `lease_position`, `lease_wait_s`, and `lease_waiter: "live"`. Position is machine-wide, in F6 queue order. In unfiltered status, the same snapshot also appears in `machine.queue`; filtered status remains a `StatusRow[]`. See PRD F7 criteria 1 and 3; examples: `mockups/worker-waiting.html`, `mockups/multi-row-head.html`.

### Poll while lease wait is open
A controller polls `wait` for the run while the matching explicit row remains queued. The id remains in `pending`; there is no report, stuck result, or timeout caused by the lease wait. `wait` does not add a status field; callers use `status` for the overlay. The deadline is extended/accounted by the runner and wait path per architecture, but that accounting is not exposed as a live countdown in `wait`. `status.lease_wait_s` is the elapsed time of the current outstanding wait; `lease_wait_ms` is cumulative accounting and is not an additional live status field. See `mockups/wait-pending.html`.

### Grant ends the overlay
When `lease_poll` returns `granted`, the explicit row is no longer queued. The next status shows the persisted run status, normally `running`, and omits the live lease wait fields. The explicit lease remains represented in `machine.holders` until release. The worker runs the command once and releases it after completion. See `mockups/granted.html`.

### Cancel, expiry, release, or reclaim
When a queued row is cancelled, expires, or is reclaimed, the owner sees the terminal receipt from `lease_poll`. On the next status/wait observation, that row no longer contributes to the overlay: the run returns to its persisted status, normally `running`. Status and wait do not copy the receipt or conclude the run. If another queued explicit row for the same run and attempt remains, the overlay remains using that row set. See `mockups/terminal-receipt.html`.

### Multiple rows and exceptional owners/statuses
For multiple matching queued explicit rows on one run/attempt, use the earliest enqueued row's elapsed wait and the head row's machine-wide position, consistent with F6 ordering. Rows owned by a controller (`run_id: null`) have no matching run overlay; they remain in `machine.queue` and are visible to their owner through `lease_poll`. If a matching hosted run is already `input_required`, preserve that status and its open questions while attaching the lease fields. See `mockups/multi-row-head.html`, `mockups/controller-row.html`, and `mockups/input-required.html`.

## Screens and states

- Worker explicit row queued; filtered status overlay and matching F6 machine queue entry: `mockups/worker-waiting.html`.
- Wait poll while explicit wait remains open, with unchanged pending shape and no live deadline countdown: `mockups/wait-pending.html`.
- Grant observed; overlay disappears, persisted status is running and lease is now a holder: `mockups/granted.html`.
- Cancelled, expired, and reclaimed poll receipts; status returns to persisted status after the queued row leaves: `mockups/terminal-receipt.html`.
- Multiple queued explicit rows for one run; position comes from head and elapsed wait from earliest current enqueue time: `mockups/multi-row-head.html`.
- Controller-owned queued row with null run identity; machine summary and owner poll only: `mockups/controller-row.html`.
- `input_required` run retains its status and questions while showing matching lease wait fields: `mockups/input-required.html`.

## Accessibility

CLI and MCP consumers receive stable field names and explicit state values. `waiting_lease`, `queued`, `granted`, `cancelled`, `expired`, and `reclaimed` are conveyed in text/JSON; no meaning depends on color or icons. Keep `lease_position` machine-wide and `lease_wait_s` in seconds clear in surrounding CLI guidance. Preserve null run/attempt identifiers for controller rows. JSON examples use semantic headings and wrapped preformatted blocks so they remain readable in narrow views and by assistive technologies. Do not conflate lease receipt state with run status, or elapsed queued wait with cumulative `lease_wait_ms`.

## Assumptions and open questions

- The architecture's read-only overlay is authoritative: status/wait do not consume receipts or mutate lease rows. `lease_poll` is the owner-facing receipt surface.
- A queued row past its `wait_until` can remain visible until a write transaction performs expiry; status/wait do not trigger cleanup.
- The architecture says a live queued explicit row overlays running/pending, while `input_required` retains its stored status and gains lease fields. This is documented as specified; no mismatch found.
- The brief asks about deadline extension visibility. Per architecture there is no live deadline/countdown field in `wait`; the deadline pause is internal accounting. Confirm whether a future status surface should expose remaining deadline, since current contract intentionally does not.

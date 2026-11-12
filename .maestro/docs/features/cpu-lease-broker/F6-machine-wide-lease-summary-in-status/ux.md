# Machine-wide lease summary in `status`
**Status:** Approved
**Feature:** F6 Machine-wide lease summary in `status` (#191)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@15216bf310b5b55fa053b62f83fa5708ea01031f

## Flows

### Unfiltered status on an idle machine
An operator or agent runs `maestro status` (or invokes MCP `status` without ids and without `active: true`). The result is one JSON object: `runs` contains the existing per-run rows, and `machine` summarizes leases across every checkout sharing this user's Maestro home. If `leases.db` does not exist, return empty `holders` and `queue` without creating the file or reporting an error. Always include `load`: readings are numbers or `null`; bytes stay bytes and load/threshold are numeric host load units. An empty run list is valid. See [PRD F6](../../../prd/2026-11-07-cpu-lease-broker.md#f6-machine-wide-lease-summary-in-status).

### Contention and priority order
When a machine has one live holder, two prefix waiters, and a controller-owned explicit waiter, `holders` contains the granted row and `queue` lists all three in F4 order: priority descending, enqueue time ascending, then lease row id ascending (the internal row id is not exposed). Controller-owned explicit rows can have `run_id: null` and `attempt_n: null`. Each live queued row has a contiguous 1-based `position`. Preserve schema names such as `run_id`, `attempt_n`, `rss_bytes`, `enqueued_at`, and `granted_at`; times are Unix epoch milliseconds, while `rss_bytes` and `freeMemBytes` are bytes. `holder_pid` is the recorded PID, while `state` communicates liveness. This is a snapshot, not an admission promise; it may become stale immediately.

### Dead lease rows alongside live rows
A dead granted or queued database row remains visible in its original group with `state: "released"`. It does not count as a holder or waiter. A released queue row has no `position`; live waiter positions remain contiguous and follow F4 ordering. A read never reclaims or deletes rows. The next admission or waiter poll performs cleanup.

### Probe values unavailable or overridden
If readings are unavailable, retain `load1`, `freeMemBytes`, and/or `cores` as `null`; do not display unknown as zero. Without an override and unknown cores, show `threshold: null` and `thresholdSource: "unavailable"`. With `MAESTRO_LEASE_CAPACITY`, show that numeric threshold and `thresholdSource: "override"` even if cores are unavailable. `auto` identifies the `0.9 × cores` threshold. The values describe the calling process's loaded config and one probe sample; they do not imply another process uses the same override or represent a grant decision.

### Lease database unreadable
If an existing database cannot be opened, validated, or read, preserve `runs` and the independently sampled `machine.load`, return empty lease groups, and include a concise `machine.error` with the path. The whole `status` call still succeeds. Do not present the empty groups as proof that the machine has no leases. Recovery is operator-led: inspect the named path and restore read access or a supported database, then run status again. No cleanup occurs during status.

### Filtered status remains an array
`maestro status <id>`, `maestro status <id>...`, MCP status with ids, and `status --active` retain the existing `StatusRow[]` shape. No machine summary is requested for these calls. In particular, scripts that index the result as an array continue to work when they filter. Unfiltered scripts must move to `result.runs` and can read machine-wide data at `result.machine`.

## Screens and states

The CLI and MCP tool have no text renderer: these screens are JSON examples with the same field names and outer shapes callers receive. Each mockup is a standalone HTML page using semantic headings, paragraphs, and `pre`/`code` blocks.

- Idle machine, absent database, and empty runs (`mockups/idle-no-database.html`): successful unfiltered object with empty groups and valid load readings.
- Live holder plus two prefix waiters and one controller explicit waiter (`mockups/contention-priority.html`): field names, byte units, epoch milliseconds, live queue positions, and explicit row with nullable run identity plus `command_key`.
- Dead holder and waiter alongside live leases (`mockups/released-rows.html`): released rows stay visible but do not consume capacity or positions.
- Null readings and override provenance (`mockups/probe-unavailable-override.html`): unavailable threshold and a separate override example.
- Unreadable database with runs preserved (`mockups/database-error.html`): summary-local error and recovery guidance.
- Filtered status compatibility (`mockups/filtered-array.html`): status by id and active filter remain arrays with existing row fields.

## Accessibility

JSON key names and explicit values carry meaning; no state depends on color, icons, visual position, or a text table. The HTML examples use a document language, a unique title, a single main landmark, ordered heading levels, and readable code blocks with wrapping for narrow viewports. The terminal/MCP response is machine-readable and can be consumed by screen readers through the caller's JSON viewer. Keep `null`, `released`, `queued`, and `granted` explicit. Do not conflate `holder_pid` with liveness. Label units in surrounding prose: `rss_bytes` and `freeMemBytes` are bytes; `enqueued_at` and `granted_at` are Unix epoch milliseconds; `load1` and `threshold` are load values; `position` is 1-based. A `machine.error` must remain text and include its database path. `command_key` appears only when the selected lease row has a non-null value (typically an explicit row); omit it from prefix rows and older schemas without the column. Never show `owner_key`, `proof`, `holder_start`, or `boot_id` in status output or mockups.

## Open questions

- None block the UX. Architecture assumptions to confirm during implementation: the displayed threshold uses the calling process's loaded override, and lease/probe observations are allowed to be moments apart. The architecture already records both assumptions. The summary contract is intentionally a breaking change only for unfiltered status; checked-in consumers and setup documentation should be reviewed during build.

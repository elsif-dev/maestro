# End-to-end lease path for host-side heavy commands
**Status:** Approved
**Feature:** F1 End-to-end lease path for host-side heavy commands (#186)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@2051c66

## Flows

### Entry and dispatch
A run whose host prefix is admitted immediately follows the existing dispatch flow. Detached CLI and MCP dispatch output remains unchanged when admission grants immediately or no lease is needed. When detached admission queues the run, extend the existing object without removing or renaming fields: `{ "run_id": "<id>", "status": "waiting_lease", "lease_position": <n> }`. `lease_position` is a 1-based position among live queued rows in the machine-wide queue. Do not print a stderr notice. Attached dispatch continues to report through `wait`; a still queued run appears in `pending` as usual.

### Observe and continue waiting
`maestro status <id>` and MCP `status` are JSON-only. The existing report object gains, only while `status` is `waiting_lease`:

- `lease_wait_s`: number; elapsed open wait, rounded to tenths like `duration_s`.
- `lease_position`: number; 1-based position among live queued rows in queue order. The queue is machine-wide.
- `lease_waiter`: `"live"` or `"dead"`; dead means row missing or holder fails liveness check.
- `lease_error`: string on lease DB read failure; omit `lease_position` and `lease_waiter` in this case. The run is still returned and elapsed wait is still shown.

A status read does not restart a waiter. Consumers use field names and values to communicate state, without color or an extra text table.

`maestro wait <id> --for <seconds>` keeps the run in `pending`; it does not return a report or mark the run timed out/never-started solely because it is queued. JSON remains `{ "reports": [], "pending": ["<id>"], "questions": [], "tasks": [] }` when nothing else wakes the wait. Existing CLI exit code remains pending (3). MCP returns the same object; progress can say `<n> run(s) still going`. A later `wait` restarts queue monitoring if it detects a missing/dead waiter.

On grant, the lease wait is accumulated separately. The run deadline begins at grant time, and `duration_s` excludes lease wait. At a terminal report, `lease_wait_s` follows `duration_s` in the report keys. The ongoing waiting fields (`lease_position`, `lease_waiter`, `lease_error`) disappear after leaving `waiting_lease`; accumulated `lease_wait_s` remains in the final report.

### Cancel while queued
`maestro stop <id>` concludes the queued run immediately as stopped, removes its queue entry and signals its waiter if live. JSON uses existing `{ "stopped": ["<id>"], "unknown": [], "already_ended": [] }`. A later status/wait reflects `stopped`, never `waiting_lease`.

### Maximum wait reached
When configured maximum wait expires, the waiter concludes the run with exact result and stop reason `lease wait exceeded` and status `error` (not `timeout`). The final report carries `lease_wait_s`, with `duration_s` excluding this wait. The result text is `lease wait exceeded`.

### Fail-closed database open
These failures occur while opening/validating the shared lease database, before `insertRun`. No run row exists and dispatch throws. CLI writes the exact message to stderr and exits with its existing configuration/usage failure code (2); it emits no success JSON. MCP returns the same message as a tool error. `<db>` below resolves to `$MAESTRO_HOME/.maestro/leases.db`, or `$HOME/.maestro/leases.db` when `MAESTRO_HOME` is unset; if neither is set it resolves under `homedir()/.maestro/leases.db`.

These strings are the UX spec the build must match, substituting the discovered value/path in angle-bracket placeholders:

- Newer version: `maestro: lease database <db> has format version <found>, newer than supported version 1; upgrade Maestro before retrying.`
- Partial version-0 database that already has a lease table: `maestro: lease database <db> has an incomplete version-0 format; preserve or move the file, then restore a supported lease database before retrying.`
- Boot id unreadable: `maestro: cannot read the system boot id while opening lease database <db>; restore access to /proc/sys/kernel/random/boot_id and retry.`
- Non-local or unclassifiable mount: `maestro: lease database <db> is on a non-local or unverified filesystem (<type>); move MAESTRO_HOME to a local filesystem and retry.` Use `<type>` as the detected mount type or `unknown` when `/proc/mounts` cannot be read/classified.

### Busy admission failure
Busy beyond the 5-second retry budget happens during admission after `insertRun`. Unlike open failures above, a run row exists: dispatch concludes it with status `error` and `stop_reason` `lease busy`. CLI emits the normal terminal report JSON; MCP returns the normal report. For any human-readable tool error/diagnostic, the exact cause/action text is `maestro: lease database <db> remained busy beyond the 5s retry budget; inspect for another active Maestro process, then retry dispatch.` This must not say no run was queued. A single busy poll for a queued waiter is transient: it logs the error and retries until grant, stop, or max wait.

## Screens and states

- Queued detached dispatch response (`mockups/dispatch-queued.html`): existing `run_id` plus `status` and `lease_position`; no stderr notice.
- Waiting status JSON (`mockups/status-waiting.html`): exact architecture fields and DB error variant; no text table.
- Wait remains pending (`mockups/wait-pending.html`): JSON response with id under `pending`.
- Stop queued run (`mockups/stop-queued.html`): cancellation result JSON.
- Maximum wait concluded (`mockups/max-wait-error.html`): `error`, exact result and separate durations.
- Fail-closed errors (`mockups/admission-errors.html`): exact messages for newer version, partial version 0, unreadable boot id, and non-local/unverified mount; busy-after-insert outcome is shown separately.
- Granted and terminal report timing (`mockups/granted-terminal.html`): deadline begins on grant; `duration_s` excludes queue time and terminal `lease_wait_s` retains it.

## Accessibility

JSON values and keys explicitly communicate each state and cause; no status depends on color, icons, or layout. Keep `waiting_lease` distinct from terminal status, label queue position as machine-wide, and keep lease wait separate from run duration. Error messages name the cause and a next action. For status failures, include the lease DB path when relevant so operators can locate the shared file.

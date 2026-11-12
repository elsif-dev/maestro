# Machine-wide lease summary in `status`
**Status:** Approved
**Feature:** F6 Machine-wide lease summary in `status` (#191)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@15216bf310b5b55fa053b62f83fa5708ea01031f
**User-visible:** yes — unfiltered CLI and MCP `status` gain a machine-wide summary and change from an array to an object.

The approved F6 [ux.md](ux.md) at `d44975b` defines the JSON presentation, including an explicit waiter alongside prefix waiters. F1's and F2's UX documents still govern the existing per-run waiting fields and probe behavior. Sign-off needs a throwaway `MAESTRO_HOME`, two throwaway checkouts sharing that home, and host-prefix commands such as `sleep` to create one holder and competing waiters. Set `MAESTRO_LEASE_CAPACITY` consistently in every participating Maestro process to make contention reproducible. Automated sign-off uses fake `HostProbe` readings, fake process identities, and a temporary lease database to cover load, dead rows, absent database, and read failures; after F5 integration, include one controller-owned explicit waiter with null run identity. No accounts, external services, model CLI, daemon, or feature flag are needed. Reset by stopping the throwaway runs and removing the throwaway home; an ordinary status read never performs cleanup.

## Decisions

### Change only the unfiltered response envelope

`status` with no ids and `active !== true` returns `{ runs: StatusRow[], machine: MachineSummary }`. `status <id>`, `status <id>...`, and `status --active` keep the exact `StatusRow[]` result. An explicit empty `ids: []` is unfiltered when `active` is absent or false. Use the same decision in shared `src/dispatch/status.ts`, so `src/cli/main.ts` and `src/mcp/tools.ts` serialize the same result; update the MCP tool description and CLI help for discoverability. Filtered scripts can keep indexing the array; unfiltered scripts use `result.runs` and `result.machine`. The existing row builder continues to produce the `runs` array, including per-run `waiting_lease` fields, with no changes to its row shape or its unknown-id error.

Verified: `status` currently returns `StatusRow[]`; CLI passes positional ids and `active`, and MCP passes optional ids and `active`. `src/` has no other direct production caller of this function. Tests call it with ids or `active`; plugin/skill and `docs/setup.md` searches found examples of `maestro status` but no checked-in array parser. Architectural assumption: external scripts may parse the unfiltered JSON array. Document the breaking envelope and show `runs` access, including an empty `{ runs: [], machine: ... }` example. Search all checked-in skill/plugin consumers again during build and update any unfiltered array indexing found there. `docs/setup.md` must explain the new unfiltered object, filtered array behavior, field meanings, missing readings, and summary errors. It should retain the existing per-run waiting guidance.

Rejected: changing every `status` call to an object, or adding a separate `lease status` command. The chosen contract preserves filtered callers and fulfills the PRD's single-command visibility requirement.

### Read a consistent lease snapshot without reclaim

Export one read-only reader from `src/lease/db.ts`. Resolve the path with `leaseDbPath(ctx.env, homedir)` and check for a missing file before opening it; absence yields empty holders and queue and creates no directory or file. For an existing file, open SQLite with `new DatabaseSync(path, { readOnly: true })`, check the supported `user_version` and table presence without invoking `connection()`, `run()`, `prepare()`, `BEGIN IMMEDIATE`, WAL pragmas, `reclaim()`, or `promote()`. Do not use `immutable=1`: it can miss fresh WAL frames. SQLite may create or touch `-wal`/`-shm` sidecars while reading an existing WAL database; that is permitted. Reuse the shared `db.ts` version constant/check so the reader accepts the versions supported by the integrated broker, including F5's version 2 after it lands; do not hardcode version 1 in the summary reader. Inspect the lease table's columns and select only those present, so a supported v1 database without `command_key` remains readable. Read rows in one short read transaction/snapshot and close in `finally`. Reuse the private `rows()` ordering and the `alive()` predicate behind `classify()`. A read must not call `classify()` separately for each row because its current implementation uses the write-capable `run()` path and would give inconsistent snapshots. Read only active rows from `lease`; ignore F5's `explicit_receipt` table. Do not project or return `owner_key`, `proof`, `holder_start`, or `boot_id`.

Classify each raw `granted` or `queued` row against one boot-id reading and `(holder_pid, holder_start)`. Live granted rows have `state: "granted"`; live queued rows have `state: "queued"`. A dead row remains in the snapshot as `state: "released"` under its original holders or queue group, so operators can see it was observed but not counted as held or waiting. Assign contiguous 1-based positions only to live queued rows after sorting by priority descending, enqueue time ascending, and lease row id ascending, exactly F4's order. The row id is an internal tie-breaker and is not exposed. Released queue rows have no position. The reader never deletes them; the next admission or waiter poll owns reclamation. A failed boot-id or process-start read is a summary read error rather than a claim that all processes died.

Verified in this worktree: F1's `connection()` creates files and starts `BEGIN IMMEDIATE`; `rows()` already orders by `priority DESC, enqueued_at ASC, id ASC`; `alive()` checks PID start token and boot id; `reclaim()` runs on admission/poll; `classify()` currently uses `run()`. The current lease schema has `commands` JSON, `width`, `rss_bytes`, `granted_at`, `holder_pid`, and `kind` (default `prefix`); F4 persists priority. F5's still-draft architecture on #190 proposes version 2 with `kind: 'prefix' | 'explicit'`, `owner_key`, `command_key`, nullable `run_id`/`attempt_n` for controller explicit rows, and `explicit_receipt`. This is an integration assumption until that branch lands. Verified by the architect review `20261110T202033-architect-6d4d93`: a `readOnly: true` SQLite open of an existing WAL database can create persistent `-wal`/`-shm` sidecars, while `immutable=1` can miss fresh WAL frames. The user chose to allow sidecars. Confirm that lease rows and the main `leases.db` content remain unchanged and that a missing database still creates nothing.

Rejected: calling `openLease`, `classify()` per row, or reclaiming as part of status. Those paths can write and would make a read mutate broker state.

### Report raw load and the effective threshold with provenance

Read `HostProbe` once for the unfiltered call through F2's `readSnapshot`, obtaining `load1`, `freeMemBytes`, and `cores` as numbers or `null`. Use F2's `effectiveThreshold(ctx.cfg.leaseCapacity, cores)` to report `threshold` and `thresholdSource: "override" | "auto" | "unavailable"`. The configured `MAESTRO_LEASE_CAPACITY` wins even if cores are unknown; otherwise the auto value is `0.9 * cores`, or `null` when cores are unknown. A valid zero reading stays zero. The load values are observations, not a new admission decision or a promised atomic snapshot with SQLite; do not add a second probe formula. The effective threshold reflects this caller's loaded config, so different participating processes with inconsistent env settings can display different threshold values for the same database.

Verified: F2's `HostProbe`, `readSnapshot`, and `effectiveThreshold` already normalize missing, invalid, or thrown readings and calculate the configured threshold. The loaded `ctx.cfg.leaseCapacity` comes from the positive-integer environment parser. Architectural assumption: reporting the local process's effective threshold is useful even when another process used a different override; sign-off should set the override consistently.

Rejected: duplicating probe parsing in `status.ts`, or treating an unknown reading as zero in display. F2 only uses zero as an admission fallback for unknown load; the displayed observation should remain `null`.

### Keep lease summary failures local to the summary

If lease path resolution, open, version check, read, or close fails, return `machine.error` with a concise database diagnostic including the path. Keep the already built `runs` array and the independently sampled `load`. Use empty holders and queue when the database is missing, without an error. For an existing but unreadable/corrupt/newer-format file, leave holders and queue empty and set the error; do not guess their state. The operator-facing guidance is to inspect the named path, restore read access or a supported database, and run status again. Do not imply the empty groups prove there are no leases, and do not attempt cleanup during status. Filtered status keeps its current per-run `lease_error` behavior and does not request the summary. The error is observable to CLI/MCP callers, while the status call itself succeeds.

Rejected: failing the whole status request or silently reporting an unreadable database as an empty healthy queue. Both hide useful run status or broker health.

## Reuse

- F1's lease file path, shared version support, schema, private row ordering and liveness predicate, and F4's persisted priority. The new reader shares those helpers but has its own read-only connection lifecycle; it projects F5's optional `command_key` only when the column exists.
- F2's `HostProbe`, `readSnapshot`, `effectiveThreshold`, and existing `LeaseDeps` injection in status tests.
- The current `StatusRow` builder and CLI/MCP serialization; only the unfiltered outer envelope changes.
- `test/dispatch/status.test.ts`, `test/dispatch/lease-wait.test.ts`, and lease DB fixtures for meaningful fake-probe, ordering, liveness, no-write, and error cases.

## Interfaces

```ts
type LeaseSummaryRow = {
  run_id: string | null; attempt_n: number | null; checkout: string;
  commands: { kind: string; command: string }[];
  command_key?: string;
  width: number; rss_bytes: number; holder_pid: number;
  state: "granted" | "queued" | "released";
  kind?: string; priority: number; enqueued_at: number;
  granted_at: number | null; position?: number;
};
type MachineSummary = {
  holders: LeaseSummaryRow[];
  queue: LeaseSummaryRow[];
  load: {
    load1: number | null; freeMemBytes: number | null; cores: number | null;
    threshold: number | null;
    thresholdSource: "override" | "auto" | "unavailable";
  };
  error?: string;
};
type StatusResult = StatusRow[] | { runs: StatusRow[]; machine: MachineSummary };

function readLeaseSummary(path: string, deps: LeaseDeps):
  Pick<MachineSummary, "holders" | "queue">;
function status(ctx: Ctx, o: { ids?: string[]; active?: boolean }): StatusResult;
```

The reader can return a typed result/error instead of throwing if that matches the existing lease style; `status` owns the stable `machine.error` projection. `kind` is emitted when the column exists, including today's `prefix` and F5's proposed `explicit`, without adding a schema or F5 lifecycle dependency in F6. Prefix and worker explicit rows have non-null `run_id`/`attempt_n`; controller explicit rows have both null. Show `command_key` only when a selected row has a non-null value, normally an F5 explicit row; omit it for v1 and prefix rows. `commands` remains an array because one prefix lease can cover several sequential commands. `rss_bytes` and `freeMemBytes` are bytes; `enqueued_at` and `granted_at` are Unix epoch milliseconds; `load1` and `threshold` are numeric load units; `position` is 1-based. `granted_at` is `null` for a queued row. `holder_pid` is the recorded holder identity, not proof of liveness; `state` supplies that interpretation. Never project `owner_key`, `proof`, `holder_start`, or `boot_id` into CLI/MCP output or mockups. Invariants: every row is in exactly one group according to its stored state; a released row consumes no capacity or queue position; queue positions are contiguous among live queued rows; status never changes lease rows or the main `leases.db` content, never creates `leases.db` or its directory when absent, and never takes a write lock or runs reclaim/promote. SQLite may create or touch `-wal`/`-shm` sidecars when reading an existing WAL database. F6 adds no migration; F5 owns its v2 migration.

## Data flow

1. CLI or MCP parses filters and calls `status`. Shared logic builds existing run rows from the project store.
2. If ids are present or `active` is true, return the array immediately. This keeps the current filtered contract and per-run liveness/error fields.
3. Otherwise read a short, read-only lease snapshot from the machine-wide database. Project checkout filtering does not apply: other checkouts under the same `MAESTRO_HOME` must appear. Classify liveness, group original granted and queued rows, and assign live queue positions in F4 order.
4. Independently sample F2's probe once and derive threshold/source from the loaded override or cores. Assemble `{ runs, machine }`. The probe and database observations may be moments apart; status never uses them to grant a lease.
5. CLI emits this value as JSON; MCP returns the same value through its guarded tool. Update `docs/setup.md` with unfiltered and filtered examples, the changed outer shape, units, field visibility, and the approved error recovery wording.

## Failure handling

- Missing `leases.db`: `holders: []`, `queue: []`, no error; do not open SQLite, create the parent directory, main DB, or sidecars. Probe and threshold still appear. Test absent home and absent file beneath an existing home.
- Invalid or thrown probe values: use `null` for that field. With unknown cores and no override, use `threshold: null` and `thresholdSource: "unavailable"`; with an override, show the override. A probe failure does not erase lease rows or become a database error.
- DB open/read/version or liveness failure: return empty lease groups and `machine.error`, retain `runs` and `load`, and do not take a write lock, change lease rows or main DB content, or reclaim. Reading an existing WAL database may create or touch sidecars even when the read fails. A database version newer than the shared broker code supports fails closed. Test supported v1 and integrated v2 layouts, plus a genuinely unreadable or malformed DB with injectable IO where necessary.
- Concurrent admission/release after the SQLite snapshot can make the displayed summary stale immediately. The read is observational; no retry or lock held across probe sampling is required.

## Risks

- The unfiltered response is a breaking change for scripts expecting a top-level array. Limit the change to unfiltered calls, update checked-in consumers/docs, and explicitly announce the `runs` path in setup documentation and MCP description.
- A read-only SQLite open on an existing WAL database can create or touch persistent `-wal`/`-shm` sidecars. This is allowed by the user decision; tests compare lease row contents and the main `leases.db` content/mtime, and require that an absent database and directory stay absent. Sidecar writes may still fail on a read-only directory; report that read failure as `machine.error`. Do not use `immutable=1` to avoid sidecars, since it can omit fresh WAL frames, and never fall back to F1's write path.
- A dead row can remain visible as `released` until admission/poll reclaims it. Its presence must not inflate holder counts or live queue positions. Test a dead higher-priority waiter ahead of live waiters.
- F5 #190's draft changes the lease file to v2 and adds nullable controller identity, `command_key`, and private `owner_key` plus receipts. Whichever of F5/F6 lands second must rebase onto the first, use the integrated shared version constant and schema, and retest v1/v2 reads, redaction, and explicit row presentation. F6 must not add F5's migration or query receipts. F3 #188 may change sizing while its sibling branch edits `status.ts` and `cli/main.ts`; keep edits to the response wrapper and reader projection, then review the merged diff.

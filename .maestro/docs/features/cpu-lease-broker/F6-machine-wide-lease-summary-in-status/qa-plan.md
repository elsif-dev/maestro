# QA Plan: Machine-wide lease summary in `status`
**Status:** Approved
**Feature:** F6 Machine-wide lease summary in `status` (#191)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@15216bf

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | An unfiltered status call returns `{ runs, machine }`; `machine` contains holders, queue and load. Explicit empty ids with inactive filtering use this shape too. | AC1 | automated | n | `test/dispatch/status.test.ts` — unfiltered status returns machine summary envelope |
| S2 | Filtered status by one or more ids, and `--active`, preserve the existing `StatusRow[]` shape and do not request the machine summary. | AC1 | automated | n | `test/dispatch/status.test.ts` — id and active filters return arrays |
| S3 | Machine summary includes live holders and live waiters ordered by F4 priority descending, enqueue time ascending, then row id; live queue positions are contiguous and 1-based. Explicit-kind rows expose `command_key` with `run_id: null`, while private owner/proof/liveness fields never appear. Use a v2-shaped fixture if F5 has not landed. | AC1 | automated | n | `test/dispatch/status.test.ts` — F4 queue order, positions, and explicit lease projection |
| S4 | Dead granted rows and dead waiters are represented as `released`; released waiters have no position. Reading status leaves lease rows and main `leases.db` content unchanged and does not reclaim rows; SQLite may create or touch `-wal`/`-shm` sidecars when opening an existing WAL database. | AC2 | automated | n | `test/dispatch/status.test.ts` — dead leases are reported without reclaim or main database mutation |
| S5 | When `leases.db` is absent, summary groups are empty and status does not create the database, its parent directory, or SQLite sidecars. | AC1 | automated | n | `test/dispatch/status.test.ts` — missing lease database is an empty read with no file creation |
| S6 | Probe snapshots retain null readings. The load summary reports threshold provenance as `override`, `auto`, or `unavailable`, including an override when cores are unknown. | AC1 | automated | n | `test/dispatch/status.test.ts` — null probe readings and threshold source projection |
| S7 | An unreadable, corrupt, or newer-version lease database sets `machine.error`, while already built `runs` and independently sampled load remain present; lease groups are empty and status itself remains available. | AC1 | automated | n | `test/dispatch/status.test.ts` — lease read errors preserve runs and load |
| S8 | CLI and MCP unfiltered status expose equivalent machine summaries, and both filtered paths preserve the array contract. | AC1 | automated | n | `test/cli/cli.test.ts` — CLI status envelope and filters; `test/mcp/server.test.ts` — MCP status parity and filters |
| S9 | With a throwaway home shared by two checkouts and real host-prefix `sleep` holders/waiters, CLI status shows the machine-wide holder, F4-ordered queue, queue positions, current load/memory and threshold source; per-run status remains filtered. | F6 | manual | y | Follow S9 sign-off steps; compare unfiltered and filtered CLI JSON against the seeded runs |

## Risk areas

- **Read-only integrity:** status must not reclaim dead rows, promote waiters, or change lease rows or main `leases.db` content. SQLite may create or touch `-wal`/`-shm` sidecars when reading an existing WAL database. A missing database must still create no database file, parent directory, or sidecars.
- **Liveness interpretation:** dead holders and waiters remain visible as released, without consuming capacity or positions. A failed liveness probe is a summary error, not evidence that every holder is dead.
- **Stable output contract:** only unfiltered calls return the object; id and active filters stay arrays. CLI and MCP must share the same projection. Never expose `owner_key`, `proof`, `holder_start`, or `boot_id`.
- **Ordering and explicit rows:** queue order must match F4 exactly, with contiguous positions only for live queued rows. v1 databases may lack `command_key`; supported v2 explicit rows may have null run identity.
- **Probe and database independence:** null readings stay null, threshold source matches the effective configured threshold, and a lease database error must not erase run rows or the separately collected load snapshot.
- **Manual contention:** use two throwaway checkouts under one `MAESTRO_HOME`, and set `MAESTRO_LEASE_CAPACITY` consistently for every process so real sleeps reliably create a holder and competing waiters. Never start model workers.

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|
| S9 | none (CLI) | Run the setup command. In `/tmp/maestro-f6-signoff/checkout-a`, run `MAESTRO_HOME=/tmp/maestro-f6-signoff/home MAESTRO_LEASE_CAPACITY=1 maestro dispatch docs --setup --detach --brief-text 'lease signoff'` once; pass if it returns a run id and holds the only capacity slot during its 120-second setup sleep. In `/tmp/maestro-f6-signoff/checkout-b`, run that exact command twice; pass if both return run ids and wait. From either checkout, run `MAESTRO_HOME=/tmp/maestro-f6-signoff/home MAESTRO_LEASE_CAPACITY=1 maestro status`; pass if output is `{runs, machine}`, shows the checkout-a holder and both checkout-b waiters in the queue with contiguous positions, and includes load, memory, threshold and source. Run `MAESTRO_HOME=/tmp/maestro-f6-signoff/home MAESTRO_LEASE_CAPACITY=1 maestro status <id>` for a returned id; pass if output remains an array with no `machine`. Kill the holder's `sleep` process with `kill -9` (or stop the holder), then rerun unfiltered status; pass if its row is `released`, or is gone after a waiter's poll reclaims it. Stop all three runs during the 120-second sleep; pass if no model worker starts. | none | Two throwaway checkouts, shared private home, three `sleep` setup runs; no model CLI |

### Seed data and fixtures

No external seed records. Automated tests use a temporary lease database with fake process identities and a fake `HostProbe`; cover live/dead holders and waiters, F4 ties, null readings, threshold source variants, missing/unreadable/newer databases, and a v2-shaped explicit row if F5 is not integrated. CLI sign-off creates three disposable sleep runs across two checkouts.

### Accounts

No accounts or external login. Login is `none` for all scenarios.

### Flags and config

Use only the throwaway `MAESTRO_HOME`. Set `MAESTRO_LEASE_CAPACITY=1` in every CLI process for S9; automated cases inject config and probe values. No feature flag is required.

### Services

No web service or port is used. S9 is CLI-only (`URL: none (CLI)`); no `maestro ports` entry is required.

### Stubs and reset

Automated tests stub `HostProbe` and process identity and use temp databases. For S9, stop every seeded run, then remove only `/tmp/maestro-f6-signoff`. Do not use the real user home or start a model CLI.

### Setup command

`node --input-type=module -e 'import { mkdirSync, writeFileSync } from "node:fs"; const root = "/tmp/maestro-f6-signoff"; for (const name of ["home", "checkout-a", "checkout-b"]) mkdirSync(`${root}/${name}/.maestro`, { recursive: true, mode: 0o700 }); for (const name of ["checkout-a", "checkout-b"]) { writeFileSync(`${root}/${name}/.maestro/config.yml`, "workflow:\n  setup_command: sleep 120\n"); writeFileSync(`${root}/${name}/README.md`, "Maestro F6 sign-off checkout\n"); } console.log(root);'`

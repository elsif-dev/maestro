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
| S9 | With a throwaway home shared by two checkouts, a sign-off script grants one prefix holder through `admit` with a stub host probe and a real `sleep` pid, then one real `dispatch docs --setup` waiter queues in each checkout. CLI status shows that holder, the F4-ordered queue and positions, and the real load, memory, and threshold source. Filtered status stays an array. Killing the sleep shows `released`, then a waiter poll reclaims the row. | F6 | manual | y | Follow S9 sign-off steps; compare unfiltered and filtered CLI JSON against the seeded holder and the two dispatched runs |

## Risk areas

- **Read-only integrity:** status must not reclaim dead rows, promote waiters, or change lease rows or main `leases.db` content. SQLite may create or touch `-wal`/`-shm` sidecars when reading an existing WAL database. A missing database must still create no database file, parent directory, or sidecars.
- **Liveness interpretation:** dead holders and waiters remain visible as released, without consuming capacity or positions. A failed liveness probe is a summary error, not evidence that every holder is dead.
- **Stable output contract:** only unfiltered calls return the object; id and active filters stay arrays. CLI and MCP must share the same projection. Never expose `owner_key`, `proof`, `holder_start`, or `boot_id`.
- **Ordering and explicit rows:** queue order must match F4 exactly, with contiguous positions only for live queued rows. v1 databases may lack `command_key`; supported v2 explicit rows may have null run identity.
- **Probe and database independence:** null readings stay null, threshold source matches the effective configured threshold, and a lease database error must not erase run rows or the separately collected load snapshot.
- **Manual contention:** seed the single holder before either dispatch, under one throwaway `MAESTRO_HOME`, with `MAESTRO_LEASE_CAPACITY=1` on every CLI process. The holder's width 1 fills that capacity, so later real requests queue even when host load is low. Do not raise capacity. The holder script must not call `admit` while a waiter is already queued, because its stub would promote that waiter. Never start model workers, and never point `MAESTRO_HOME` at the real home.

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|
| S9 | none (CLI) | From the worktree root, run `bash scripts/signoff/f6-lease-setup.sh`. Then run `export MAESTRO_HOME=/tmp/maestro-f6-signoff/home MAESTRO_LEASE_CAPACITY=1`. Run `node <worktree>/scripts/signoff/f6-lease-holder.ts`. Pass if it prints one sleep pid for run `f6-signoff-holder`. In `/tmp/maestro-f6-signoff/checkout-a`, run `node <worktree>/src/cli/bin.ts status`. Pass if the output is `{runs, machine}` with `runs` empty, exactly one granted holder (that pid, checkout-a, run id `f6-signoff-holder`), and an empty queue. In checkout-a, run `node <worktree>/src/cli/bin.ts dispatch docs --setup --detach --brief-text 'lease signoff'` once. Pass if it returns a run id. Run `node <worktree>/src/cli/bin.ts status` there. Pass if that run is queued at position 1. In `/tmp/maestro-f6-signoff/checkout-b`, run `node <worktree>/src/cli/bin.ts dispatch docs --setup --detach --brief-text 'lease signoff'` once. Pass if it returns a run id. Run `node <worktree>/src/cli/bin.ts status` there. Pass if the queue is exactly those two live rows at positions 1 then 2 (both priority 0, checkout-a then checkout-b), `runs` contains only checkout-b's run, `machine.holders` still shows the checkout-a sleep, and load, memory, threshold 1, and thresholdSource `override` are present. In checkout-a, run `node <worktree>/src/cli/bin.ts status`. Pass if `runs` contains only checkout-a's waiter. In the owning checkout, run `node <worktree>/src/cli/bin.ts status <id>` for one returned run id. Pass if the output is an array with no `machine`. Rerun `node <worktree>/scripts/signoff/f6-lease-holder.ts`. Pass if it exits non-zero and a following `node <worktree>/src/cli/bin.ts status` shows the same `machine.holders` and `machine.queue`. `kill -STOP` both queue `holder_pid` values, `kill -9` the printed sleep, and run `node <worktree>/src/cli/bin.ts status`. Pass if that holder row is `released` and the two positions are unchanged. `kill -CONT` both waiter pids and run `node <worktree>/src/cli/bin.ts status` within 5 seconds. Pass if the `f6-signoff-holder` row is gone. A waiter may become granted only when real admission allows it; on a busy host both stay queued. If one was promoted, run `node <worktree>/src/cli/bin.ts stop <id>` from its checkout before its 120-second setup sleep ends. Then, from each run's checkout, run `node <worktree>/src/cli/bin.ts stop <id>` for both run ids. Run `node <worktree>/scripts/signoff/f6-lease-holder.ts --stop`. Pass if no model worker started. | none | Two throwaway checkouts, one shared private home, one `sleep 600` process holding a prefix lease created by `admit` with a stub probe, and two real queued docs setup runs; no model CLI |

### Seed data and fixtures

No external seed records. Automated tests use a temporary lease database with fake process identities and a fake `HostProbe`; cover live/dead holders and waiters, F4 ties, null readings, threshold source variants, missing/unreadable/newer databases, and a v2-shaped explicit row if F5 is not integrated. S9's holder is a prefix row in the throwaway `leases.db`, created by the real `admit` API with run id `f6-signoff-holder`. That id is not a project run, so it appears under `machine.holders` and not in `runs`. The two waiters are real detached docs setup runs, one in each checkout.

### Accounts

No accounts or external login. Login is `none` for all scenarios.

### Flags and config

Use only the throwaway `MAESTRO_HOME`. Set `MAESTRO_LEASE_CAPACITY=1` on every S9 CLI process, including both dispatches and every status or stop call. The holder script passes cap 1 into `admit` and does not read a host-load override. Automated cases inject config and probe values. No feature flag is required.

### Services

No web service or port is used. S9 is CLI-only (`URL: none (CLI)`); no `maestro ports` entry is required.

### Stubs and reset

Automated tests stub `HostProbe` and process identity and use temp databases. S9 stubs `HostProbe` only for the holder script's one `admit` call (`load1` 0, 8 GiB free, cap 1). Status, both dispatches, waiter polls, and reclaim use the real probe, real process-start tokens, and the temp `leases.db`. The lease major stays 1. The read-then-admit gap in the holder script is an accepted, narrow TOCTOU race for single-user sign-off. Stop both runs with `node <worktree>/src/cli/bin.ts stop <id>`, run `node <worktree>/scripts/signoff/f6-lease-holder.ts --stop` (exit 0 when `holder.pid` is absent, the pid is gone, or the start token does not match; kill only a live matching pid), then reset only the throwaway tree with `bash scripts/signoff/f6-lease-setup.sh --reset`. That reset calls `node "$repo_root/scripts/signoff/f6-lease-holder.ts" --stop` before deleting the tree. Do not use the real user home or start a model CLI.

### Setup command

`bash scripts/signoff/f6-lease-setup.sh`, then `export MAESTRO_HOME=/tmp/maestro-f6-signoff/home MAESTRO_LEASE_CAPACITY=1`, then `node <worktree>/scripts/signoff/f6-lease-holder.ts` (stop the sleep with `node <worktree>/scripts/signoff/f6-lease-holder.ts --stop`; reset with `bash scripts/signoff/f6-lease-setup.sh --reset`)

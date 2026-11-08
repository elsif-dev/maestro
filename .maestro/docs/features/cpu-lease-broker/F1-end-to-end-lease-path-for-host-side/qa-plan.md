# QA Plan: End-to-end lease path for host-side heavy commands
**Status:** Approved
**Feature:** F1 End-to-end lease path for host-side heavy commands (#186)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@2051c66

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | The broker opens a separate per-user SQLite store, creates its schema only for pristine format v0, stamps the integer version, and never uses project migrations. | AC1 | automated | n | `test/lease/db.test.ts` — pristine store initialization and separate format version |
| S2 | A newer format version and a partial v0 database fail closed before writes or journal-mode changes; unsupported network mounts and unavailable mount information also fail closed. | AC1 | automated | n | `test/lease/db.test.ts` — incompatible format, partial schema, and unclassifiable/network mounts |
| S3 | Lease state directory and database plus `-wal`/`-shm` sidecars have modes 0700/0600, including repair of existing wide modes before SQLite opens. | AC1 | automated | n | `test/lease/db.test.ts` — directory, database, and sidecar permission enforcement |
| S4 | Liveness reclaims a dead holder on changed boot id or reused PID with changed procStart; a dead queued waiter at the queue head is removed and the next live waiter is granted. | AC2 | automated | n | `test/lease/db.test.ts` — boot id, PID reuse, and dead queue head reclamation |
| S5 | Two concurrent admissions with capacity 1 serialize their reservation re-read and insert, so exactly one is granted and the other waits. | AC3 | automated | n | `test/lease/db.test.ts` — concurrent IMMEDIATE admission never overcommits |
| S6 | An immediate lease is decided before `hostAttempt` claims `launched_at`; a contended dispatch persists `waiting_lease` with no hosted attempt or deadline until grant. | F1 | automated | n | `test/dispatch/lease.test.ts` — admission before host and queued run remains unlaunched |
| S7 | When a waiter is granted, `deadline_at` is grant time plus timeout; time spent waiting is recorded as `lease_wait_s` and excluded from `duration_s`. | AC5 | automated | n | `test/dispatch/lease.test.ts` — deadline begins at grant and wait is excluded from duration |
| S8 | A legal finite capacity queues behind granted width, while a request wider than the whole capacity is rejected without inserting a row and reports `lease wider than capacity`. | F1 | automated | n | `test/lease/db.test.ts` — FIFO capacity and wider-than-capacity rejection |
| S9 | `MAESTRO_LEASE_CAPACITY=0` fails config loading with `ConfigError` and CLI exit 2 before opening a lease file. | F1 | automated | n | `test/config/load.test.ts` — lease capacity must be a positive integer |
| S10 | Busy retry covers the complete DB operation and stops at the 5-second elapsed budget; dispatch concludes the existing run as `error`/`lease busy`, spawns no waiter, and emits the approved diagnostic. | F1 | automated | n | `test/lease/db.test.ts` — bounded busy retry; `test/dispatch/lease.test.ts` — busy admission report |
| S11 | A transient busy result during an already queued wait is logged and retried; it does not fail the run before grant, stop, or max wait. | F1 | automated | n | `test/dispatch/lease-wait.test.ts` — transient busy poll keeps waiting |
| S12 | Failure to adopt a grant after holder hand-off prevents prefix spawn and reports `lease lost`; delayed runner adoption after dispatcher hand-off expiry sees the conditionally released grant and also reports `lease lost`. | F1 | automated | n | `test/runner/lease.test.ts` — adoption after hand-off and lost lease prevents spawn |
| S13 | Prefix shell releases on success and command failure; a release command failure exits 127 and does not exec the worker, with runner cleanup remaining safe. | F1 | automated | n | `test/dispatch/prepare.test.ts` — release trap and failed release blocks worker exec |
| S14 | Stopping a queued run signals/removes its waiter and queue row, concludes it as stopped, finishes its worktree, and leaves the current holder untouched. | F1 | automated | n | `test/dispatch/stop.test.ts` — stop waiting_lease run |
| S15 | `lease_max_wait_s` expires from enqueue time, yields result `lease wait exceeded`, and records open wait outside `duration_s`; changing config after enqueue does not move the bound. | F1 | automated | n | `test/dispatch/lease-wait.test.ts` — max wait from enqueue and terminal report |
| S16 | `reusableTestLog` with an empty prefix acquires no lease; with a non-empty setup prefix it leases only setup and releases before worker argv. | AC7 | automated | n | `test/dispatch/launch.test.ts` — reusable test log empty-prefix and setup-prefix cases |
| S17 | A non-empty setup/prepare/test prefix is covered by one lease sized to its widest sequential command and released before `exec` replaces the shell with the worker. | AC6 | automated | n | `test/dispatch/prepare.test.ts` — one lease brackets full prefix and ends before exec |
| S18 | `status` for queued runs matches ux.md exactly: `waiting_lease`, tenths-rounded `lease_wait_s`, 1-based live queue position, `lease_waiter`; a dead/missing waiter omits position, and DB error includes `lease_error` while omitting waiter/position. | F1 | automated | n | `test/dispatch/status.test.ts` — waiting status JSON live, dead, and DB error shapes |
| S19 | Queued detached dispatch returns exactly `run_id`, `status: waiting_lease`, and `lease_position` (plus an existing warning only when applicable), with no stderr notice; immediate dispatch keeps existing JSON. | F1 | automated | n | `test/dispatch/launch.test.ts` — dispatch JSON for immediate and queued lease paths |
| S20 | `wait` leaves a queued run pending without timeout or never-started handling, recovers a dead waiter by ensuring a replacement, and does not make `status` spawn one. | AC4 | automated | n | `test/dispatch/wait.test.ts` — waiting lease pending and waiter recovery |
| S21 | `ask` rejects while the run is waiting or deadline is null; `resume` rejects an unended waiting run and a concluded run resumes through fresh admission without copying the old deadline. | F1 | automated | n | `test/dispatch/lease.test.ts` — ask/resume guard and resumed admission |
| S22 | Manual immediate-grant sign-off reaches a host-side `sleep` setup run without `waiting_lease`, and can be stopped while the prefix runs without starting a model worker. | F1 | manual | y | Follow S22 sign-off steps; confirm pending/running states and stop result |
| S23 | Manual queued sign-off with capacity 1 reaches exact queued dispatch/status/wait JSON, then stopping the queued run removes only its queue entry while the holder remains. | F1 | manual | y | Follow S23 sign-off steps; compare outputs to ux.md and stop A after B |
| S24 | Manual max-wait sign-off with local `lease_max_wait_s` concludes the queued run as `error` with `lease wait exceeded` within the configured bound. | F1 | manual | y | Follow S24 sign-off steps; compare terminal JSON result |

## Risk areas

- **SQLite fail-closed behavior:** format, partial-schema, mount, boot-id, and permission checks must occur before any unsafe read/write or WAL mutation. Automated tests should inject filesystem/mount/proc boundaries and use a temp `MAESTRO_HOME` only.
- **Admission and waiter races:** `BEGIN IMMEDIATE` must serialize capacity reads and inserts; dead queue heads must not block; grant, stop, max-wait, and hand-off must not double-host or retain a stale reservation.
- **Lease lifetime boundary:** release must cover the complete host prefix, including failure paths, and finish before worker `exec`; release failure must prevent `exec`.
- **Clock and deadline accounting:** queue time has its own bound and metric. Verify `deadline_at` starts at grant and `duration_s` excludes lease wait under fake-clock control.
- **User-visible contract:** dispatch, status, wait, stop, and terminal JSON must match approved ux.md wording and field omission rules. Manual terminal checks use the built-in `write` role or `docs` role with `setup: true`; because the run is stopped during `sleep`, no model CLI is launched.

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|
| S22 | none | In a throwaway checkout with `workflow.setup_command: sleep 120`, unset `MAESTRO_LEASE_CAPACITY`; run a detached dispatch with `setup: true` and a `write` or `docs` role. Poll `maestro status <id>` and confirm it moves pending to running without `waiting_lease`; run `maestro stop <id>` while setup sleeps. Pass if stop concludes the run and the worker/model process never starts. | none | `sleep-lease-signoff` checkout; no other runs |
| S23 | none | Set `MAESTRO_LEASE_CAPACITY=1` for every Maestro process. Dispatch A detached with setup enabled and confirm it is running in `sleep`; dispatch B the same way. Confirm B dispatch JSON is `{ "run_id": "<id>", "status": "waiting_lease", "lease_position": 1 }` with no stderr notice; status shows `waiting_lease`, position 1, rising `lease_wait_s`; `maestro wait B --for 2` remains pending without timeout/never_started. Stop B and confirm `{ "stopped": ["<id>"], "unknown": [], "already_ended": [] }`, then status B is stopped while A remains running; stop A. | none | A and B in `sleep-lease-signoff` checkout |
| S24 | none | Set `MAESTRO_LEASE_CAPACITY=1` and `.maestro/config.local.yml` `lease_max_wait_s: 5`. Dispatch A detached with setup enabled and `sleep 120`; dispatch B with setup enabled. Wait for B to conclude. Pass if B's terminal JSON has status `error` and result `lease wait exceeded` within a few seconds of the 5-second bound; stop A. | none | A and B in `sleep-lease-signoff` checkout |

### Seed data and fixtures

No external seed data. Prepare a disposable checkout with `workflow.setup_command: sleep 120`; use two detached runs for queued and max-wait scenarios. Do not use a real worker/model CLI: choose the built-in `write` or `docs` role with `setup: true` and stop before setup exits, so the prefix never reaches `exec` of a worker. Reset by stopping all scenario runs and deleting only the throwaway `MAESTRO_HOME` and checkout.

### Accounts

No accounts or external login; all scenarios use `Login: none`.

### Flags and config

Set `MAESTRO_HOME` to a throwaway directory for every Maestro process so the shared DB is `$MAESTRO_HOME/.maestro/leases.db`. For S23 and S24 set `MAESTRO_LEASE_CAPACITY=1` consistently in each process environment; leave it unset for S22. For S24 only, add `lease_max_wait_s: 5` to `.maestro/config.local.yml` in the disposable checkout. Automated tests use `makeProject`, `ctx.env.HOME` in temp space, fake clock/mux, and injected `fits`.

### Services

None. Scenarios use only the local CLI and a shell `sleep` prefix; no service ports are allocated.

### Stubs and reset

No stubs on the manual path. Automated coverage uses fake clock, fake mux, injected `fits`, temporary project and `MAESTRO_HOME`; tests must never use the real `~/.maestro`, a real model CLI, or a real cmux/herdr session. Stop scenario runs, then remove the marked throwaway home and checkout.

### Setup command

`node --input-type=module -e 'import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path"; const root = mkdtempSync(join(tmpdir(), "maestro-lease-signoff-")); mkdirSync(join(root, "checkout", ".maestro"), { recursive: true }); writeFileSync(join(root, "checkout", ".maestro", "config.yml"), "workflow:\n  setup_command: sleep 120\n"); writeFileSync(join(root, "README"), root); console.log(root);'` (creates a fresh disposable checkout and config; use the printed path as `MAESTRO_HOME` and checkout parent, and remove only that path after stopping runs).

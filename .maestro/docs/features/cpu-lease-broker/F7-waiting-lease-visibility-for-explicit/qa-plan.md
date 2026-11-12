# QA Plan: `waiting_lease` visibility for explicit-tool requests in `status`/`wait`
**Status:** Approved
**Feature:** F7 `waiting_lease` visibility for explicit-tool requests in `status`/`wait` (#192)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@1611527

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | A hosted run with one queued explicit row overlays `running` as `waiting_lease`, with the live marker, machine-wide position, and elapsed seconds from `enqueued_at`; persisted status remains `running`. | AC1 | automated | n | `test/dispatch/status.test.ts` — explicit queued row overlays hosted run with wait fields |
| S2 | Multiple queued explicit rows for one run use the F4-ordered head's position and the earliest current `enqueued_at` for displayed elapsed wait. The union of overlapping rows is accounted once across runner and wait calls; stale snapshots and compare-and-set conflicts add only the unaccounted tail. | F7 | automated | n | `test/lease/explicit-pause.test.ts` — overlapping rows and concurrent accounts count union once |
| S3 | `wait` polled beyond `timeout_s` and 60 seconds while an explicit lease is queued stays pending, creates no report/`never_started`, does not call `ensureWaiter`, and exposes no countdown. Persisted F1 prefix `waiting_lease` continues through its existing path. | AC2 | automated | n | `test/dispatch/lease-wait.test.ts` — explicit lease wait stays pending beyond deadline and never-started threshold |
| S4 | A run whose persisted status is F1 prefix `waiting_lease` keeps the F1 representation and wait path (`ensureWaiter`) even if an explicit row exists; the explicit overlay applies only to hosted runs. | F7 | automated | n | `test/dispatch/status.test.ts` — persisted prefix waiting status is preserved; `test/dispatch/lease-wait.test.ts` — prefix wait continues through ensureWaiter |
| S5 | When the last matching row becomes granted, cancelled, expired, released, or reclaimed, the next status/wait drops `waiting_lease`, `lease_position`, and `lease_waiter` and shows the persisted run status; cumulative `lease_wait_s` remains from the report, and no lease receipt is copied onto the run. If another matching row remains queued, the overlay remains. | AC3 | automated | n | `test/dispatch/status.test.ts` — terminal explicit rows remove overlay; `test/dispatch/lease-wait.test.ts` — cancelled explicit request is no longer pending as a lease wait |
| S6 | A controller-owned explicit row with `run_id: null` does not overlay a run and remains in `machine.queue`; a dead explicit holder receives no overlay or queue position and does not pause wait/deadline handling. | F7 | automated | n | `test/dispatch/status.test.ts` — controller and dead-holder rows do not overlay runs |
| S7 | A persisted `input_required` run keeps its status and `open_questions` while the live explicit lease fields are attached. | F7 | automated | n | `test/dispatch/status.test.ts` — input-required status retains questions with lease fields |
| S8 | A lease snapshot error preserves the persisted status, sets `lease_error`, and does not pause deadline enforcement in wait or runner. | F7 | automated | n | `test/dispatch/status.test.ts` — lease read failure exposes error without overlay; `test/dispatch/lease-wait.test.ts` — snapshot failure leaves deadline enforced |
| S9 | A runner tick with a queued row and an already-past original deadline does not stop the run; it extends `deadline_at` and `lease_wait_ms` before checking the fresh deadline. Once the row leaves, the remaining deadline is enforced. | F7 | automated | n | `test/runner/lease.test.ts` — queued explicit wait extends deadline before timeout check |
| S10 | Finishing flushes the open pause before `buildReport`; `duration_s` excludes accounted lease wait, including the conclude fallback path. | F7 | automated | n | `test/dispatch/lease-wait.test.ts` — finish flush precedes report; `test/runner/lease.test.ts` — runner finish flush excludes wait from duration |
| S11 | The project-store pause migration is appended as the final migration entry without changing prior migration ids or order. | F7 | automated | n | `test/store/migrations.test.ts` — explicit lease pause migration is appended last |
| S12 | CLI and MCP status expose equivalent overlay fields and machine queue position for the same fixture; filtered status remains an array. | F7 | automated | n | `test/cli/cli.test.ts` — explicit wait status projection; `test/mcp/server.test.ts` — explicit wait status parity |
| S13 | With a throwaway home and capacity 1, a real CLI status shows a hosted disposable run as `waiting_lease` while its explicit request is queued; `wait` remains pending past the run's expired deadline; cancelling the request drops the overlay and restores the persisted status. | F7 | manual | y | Follow S13 sign-off steps using the planned `scripts/signoff/f7-explicit-wait.ts` fixture entry point; compare CLI JSON and wait output to the pass conditions below |

## Risk areas

- **Overlay matching:** Match only live queued explicit rows for the latest launched attempt. Controller rows with null `run_id`, stale attempts, concluded runs, granted rows, and dead holders must not produce an overlay.
- **Queue projection:** Use F6's single ordered queue snapshot. Position is the head row's machine-wide position; displayed wait uses the earliest current enqueue time. Multiple requests for the same run pause time over their union, once.
- **Deadline and wait behavior:** Explicit lease waiting must bypass `never_started` and timeout outcomes while a live matching row remains. Snapshot errors and dead holders must not suppress the original deadline. Status/wait remain read-only with respect to lease rows.
- **Accounting races and reports:** Runner and wait compare-and-set accounting must not double count. Finish and conclude must flush before report construction, and `duration_s` must subtract `lease_wait_ms`.
- **Compatibility:** Preserve F1 prefix `waiting_lease`, `input_required` questions, the filtered status array contract, and CLI/MCP parity. Keep the pause migration appended last as sibling migrations land.
- **Manual contention:** Use only the throwaway home, one disposable checkout, and capacity 1 for every CLI process. The planned seed script must seed a live holder and hosted run with a launched `sleep` attempt, then create the queued explicit row through the real F5 service/worker owner path. Never start a model CLI or use the real home.

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|
| S13 | none (CLI) | From the worktree root, set `W=$(pwd)` and export `MAESTRO_HOME=/tmp/maestro-f7-signoff/home` and `MAESTRO_LEASE_CAPACITY=1`. Run `node "$W/scripts/signoff/f7-explicit-wait.ts" seed` (any cwd); the idempotent seed operation resets its throwaway data first, creates one live prefix holder consuming capacity, then prints the disposable run id and queued lease id. Pass if it creates a project run persisted as `running`, with `timeout_s=2`, `deadline_at` already in the past, and a launched attempt whose live pid is a `sleep` process, plus a queued explicit row created through the real F5 service/worker owner path. Then run `cd /tmp/maestro-f7-signoff/checkout`. From that checkout, run `node "$W/src/cli/bin.ts" status <run-id>`. Pass if its row says `waiting_lease`, `lease_waiter: "live"`, and has numeric `lease_position` and `lease_wait_s`, while the stored run remains running. Run `node "$W/src/cli/bin.ts" wait <run-id> --for 5`. Pass if output has the id in `pending`, with no report and no `never_started` or `timeout` result; the command exits with code 3 while the id is pending. Run `node "$W/src/cli/bin.ts" status <run-id>`; pass if it still shows `waiting_lease` and the stored run remains running despite its past deadline. Run `node "$W/scripts/signoff/f7-explicit-wait.ts" cancel <lease-id>`; pass if F5 cancellation succeeds. Run `node "$W/src/cli/bin.ts" status <run-id>`; pass if status is `running`, `lease_position` and `lease_waiter` are absent, and `lease_wait_s` may remain as the cumulative accounted wait. After cancellation, the remaining deadline budget applies, so `wait` may legitimately report `timeout`; do not use that as a failure. Finish by running `node "$W/scripts/signoff/f7-explicit-wait.ts" reset`; pass if it stops only the seeded sleep and removes the throwaway home. Finally run `cd "$W"` to return to the worktree root. | none | Seeded disposable running run with expired two-second deadline, launched live `sleep` attempt, one prefix holder, one queued explicit request; no model CLI or external account |

### Seed data and fixtures

No external records. Automated tests use a fake clock, injected `LeaseDeps` (`procStart`, `bootId`, and `HostProbe`), and temporary `leases.db` plus temporary project stores. The manual fixture is planned as the single entry point `scripts/signoff/f7-explicit-wait.ts`; `seed` must reset first, then seed the hosted run with `timeout_s=2` and `deadline_at` already in the past, create the holder and queued explicit row through the real F5 service/worker owner path, and print generated ids. The entry point must provide `seed`, `cancel <lease-id>`, and `reset` subcommands.

### Accounts

No accounts or external login. Login is `none` for all scenarios.

### Flags and config

Export `MAESTRO_HOME=/tmp/maestro-f7-signoff/home` and `MAESTRO_LEASE_CAPACITY=1` in the shell before running the fixture or any sign-off CLI command. Automated tests inject config and probes. No feature flag is required.

### Services

No web service or port is used. Sign-off is CLI-only (`URL: none (CLI)`); no `maestro ports` entry is needed.

### Stubs and reset

Automated tests stub host load and process identity; they never invoke a model CLI or real cmux/herdr. The manual fixture uses a real `sleep` pid only as a live attempt identity, a seeded prefix lease as the capacity holder, and the real F5 explicit lease service for the queued row. Run `node scripts/signoff/f7-explicit-wait.ts reset`; it must be safe to repeat and scoped to `/tmp/maestro-f7-signoff`.

### Setup command

`W=$(pwd) && export MAESTRO_HOME=/tmp/maestro-f7-signoff/home MAESTRO_LEASE_CAPACITY=1 && node "$W/scripts/signoff/f7-explicit-wait.ts" seed` (run from the worktree root; planned build-stage entry point, with `seed` resetting first and preparing the throwaway home and `/tmp/maestro-f7-signoff/checkout` idempotently)

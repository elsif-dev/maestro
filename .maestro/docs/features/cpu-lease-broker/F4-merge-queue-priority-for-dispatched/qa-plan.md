# QA Plan: Merge-queue priority for dispatched heavy commands
**Status:** Approved
**Feature:** F4 Merge-queue priority for dispatched heavy commands (#189)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@2051c66

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | Only the guarded queue-worker dispatch path assigns priority 1 to a validated `qa` or `reviewer` child; the persisted run and any host-prefix lease row retain it. | AC1 | automated | n | `test/mcp/worker.test.ts` — queue-worker dispatch persists priority for allowed children |
| S2 | Generic MCP and CLI dispatches with a caller-supplied `queue_child_of` tag remain priority 0, do not jump an older routine waiter, and expose no public priority input. | AC1 | automated | n | `test/mcp/server.test.ts` — generic dispatch priority schema and tag remain routine; `test/dispatch/lease.test.ts` — caller tag does not elevate admission |
| S3 | With a holder occupying capacity, an older routine waiter, then a priority waiter, then a newer routine waiter are queued; on release, priority is granted first while both routine waiters remain queued. | AC2 | automated | n | `test/lease/db.test.ts` — priority waiter passes older and newer routine waiters |
| S4 | Equal-priority waiters are granted FIFO by enqueue time/id, and a priority waiter that cannot fit blocks later rows under strict head-of-line admission. | AC2 | automated | n | `test/lease/db.test.ts` — equal-priority FIFO and non-fitting priority head blocks later rows |
| S5 | Repeated priority requests may pass a waiting routine request indefinitely; no aging or fairness bound changes priority ordering. | AC3 | automated | n | `test/lease/db.test.ts` — repeated priority admissions do not age routine waiters |
| S6 | The long-lived merge-queue session obtains no lease, while its dispatched child's heavy prefix uses a lease with priority 1. | AC4 | automated | n | `test/queue/driver.test.ts` — queue session unleased and child heavy prefix leased |
| S7 | A direct merge-queue dispatch requesting setup or test host-prefix work is rejected before run insertion or lease creation; configuration with `merge-queue.prepare` also fails validation. | F4 | automated | n | `test/dispatch/launch.test.ts` — merge-queue host prefix rejected before run creation; `test/config/schema.test.ts` — merge-queue prepare rejected |
| S8 | Recovery recreates a missing/dead priority waiter's lease row from the persisted run priority and preserves its original wait bound. | F4 | automated | n | `test/dispatch/lease-wait.test.ts` — ensureWaiter recovery preserves priority and wait bound |
| S9 | Resuming a priority run copies priority 1 to its new run and subsequent lease; resuming a routine run retains priority 0. | F4 | automated | n | `test/dispatch/resume-stop.test.ts` — resume inherits parent lease priority |
| S10 | The appended project-store migration defaults existing runs to priority 0 and maps the persisted field through `Run`/`RUN_COLS`. | F4 | automated | n | `test/store/migrations.test.ts` — existing runs default to routine lease priority |

## Risk areas

- **Trust boundary:** priority must come only from the guarded queue-worker handler after token, role, claim, and worktree checks. Caller tags, role names, generic MCP inputs, and CLI options must never elevate a run.
- **Queue ordering:** priority applies only to queued rows at each admission/poll; grants are not preempted. Equal-priority FIFO and strict head-of-line blocking must remain intact.
- **Accepted starvation:** repeated priority traffic can pass routine waiters without aging or a fairness bound; this is an explicit P1 risk.
- **Recovery and resume:** persisted run priority is the source of truth after waiter loss and across resumed runs; legacy runs must default to routine.
- **Merge-queue lease invariant:** reject both runtime host-prefix requests and configured `prepare` before work begins, while allowing the dispatched child's heavy prefix to be leased.
- **Test isolation:** use fake clocks, fake liveness, temporary stores, and injected capacity; never invoke a real model CLI or cmux/herdr session.

### Seed data and fixtures

No external seed data. Tests construct temporary project stores and lease rows, queue claims, and fake dispatch results in fixtures. Use a fake clock and fake liveness for ordering/recovery cases, plus injected finite capacity to force contention.

### Accounts

No accounts or external login.

### Flags and config

No manual feature flags or environment setup. Tests should use the existing injected capacity and temp `MAESTRO_HOME`/project fixtures. Config validation tests should cover a configured `merge-queue.prepare` override.

### Services

None. Tests use local SQLite stores and fakes; no ports are required.

### Stubs and reset

Use fake clock/liveness, fake queue/MCP worker fixtures, and temporary directories. Clean up temporary stores after each test. Never use the real user home, model CLI, cmux, or herdr session.

### Setup command

`npm ci`

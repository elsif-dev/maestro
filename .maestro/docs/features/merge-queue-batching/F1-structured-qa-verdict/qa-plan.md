# QA Plan: Structured qa verdict
**Status:** Approved
**Feature:** F1 Structured qa verdict (#240)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@c28f3684c1b3bd3f345004511d57520be7de5d60

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
| --- | --- | --- | --- | --- | --- |
| S1 | Structured totals with zero failures classify as `green`, persist on the batch, and leave the solo entry's state unchanged so the ordinary transition to `reviewing` remains available. | F1 AC1 | automated | n | `test/queue/verdict.test.ts` — green verdict persists and does not bounce/fail the entry |
| S2 | A solo verdict with finite totals, at least one failure, and the matching number of failure names stores `real_red` and bounces with the exact count and names. | F1 AC2 | automated | n | `test/queue/verdict.test.ts` — real red stores the class and `realRedReason`, including singular/plural reason formatting |
| S3 | Missing or invalid totals, mismatched failure names, and dispatch/lease/sandbox/timeout errors classify as `inconclusive`; a solo entry becomes `failed` with the corresponding `InconclusiveReason`, never `bounced`. | F1 AC3 | automated | n | `test/queue/verdict.test.ts` — parameterized inconclusive result shapes and failed state/reason |
| S4 | Green, real-red, and inconclusive results on an already-open multi-member batch store the class only; every active member's state, reason, and entry tested tree remain unchanged. | F1 AC4 | automated | n | `test/queue/verdict.test.ts` — multi-member class-only application for all three classes |
| S5 | Dirty worktree, non-trivial conflict, reviewer rejection, and merge-gate refusal use ordinary non-QA bounce updates and create/write no QA class; a non-QA failure also writes no class. | F1 AC5 | automated | n | `test/queue/ops.test.ts` — non-QA bounce/failure transitions leave batch verdict absent |
| S6 | Solo QA input is injected through the F13 fake drain and the persisted class is read from the F10 batch column using a project/temp store; tests never access `~/.maestro`. | F1 AC6 | automated | n | `test/queue/verdict.test.ts` — `createFakeDrain`/`scriptQa` result is recorded and read through the store; temporary database fixture |
| S7 | Lazy creation of a one-member batch is idempotent: repeating the same QA run creates no second batch or compare-and-swap and does not increment inconclusive retries; an update without QA preserves ordinary claim/update behavior. | F1 AC6 | automated | n | `test/queue/verdict.test.ts` — same-run repeat; `test/queue/ops.test.ts` — existing single-entry claim and non-QA update path |
| S8 | `merge_queue_update` accepts only the strict structured QA fields, classifies raw input at the boundary, rejects caller-supplied class/prose/result and conflicting state/reason/merge fields atomically, and allows compatible solo state updates. | F1 AC6 | automated | n | `test/queue/ops.test.ts` — accepted QA object, unknown keys, bad totals classification, state conflicts, and rollback/no-write assertions |
| S9 | The CLI `queue update --qa` parses the JSON object, forwards `--session`, and classifies parsed invalid totals as inconclusive; malformed JSON or a non-object value is a usage error with no write, and omitted session still fails closed. | F1 AC6 | automated | n | `test/cli/queue.test.ts` — QA JSON parsing/forwarding, usage errors, classification, and missing-session case |
| S10 | On a multi-member batch, a repeated `qa_run_id` is a no-op; a different run id may replace only an inconclusive verdict and increments the retry count once, while a consumed green or real-red verdict rejects replacement without changing stored data or members. | F1 AC4 | automated | n | `test/queue/verdict.test.ts` — same-run no-op, inconclusive-to-new-run update, retry count, and consumed-class rejection |
| S11 | A green verdict with a compatible `reviewing` transition records the class and requested tested tree; non-qa transitions after it can bounce the entry while preserving the independent green class. | F1 AC1 | automated | n | `test/queue/verdict.test.ts` and `test/queue/ops.test.ts` — tested-tree persistence and reviewer bounce does not rewrite QA class |

No scenarios are user-facing. The optional MCP `qa` object is an agent-tool input; this feature adds no screen, status field, label, or skill text, so sign-off readiness does not apply.

### Seed data and fixtures

No external seed data. Use F13 `createFakeDrain` and `scriptQa` to inject QA shapes; seed queue entries in the existing queue fixtures and open two-member batches through the store accessor for batch-only cases. Use the existing temporary project/store helpers (`makeProject`, `tempDir`, and `openStore`) and close every store. Never use `~/.maestro` or its leases database.

### Accounts

No accounts or external login; tests use `Login: none`.

### Flags and config

No runtime flag or config change is part of F1. Keep `BATCH_ENABLED` false and do not mutate it in tests. Use temporary `MAESTRO_HOME`/`HOME` fixture roots for CLI and project context cases.

### Services

No services or ports are required.

### Stubs and reset

Use only F13 QA/dispatch fakes, the temporary SQLite store, and existing project/CLI fixtures. Tests must not call GitHub, a model CLI, or real cmux. Each test owns and closes its store; temporary directories are isolated and cleaned by the test harness.

### Setup command

`npm run test:file -- test/queue/verdict.test.ts test/queue/ops.test.ts test/cli/queue.test.ts`

## Risk areas

- **Classification at the edge:** `classifyQa` is the authority. Tests should prove caller-supplied `class`, prose, or result fields cannot override classification, and malformed totals that parse as JSON become `inconclusive` rather than a usage error.
- **Atomic rejection:** a conflicting state, reason, `merge_sha`, invalid batch state, or transition error must leave the batch row, entry, and heartbeat unchanged; assert no partial write.
- **Solo versus batch effects:** one active member applies the bounce/failure rule immediately, while two or more active members only store the class. Cover all three classes on both paths.
- **Retry idempotency and consumed verdicts:** the same run id must not repeat side effects; only a new run id after `inconclusive` can replace the stored result, and a consumed green/real-red verdict must remain intact on rejection.
- **Non-QA outcomes:** operational bounces and failures remain ordinary transitions with no new verdict row/class. A later reviewer bounce must not overwrite a previously stored green verdict.
- **Isolation:** all QA and persistence tests must use F13 fakes plus temporary stores and must not read or write `~/.maestro`.

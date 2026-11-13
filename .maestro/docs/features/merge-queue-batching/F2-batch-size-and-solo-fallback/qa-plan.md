# QA Plan: Batch size and solo fallback
**Status:** Approved
**Feature:** F2 Batch size and solo fallback (#241)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@c28f3684c1b3bd3f345004511d57520be7de5d60

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
| --- | --- | --- | --- | --- | --- |
| S1 | Omitted `merge_queue` loads integer defaults 4 and 1080; valid bounds load; invalid `batch_size` and `eta_fallback_s` fail; version remains 1. | F2 AC1 | automated | n | `test/config/load.test.ts` — “merge queue config defaults and accepts valid bounds” and “merge queue config rejects invalid values and unknown keys”, including version assertions for omitted and configured files |
| S2 | `computeWindow` preserves FIFO and returns `min(N, queued count)` for N=1, 4, and 8; it never grows past N or shrinks on a repeated same-input call standing in for a red result. | F2 AC2 | automated | n | `test/queue/window.test.ts` — batch size cap, FIFO, and repeat-call cases |
| S3 | With batch size 4 or 8 and two allowed queued PRs, `queueNext` claims exactly one; the other remains queued, and another call returns null while the first is active. | F2 AC3 | automated | n | `test/queue/ops.test.ts` — one-entry claim at configured batch sizes and active-entry guard |
| S4 | A solo head yields a one-entry window; `mirror` and `reconcile` preserve `merge-queue:solo` and only manage the two queue labels. | F2 AC4 | automated | n | `test/queue/window.test.ts` — solo head; `test/queue/labels.test.ts` — mirror/reconcile preserve solo label (use one PR per `recordingClient`, whose fake label array is shared) |
| S5 | A solo entry after two batchable entries closes the window; later entries are not pulled forward. | F2 AC5 | automated | n | `test/queue/window.test.ts` — later solo stops window for N=4 and N=8 |
| S6 | `effectiveWindow` stays at one for depth 1, a solo head, and this build with `BATCH_ENABLED` false; existing claim behavior remains one-entry. | F2 AC6 | automated | n | `test/queue/window.test.ts` — disabled effective window and one-deep/solo inputs; `test/queue/ops.test.ts` — one-entry drain claim |
| S7 | A docs-looking entry without the solo label remains eligible for a multi-entry window; no docs skip or ride-along is introduced. | F2 AC7 | automated | n | `test/queue/window.test.ts` — docs-like branch/worktree with `isSolo` false remains in window |

### Seed data and fixtures

No external seed data. Queue tests use their existing in-memory store and fake GitHub client; seed both PR numbers in the fake `gh` for the `queueNext` claim case so label mirroring stays local. Window cases use in-memory entries and injected `isSolo` functions; include a throwing lookup for any unread PR and assert it propagates when `computeWindow` inspects it. Config tests use temporary project fixtures.

### Accounts

No accounts or external login; all scenarios use `Login: none`.

### Flags and config

No runtime flag is introduced. Config coverage verifies the existing `merge_queue.batch_size` defaults and validation; `BATCH_ENABLED` remains the source constant `false`, and tests must not assign it. Use a temporary `MAESTRO_HOME` for any config fixture or Maestro command; never use `~/.maestro/leases.db`.

### Services

No services or ports are required.

### Stubs and reset

Use only the existing fake store, fake `gh`, injected label lookup, and temporary config fixtures. Tests must not call GitHub, a model CLI, or real cmux. `recordingClient` has one shared label array: keep preservation assertions to one PR per client and verify call arguments. Label lookup for an unread PR must throw rather than return an empty label list.

### Setup command

`npm run test:file -- test/queue/window.test.ts test/queue/ops.test.ts test/queue/labels.test.ts test/config/load.test.ts`

## Risk areas

- **Early `BATCH_ENABLED` flip:** a partial release must keep the effective window at one. The drain stays on one `claimNext`; enabling the constant alone must not create multi-PR membership before F3–F8 and F11 ship together.
- **Queue row filtering:** `mergeQueue.list` may include bounced and active rows. Window callers must pass only FIFO `queued` rows; active rows still block `claimNext`, and bounced rows must not become batch members.
- **Shared recording fake label array:** `recordingClient` reuses one array across PR numbers. Test one PR per fake client and assert the label method arguments so another PR cannot mask removal of `merge-queue:solo`.
- **Unread label lookups:** label lookup for a PR that was not read must throw. Turning an unread lookup into `[]` would incorrectly treat a potentially solo PR as batchable; a successful empty result alone means not solo.

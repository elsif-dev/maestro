# QA Plan: Durable batch membership
**Status:** Approved
**Feature:** F3 Durable batch membership (#242)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@c28f3684c1b3bd3f345004511d57520be7de5d60

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
| --- | --- | --- | --- | --- | --- |
| S1 | Claiming a valid FIFO window atomically records one batch, ordered members, and its base tree; reopening the project store returns the same membership and order. Two competing claimers yield one batch only. | F3 AC1 | automated | n | `test/queue/batch-claim.test.ts` — reopened-store membership/order and concurrent competing claims |
| S2 | A stale or non-FIFO window, disallowed owner worktree, failed member CAS, existing active entry, or open batch with any unremoved non-terminal member returns no claim and writes no entry changes or batch row. Removed members do not block; a bounced but unremoved member blocks until removal. | F3 AC1 | automated | n | `test/queue/batch-claim.test.ts` — rejection matrix with before/after queue and batch snapshots; open-batch guard across terminal, removed, and bounced states |
| S3 | Building a batch creates and persists one canonical stack worktree path, adds that path to the current run allowlist, and records actual expected prefix tree ids in FIFO order. The temp-repo adapter test applies two clean members and checks both tree ids, then observes one conflicting member as `non_trivial` with repository-relative paths, resets to base, restacks survivors, and removes the worktree. No combined PR or combined merge commit is created. | F3 AC2 | automated | n | `test/queue/stack-git.test.ts` — temporary git repository lifecycle, clean tree ids, conflict paths, reset, restack and removal; `test/queue/stack.test.ts` — ordering and persisted stack metadata |
| S4 | The allowlist helper rejects a stale `run_id` or generation (and a non-running lock) without adding the stack path. A changed main tree before stack application, git/worktree failure, or inability to determine dirty/conflict paths stops stacking and leaves no complete expected-tree set. | F3 AC2 | automated | n | `test/queue/stack.test.ts` — stale run identity/generation and main-move/no-tree cases; `test/queue/stack-git.test.ts` — injected git/worktree failures; `test/queue/batch-claim.test.ts` — transactional no-write assertions |
| S5 | A dirty owner worktree bounces only its member with the exact sorted, deduplicated `dirty-worktree: <path>, <path>; commit or discard changes, then merge_queue_enqueue again` reason. A non-trivial conflict bounces only its member with the exact `conflict: <path>, <path>; resolve the conflict, then merge_queue_enqueue again` reason. Each bounce removes membership, resets to the original base, and re-records the survivors' expected trees; an injected trivial result with a tree id stays in the stack. | F3 AC3 | automated | n | `test/queue/stack.test.ts` — exact reasons, path sorting/deduplication, member removal, trivial retention, and survivor tree replacement after restack |
| S6 | If every member bounces, the batch closes atomically with zero unremoved members, close timestamps/duration, then its stack worktree is cleaned up. No empty batch remains open to block a later claim. | F3 AC3 | automated | n | `test/queue/stack.test.ts` — all-bounced closure and cleanup; `test/queue/batch-claim.test.ts` — next claim is permitted after empty closure |
| S7 | Once membership is stored, the F13 drain fakes record no qa or reviewer dispatch, no `prMerge` call, and no member marked `merged`. `BATCH_ENABLED` remains false and the live `queueNext` path still performs the existing one-entry `claimNext`. | F3 AC4 | automated | n | `test/queue/stack.test.ts` — F13 dispatch/merge/state call assertions; `test/queue/ops.test.ts` — disabled batch path claims one entry; `test/queue/window.test.ts` — `BATCH_ENABLED` effective window remains one |

### Seed data and fixtures

Use F13's `createFakeDrain`, reopened file store, and `ConflictFixture` for store and orchestration cases. Use a temporary `MAESTRO_HOME` for file-store/config coverage and temporary git repositories for the production adapter integration case; never read or write `~/.maestro`. Seed queued entries with distinct FIFO positions, owner worktree paths, and branches; seed open batches with explicit membership positions and terminal, non-terminal, removed, or bounced states as needed. Supply deterministic main, member, and expected tree ids in injected boundaries. The adapter fixture has two clean members followed by one conflicting member, and checks its reported paths and reset/removal effects.

### Accounts

None. Tests use local fakes and temporary repositories; no login is required.

### Flags and config

`BATCH_ENABLED` remains false. Do not mutate the constant. Keep `queueNext` on the existing one-entry `claimNext` path. Configure any `MAESTRO_HOME` in a temporary directory; never use `~/.maestro`.

### Services

No services or ports are required. Tests must not call GitHub, a model CLI, or real cmux.

### Stubs and reset

Use F13's fake store/drain and scripted stack boundary for classification, tree-id, failure, dispatch, and merge assertions. Only the production git adapter scenario uses a real local temporary repository; it must not access a remote. Reset the adapter fixture to the captured base between restacks and remove its batch-specific worktree at scenario end. Clean up temporary `MAESTRO_HOME` and repository directories even on assertion failure.

### Setup command

`npm run test:file -- test/queue/batch-claim.test.ts test/queue/stack.test.ts test/queue/stack-git.test.ts test/queue/ops.test.ts test/queue/window.test.ts test/store/batches.test.ts`

## Risk areas

- **Atomic membership:** Entry CAS operations and batch creation must share a transaction. A stale candidate window or competing claimant must not leave partial claims or duplicate batches.
- **Restart and claim blocking:** Reopened stores must preserve membership. Every open batch guard must consider unremoved non-terminal members, including bounced members, while allowing removed or terminal membership to stop blocking.
- **Tree provenance and completeness:** Expected ids must be actual prefix trees from the captured base and must be replaced as a complete survivor set after every bounce. Main movement or git failure must never fabricate or persist a complete set.
- **Path authority and cleanup:** Only the canonical batch stack path under the owned worktrees root may be allowlisted or removed. A stale lock identity must fail before later dispatch; failed cleanup must not imply a safely closed batch.
- **Bounce correctness and termination:** Exact actionable reason strings, one-member removal, reset-to-base restacking, trivial retention, and all-bounced closure protect FIFO semantics and bound the passes to the original window size.
- **Release boundary:** F3 must remain unreachable from the live batch claim path until the full release set ships. F13 fakes must prove there is no qa/reviewer dispatch, `prMerge`, or merged-state write in this slice.

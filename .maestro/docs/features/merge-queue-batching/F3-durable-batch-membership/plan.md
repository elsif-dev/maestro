# Durable batch membership build plan

**Status:** Approved
**Feature:** F3 Durable batch membership (#242)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@c28f368
**Architecture:** .maestro/docs/features/merge-queue-batching/F3-durable-batch-membership/architecture.md@a6c6b51
**UX:** none — no UX document exists; architecture marks this feature user-visible: no. No sign-off, seed scripts, throwaway accounts, flags, or services are needed.
**QA plan:** .maestro/docs/features/merge-queue-batching/F3-durable-batch-membership/qa-plan.md@f59b53e

## Global constraints

- Work test first. Task 1 writes failing automated tests for every QA scenario S1–S7 before production implementation. Preserve the approved PRD, architecture, and QA contracts. The controller reviews each diff with `git diff` and the `reviewer` role.
- Follow AGENTS.md: Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties), `.ts` suffixes on relative imports, no new dependencies or native modules. Only `src/config/` and `src/runner/` read `process.env`, except the existing out-of-process OpenCode plugin.
- No migration; `src/store/migrations.ts` remains append-only and untouched. Build on #240's `batches.open`, `readOpen`, and `recordQa` on main without changing their contracts. Add only the F3 store methods. Keep `BATCH_ENABLED = false`, `queueNext → claimNext` unchanged, and the multi-entry path unreachable from the live drain. F4 owns qa, F5 owns merge, and F8 owns run-boundary recovery. Do not dispatch qa or reviewers, call `prMerge`, or mark a member `merged` in F3.
- The claim transaction must CAS the exact FIFO window and open one batch atomically. An open batch with an unremoved non-terminal member blocks another batch; removed and terminal members do not. A stack may have incomplete trees after a git failure, but that batch remains open for F8. Expected trees are actual git trees, replaced as one complete survivor set after restacking.
- Tests use a temporary `MAESTRO_HOME` and temporary local git repositories; never access `~/.maestro`, the network, a real model CLI, or a real cmux/herdr session. The git adapter tests use local branches only and clean up their worktrees. No seed script, account, service, port, or feature flag is required.
- Run targeted files with `npm run test:file -- <files>`, never bare `node --test`. Run the full suite with `npm run test:quiet` only after acquiring the heavy-command lease; release the lease immediately after the command. The controller schedules the cheapest-cloud-tier qa run before the PR. `Tier: pool` means no explicit tier override.

## Waves

Wave 1 contains Task 1 alone. It pins the shared stack boundary type and writes the S1–S7 test suite, including the F13 fake extension, before implementation. Its new tests should fail on missing F3 behavior; existing release-gate assertions may already pass. Wave 2 contains Task 2, which adds transactional persistence and claiming. Wave 3 contains Tasks 3 and 4: they depend on the pinned boundary but edit disjoint production files, so they may proceed together. Dependencies determine readiness; no wave shares a file.

### Task 1. Write the automated F3 scenarios and pin the stack boundary

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/queue/batch-claim.test.ts (new), test/queue/stack.test.ts (new), test/queue/stack-git.test.ts (new), test/store/batches.test.ts (new), test/queue/ops.test.ts, test/queue/window.test.ts, test/helpers/fake-drain.ts, src/queue/boundaries.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7

Write all approved QA scenarios before implementing `claimBatch`, store accessors, `buildStack`, or the git adapter. Extend F13's `createFakeDrain` only for scripted main trees, owner dirty paths, stack creation/reset/apply/removal, and recorded calls needed by these assertions. Pin the shared stack boundary contract in `src/queue/boundaries.ts` so Tasks 3 and 4 never edit one another's files. The boundary must distinguish clean, injected trivial, and non-trivial results, carry actual tree ids and conflict paths, and surface operation failure. The fake may return `trivial`; the production adapter in Task 4 never will.

`batch-claim.test.ts` covers reopened-store FIFO membership and base tree, competing claimers, exact-prefix validation, failed member CAS rollback, disallowed owner paths, active-entry rejection, and open-batch blocking including bounced/unremoved versus removed members. Snapshot queue and batch rows before rejected claims to prove no partial writes. Add store-level assertions for the four conditional accessors, the all-open-batch read, exact survivor tree-set replacement, and all-bounced timestamps/duration in `test/store/batches.test.ts`.

`stack.test.ts` covers one canonical persisted stack path, current-run allowlist insertion and stale run id/generation/non-running rejection, main movement and boundary failure without complete trees, FIFO expected tree ids, exact sorted/deduplicated dirty and conflict reasons, one-member bounce/removal, reset and survivor restack, injected trivial retention, all-bounced close and cleanup, and the bounded no-replacement behavior. Assert F13 records no qa/reviewer dispatch or `prMerge` and no member becomes `merged`. `stack-git.test.ts` uses one temporary repository to cover creation, two clean applications with distinct real tree ids, one non-trivial conflict with repository-relative paths and abort, reset, restack, removal, and failure paths. It must not use a remote or create a combined PR/merge commit. Add S7 release-gate assertions to `ops.test.ts` and `window.test.ts` without changing `queueNext` or `BATCH_ENABLED`.

Run the QA setup command: `npm run test:file -- test/queue/batch-claim.test.ts test/queue/stack.test.ts test/queue/stack-git.test.ts test/queue/ops.test.ts test/queue/window.test.ts test/store/batches.test.ts`. Report which cases are red because the F3 implementation is absent and which existing release-gate checks stay green. Do not make a stub production implementation to hide the red result.

### Task 2. Add transactional batch storage and claim

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/store/store.ts, src/store/sqlite.ts, src/queue/queue.ts
**Covers:** S1, S2, S5, S6

Add `batches.setStack`, `setExpectedTrees`, `removeMember`, and `closeEmpty` to the store interface and SQLite implementation next to #240's accessors. Add a small read-only `batches.listOpen()` that returns every open batch and its unremoved members; the claim guard calls it inside its transaction, rather than using entry-scoped `readOpen`. `setStack` must require an open batch and the claimed base tree; `setExpectedTrees` must replace the entire ordered unremoved survivor set atomically, reject missing/duplicate members or empty tree ids, and clear stale qa metadata when a restack invalidates it. `removeMember` is conditional on open, unremoved membership; its caller performs the queue bounce in the same outer transaction. `closeEmpty` succeeds only when no unremoved member remains and records close time, duration, and update time atomically. Retain removed rows and immutable positions for audit. Do not change `open`, `readOpen`, or `recordQa` signatures or semantics.

Add `claimBatch` beside `claimNext`. Its inputs are the caller's computed 2–8-member FIFO window, a nonempty base tree, time, and owner-worktree allowlist. Inside one `Store.tx`, re-read queued rows; check that supplied ids are the exact eligible FIFO prefix; check owner worktrees against the allowlist; check that no other entry is active; then use `batches.listOpen()` and each member's queue state to reject any open batch with an unremoved non-terminal member, including bounced members. CAS every selected member from `queued` to `integrating`, then call `batches.open` in that same transaction. A stale window, failed CAS, or batch-open failure must leave no member claimed and no batch row. Keep `claimNext` and live `queueNext` unchanged. Run the targeted QA setup command and report remaining red scenarios to the controller.

### Task 3. Orchestrate one stack and allowlist update

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1, Task 2
**Files:** src/queue/stack.ts (new)
**Covers:** S3, S4, S5, S6, S7

Implement `buildStack` against Task 1's injected boundary, with no direct git, GitHub, network, or model calls. Before applying, verify current `main` tree still equals the claimed base. Create one canonical `.maestro/worktrees/merge-queue-stack-<batchId>` path, persist it, and call `addStackToRunAllowlist`. That helper uses one `Store.tx` to re-read the running lock, require the exact `run_id` and generation, verify the registered canonical path belongs to this batch and owned worktrees root, then deduplicate it into `run_allowlist` via `setLock`. A mismatch stops before later work.

Apply unremoved members in position order. For dirty results with nonempty paths, use `dirty-worktree: <path>, <path>; commit or discard changes, then merge_queue_enqueue again`; for `non_trivial` conflicts, use `conflict: <path>, <path>; resolve the conflict, then merge_queue_enqueue again`. Substitute sorted, deduplicated repository-relative paths. Bounce only that entry and remove its membership in one transaction, reset to the original base, and restack survivors. A `trivial` boundary result with a tree id remains; missing paths or tree ids are errors. Each bounce removes one member, so cap attempts by original membership count and never pull later queued PRs into this batch. After a complete pass, replace every survivor expected tree in one store call. If all bounce, close the empty batch and remove its worktree, verifying the batch path; a failed removal must remain visible for recovery. Do not start qa/review or merge. Run the targeted QA setup command and report any failures.

### Task 4. Implement the local git stack adapter

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1, Task 2
**Files:** src/queue/stack-git.ts (new)
**Covers:** S3, S4, S5

Implement Task 1's boundary with local git only. Capture the main commit and tree, create the batch-specific detached worktree, reset hard to that commit for each restack, apply member branches in FIFO order, and read `HEAD^{tree}` after every clean apply. Use `worktree_status` semantics for owner dirty detection, including filtering the current run's empty sandbox stubs. On every real merge conflict, collect repository-relative conflicted paths, abort the merge, and return `non_trivial`; never resolve it or return `trivial`. Raise an error for git/worktree failure or missing paths/tree, never fabricate a tree. Verify batch-specific canonical ownership before worktree removal. The adapter must never push, call GitHub, or create a combined PR/merge commit. Run the targeted QA setup command and report failures.

After Tasks 3 and 4 integrate, rerun the QA setup command, then acquire the heavy-command lease and run `npm run test:quiet` once. Read both outputs and send the controller the exact pass/failure totals. There is no sign-off environment to prepare.

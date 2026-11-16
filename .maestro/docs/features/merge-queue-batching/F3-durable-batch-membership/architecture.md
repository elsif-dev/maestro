# Durable batch membership
**Status:** Approved
**Feature:** F3 Durable batch membership (#242)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@c28f3684c1b3bd3f345004511d57520be7de5d60
**User-visible:** no — `BATCH_ENABLED` remains false, the live drain retains its one-entry claim, and F3 adds no UI or CLI output.

Verified project facts: F2's `BATCH_ENABLED` is false and `queueNext` still uses transactional, one-entry `claimNext`. F10's batch tables already hold the F3 fields. F13 has a reopened file store and conflict fixtures. After #240 merged to main at `a1f48b4`, `src/store/store.ts` declares `batches.open`, `readOpen`, and `recordQa`, with implementations in `src/store/sqlite.ts`. The store has `lock()` and `setLock()` but no lock CAS method; the driver checks lock identity inside `Store.tx` before `setLock`. No UX document exists for this non-visible feature. The choices below are design, not implemented behavior.

## Decisions

### Claim the complete FIFO window and batch row in one transaction

Add `claimBatch` beside `claimNext` in `src/queue/queue.ts`. The caller supplies F2's computed FIFO window, a nonempty current `main` tree id, time, and the current run allowlist. The caller reads labels for the candidate prefix before the transaction and passes the result of `computeWindow`; `effectiveWindow` remains width one while `BATCH_ENABLED` is false. `claimBatch` is callable only for a window of length 2–8. It re-reads queued rows in the transaction, checks that the supplied ids are the exact eligible FIFO prefix, checks owner worktrees against the allowlist, checks that no other entry is active, and compare-and-swaps every member from `queued` to `integrating`. It calls #240's `batches.open({ base_tree, entry_ids, at })` in the same outer transaction. Any failed check or CAS rolls back every entry change and the new batch row and returns null. The transaction serializes competing claimers through the project store; it must never return a partial claim.

The claim guard queries **all** open batches, not just `readOpen({ entry_id })`. It refuses a new batch while any open batch has an unremoved member whose queue state is not `merged`, `failed`, or `dequeued`. `bounced` is not in `TERMINAL` in `queue.ts`; a bounced member remains a blocker until its membership is marked removed. A removed member, including a bounced one, never blocks. An open batch with no remaining members is closed as described below. This is separate from the current active-entry guard and remains necessary after restart.

The base tree passed to `claimBatch` is a candidate snapshot. Before applying members, the stack boundary checks that current `main` still has that tree; a mismatch stops stacking without manufacturing expected trees. F8 owns resuming or rebuilding after such a move. A tree id is a git tree, never a commit id.

Rejected: looping `claimNext` or opening a batch after individual claims. Either can leave a partly claimed window after a crash or let another drain intervene. Also rejected: trusting a previously read window without the transactional FIFO and state checks.

### Build one stack through an injected boundary

Add `src/queue/stack.ts` as a pure orchestrator over an injected git/stack boundary. F3 also ships the production adapter: `git worktree add --detach` at `.maestro/worktrees/merge-queue-stack-<batchId>` from a captured main commit, `git reset --hard` to that commit for each restack, apply each member branch in FIFO order by local git merge, and read `git rev-parse HEAD^{tree}` after each successful apply. The local stack may contain temporary per-member commits; it never pushes or creates one combined PR/merge commit. On **any** real merge conflict, the adapter collects the conflicting paths, aborts that merge, and returns `non_trivial`; it never resolves conflicts or returns `trivial`. Dirty status must use the `worktree_status` semantics, including filtering the current run's empty sandbox stubs, rather than raw `git status`. An adapter failure is an error, not a fabricated tree. A small temporary-repository integration test covers creation, two clean members and their tree ids, one conflicting member returning `non_trivial` with paths, reset, and removal. F13 fakes cover the classification/restack matrix without a real model, GitHub call, or network.

Create exactly one stack worktree per batch id and reset it on each restack. Stack stored members in `position` order and record the actual tree after each member. The final tree is F4's qa target. `buildStack` calls a small `addStackToRunAllowlist(store, batchId, path, { run_id, generation })` helper after creating and persisting the canonical path. In one `Store.tx`, that helper re-reads the lock, requires `state === "running"` and exact `run_id` and `generation`, verifies that the canonical path is the registered worktree for this batch under the owned `.maestro/worktrees` root, and calls `setLock` with a deduplicated `run_allowlist` plus the stack path. A mismatch stops stacking before any later dispatch. `setLock` is an upsert, so the read/check/write must remain inside the transaction; no nonexistent lock CAS is assumed. F8 restores the path when a new run rebuilds the allowlist; F4 extends `entryCwd` for stack qa.

F3 owns removal of a worktree it created if no member remains. An open batch with members keeps its path for F4/F5; F8 owns cleanup after terminal completion or run-boundary recovery. Removal must verify the batch-specific path before deleting it. A failed cleanup is recorded for recovery and cannot make the batch appear safely closed with an unknown worktree.

Rejected: stacking in an owner worktree or in the main checkout, which would mutate a controller's source or main. Also rejected: one worktree per member or a combined PR/merge commit; neither is needed to record one ordered tree sequence.

### Bounce and restack in bounded passes

Bounce only the affected member. Use exact reason formats `dirty-worktree: <path>, <path>; commit or discard changes, then merge_queue_enqueue again` and `conflict: <path>, <path>; resolve the conflict, then merge_queue_enqueue again`. Substitute a sorted, deduplicated, comma-separated list of repository-relative paths; never emit an empty list or raw status codes. These keep the skill's actionable detail and re-enqueue instruction, while `queue_wait` continues returning its existing `next_step`. Tests assert the complete strings. In one store transaction, change the active entry to `bounced` with that reason and set the member's `removed_at`. Reset the stack to its base and apply survivors again. `stack.ts` accepts an injected `trivial` result only when it includes a tree id and keeps that member; F13 fakes test this path even though F3's real adapter never returns it. Every bounce removes one member, so at most eight can occur. Never pull later queued PRs into this batch.

Write all surviving expected trees as one replacement set after a complete restack. Clear stale expected trees for surviving members before writing the new sequence, and clear the batch's stale qa metadata if a future restack can happen after F4. No member may be tested or merged while its expected tree set is incomplete. Removed member rows retain their original `position` for audit; `readOpen` returns active members in position order. If every member bounces, atomically close the empty batch (`closed_at`, `duration_ms`, `updated_at`), then clean up its worktree. F3 adds a narrowly scoped `closeEmpty` store method; F5/F8 own general batch closure after merge or recovery. This avoids an open zero-member batch and permits the next claim.

Rejected: continuing to stack on top of a bounced member's tree, or merely deleting its expected tree. Both would make surviving prefixes depend on a PR no longer in the batch. Also rejected: leaving an empty batch open indefinitely.

### Keep F3 behind the batch-enabled release gate

F3 leaves `BATCH_ENABLED = false` and `queueNext → claimNext` unchanged. It does not dispatch qa or reviewers, call `pr_merge`, open a combined PR, or mark a member `merged`. F4 owns qa, F5 merge, and F8 run-boundary recovery.

Rejected: wiring `claimBatch` into the current drain in this slice. `resetActive` still requeues active entries at ordinary conclusion and replacement; without F8, doing so would detach live batch membership from queue state.

## Reuse

- F2's `computeWindow` and loaded `merge_queue.batch_size` determine the candidate FIFO prefix. F3 does not reimplement solo label semantics or add a runtime switch.
- `mergeQueue.list`, `cas`, and `Store.tx` supply queue ordering, compare-and-swap, and atomic writes. `claimNext` remains the solo path.
- F10's existing batch/member tables hold every F3 field; no migration, column, or migration-id change is needed.
- `batches.open` and `readOpen` from #240 are the baseline accessors on main; `recordQa` remains F4's API and is not changed.
- `QueueLock.run_allowlist` is the run's path authority. F3 updates it with `lock()` and `setLock()` inside `Store.tx`, as the driver does.
- F13's `createFakeDrain`, reopened file store, and `ConflictFixture` supply the test seam. Extend the boundary/fake for dirty status, worktree operations, and tree ids rather than starting a second fake framework.

## Interfaces

Suggested additive signatures; names may follow the store's naming convention, but their atomic contracts are required:

```ts
claimBatch(store, now, window, baseTree, allowlist): MergeQueueBatch | null;
buildStack(store, batchId, boundary, lockIdentity): StackResult;
addStackToRunAllowlist(store, batchId, path, { run_id, generation }): boolean;

mergeQueue.batches.setStack(id, { stack_worktree, base_tree, updated_at }): boolean;
mergeQueue.batches.setExpectedTrees(id, trees: readonly { entry_id: number; expected_tree: string }[], at): boolean;
mergeQueue.batches.removeMember(id, entryId, at): boolean;
mergeQueue.batches.closeEmpty(id, at): boolean;
```

`setStack` must not silently replace the claimed base with a different main tree: the supplied base must match the batch's recorded base before the first merge. `setExpectedTrees` is one transaction, requires an exact match to all unremoved members in position order, and rejects empty/duplicate tree ids or missing members. `removeMember` is conditional on open batch and unremoved membership and is called in the same outer transaction as the queue bounce. `closeEmpty` succeeds only with zero unremoved members and no non-terminal member; it records duration from claim to close. All four accessors are additive next to #240's `open`, `readOpen`, and `recordQa`; none changes their signatures or semantics. F5/F8 add or own general close/recovery operations later.

Boundary shape: `mainTree()`, `prepareStack(batchId, path, baseTree)`, `ownerDirty(entry) → { dirty, paths }`, `apply(entry, stackPath) → { class, paths, tree }`, and `removeStack(batchId, path)`. The production adapter runs local git; the fake returns scripted values. `stack.ts` contains ordering and decisions, no direct git, GitHub, or model CLI call. Relative TypeScript imports end in `.ts`.

Invariants: membership order is immutable; only an unremoved member participates in a restack; every surviving member has exactly one expected tree from the latest complete restack; the stack path identifies one batch; no later claim can overlap an open batch with a non-terminal member; no QA or merge is triggered in F3. The batch-claim transaction covers both queue entry states and opening the batch. Filesystem work cannot share that transaction, so a claimed batch with an incomplete stack remains open and blocks new claims for F8 to recover.

## Data flow

1. The future batch-enabled caller obtains queued rows in `mergeQueue.list` order, reads solo labels as F2 specifies, and computes the window. If its length is one, it uses `claimNext`.
2. For a longer window, it reads the candidate `main` tree and invokes `claimBatch`. The transaction revalidates FIFO order, allowlist, entry states, active entries, and open-batch guard; it CASes every member and opens one batch with that base tree.
3. `buildStack` checks current `main` against the claimed base, creates the batch-specific worktree, persists its path, and adds that path to the current lock allowlist under the same run identity.
4. It applies unremoved members in FIFO order. Dirty or non-trivial members bounce and are marked removed in one transaction; the survivors restart from the original base. A complete pass replaces all survivor expected trees. If none survive, `closeEmpty` and cleanup end the batch.
5. F3 returns the open batch and stack tree information to later slices. No qa, reviewer, PR merge, or merged-state action follows in this slice. The reopened project store reads the same id, members, order, path, base, and expected trees.

## Failure handling

- A stale window, missing owner allowlist path, another active entry, an open batch with a non-terminal unremoved member, or failed CAS makes `claimBatch` return null with no writes. An invalid base tree is an error, not an empty-tree fallback.
- A `main` tree change between claim and stack prevents applying members and leaves the open batch intact for F8. The current run does not choose a new base silently.
- A worktree or git operation failure leaves the batch open and stops the stack. Do not write a partial expected-tree set or permit F4 to test it. F8 decides retry, reset, or terminal handling.
- A dirty or non-trivial member uses `bounced` and the exact reason format above. If paths cannot be determined, stop as a boundary error; do not invent a bounce reason. If its transaction fails, stop without restacking against divergent membership.
- An injected `trivial` result without a tree id is a stack failure. F3's production adapter reports every real conflict as `non_trivial`.
- If the run ends after claim, `resetActive` as currently implemented would requeue batch members. F8 must make run conclusion, stall, and replacement batch-aware before `BATCH_ENABLED` can become true. Until then, F3's live path remains unreachable.

## Risks

- **Atomicity across SQLite and git.** Claim and batch open are atomic in SQLite; worktree creation is not. A crash can leave an open, incomplete batch or an orphaned stack directory. Block a second claim and let F8 reconcile it by batch id. Never treat a directory's presence as proof of a complete stack.
- **Restack termination.** A bad fixture or adapter could repeatedly report the same member as conflicted. Require each bounce to remove one unremoved member, cap iterations by original count, and close an all-bounced batch.
- **Run allowlist and worker cwd.** A path added to the current lock can be lost when the driver regenerates allowlists. F8 restores it; F4 adjusts worker cwd validation. Both are release dependencies.
- **`resetActive` at conclusion.** Today's queue code requeues every active entry. F8 must preserve membership and its cursor instead of allowing a second batch claim or an ordinary solo claim of those rows.
- **Trivial conflict release dependency.** F3's production adapter bounces every real conflict. Before the batch-enabled release, F4 must add production resolution for the skill's allowed trivial cases, and F11 must document that behavior; uncertainty still bounces. F13's injected `trivial` case proves `stack.ts` can retain a resolved member, but does not prove the production resolver exists. F8 owns recovery, not conflict resolution.
- **Tree provenance.** The adapter must return the tree actually present after each clean apply. Synthetic or stale ids would break F5's prefix comparison. Test clean and restacked sequences with distinct scripted ids; test injected trivial results through F13.

Key assumption tests: reopen F13's store and read identical membership; competing claims produce one batch; a stale window writes nothing; exact dirty/conflict reasons and restacked prefix trees; trivial retention; all-bounced closure; a main move leaves no complete trees; the lock helper rejects a stale run id or generation; the temporary-repo adapter test above; and F13 records no qa/reviewer dispatch, `prMerge`, or merged entry.

# Combined-stack qa
**Status:** Approved
**Feature:** F4 Combined-stack qa (#243)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@a771d643d09c1a96c740c786f57f1562e8c42f65
**User-visible:** no — this slice changes queue-worker child dispatch and stored batch QA metadata; F9 owns operator-visible status and F11 owns the batch procedure. No UX document exists for F4.

Verified project facts: `src/mcp/worker.ts:151-169,479-489` selects the first claimed entry with `.find`, accepts only its owner worktree as child cwd, and passes `MERGE_QUEUE_LEASE_PRIORITY` (1) for **both** qa and reviewer children. `wait` and `stop` accept runs tagged `queue_child_of` the current run (`worker.ts:124-130,492-510`). Reviewers have no `prepare` in `.maestro/config.yml:61-64`; absent `setup` and `test`, `commandsFor` returns no host commands (`src/lease/gate.ts:33-39`), and `leaseThenHost` skips lease admission (`gate.ts:140-148`). F10's existing migration has batch `qa_class`, `tested_tree`, `qa_run_id` and member `review_run_id` (`src/store/migrations.ts:523-546`), so F4 needs no migration. F3 stores a batch stack path and ordered expected trees; `setExpectedTrees` clears prior batch QA metadata (`src/store/sqlite.ts:793-806`). F1 provides `classifyQa` and `recordQaVerdict`; F13 supplies `createFakeDrain`. `buildStack` currently passes a relative path to a git adapter that requires an absolute path and reads `Date.now()` directly (`src/queue/stack.ts:11-12,71-76,95`; `src/queue/stack-git.ts:28-34`). The decisions below are proposed behavior, not claims that F4 is implemented.

## Decisions

### Route child dispatch by the open batch before looking for a solo entry

In the existing `dispatch` tool, first read the open batch for the lock-owning queue run. Route by **original claim size**, not current survivor count: an F3 batch originally claimed with n ≥ 2 stays on the batch path when bounces leave one unremoved member. `readOpen` returns only survivors, so determine original size from all stored member rows (including removed rows) or an equivalent store query; no new column is needed. F2's effective window of one, including a solo-labeled PR, stays on the existing one-entry path. Require a registered stack path, at least one unremoved member, and a complete expected-tree sequence whose last survivor supplies the k = n tree. For `qa`, resolve the registered stack path and requested cwd with `realpathSync` and require equality. Verify the canonical stack is under this checkout's `.maestro/worktrees`, is the worktree registered to that batch, and is present in the *current lock's* `run_allowlist` added by F3. The run's frozen `queue_worktrees` tag contains owner paths and is not the source of authority for the later-created stack. Refuse a stack that is missing, outside the root, unregistered, or no longer allowlisted. Never use `claimedEntry` for a batch: its `.find` would silently select an arbitrary member.

For `reviewer`, find exactly one unremoved member whose owner worktree realpath equals requested cwd. Check that owner path is in the run's validated `queue_worktrees` snapshot and current lock allowlist. Reject a cwd matching no member, more than one member, or a removed member. Keep the existing brief supplied by the drain; F11 updates the batch procedure, while the reviewer brief rules in the current skill stay unchanged. With no open batch originally claimed with n ≥ 2, retain the single-entry dispatch path and its current options and checks exactly as they are.

Rejected: calling `claimedEntry` once for the whole batch or accepting any allowlisted path for either role. Both lose the QA stack versus member-owner distinction. Also rejected: adding a new batch dispatch tool.

### Dispatch one QA and one reviewer per member for each stack attempt

For a complete stack attempt, force `test: true` and compute `setup` on the host. Inject a boundary that returns name-only changed paths between the batch's recorded `base_tree` and the registered stack tip tree; the production implementation uses local git tree diff with NUL-delimited paths, without a model or network call. Move the exact manifest and lockfile name list from `plugin/skills/merge-queue/SKILL.md` into shared code: `mix.lock`, `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `Gemfile.lock`, `Cargo.lock`, `poetry.lock`, `uv.lock`, `go.sum`, `mix.exs`, `package.json`, `Gemfile`, `Cargo.toml`, `pyproject.toml`, and `go.mod`. Match repository-relative path basenames, including files in subdirectories. Set `setup: true` iff any changed path matches. Ignore caller-supplied `setup`; a caller cannot suppress required setup or force unneeded setup. A missing diff, base/tree mismatch, or missing configured `workflow.test_command` stops dispatch rather than claiming that a full suite ran. This repo configures `workflow.test_command: npm run test:quiet` but intentionally has **no** setup command because `worktree_links` shares the main checkout's `node_modules` and `npm ci` would wipe it (`.maestro/config.yml:5-8`). Thus `setup: true` has the existing warning-only, no-op behavior here (`src/dispatch/launch.ts:470,581-584`); a changed manifest is recorded as needing setup but does not block QA. The QA child uses `MERGE_QUEUE_LEASE_PRIORITY` (1), so its host prefix is the only lease request in this attempt.

Reviewers run concurrently with that QA on their respective owner worktrees. Set no `setup` or `test` for reviewers and omit `leasePriority`; the existing dispatch default records priority 0, but no host prefix means `commandsFor` is empty and reviewers acquire **no lease**. The current reviewer is read-only, and config validation rejects `prepare` for read-only roles (`src/config/schema.ts:186-189`). The drain's `merge-queue` role dispatch in `src/queue/driver.ts` continues to omit `leasePriority` and remains unleasable.

Before dispatch, check the batch's `qa_run_id` and each member's `review_run_id`. Persist each returned id in its existing column with a conditional write requiring an open batch, the same complete expected trees or unremoved member, and an unset id. Serialize check, launch, and attachment for one batch attempt in this worker. Keep the existing `queue_child_of` tag for `wait` and `stop`. If a launch fails without a confirmed id, stop this attempt; F8 owns reconciliation across run boundaries and any retry. `setExpectedTrees` clears QA metadata for a new stack, while reviewer ids are retained or invalidated according to F7's own-diff rule; do not blindly clear approvals on every restack.

Rejected: trusting caller flags or counting dispatched runs only after their reports arrive. That can create multiple full-suite runs or test a tree without required setup. Also rejected: giving reviewers priority 1; it does not create a lease without commands but misstates their intended scheduling.

### Store the QA verdict against the complete stack tree

When `merge_queue_update` delivers the structured QA result for a batch originally claimed with multiple members, verify its `qa_run_id` equals the id recorded for this attempt, its member belongs to that batch, and the supplied `tested_tree` equals the final surviving member's `expected_tree` and the stack tip tree captured for dispatch. Call F1's `classifyQa` at the tool boundary and `recordQaVerdict` with an explicit batch target in the same store transaction as run and tree validation. F1 currently defines `solo` from the *current* member count; change that guard so a batch-target verdict never applies solo bounce/fail, even if F3 bounced all but one member. A true one-entry claim still uses the solo effect. Store the class (`green`, `real_red`, or `inconclusive`) and final expected tree on the batch. Preserve F1's idempotence for a repeated identical report. Do not merge any member or treat a shorter prefix tree as separately tested. F5/F6/F7 own the subsequent green merge, red isolation, and reviewer removal behavior.

Rejected: recording a class from QA prose, recording the entry owner's tree, or copying a red result to all members. Those would violate the structured-result and single-tested-tree contracts.

### Normalize the F3 stack path and clock seam before using it for dispatch

Make F3's canonical batch path absolute under the checkout before calling `createStackGitBoundary`, storing `stack_worktree`, and extending `run_allowlist`. Compare realpaths at dispatch; do not accept a suffix match as proof of ownership. Replace `Date.now()` in `buildStack` with an injected `Clock` or `now` function passed by its caller, so path registration, expected-tree replacement, and retry tests can use F13's deterministic clock. These are F4 prerequisites because QA cwd authority depends on the F3 path being usable and registered. F11, not F4, owns production resolution of trivial conflicts; a real conflict can continue to bounce under F3 until that slice lands.

Rejected: loosening `stack-git.ts` to accept an arbitrary relative path or making dispatch compare raw strings. Both allow cwd behavior to vary by process working directory.

## Reuse

- Extend `src/mcp/worker.ts`'s existing child `dispatch` path; `wait` and `stop` already cover children tagged to this queue run. Add no tool. The existing `lockedQueueRun`, owner-worktree validation, `queue_child_of` tag, and `MERGE_QUEUE_LEASE_PRIORITY` remain the security and scheduling base.
- Reuse F3's `readOpen`, ordered members, `stack_worktree`, `setExpectedTrees`, and lock allowlist extension. Add only narrow conditional child-id setters in the project store if needed; F10 already has the columns, so no migration is expected.
- Reuse F1's `classifyQa` and `recordQaVerdict` instead of another QA classifier. `queueUpdate` is the existing delivery boundary.
- Use F13's `createFakeDrain` dispatch, QA, reviewer, lease, and reopened-store seams, plus an injected combined-diff boundary. Tests never start a model CLI, GitHub call, or cmux session.

## Interfaces

Suggested additive contracts, with names adjustable to local conventions:

```ts
combinedDiffPaths(baseTree: string, stackTipTree: string, stackCwd: string): readonly string[];
batchSetupNeeded(paths: readonly string[]): boolean;
mergeQueue.batches.claimedMemberCount(batchId: number): number;
mergeQueue.batches.attachQaRun(batchId: number, expectedTrees: readonly string[], runId: string, at: number): boolean;
mergeQueue.batches.attachReviewRun(batchId: number, entryId: number, runId: string, at: number): boolean;
```

`claimedMemberCount` counts all original member rows, including removed ones. `attachQaRun` and `attachReviewRun` are conditional writes for an open batch and an unset id. The QA write checks a complete, unchanged expected-tree sequence; the reviewer write checks an unremoved member. The worker verifies the lock's current run id before dispatch and again before attaching. `wait` and `stop` already accept QA and reviewer ids because both carry `queue_child_of` this run (`src/mcp/worker.ts:124-130,492-510`); F4 needs no new ownership rule. F8 owns predecessor-run `wait`/`stop`. `merge_queue_update` still receives the structured `qa` shape and `qa_run_id`; no new tool or public schema is necessary.

Invariants: one complete stack tree is the QA target; one full-suite QA dispatch and at most one reviewer per unremoved member per attempt; no reviewer lease; one merge-queue-priority QA lease; no member merge in F4. A new expected-tree set invalidates prior QA class, tree, and id before another attempt. An incomplete or changed tree set is never dispatched or recorded as tested. The project store is the durable authority; `leases.db` schema and major version stay unchanged.

## Data flow

1. F3 claims and builds the batch, writes expected prefix trees, stores the absolute stack path, and adds its realpath to the current lock allowlist.
2. The queue drain dispatches one QA against that stack. The worker validates the batch, lock, path, and final tree, computes the injected combined diff, forces `test: true`, derives `setup`, and dispatches with priority 1. It records the returned QA run id.
3. Without waiting for QA, the drain dispatches one reviewer per member owner worktree. Each is read-only, has no host commands or lease, and gets the current reviewer brief. Its id is attached to that member.
4. The drain uses existing `wait` for all those tagged children and `stop` when needed. The QA report reaches `merge_queue_update`, which validates the run and tree and stores F1's class plus the final expected tree.
5. F4 returns the batch verdict to later slices. No `pr_merge`, solo bounce, or fail-all occurs here. A batch claimed with n ≥ 2 stays on this path with one survivor; only an original one-entry claim uses the solo flow.

## Failure handling

- A stale lock or generation, unregistered/escaped/missing stack cwd, incomplete expected trees, missing owner allowlist path, or duplicate child request fails before dispatch. Do not fall back to the first claimed member.
- A combined-diff error or mismatch between stack tip and final expected tree blocks QA. A missing `workflow.test_command` is a configuration failure, not a green or valid full-suite run. When setup is indicated but no command is configured, preserve the existing warning; this repo intentionally uses linked dependencies, so absence of a setup command alone is not a refusal.
- A dispatch error with no confirmed child id stops this attempt; do not launch a replacement QA in F4. F8 decides recovery across queue runs.
- `merge_queue_update` rejects an unrecorded QA id, stale tree, removed member, or conflicting verdict without changing any batch metadata. F1's idempotent same-report path remains valid. `setExpectedTrees` clears stale QA data atomically before any retest.
- If the QA child is waiting for a lease, reviewers may proceed; only QA holds a lease when granted. A stopped child may still be alive, as current `stop` reports; do not reset its worktree until exit is confirmed.

## Risks

- **Dispatch/store gap.** A process can die after creating a child and before attaching its id. F4 must not retry an indeterminate launch in the same attempt; F8 resolves predecessor-run children across run boundaries.
- **Stack provenance.** F3's current relative path and direct clock reads are verified defects in the seam F4 needs. Path normalization and deterministic time must land before batch QA can be trusted.
- **No-lease reviewer invariant.** The current reviewer has no `prepare`, and read-only role validation forbids it. Keep reviewer `setup` and `test` unset so it never has a host prefix.
- **False green from missing tests.** `test: true` can return a warning when `workflow.test_command` is absent; the batch path must require a configured full-suite command. This repo's deliberately absent setup command remains warning-only.
- **Release sequencing.** `BATCH_ENABLED` remains false until F3–F8 and F11 land together. F5's per-prefix merge checks, F6's retry/bisect, F7's reviewer restack, F8's continuation, and F11's batch procedure remain separate work. F4 alone must not raise the effective window.

Key assumption tests: F13's fake verifies QA cwd equals the canonical stack realpath, `test: true`, setup true and false from injected combined paths, QA priority 1, one QA call, reviewer cwd and no lease for each member, stored class and final tree after green/red/inconclusive reports, no solo bounce/fail-all when only one batch member survives, and unchanged original one-entry behavior. Check refusal of a foreign cwd and duplicate QA. A focused stack test proves the absolute path and injected clock; no test starts a model CLI.

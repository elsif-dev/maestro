# Green merge against expected trees
**Status:** Draft
**Feature:** F5 Green merge against expected trees (#244)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@01b857789c5965551eed7485433c57142c8504a4
**User-visible:** yes — `merge_queue_status` must show a persisted tree-mismatch incident with batch id and expected and actual tree ids; operators also see each PR's terminal result. No F5 UX document exists.

Verified project facts: `src/queue/queue.ts` defines FIFO batch claims, allows `reviewing → merging → merged`, and requires `merge_sha` for `merged`. `src/queue/ops.ts` accepts `merge_sha` on `queueUpdate`; `src/mcp/worker.ts` already exposes it on `merge_queue_update`. `src/pr/merge.ts` calls the existing gates, checks the PR head again, and requests GitHub's per-PR `merge` method, but does not read the resulting tree. F3's store records ordered `expected_tree` values and F4 records `qa_class`, `tested_tree`, and child ids. `src/queue/boundaries.ts` has `compareTrees`; F13's `createFakeDrain` scripts per-PR merge results, post-merge trees, and external main moves. `queueStatus` currently returns entries, lock, and driver, without a mismatch field. The current live drain still uses one-entry `claimNext`. The decisions below are proposed F5 behavior, not implemented facts.

## Decisions

### Pre-stack member heads so their CI waits overlap

Before the first merge, prepare each remaining PR head as the recorded main base plus its earlier FIFO members plus that PR. Push those heads before waiting for required checks, so checks for all members can run concurrently. Keep a head-to-expected-tree manifest for this stack attempt, and require each pushed head's tree to equal its corresponding F3 prefix tree. F4 runs one full-suite QA against the complete stack, not a suite per prefix. The gate checks still evaluate each PR at merge time. Each `prMerge` uses its own merge commit; because the member head already contains the FIFO prefix and has the same tree as that prefix, merging it onto an unchanged, verified prefix should leave `main` with that member's expected prefix tree. The post-merge comparison, rather than that reasoning alone, establishes the actual result.

This schedule is an architectural assumption about CI overlap and host branch rules. F13's paired eight-entry replay must use identical injected setup, QA, and per-PR check durations for solo width 1 and batch width 4; assert at least 3× merges/hour and at most two happy-path QA dispatches. Include serial and overlapping check schedules so a serial result cannot stand in for proof of Outcome 1. Production head preparation must use the same stack content and record the pushed head SHAs; a change to a head after checks start invalidates that attempt. Check whether GitHub's required up-to-date rule accepts the pre-stacked heads after earlier remote merge commits, which can have different SHAs from local stack commits despite equal trees. A refusal goes through the ordinary gate path; never bypass the gate to preserve throughput.

Rejected: waiting for each member's CI only after its predecessor lands. That serializes the injected check waits and may miss the required 3× replay target. Also rejected: one combined PR or a force merge; both change the PRD's per-PR gate and merge-commit contract.

### Merge a green, approved stack in FIFO order through a pure orchestrator

Add `src/queue/batch-merge.ts` with `mergeBatch(batch, boundaries): Promise<"done" | "stop">` (or an equivalent discriminated result that preserves the same `done | stop` control flow). Keep `prMerge` and its gate names unchanged. The injected `MergeBoundary` provides `prMerge` and `mainTree`, reading current `main` immediately before and after **each** merge. Inject the store/clock and restack/retest coordination separately, so the orchestrator can use F13 without a GitHub, model, or cmux call. Require an open batch, complete ordered expected trees, a green QA class whose tested tree equals the last expected tree, recorded head/tree correspondence, and an approve for every remaining member before the first merge. Recheck the relevant member approval, head, QA generation, and batch identity before each merge; a reviewer rejection follows F7, and a stale head or QA attempt does not merge.

For member k, `mainTree()` before merge must equal the current batch base: initially the recorded stack base, then the last verified expected prefix. Transition that member to `merging`, call `prMerge` against its owner worktree, and validate the returned PR number, `merged`, and nonempty `merge_sha`. After a reported success, read `mainTree()` again, compare it to that member's expected tree with `compareTrees`, and record `merged` with `merge_sha`. On a match, advance the batch base to the verified prefix tree before k+1. The final match proves `main` has the complete F4 QA-tested tree. No later batch is claimed while this batch has an unremoved non-terminal member; maintain the F3 open-batch claim guard.

Rejected: adding comparison inside `prMerge`, which would change a shared solo gate, or treating a successful `prMerge` response as proof of the resulting tree.

### Treat an external main move as a new stack attempt

If the pre-merge tree differs from the current batch base and was not this batch's last verified merge, classify it as external movement. Bounce nobody. Restack **only** not-yet-merged members on the new main tree, replace the batch base and their ordered expected trees, invalidate the old QA class/tested tree/run id through F3's expected-tree update, and run one new F4 QA before any further merge. F7's own-diff rule determines which reviewer approvals survive the restack. Already merged members retain their merge SHAs. A same-tree external commit is not a tree move under the PRD definition; existing head and gate checks still apply.

F3's current `setStack` insists on the original base, and `setExpectedTrees` resets QA but cannot update `base_tree`. Add one conditional store operation that atomically replaces `base_tree`, survivor expected trees, and QA metadata only for the same open batch, prior base, and expected member list. Keep original membership positions for audit. F8 owns durable continuation if the run ends during this process.

Rejected: comparing against the original claim base after each verified merge, or bouncing the whole batch for an external move. Both contradict the PRD's moving batch-base definition.

### Separate gate refusal from a post-merge tree mismatch

If `prMerge` reports `merged: false`, persist only that member as `bounced` with the failed gate names and details, remove it from active membership, and hand the surviving unmerged members to F7 for restack on the **current verified batch base** and a new F4 QA. Do not mark other members as bounced or reuse the old QA verdict. A missing or inconsistent merge result is an uncertain operation, not a gate refusal; stop and let F8 reconcile before any retry.

If `prMerge` reports success but the post-merge tree differs, the remote operation has landed. In one store transaction record that PR as `merged` with its `merge_sha`, fail every not-yet-merged member with a reason containing expected and actual tree ids, and write a durable mismatch incident containing batch id, landed entry/PR, expected tree, actual tree, merge SHA, and time. Return `stop` immediately. F6's `resolve` must propagate `stop` without starting a sibling subset, confirming QA, restack, or another merge. Preserve the incident after the batch closes so `merge_queue_status` still names the batch and both tree ids. Do not automatically retry or restack the failed members.

Append one new migration entry for a `merge_queue_batch_mismatches` table keyed by batch id (foreign key to the batch row) with those immutable incident fields and a store read for status. Do not alter, reorder, or reuse existing migration entries. Extend the `queueStatus` result and MCP status rendering with the latest persisted incident, using explicit `batch_id`, `expected_tree`, and `actual_tree` fields. Keep the project store as authority; no `leases.db` change.

Rejected: reporting a mismatch only in a run log, which disappears from later status, or marking the landed PR failed, which would deny the remote merge. Also rejected: returning `done` after a mismatch; F6 would then continue on an invalid base.

### Fail closed when a trustworthy comparison is unavailable

Check the `mainTree` capability, expected-tree completeness, and read access before calling `prMerge`; if comparison cannot be performed, do not merge. A read can still fail after a remote merge despite a successful preflight. In that case preserve the returned `merge_sha`, stop all further work, and persist an explicit indeterminate post-merge incident for F8 to reconcile by reading main again. Do not invent an actual tree id or rerun `prMerge` while its outcome is uncertain. F8 may convert the incident to a verified match or mismatch after observation; until then the batch remains blocking. This exceptional recovery path needs a distinct incident state from the immutable confirmed mismatch record and is an F8 dependency.

If the consumed F4 class is `real_red` or `inconclusive`, F5 makes no merge call and passes control to F6. A deadline is handled by F8 continuation, not by reclassifying QA. No failure path bypasses reviewer approvals or existing gates.

Rejected: assuming a second `mainTree` read will always succeed, or treating an unavailable tree as a matching tree.

## Reuse

- Reuse F3's batch membership, expected prefix trees, stack builder, and open-batch claim guard; F4's tested full tree and structured class; F7's reviewer removal/reapproval rule; and F8's continuation contract.
- Call existing `src/pr/merge.ts` `prMerge` with its gates unchanged. Use `src/queue/boundaries.ts` `compareTrees` and F13's fake merge/tree/external-move seams.
- Use queue state CAS and transactional store writes for terminal states. `queueUpdate` and the MCP `merge_queue_update` schema already accept `merge_sha`; implementation may use the same transition primitive directly under the owning queue lock.
- Extend the existing `merge_queue_status` result for the operator incident. No new public merge tool, combined PR, or lease broker component is needed.

## Interfaces

Suggested contracts; exact names can follow local conventions:

```ts
type MergeBoundary = {
  prMerge(member: QueueEntry): Promise<MergeResult>;
  mainTree(): Promise<string>;
};
type BatchMergeResult = "done" | "stop";
mergeBatch(batch: MergeQueueBatch, boundaries: MergeBoundary & BatchMergeDeps): Promise<BatchMergeResult>;
batchStore.replaceBaseAndExpectedTrees(batchId, previousBase, newBase, survivors, at): boolean;
batchStore.recordMismatch({ batchId, entryId, pr, expectedTree, actualTree, mergeSha, at }): boolean;
batchStore.latestMismatch(): BatchMismatch | undefined;
```

`BatchMergeDeps` supplies the store, clock, head manifest, approval lookup, and F4/F7 restack/retest handoff. No boundary silently substitutes a missing tree. Tree ids are git trees, while `merge_sha` and head ids are commit ids. The batch's expected-tree sequence is tied to a single base and stack attempt. The last expected tree equals `tested_tree` for green QA. A verified merge advances the base exactly once; a refused member never advances it. One remote merge can have one terminal queue transition and cannot be retried blindly after an uncertain result. Mismatch evidence is durable even after batch closure.

## Data flow

1. F3 builds the stack and records base and prefix trees. Head preparation pushes each member's prefix head; F4 dispatches one QA on the complete stack while required CI checks overlap and reviewers inspect member PRs.
2. F5 reads green QA, full-tree equality, all reviewer approvals, head manifest, and current main tree. Any stale or missing precondition blocks merging.
3. For each member in FIFO order, compare pre-merge main with the current batch base, call `prMerge`, read post-merge main, compare trees, record `merged` and `merge_sha`, then advance the base on a match.
4. External movement restarts the surviving stack attempt; gate refusal removes only its PR and invokes F7; post-merge mismatch records the incident, fails unmerged members, and returns `stop` to F6.
5. After the final match, close the batch when all original members have terminal outcomes. F8 owns continuation and cleanup across run boundaries; the next batch remains blocked until this batch has no unremoved non-terminal member.

## Failure handling

- Missing green QA, changed tested tree, missing approve, changed head, incomplete expected trees, or unavailable pre-merge tree: refuse to call `prMerge` and retain the open batch for the relevant F6/F7/F8 action.
- External main movement before a merge: record a new base and expected trees atomically, run one F4 QA, then reconsider merge eligibility. No member is bounced for the move.
- Gate refusal: bounce the refused PR with the precise failed gate details; F7 removes it, restacks survivors on current verified base, and retests.
- Verified post-merge mismatch: atomically preserve the landed SHA and mismatch evidence, fail every unmerged member, return `stop`, and render the persisted incident in status.
- Lost response or post-merge tree read: stop without another merge. F8 must reconcile the remote PR and main tree before resuming; it must never infer that a failed network call means GitHub did not merge.
- Crash between GitHub merge and store transaction: F8 checks remote merge state and current main before any retry. Its durable cursor must distinguish an attempted merge from a merely queued member; F5 cannot make the network operation transactional.

## Risks

- **CI ancestry:** pre-stacked heads can have the expected trees but different ancestor SHAs from GitHub-created merge commits. Strict up-to-date checks may refuse later PRs; test this rule and the replay before claiming Outcome 1.
- **Head drift:** pushing a pre-stacked head changes the commit under review and checks. The head manifest and per-merge gate recheck must detect drift; F7's own-diff comparison governs reviewer approval after restack.
- **Remote/store gap:** GitHub merge and SQLite commit cannot be atomic. F8 must reconcile a crash or lost response without a second remote merge.
- **Incident visibility:** a closed batch must retain mismatch evidence for `merge_queue_status`; status cannot rely only on `readOpen` or transient logs.
- **Release sequencing:** live `claimNext` remains width one until F3–F8 and F11 are present in one build. F5 depends on F6's `stop` propagation, F7's retest, F8's continuation, and F13's paired replay before batching is enabled.

Key assumption tests with F13: green four-member FIFO merge yields four distinct SHAs and expected prefix trees; CI overlap replay meets 3×; external move causes one new F4 QA before any next merge; gate refusal bounces only its PR and retests survivors; post-merge mismatch retains landed SHA, fails later members, persists batch/expected/actual ids across store reopen, and stops F6 siblings; unavailable tree never initiates a merge; a post-merge read failure never retries the remote merge. No test calls GitHub or a model CLI. For operator sign-off, seed a throwaway queue store with a four-member batch, deterministic green QA and approve results, scripted CI/check delays, and a scripted mismatch after member two. Use F13 stubs for merge and main trees, no live service or test account; confirm `merge_queue_status` shows the incident after a store reopen, then reset by deleting the throwaway store/worktree. The effective-window release gate remains off in production until the coordinated batch-enabled build.

# Reviewer bounce retests the rest
**Status:** Draft
**Feature:** F7 Reviewer bounce retests the rest (#246)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@b42e2f28dfb5c03de9d5b369fec073f2a16e2e65
**User-visible:** no — F5 already renders `restacked after PR #<pr> removal; new QA required` and, when a batch member is `bounced`, `Only PR #<pr> was bounced. Remaining members are being retested.` This slice writes that same reason through the existing status projection and adds no status key, wait state, or sentence. No UX document and no sign-off seed.

Depends on F6 (issue #245), whose architecture is `.maestro/docs/features/merge-queue-batching/F6-bisect-only-a-real-red/architecture.md` at `9631c21` in the sibling worktree and is not in this commit. F7 stacks on that design: `resolve` returns `handoff` when a member of `S` is already `bounced` or `dequeued` and does not restack; `mergeStack` shares `mergeBatch`'s gate-refusal path; migration `2026-11-19-merge-queue-bisect` adds `original_base_tree`, `aborted_at`, and `merge_queue_batch_qa`; `resetActive` skips members of an open batch whose `claimedMemberCount` is at least 2.

Verified project facts at `b42e2f2`: `mergeBatch` bounces a `pr_merge` refusal, calls `removeMember`, and then `restackSurvivors` (`src/queue/batch-merge.ts:103-119`). A member that fails `approvalOf` never bounces; the function returns `handoff/precondition` (`src/queue/batch-merge.ts:15-18,67-68`). `approvalOf` is derived from the attached run report via `reviewerVerdict` (`src/mcp/worker.ts:779-784`, `src/pr/gates.ts:50-59`). `attachReviewRun` writes `review_run_id` only when it is NULL (`src/store/sqlite.ts:942-951`). `replaceBaseAndExpectedTrees` clears `qa_class`, `tested_tree`, `qa_run_id`, `inconclusive_retries`, and `resolve_cursor`, and nulls `head_sha`, and it does not clear `review_run_id` (`src/store/sqlite.ts:984-1004`). `restackSurvivors` ignores the base argument it is given, fetches `origin/<main>`, and restacks on that tree (`src/queue/batch-restack.ts:8-47`). `dequeueEntry` marks one open entry `dequeued` and refuses `merging`; it does not read the batch (`src/queue/queue.ts:130-140`). `recordQaVerdict` rejects a batch class whose `qa_run_id` or final expected tree does not match (`src/queue/verdict.ts:107-115`). `batchActivity` shows a testing or integrating entry's reason when the class is empty and the reason contains `restack` (`src/queue/ops.ts:65-71`). `renderQueueStatus` already prints the removal footer (`src/queue/render.ts:36-41`). F13's `scriptRestackDiff` / `restackDiff` reports `{ pr, before, after, changed }` with `changed` when the strings differ (`test/helpers/fake-drain.ts:11,61,178-186`). There is no merged-diff column. The last migration id in this tree is `2026-11-18-merge-queue-batch-incidents-and-heads`. The decisions below are proposed F7 behavior, not implemented facts.

## Decisions

### Build on F6 and append one migration after its id

F7 does not reimplement bisect, external-move detection, or the post-merge mismatch stop. It adds `removeMemberAndRetest` and calls it from the gate-refusal path F6 extracts into the shared member loop (`mergeBatch` and `mergeStack`), from batch dequeue, from a concluded not-approve, and from the driver when F6 is about to enter `resolve` or a merge. `resolve.ts` stays F6's procedure. F6 already returns `handoff` without restacking when a member of `S` is `bounced` or `dequeued`; F7 performs that removal first, or finishes it when `removal_entry_id` is set. Do not edit, reorder, or reuse `2026-11-19-merge-queue-bisect`. Append `2026-11-19-merge-queue-member-removal` after that id. Array order is the migration order; do not sort these two ids lexicographically (`bisect` would sort first, but the requirement is position in the list). The new columns are nullable or defaulted so existing rows stay valid. `leases.db` is unchanged. `BATCH_ENABLED` stays false.

```sql
ALTER TABLE merge_queue_batch_members ADD COLUMN merged_diff_id TEXT;
ALTER TABLE merge_queue_batches ADD COLUMN removal_entry_id INTEGER REFERENCES merge_queue(id);
ALTER TABLE merge_queue_batches ADD COLUMN needs_retest INTEGER NOT NULL DEFAULT 0;
```

`needs_retest` is only ever 0 or 1. The store writes it. `original_base_tree` and `aborted_at` are not in any F7 `UPDATE` column list, so restack and removal leave them as F6 stored them.

Conflict-prone files, because F6 edits them in the sibling branch and F7 edits them too: `src/store/migrations.ts`, `src/store/sqlite.ts`, `src/store/store.ts`, `src/queue/batch-merge.ts`, `src/queue/boundaries.ts`, `src/queue/batch-restack.ts`, `src/queue/driver.ts`, `src/queue/ops.ts`, `src/queue/queue.ts`, `src/mcp/worker.ts`. `src/queue/resolve.ts` is F6-owned; F7 does not change its steps. `src/queue/render.ts` is not edited.

Rejected: shipping F7 against the pre-F6 inline loop only. F6 is about to move that loop into `mergeStack`, and a second removal path would merge a stack that still contains the rejected PR. Also rejected: inserting the F7 migration above F6's id, or adding these columns to F6's migration script.

### Remove one member with one operation, then restack once on the current batch base

Add `removeMemberAndRetest(batch, entryId, outcome, deps)` in `src/queue/member-removal.ts`. `outcome` is `{ kind: "bounced"; reason: string }` or `{ kind: "dequeued" }`. The reason for a reviewer is the concluded report `result` folded to one line and cut at 500 characters, or `reviewer verdict is not approve` when that text is empty. The reason for a gate refusal stays today's string: each failed gate as `<name>: <detail>`, joined with `"; "`, or `pr_merge refused` when the list is empty. Dequeue sets no reason.

The current batch base is derived, not fetched. Walk unremoved members in `position` order. Start at `batch.base_tree`. Each member whose entry is `merged` advances the base to that member's `expected_tree`. A merged member with no `expected_tree` throws and writes nothing. That derived value is the Terms base: the recorded base when nobody in this batch has merged, otherwise the k-prefix expected tree of the last verified merge. It is not `origin/main`. External movement stays F5's `restackSurvivors`, which still fetches.

Callers pass one entry. A driver that sees several concluded not-approves calls the operation once per entry and does not dispatch the retest qa until a pass finds none left. One call therefore cannot hide a second known rejection inside the retest stack.

Git checkout of that base does not use `resetStack` as it stands. `resetStack` hard-resets to the stack's original base commit and throws unless the tree still equals that commit (`src/queue/stack-git.ts:118-121`). Add `checkoutTree(batchId, path, tree)` on `StackBoundary`. When `tree` equals the prepared base tree, it is `resetStack`. Otherwise it finds a first-parent commit in that stack worktree whose `^{tree}` equals `tree` and `git reset --hard` to that commit. It does not fetch and it does not read `origin/main`. If no such commit exists, it throws, the removal row stays pending, and F8 retries the same operation. Survivors are then applied in FIFO order through the existing `applySurvivors` boundary, which still bounces a dirty or `non_trivial` member by F3's rule. Already `merged` and `failed` members are not applied and keep their SHAs and expected trees.

Rejected: calling production `restackSurvivors` for a removal. It discards the base it is passed and checks out whatever `origin/main` is after a fetch, which is F5's external move. Also rejected: restacking onto `batch.base_tree` after verified merges. The column is not advanced on a matched merge today (`mergeBatch` only moves a local `base`), so that checkout would replay already-merged commits under the survivors.

### Commit the removal and the qa invalidation before the git restack

Two store transactions bracket the git work. Transaction 1, for an open batch, no unresolved incident for this batch, and no `resolve_cursor` that starts with `uncertain_merge:`:

- CAS the entry to `bounced` with the reason, or to `dequeued`. Bounce is allowed from `integrating`, `testing`, `reviewing`, and `merging`. Dequeue from `merging` is refused with the existing `merging` error and writes nothing. Use CAS, as `dequeueEntry` and F3's stack bounce do, not `transition`, so `dequeued` does not need a legal-transition edge.
- `removeMember` sets `removed_at`. A retry that finds the entry already in the outcome state and already removed does not write the terminal state again.
- If every remaining unremoved member is `merged` or `failed`, or none remain, `closeTerminal` closes the batch, `removal_entry_id` stays null, `needs_retest` stays 0, and the result is `closed`. No qa is dispatched. This includes an aborted batch whose last non-terminal member was removed, so a later batch can be claimed.
- Otherwise delete this batch's `merge_queue_batch_qa` rows, set `qa_class`, `tested_tree`, and `qa_run_id` to null, set `inconclusive_retries` to 0, clear a `bisect:` cursor, and set `removal_entry_id` to this entry. Leave `needs_retest` at 0 until the new trees are stored. Do not clear `uncertain_merge:`; that cursor is refused before this write. Do not clear `aborted_at`.

Transaction 1 makes a qa class from a stack that contained the removed PR unusable even if the process dies during git. `recordQaVerdict` then rejects the old run id because it no longer matches. The captured previous `qa_run_id` is stopped best-effort after the commit. A stop failure does not roll the store back.

Git then runs `checkoutTree` and `applySurvivors`. Transaction 2 calls `commitRestack`: the same survivor check and column updates as `replaceBaseAndExpectedTrees` (new base, new expected trees, qa fields cleared again, `head_sha` null, retries 0, cursor null) plus the merged-diff ids, review clears, `removal_entry_id = null`, and `needs_retest = 1`. Survivor reasons become `restacked after PR #<pr> removal; new QA required` for the entry this call removed, in this same transaction, so a thrown restack does not publish the sentence early. `commitRestack` returns false on a base or survivor mismatch and then the pending row stays. `replaceBaseAndExpectedTrees` remains for callers that do not have diff ids; new restacks from this slice and from F5's external-move path use `commitRestack` so the approve rule is one write.

`attachQaRun` sets `needs_retest` to 0 in the same update that stores `qa_run_id`. A second launch sees a non-null `qa_run_id` and does not attach another qa.

Rejected: clearing the class only inside `restackSurvivors` after git succeeds. Today's refusal path already returns `handoff/gate_refused` when that restack throws or the seam is absent, and the old `qa_class` is still stored (`test/queue/batch-merge.test.ts` S4 failure case). A later green merge could then use a tree that contains the bounced PR. Also rejected: storing the pending removal only in `resolve_cursor`. F6's cursor is the bisect pair or `uncertain_merge:`, and `replaceBaseAndExpectedTrees` nulls it.

### Identify the member's merged diff with patch-id, and store it on the member

The merged-diff id is the per-PR diff introduced in the stack: `git diff-tree -p <parentTree> <resultTree> | git patch-id --stable`, first field. `parentTree` is the previous survivor's expected tree, or the current batch base for the first survivor. `resultTree` is that member's expected tree after apply. Git patch-id ignores whitespace and line numbers, so a neighbor's removal does not void an approve when the member's own changed lines are unchanged. A conflict resolution that changes those lines produces a different id. The production command lives behind `MergedDiffPort` in `src/queue/merged-diff.ts` and reads git only through that port. No caller reads `process.env`.

F7 acceptance tests do not run that command. They inject the port from F13: `restackDiff(pr)` supplies `before` and `after`, and `changed` is `before !== after`. A missing script throws `unscripted`, which fails the restack closed and leaves `removal_entry_id` set.

The id is stored on `merged_diff_id`. Transaction 1 writes the before id for each survivor when the column is null and the port can compute it from the current expected trees, before git moves the stack. Transaction 2 writes the after id. If the before id is missing and the port cannot compute it, an attached `review_run_id` is cleared. Keeping an approve we cannot tie to a diff would merge a review of an unknown patch.

F5 external move uses the same port and `commitRestack`. Nobody is bounced and the base is the new main, which remains F5's fetch path. The own-diff rule is the part F5 assigned to F7.

Rejected: comparing the two expected-tree ids, or the member's `source_sha`. Neither changes when conflict resolution rewrites the patch onto a new parent. Also rejected: computing the ids only in memory during the restack. A crash after git and before the review clear would resume without the before value. Also rejected: a diff of the whole prefix against `main`. That changes whenever a neighbor is removed, and the PRD keeps the approve unless this PR's own merged diff changed.

### Keep the approve on the attached run, and clear that id to void it

An approve from this batch is the member's `review_run_id` pointing at a concluded `reviewer` run whose cwd is the owner worktree and whose report passes `reviewerVerdict`. That is today's `approvalOf`. F7 does not add an `approved` column or copy the verdict into the member row. The run row stays after a void so the report remains auditable. Nothing writes the old run id back: `attachReviewRun` only fills NULL, and the retest dispatcher attaches the new run id only.

`clearReviewRun(batchId, entryId, expectedRunId, at)` sets `review_run_id` to NULL only when it still equals `expectedRunId`. Transaction 2 calls it when the after id differs from the before id, or when the before id is missing. An equal id leaves the row, including a review that is still in flight. A null `review_run_id` stays null.

A concluded not-approve is removal, not a void. The driver and `mergeBatch` / `mergeStack` use `reviewerRejection`, which returns the findings string only when the attached run has concluded and `reviewerVerdict` is false. No run, or a run that has not concluded, returns nothing: the member is not bounced, and merge still refuses with `precondition` until an approve exists. After a restack, a not-approve whose `review_run_id` was cleared because the diff changed is not applied. The fresh reviewer decides the new diff.

Rejected: a stored boolean. It can say approved after the report says changes, and `approvalOf` would have two sources. Also rejected: treating every `!approvalOf` as a bounce. A member still waiting on its first reviewer would leave the batch.

### Re-enter F4's batch dispatch, and do not add a qa path

The retest qa is the existing batch dispatch in `src/mcp/worker.ts:540-628`: one `qa` on the stack worktree, `test: true`, setup from `batchSetupNeeded`, lease priority 1, and `queue_child_of` the generation run. Reviewers are the same tool's reviewer branch: owner cwd, no lease, and a refusal when `review_run_id` is already set. Extract the option construction those branches already perform so the driver and the worker share it. The driver calls it only when `needs_retest` is 1, `qa_run_id` is null, `removal_entry_id` is null, expected trees are complete, and the batch is open. It launches the qa and one reviewer for each unremoved survivor whose `review_run_id` is null before it waits on either. A survivor whose id is still set gets zero new reviewer dispatches. A survivor with a null id gets exactly one. This covers a member that never had a reviewer and a member whose approve was voided. An in-flight review whose diff id did not change keeps its id and is not dispatched again.

That driver branch runs before F6's resolve predicate and before the `merge-queue` role dispatch. F6's predicate is false after removal because the class, the bisect cursor, and the memo rows are gone, so this branch is what stops the generation from starting the role model. Tests call the helper with F13's `dispatch` and do not start a model CLI or GitHub. `needs_retest` is not set on F3's initial stack, so the first qa of a batch that has never removed a member stays on today's path.

While `aborted_at` is set, the removal and restack still commit, and the driver does not dispatch qa or the role (F6). `needs_retest` stays 1 until a future generation is allowed to dispatch. This slice does not clear `aborted_at`.

While `removal_entry_id` is set, the driver does not dispatch qa, does not merge, and does not call `resolve`. It calls `removeMemberAndRetest` once to finish the pending restack. A second throw ends the generation and leaves the column for F8.

`mergeBatch` and `mergeStack`, on a gate refusal or a `reviewerRejection`, call this operation instead of `restackSurvivors` and return the existing `handoff/gate_refused` for a refusal and `handoff/precondition` for a reviewer once the store shows the removal. They return `closed` when the operation closes the batch. They do not add a handoff reason. The driver then reads `removal_entry_id` and `needs_retest` rather than inferring a retest from the reason string. F6's rule for a handoff that cleared the class still applies: do not start the sibling half.

`queueDequeue` calls the operation when `readOpen({ entry_id })` returns a batch. A `queued` entry that is not an unremoved member of an open batch stays on `dequeueEntry`, including the `merging` refusal. Dequeue of a `merging` batch member is the same refusal and does not remove the member.

Rejected: a retest dispatcher inside `resolve` or a new MCP tool. F4 already refuses a second qa while `qa_run_id` is set and refuses a second reviewer while `review_run_id` is set. Also rejected: letting the merge-queue role notice a null `qa_run_id` and dispatch the retest. F7's tests are not allowed to start a model CLI, and F6 has already stopped that role for the bisect generation.

### Leave the status sentences as they are

`recordRestackReason` already stores `restacked after PR #<pr> removal; new QA required` on the survivors, and `batchActivity` already projects that reason for `testing` and `integrating` while the class is empty. The text footer already requires a `bounced` batch member before it claims that only that PR was bounced. Reviewer bounce and gate refusal therefore match F5's `mockups/member-bounced.txt` without a renderer change. Dequeue stores the same survivor reason and does not print that footer, because the removed entry is `dequeued`, not `bounced`. The bounced or dequeued row still carries `batch_id` through `forEntry`, which does not filter `removed_at`. No new `batch_activity` string, no new `driver.reason`, and no wait terminal state.

Rejected: a dequeue-specific footer such as "PR #x was dequeued." That is a new operator sentence and would make this slice user-visible. Also rejected: widening `batchActivity` to `reviewing` and `merging`. That would change F5's signed-off status output. The entry `reason` is already what the text row prints when it is set.

## Reuse

- F4's batch child dispatch, `batchSetupNeeded`, priority 1, stack cwd, and `attachQaRun` / `attachReviewRun`. The retest is that path with `qa_run_id` cleared and `review_run_id` cleared only where the merged-diff id changed.
- F5's `mergeBatch` result union, gate-detail reason, `commit` shape of `replaceBaseAndExpectedTrees`, incident stop, and `uncertain_merge:` cursor. External move still uses `restackSurvivors` and its fetch. `commitRestack` is the shared tree write, not a second base rule.
- F6's `resolve` handoff when a member of `S` is already `bounced` or `dequeued`, `mergeStack`'s shared refusal path, `merge_queue_batch_qa`, `original_base_tree`, `aborted_at`, and the `resetActive` guard for `claimedMemberCount >= 2`. F7 deletes memo rows; it does not add a phase to them.
- F3's `removeMember`, `applySurvivors`, `closeTerminal`, and the ordered member list. Dirty and `non_trivial` results during the re-apply still bounce through that helper.
- F1's `reviewerVerdict` and the existing bounce reason on the queue entry. No new verdict vocabulary.
- F13's `createFakeDrain`, including `scriptRestackDiff`, `dispatch`, `reopen`, and the stack-call log. No new fake service.
- The status and wait projections in `src/queue/ops.ts` and `src/queue/render.ts`. No new public MCP tool and no skill edit. F11 describes the removal in the merge-queue skill.

## Interfaces

Suggested contracts. Names can follow the file they land in. String unions, not enums. Relative imports end in `.ts`. No port reads `process.env`.

```ts
type RemovalOutcome = { kind: "bounced"; reason: string } | { kind: "dequeued" };
type RemovalResult =
  | { kind: "closed" }
  | { kind: "retest" }
  | { kind: "pending" }
  | { kind: "refused"; reason: "incident" | "uncertain_merge" | "not_member" | "terminal" | "merging" };

type MergedDiffPort = {
  patchId(parentTree: string, resultTree: string): string;
};

removeMemberAndRetest(batch: MergeQueueBatch, entryId: number, outcome: RemovalOutcome, deps: RemovalDeps): Promise<RemovalResult>;
reviewerRejection(store: Store, batch: MergeQueueBatch, entry: QueueEntry): string | undefined;
commitRestack(id: number, previousBase: string, newBase: string, survivors: readonly { entry_id: number; expected_tree: string; merged_diff_id: string }[], clearReviewEntryIds: readonly number[], at: number): boolean;
clearReviewRun(id: number, entryId: number, expectedRunId: string, at: number): boolean;
```

`RemovalDeps` supplies the store, clock, `StackBoundary` including `checkoutTree`, `MergedDiffPort`, and an optional `stop(ids)` used best-effort on the previous qa id and on a voided reviewer id. `checkoutTree` is additive on `StackBoundary`. The fake records `{ op: "checkout", baseTree }` and does not fetch.

`reviewerRejection` reads the same report object as `approvalOf`. It returns undefined when `approvalOf` would return true, when `review_run_id` is null, or when the run has no `concluded_at`.

Invariants: one removal transaction clears the class before git returns; a `qa_run_id` from a stack that contained the removed member is never stored as the class afterward; survivors are applied in FIFO `position` order on the derived batch base; `origin/main` is not read by this operation; `original_base_tree` and `aborted_at` survive it; `uncertain_merge:` is not cleared; an unresolved incident for this batch causes `refused/incident` and no write; the last non-terminal member closes the batch and dispatches no qa; a kept approve has the same `review_run_id` and an equal `merged_diff_id`; a voided approve has a null `review_run_id` and exactly one later reviewer dispatch; a member with a null `review_run_id` gets one reviewer; `needs_retest` is 1 only after the new expected trees are stored, and returns to 0 in the `attachQaRun` update; `removal_entry_id` is null whenever the batch is closed or the restack has committed. Dequeue of a `queued` entry with no open-batch membership does not create a batch row and does not call `removeMember`.

F5's S4 success observables stay: the refused member is `bounced` with the gate detail, other members are not bounced, the activity reason is the existing removal sentence, the result is `handoff/gate_refused`, and `qa_run_id` is null. The failure observable changes on purpose: a thrown checkout still leaves the member removed and the class null, with `removal_entry_id` set, instead of leaving the old class in place. A missing `restackSurvivors` seam is no longer the gate-refusal implementation.

No sign-off fixture. Acceptance tests in `test/queue/member-removal.test.ts` use one `createFakeDrain` store, script the reviewer report or the gate result, script `restackDiff` per remaining PR, and assert dispatch calls. Reset is `close()` on that fake. No feature flag, test account, or live service.

## Data flow

1. F3 has stored the batch and the expected trees. F4 has attached one qa id and one `review_run_id` per member it dispatched. F5 may have merged a prefix, leaving those members `merged` and the derived base on the last matched `expected_tree`. F6 may be in `resolve` with memo rows and a `bisect:` cursor.
2. A caller observes one removal cause: `reviewerRejection` during F4's wait, during F6 before `resolve` or a sibling, or inside the merge loop; a `pr_merge` gate refusal; or `queueDequeue` of an unremoved batch member. A `queued` non-member skips to today's `dequeueEntry`.
3. Transaction 1 marks that PR, sets `removed_at`, and either closes the batch or clears the class, the tested tree, the qa id, the retries, the bisect cursor, and this batch's memo rows, and sets `removal_entry_id`. Best-effort `stop` runs on the orphaned qa id.
4. If the batch did not close, git checks out the derived batch base and reapplies the unmerged survivors. F3 may bounce a further dirty or `non_trivial` member during that apply. Transaction 2 stores the new base, the new expected trees, the after patch-ids, the review clears, the survivor restack reason, and `needs_retest = 1`, and clears `removal_entry_id`.
5. The driver sees `needs_retest` and a null `qa_run_id`. It does not call `resolve` and does not dispatch the merge-queue role. It dispatches one F4 qa and one reviewer for each survivor with a null `review_run_id`, then waits. `attachQaRun` clears `needs_retest`. A kept approve is not dispatched. Merge waits until that new class is `green` and every remaining member's `approvalOf` is true.
6. F6, if it is entered later, sees no memo for the old member list. A member already `bounced` or `dequeued` makes `resolve` return `handoff` without a further restack. The next qa is the one F4 just stored, not a class from the removed stack.

## Failure handling

- Unresolved incident, or `resolve_cursor` starting with `uncertain_merge:`: return `refused` and do not write. F5 and F8 own those stops.
- `merging` dequeue: throw the existing `merging` error. The member stays in the batch.
- Entry missing, already terminal, or not an unremoved member: `refused` with `not_member` or `terminal`. Dequeue of a non-member `queued` entry never reaches this function.
- Transaction 1 commits and git then throws, including `checkoutTree` finding no commit for the k-prefix: result `pending`, class already null, `removal_entry_id` set, `needs_retest` still 0. The same generation may call the operation once more. Another failure leaves the column. The next run, including after `resetActive`, calls it again and does not merge. F6's `resetActive` guard is required so survivors of a multi-member claim are not returned to solo `queued`.
- `commitRestack` returns false: leave `removal_entry_id` set and do not set `needs_retest`. Do not dispatch qa on the old expected trees.
- Old qa report arrives after the clear: `recordQaVerdict` rejects it. The memo row is gone, so F6 does not consume it as a classify attempt and it does not count as the inconclusive retry.
- Voided reviewer later concludes approve: the id was cleared and is not written back. One new reviewer is dispatched with the retest qa.
- `aborted_at` set: still remove and restack, do not dispatch, do not clear the flag. Closing the batch when no non-terminal member remains is allowed.
- `stop` of the orphaned qa or reviewer fails: membership and the cleared class stay. The late report cannot attach.
- Second removal while `removal_entry_id` is already set: finish that pending restack, then start the new removal. Do not run two checkouts at once.
- `applySurvivors` bounces an extra member: that bounce is F3's, inside this restack, and the final `commitRestack` or `closeTerminal` sees whoever remains. No extra qa is dispatched for the intermediate list.

## Risks

- **F6 has not merged.** The gate path this slice replaces is still inline at `batch-merge.ts:103-119` on `b42e2f2`, while F6's architecture moves it into `mergeStack`. Implement F7 on the F6 branch. Editing `b42e2f2`'s copy will conflict on every file in the dependency decision. `resolve.ts` must already return `handoff` for a bounced or dequeued member of `S` before F7's driver relies on it.
- **k-prefix commit is gone.** `checkoutTree` fails closed when the stack worktree has no first-parent commit at the derived tree. That happens if an earlier rebuild discarded those commits. The assumption test is a removal after one verified merge whose stack log contains that tree: the checkout base equals the merged member's `expected_tree`, and no fetch is recorded. The paired test deletes that commit and asserts `pending`, a null class, and no `pr_merge`.
- **Stale half memo.** Deleting `merge_queue_batch_qa` is what stops F6 from merging a green half that never contained the rejected PR before the remainder has one new qa. Leaving the rows would violate the PRD's "one new qa before any further merge." The assumption test is a four-member batch with a green memo for the later pair, a not-approve on the first PR, and zero merges until the new qa is scripted green.
- **resetActive.** F7 does not add a second guard. If F6's `claimedMemberCount >= 2` skip is absent, a crash requeues survivors and the open batch still holds them. The assumption test reopens the store after transaction 1 and asserts the survivors are still in the same batch.
- **External move and removal in one generation.** F7 does not look at `origin/main`. If main moved after the last verified merge, this restack still uses the k-prefix, and F5's next merge attempt classifies the external move. The assumption test scripts `moveMain` and asserts the removal checkout base is the k-prefix, then a later `mergeBatch` still takes the external-move handoff.
- **Approve kept by mistake.** A port that returns equal ids for a rewritten patch keeps a void approve. Acceptance tests only see the injected before/after strings. One temporary-repository test of `gitPatchId` pins `--stable` on two trees that differ only by line offset (same id) and on a one-line content change (different id). That test does not call GitHub or a model CLI. The criterion tests themselves stay on F13.
- **First qa versus retest.** `needs_retest` is the only driver signal for the model-free dispatch. Setting it inside `setExpectedTrees` would steal F4's first qa. The assumption test is a fresh batch with a null class and zero removed members: the removal helper is not called, and `needs_retest` stays 0.
- **Release sequencing.** The live window stays 1 until F3 through F8 and F11 are in one build. F8 resumes `removal_entry_id` and `needs_retest`; this slice stores them and does not implement stall, crash, or driver-replacement policy beyond the pending retry above. F11 documents the removal. This slice must not set `BATCH_ENABLED`.

Key assumption tests, all through F13 unless the single patch-id unit test is named: a scripted not-approve bounces only that member with the findings, leaves the others unmerged, clears `qa_run_id`, and dispatches one qa and no GitHub call; the last member closes the batch and dispatches no qa; a batch-member dequeue restacks and retests, while a `queued` non-member dequeue does not touch a batch; equal before and after ids keep `review_run_id` and dispatch zero reviewers for that member; different ids clear it and dispatch exactly one reviewer, and that call is recorded before the helper waits on the qa; a gate refusal restacks on the derived base, not a fetched main; a store `reopen` after transaction 1 still has a null class and a set `removal_entry_id`, and the resume does not merge; `recordQaVerdict` rejects the old qa id; dequeue of `merging` still throws; an `uncertain_merge:` cursor is unchanged. No criterion test calls GitHub or a model CLI.

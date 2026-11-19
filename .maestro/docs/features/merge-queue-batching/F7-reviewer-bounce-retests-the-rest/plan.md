# Reviewer bounce retests the rest build plan

**Status:** Approved
**Feature:** F7 Reviewer bounce retests the rest (#246)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@b42e2f28dfb5c03de9d5b369fec073f2a16e2e65
**Architecture:** .maestro/docs/features/merge-queue-batching/F7-reviewer-bounce-retests-the-rest/architecture.md@a195aa92847a895a10e83a3836c9ca55296c09a7
**QA plan:** .maestro/docs/features/merge-queue-batching/F7-reviewer-bounce-retests-the-rest/qa-plan.md@d96414e7ab0217bd0f419a52fd8fa051bae3e765

## Global constraints

- Work test first. Task 1 writes failing automated tests for every scenario S1–S24 before production implementation. There is no manual scenario and no UX document: this slice is not user-facing. Preserve the approved PRD, architecture, and QA contracts. The controller reviews each diff with `git diff` and the `reviewer` role.
- **Start only after F6 has merged.** F6 (#245) is not on main yet. Its plan and architecture live in the sibling worktree `/home/fugufish/Code/maestro/.maestro/worktrees/feat-245-bisect-only-a-real-red-merge-queue-batch` (plan: `.maestro/docs/features/merge-queue-batching/F6-bisect-only-a-real-red/plan.md`). Implementation of this plan starts only after that branch is merged to main and this branch has merged main. Do not vendor F6 source into this branch. Every task below relies on these F6 symbols already behaving as that plan specifies:
  - `resolve` in `src/queue/resolve.ts`. At the same boundaries as abort, a member of `S` that is already `bounced` or `dequeued` makes `resolve` return `{ kind: "handoff", reason: "precondition" }` and drop the old split. It does not restack. F7 does not edit `src/queue/resolve.ts` and does not add a `ResolveResult` arm.
  - `mergeStack` and the shared member loop in `src/queue/batch-merge.ts` (F6 Task 3). `mergeBatch` and `mergeStack` share external-move restack, gate refusal, post-merge comparison, `pending_comparison`, `confirmed_mismatch`, and `uncertain_merge:`. F7 replaces the gate-refusal arm of that one loop. It does not add a second removal path.
  - `merge_queue_batch_qa`, created by migration `2026-11-19-merge-queue-bisect`, and its accessors `insertQa`, `qaFor`, `classifyQa`, and `vanishQa`. F7 deletes one batch's rows inside removal transaction 1. A deadline that does not remove a member still finds its `dispatched` row.
  - `resetActive` in `src/queue/queue.ts`. It skips members of an open batch whose `claimedMemberCount` is at least 2. F7 does not edit that guard and does not edit `src/queue/queue.ts`.
  F7 also reads F6's `original_base_tree`, `aborted_at`, `advanceBase`, the `bisect:` cursor, and the dispatch `stop` helper. It does not change their contracts. A `precondition` handoff that changed nothing is still F6's "end the generation once" only when `needs_retest` is 0, `removal_entry_id` is null, and this call left the class in place.
- Follow AGENTS.md: Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties), `.ts` suffixes on relative imports, no new dependencies or native modules. Only `src/config/` and `src/runner/` read `process.env`, except the existing out-of-process OpenCode plugin. This slice adds no `process.env` read. New git calls use `git` from `src/worktree/worktree.ts` with an explicit `env` argument, except `git patch-id --stable`. That command reads the patch on stdin, and `git` at `src/worktree/worktree.ts:19` sets stdin to `"ignore"`, so it cannot feed the patch. Task 3 adds `gitWithInput` beside `git` in that file and uses it only for `patch-id`. The env-less helper inside `src/queue/stack-git.ts` stays as it is and is not used for new calls.
- `src/store/migrations.ts` is append-only. Add exactly one new entry, `2026-11-19-merge-queue-member-removal`, immediately after F6's `2026-11-19-merge-queue-bisect`. Array order is the migration order. Do not sort these two ids lexicographically, and do not edit, reorder, remove, or reuse an existing id, including F6's. The new columns are nullable or defaulted so rows that already exist still open. Do not change `leases.db` schema or major version.
- Keep `BATCH_ENABLED = false` (`src/queue/window.ts`) and the live one-entry `claimNext` drain unchanged. Do not edit `src/queue/window.ts`. F11 owns `plugin/skills/merge-queue/SKILL.md` and the rest of `docs/`. This plan has no tech-writer task.
- **Result contract.** String unions, not enums. Task 5 exports these from `src/queue/member-removal.ts`. Task 1 asserts against this shape and does not add the production module:

  ```ts
  type RemovalOutcome = { kind: "bounced"; reason: string } | { kind: "dequeued" };
  type RemovalResult =
    | { kind: "closed" }
    | { kind: "retest" }
    | { kind: "pending" }
    | { kind: "refused"; reason: "incident" | "uncertain_merge" | "not_member" | "terminal" | "merging" | "missing_expected_tree" };
  ```

  `missing_expected_tree` is the no-write refusal for a `merged` member that has no `expected_tree`. The architecture's suggested union omitted that arm; the decision text requires the refusal. `closed` means no qa is dispatched and either transaction 1 ran `closeTerminal` before `removal_entry_id` was set, or the post-apply path ran `closeAfterRemoval`, which closes the batch, clears `removal_entry_id`, and keeps `needs_retest` at 0. `retest` means transaction 2 stored new expected trees and set `needs_retest` to 1. `pending` means transaction 1 committed and git, the after `patchId`, or `commitRestack` did not finish, so `removal_entry_id` stays set and `needs_retest` stays 0. `refused` writes nothing.
- **Two transactions around the git work.** Transaction 1, for an open batch with no unresolved incident for this batch and no `resolve_cursor` that starts with `uncertain_merge:`: CAS the entry to `bounced` with the reason, or to `dequeued` with no reason; `removeMember` sets `removed_at`. Bounce uses `transition`, because `integrating`, `testing`, `reviewing`, and `merging` may already move to `bounced`. Dequeue uses `cas`, because `dequeued` is not a legal transition target. A retry that finds the entry already in the outcome state and already removed does not write the terminal state again. If every remaining unremoved member is `merged` or `failed`, or none remain, `closeTerminal` closes the batch, `removal_entry_id` stays null, `needs_retest` stays 0, and the result is `closed`. Otherwise delete this batch's `merge_queue_batch_qa` rows, null `qa_class`, `tested_tree`, and `qa_run_id`, set `inconclusive_retries` to 0, clear a cursor only when it starts with `bisect:`, and set `removal_entry_id`. Leave `needs_retest` at 0 until transaction 2. Leave `original_base_tree` and `aborted_at` untouched. Do not clear `uncertain_merge:`. Best-effort `stop` of the captured qa id runs after the commit. A stop failure does not roll the store back. Git then runs `checkoutTree` and `applySurvivors`. If that apply leaves no non-terminal unremoved member, `closeAfterRemoval` closes the batch in one write that sets `removal_entry_id` to null and `needs_retest` to 0, and the result is `closed`. `closeTerminal` does not clear `removal_entry_id`, and transaction 1 has already stored it, so this path does not call `closeTerminal`. Otherwise transaction 2 calls `commitRestack` and, in that same `store.tx`, writes `restacked after PR #<pr> removal; new QA required` on the survivors of the entry this call removed. `store.tx` is reentrant. `commitRestack` returning false throws out of that transaction, so the reason is not published, `needs_retest` stays 0, and `removal_entry_id` stays set.
- **Derived base.** Walk unremoved members in `position` order, starting at `batch.base_tree`. Each member whose entry is `merged` advances the base to that member's `expected_tree`. A `merged` member with no `expected_tree` returns `refused` / `missing_expected_tree` and writes nothing. That derived value is the checkout base. It is not `origin/main` and it is not a fetch. `commitRestack` writes it into `base_tree`. F6's `resolve(survivors, batch.base_tree)` is unchanged; a later resolve sees the post-removal base because the column moved.
- **Own diff.** The merged-diff id is the first field of `git patch-id --stable` run on the stdout of `git diff-tree -p <parentTree> <resultTree>`. `diff-tree` goes through `git`. `patch-id` goes through `gitWithInput`, because `git` ignores stdin. `parentTree` is the previous survivor's expected tree, or the derived base for the first survivor. Transaction 1 stores the before id when `merged_diff_id` is null. Transaction 2 stores the after id. An equal pair keeps `review_run_id`. A different pair, or a missing before id, clears it through `clearReviewRun` when it still equals the expected run id. The run row stays. `attachReviewRun` fills only NULL, so a voided id is not written back. Production and acceptance tests both call `MergedDiffPort.patchId(parentTree, resultTree)` at each phase. Before transaction 1 commits, `resultTree` is the survivor's current expected tree and the return value is the before id. After `applySurvivors`, `resultTree` is the survivor's new expected tree and the return value is the after id. `parentTree` for a removal phase is the previous survivor's expected tree in that phase, or the derived base for the first survivor. External move does not use that derived base and does not use the fetched tree as the before parent. Its before parent is the stored `batch.base_tree` for the first reapplied survivor, then the previous survivor's old expected tree. Its after parent is the fetched `origin/<mainRef>` tree for the first reapplied survivor, then the previous survivor's new expected tree. An unchanged own diff therefore keeps `review_run_id`. Production passes `gitMergedDiff(repo, env)`. Acceptance tests pass Task 1's adapter over F13 `scriptRestackDiff`: the before pair returns that PR's scripted `before`, and the after pair returns the scripted `after`. There is no `restackDiff(pr)` dependency. A missing script or a pair the adapter does not know throws `unscripted`. That throw writes nothing on the before call, and leaves the removal `pending` on the after call. The only tests that run git are S20 and the S13 external-move test. Both use one local temporary repository and no network.
- **Retest dispatch.** The retest is F4's batch child: one `qa` on the stack cwd, `test: true`, setup from `batchSetupNeeded`, lease priority 1, `queue_child_of` the generation run, plus one reviewer in the owner cwd with no lease for each unremoved survivor whose `review_run_id` is null. Survivors whose id is still set get zero reviewer dispatches. Launch those calls before waiting. `attachQaRun` sets `needs_retest` to 0 in the same update that stores `qa_run_id`. The driver calls this only when `needs_retest` is 1, `qa_run_id` is null, `removal_entry_id` is null, `aborted_at` is unset, expected trees are complete, and the batch is open. It runs before F6's resolve predicate and before the merge-queue role dispatch. It does not call `resolve` and does not start a sibling `resolve`. `aborted_at` still suppresses the dispatch. The removal and restack still commit while the flag is set, and the flag is not cleared.
- **Tests.** Use F13 `createFakeDrain` (`test/helpers/fake-drain.ts`) for store, dispatch, `scriptRestackDiff` (read back through Task 1's `MergedDiffPort` adapter, not through `restackDiff(pr)`), `reopen`, and the stack-call log. Automated tests start no model CLI and no GitHub client. S20 and the S13 external-move test are the only ones that run git, each in one local temporary repository and with no network. Do not edit `src/queue/render.ts`. The bounced footer and the removal sentence already render. Dequeue does not add a footer.
- Run targeted files with `npm run test:file -- <files>`, never bare `node --test`. After Wave 5, acquire the heavy-command lease, run `npm run test:quiet` once, and release the lease. `Tier: pool` means no explicit tier override. No task needs a named tier.

## Waves

Wave 1 is Task 1 alone and makes every S1–S24 assertion red where F7 behavior is missing. Cases that already match shipped F5 or F6 behavior stay green and are reported as such. Wave 2 is Tasks 2, 3, and 4: the store, the patch-id port, and `checkoutTree`. They depend only on Task 1 and touch disjoint files. Task 3 is the only task that edits `src/worktree/worktree.ts`. Wave 3 is Tasks 5, 6, and 7: removal, the external-move own-diff write, and the shared retest dispatch. Task 5 depends on Tasks 2, 3, and 4. Task 6 depends on Tasks 2 and 3. Task 7 depends on Task 2. None of the three depends on another, and their files are disjoint. Wave 4 is Tasks 8 and 9: the shared merge loop and batch dequeue. Task 8 depends on Tasks 5 and 7. Task 9 depends on Task 5. Neither depends on the other, and they touch disjoint files. Wave 5 is Task 10, the driver, which depends on Tasks 5 through 9 so the integrated suite runs after those paths exist. No two tasks in the same wave touch the same file.

### Task 1. Write failing tests for all F7 automated scenarios

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/queue/member-removal.test.ts, test/queue/merged-diff.test.ts, test/queue/driver.test.ts, test/queue/verdict.test.ts, test/queue/render.test.ts, test/store/batches.test.ts, test/queue/queue.test.ts, test/queue/batch-merge.test.ts, test/store/migrations.test.ts, test/queue/status.test.ts, test/helpers/fake-drain.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15, S16, S17, S18, S19, S20, S21, S22, S23, S24

Do not add production behavior. Load `removeMemberAndRetest`, `reviewerRejection`, `gitPatchId`, and `dispatchRetest` with a dynamic `import()`. When the export is missing, fail that test with `F7 removeMemberAndRetest is not implemented`, `F7 reviewerRejection is not implemented`, `F7 gitPatchId is not implemented`, or `F7 dispatchRetest is not implemented`, so each file still loads. For store methods that Task 2 adds, fail with `typeof accessor === "function"` until they exist. Keep every existing test in the touched files. Use the QA plan's test titles verbatim.

On `createFakeDrain`, add `checkoutTree(batchId, path, baseTree)` that pushes `{ op: "checkout", batchId, path, baseTree }` onto `stackCalls` and can throw a scripted error. Add `scriptCheckout(error?: Error)`. The fake does not record a fetch. Keep `scriptRestackDiff` and `restackDiff`. Add `mergedDiffFromScripts(drain, phases)` in this file. It returns a `MergedDiffPort`. Each phase is `{ pr: number; before: { parent: string; result: string }; after: { parent: string; result: string } }`. `patchId(parentTree, resultTree)` finds the phase whose `before` or `after` pair equals that pair, then returns `drain.restackDiff(pr).before` or `.after`. `restackDiff` still throws `FakeDrainError` with code `unscripted` when that PR has no `scriptRestackDiff` row. An unknown pair throws the same `unscripted`. When the before pair and the after pair are the same and the scripted ids differ, throw `unscripted`, so a content change cannot hide behind one tree. When those pairs are the same and the ids are equal, return that id. The before `result` is the member's expected tree before restack. The after `result` is the tree `apply` returns (`tree-${entry.id}` unless the test scripts another). The before `parent` is the derived base for the first survivor and the previous survivor's current expected tree for the next. The after `parent` uses the new expected trees the same way. Acceptance tests pass this port as `diff`. They do not pass `restackDiff(pr)` and they do not call `gitPatchId`.

In `test/queue/member-removal.test.ts`, drive one `createFakeDrain` store. Script the reviewer report or the gate result, call `scriptRestackDiff` per remaining PR, pass `mergedDiffFromScripts` as `diff`, and assert dispatch calls. Reset is `close()`. A phase table that has the before pair and omits the after pair leaves the removal `pending` with `removal_entry_id` set. Omitting the before pair throws `unscripted` and writes nothing.

- S1 `S1: a concluded not-approve bounces only its member across the F4, F6 and merge boundaries`. One concluded not-approve, observed while the F4 role is still polling, before F6 `resolve`, and inside the shared member loop, bounces only that PR with the folded findings and removes it. No other member is bounced for those findings. All stay unmerged. A missing reviewer and a still-running reviewer leave the member in place, and merge still returns `handoff` / `precondition`.
- S2 `S2: survivors restack on the derived base and require one new F4 qa before merging`. At least one survivor remains. Survivors are applied in FIFO `position` order on the derived base, new expected trees are stored, and exactly one new qa is dispatched on the stack cwd before any merge. A class or qa id from a stack that contained the rejected PR cannot be consumed to merge a survivor.
- S3 `S3: removing the final member closes the batch and dispatches no qa`. The last non-terminal member closes the batch through `closeTerminal` in transaction 1. `needs_retest` is 0, `removal_entry_id` is null, and no qa is dispatched, including when `aborted_at` is set. A second arrangement leaves one active survivor after that transaction, scripts `apply` as `non_trivial` (or a dirty owner) so `applySurvivors` bounces that survivor and keeps F3's reason, and asserts the result is `closed`, the batch state is `closed`, `removal_entry_id` is null, `needs_retest` is 0, and no qa is dispatched. That arrangement stays red until Task 2's `closeAfterRemoval` exists and Task 5 calls it. Task 1 writes the test. Task 5 is the implementing task for this path and already covers S3. The store assertion below is Task 2's.
- S4 `S4: a batch-member dequeue restacks and retests like a reviewer bounce`. The dequeued row keeps `batch_id`. Survivors get `restacked after PR #<pr> removal; new QA required`. The dequeued row has no bounce reason.
- S5 `S5: an unchanged diff keeps the approve and only missing reviewers are dispatched`. An approved survivor whose scripted before and after ids are equal keeps `review_run_id` and gets zero reviewer dispatches. A survivor with no reviewer result gets exactly one reviewer in its owner cwd, in parallel with the one retest qa. The qa cwd is the stack worktree.
- S6 `S6: a changed diff voids the approve and dispatches one fresh reviewer`. The changed survivor's `review_run_id` becomes null. The run row remains. Exactly one fresh reviewer is dispatched. A later approve on the voided run does not write that id back.
- S7 `S7: F13-only assertions for a bounced member and unmerged survivors`. The fake records no `prMerge` and no fetch. Dispatch roles are only the scripted `qa` and `reviewer`. The bounced member stays `bounced` until the new qa is scripted green, and the others stay unmerged until then.
- S8 `S8: equal restack diff ids keep the approve with zero reviewer dispatches`. Equal injected ids, one retest qa, zero reviewer dispatches for that member, `review_run_id` unchanged.
- S9 `S9: different restack diff ids void the approve and dispatch one reviewer before the wait`. The reviewer call is on the dispatch log before `dispatchRetest` waits on the qa. Exactly one reviewer and one qa.
- S10 `S10: transaction 1 invalidates QA before checkout and a git throw stays pending`. After the scripted checkout throw, the entry is terminal, `removed_at` is set, `qa_class` is null, `removal_entry_id` is the entry, `needs_retest` is 0, and no `prMerge` ran. The checkout log is empty of fetches.
- S11 `S11: removal checks out the derived k-prefix base without fetching main and fails closed when that commit is gone`. After one verified merge, the checkout `baseTree` equals that member's `expected_tree`. A scripted `moveMain` does not change the checkout base. Deleting the first-parent commit at that tree returns `pending`, leaves the class null, and records no `prMerge`. A later `mergeBatch` still takes the external-move handoff.
- S12 `S12: removal deletes stale memo rows and blocks half merges until the retest`. Four members, a green memo for the later pair, a not-approve on the first. This batch's `merge_queue_batch_qa` rows are gone. No member merges until one new qa is scripted green.
- S15 `S15: a merging dequeue is refused with no write`. `removeMemberAndRetest` returns `refused` / `merging`. The member stays in the batch. No class clear and no checkout.
- S16 `S16: incidents and an uncertain_merge cursor refuse removal without a write`. An unresolved incident for this batch, and a cursor starting with `uncertain_merge:`, each return `refused` before transaction 1. The class, the cursor bytes, and the member rows are unchanged.
- S17 `S17: an aborted batch can still close on the last removal`. `aborted_at` stays set. The last non-terminal removal still closes the batch.
- S18 `S18: resume finishes the pending removal without merging`. Reopen is the other half of this scenario, in `batches.test.ts`. Resuming calls the operation again, finishes the same checkout, and does not merge. A second scripted throw leaves `removal_entry_id` set. `resetActive` leaves the survivors in that open batch when `claimedMemberCount` is at least 2, which is F6's guard. If that assertion is already green, report it. Do not reimplement the guard.
- S21 `S21: reviewerRejection findings, default reason and multi-rejection draining`. Findings are the concluded not-approve report folded to one line and cut at 500 characters. Empty text returns `reviewer verdict is not approve`. A missing run and a run with no `concluded_at` return nothing. Two concluded not-approves are removed one at a time: the second removal starts only after the first returns `retest`, `closed`, or `pending`.
- S22 `S22: a thrown checkout leaves a pending removal instead of the old class`. The member is removed, the class is null, and `removal_entry_id` is set.

In `test/queue/merged-diff.test.ts`, S20 `S20: patch-id ignores line offset and detects a content change in a temp repo`. One `mkdtemp` repository. Two trees that differ only by line offset return the same `--stable` id. A one-line content change returns a different id. No GitHub client and no model CLI.

In `test/queue/driver.test.ts`:

- S1 `S1: a rejection during F4 polling stops the role with the dispatch stop helper and leaves aborted_at unset`. Use the held-run pattern F6's driver tests use for a role that is still this generation's run. `stop` is the dispatch helper. `queueStop` is not called. `aborted_at` stays unset.
- S13 `S13: the retest dispatch gate and first-qa protection`. The driver dispatches a retest only when `needs_retest` is 1 and `removal_entry_id` is null, with `qa_run_id` null, `aborted_at` unset, expected trees complete, and the batch open. A fresh batch with a null class and zero removed members does not call the removal helper, and `needs_retest` stays 0. An external move does not set `needs_retest`.
- S17 `S17: an aborted batch removes but does not dispatch a retest`. The removal may commit. Neither the retest qa nor the merge-queue role is dispatched. The flag stays set.
- S21 `S21: one removal at a time before the retest dispatch`. The retest dispatch is absent until a pass finds no concluded not-approve left.

In `test/queue/verdict.test.ts`:

- S2 `S2: a class from the rejected stack is no longer stored`. After removal, `qa_class` is null.
- S19 `S19: a verdict from the removed stack's qa id is rejected`. `recordQaVerdict` for that old id throws. It is not stored as a class, it does not increment `inconclusive_retries`, and F6 `qaFor` does not return a memo row for that batch. Do not edit `src/queue/verdict.ts` in this task. The existing mismatch check is what later tasks rely on.

In `test/queue/render.test.ts`:

- S4 `S4: a dequeued removal does not print the bounced-only footer`. A `dequeued` row with `batch_id` and a survivor reason that contains `removal; new QA required` does not print `Only PR #`.
- S24 `S24: the removal reason renders without a dequeue footer`. The existing removal sentence renders. No new dequeue sentence appears.

In `test/store/batches.test.ts`:

- S3 `S3: removing the final member closes the batch and dispatches no qa`. After `invalidateRemovedStack` has set `removal_entry_id`, and every unremoved member is `merged` or `failed` (`readOpen` hides removed members, so a bounced survivor is not in that set), `closeAfterRemoval` returns true. Reopen shows `state` `closed`, `removal_entry_id` null, and `needs_retest` 0. `original_base_tree` and `aborted_at` stay. A batch that still has a non-terminal unremoved member returns false and leaves `removal_entry_id` and `needs_retest` unchanged. This assertion does not call `closeTerminal`. Task 1 writes it. Task 2 implements `closeAfterRemoval` and covers S3.
- S10 `S10: the removal clear and pending row are persisted`. Transaction 1's store write nulls the class, the tested tree, and `qa_run_id`, zeroes `inconclusive_retries`, clears a `bisect:` cursor, sets `removal_entry_id`, and leaves `needs_retest` at 0. `original_base_tree` and `aborted_at` stay. The row survives `reopen`.
- S12 `S12: a deadline without removal keeps dispatched memo rows`. With no removal, `qaFor` still returns the `dispatched` row. If this is already green from F6, report it.
- S13 `S13: needs_retest lifecycle and removal_entry_id invariants`. `needs_retest` becomes 1 only inside `commitRestack` when `needsRetest` is true, returns to 0 inside `attachQaRun`, stays 0 when `needsRetest` is false, and is 0 with `removal_entry_id` null when the batch is closed or the restack commits. `setExpectedTrees` does not set it.
- S18 `S18: reopen after transaction 1 keeps the pending removal and the F6 reset guard`. Reopen shows a null class and a set `removal_entry_id`. `resetActive` does not move those survivors to solo `queued`.

In `test/queue/queue.test.ts`:

- S14 `S14: a queued non-member dequeue stays the single-entry path`. A `queued` entry that `readOpen({ entry_id })` does not return is `dequeued` through `dequeueEntry`. No batch row is created and `removeMember` is not called.
- S15 `S15: queueDequeue still throws the merging QueueError`. The message is `merge queue: pr <pr> is merging` and the code is `merging`. The batch is unchanged.

In `test/queue/batch-merge.test.ts`, pass `mergedDiffFromScripts` as `diff` on the merge dependencies. Do not pass `restackDiff`. Keep the existing success test `S4: certain gate refusal bounces only that member and restacks survivors` and its observables: only the refusing PR is `bounced` with the gate detail, the other member is not bounced, the result is `handoff` / `gate_refused`, and the activity reason is `restacked after PR #<pr> removal; new QA required`. Add `F5 S4 carryover: a gate refusal bounces only its member and uses removal` with those observables plus `qa_run_id` null. Rewrite `S4: a refusal remains a gate-refused handoff if restack fails or is unavailable`: drop the missing `restackSurvivors` seam. A thrown checkout still returns `handoff` / `gate_refused`, the member is removed, the class is null, `removal_entry_id` is set, and the survivor reason stays unset. Leave the other F5 tests in this file unchanged, including `S7: consumed red and inconclusive QA classes hand off without merging or redispatch`.

Add `S13: an external move keeps review_run_id when the own diff is unchanged` in this file. It calls the real `restackSurvivors`, not the fixture stub. Build a local file origin the way the existing fetch test does, with no network. Two survivors, no merged prefix. The stored `batch.base_tree` is the old main tree. Each survivor's current expected tree is a commit on that base whose own file change is one added line. Advance `origin/main` with an unrelated line, and prebuild the replay of those same two lines onto that fetched tree. Satisfy the existing guards: canonical stack path, recorded source SHAs, and the run lock. The boundary's `apply` returns those prebuilt trees in order. `patch-id` of `(old base, first old expected)` equals `patch-id` of `(fetched base, first new expected)`, and `patch-id` of `(first old expected, second old expected)` equals `patch-id` of `(first new expected, second new expected)`. `patch-id` of `(fetched base, first old expected)` differs, so a before id taken against the fetched base voids the approve. After `restackSurvivors` returns, both `review_run_id` values are unchanged, both `merged_diff_id` values are those equal ids, `needs_retest` is 0, and `removal_entry_id` is null. Task 1 writes this test. It stays red until Task 6 stores the ids with those parents. Task 6 is the implementing task and already covers S13.

In `test/store/migrations.test.ts`, S23 `S23: the F7 migration appends after the bisect id and opens old stores`. The id `2026-11-19-merge-queue-member-removal` appears once, at the index immediately after `2026-11-19-merge-queue-bisect`. A store migrated through the bisect id, then opened with the new id, still reads its old batch. `needs_retest` is 0, `removal_entry_id` is null, and `merged_diff_id` is null. `leases.db` user version and table list stay as in the existing lease-schema test. Import `BATCH_ENABLED` and assert it is false.

In `test/queue/status.test.ts`, S24 `S24: removal reuses the F5 status projection without new keys`. `queueStatus` has no new field. A survivor in `testing` or `integrating` with an empty class and the removal reason projects that reason through the existing `batch_activity`. A `bisect:` cursor that removal cleared no longer projects F6's bisect line. `forEntry` still supplies `batch_id` on the bounced and dequeued rows. A `dequeued` removal does not add a wait terminal state.

Run `npm run test:file -- test/queue/member-removal.test.ts test/queue/merged-diff.test.ts test/queue/driver.test.ts test/queue/verdict.test.ts test/queue/render.test.ts test/store/batches.test.ts test/queue/queue.test.ts test/queue/batch-merge.test.ts test/store/migrations.test.ts test/queue/status.test.ts`. Report which cases are red for missing F7 behavior and which are already green. Do not add production stubs to hide failures.

### Task 2. Append the member-removal migration and store writes

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/store/migrations.ts, src/store/store.ts, src/store/sqlite.ts
**Covers:** S3, S10, S12, S13, S18, S23

Append migration `2026-11-19-merge-queue-member-removal` after `2026-11-19-merge-queue-bisect`:

```sql
ALTER TABLE merge_queue_batch_members ADD COLUMN merged_diff_id TEXT;
ALTER TABLE merge_queue_batches ADD COLUMN removal_entry_id INTEGER;
ALTER TABLE merge_queue_batches ADD COLUMN needs_retest INTEGER NOT NULL DEFAULT 0;
```

`removal_entry_id` is a `merge_queue` entry id by convention, with no foreign key. Do not edit F6's migration. Do not add these columns to any earlier script.

Add the fields on the types. `MergeQueueBatch` gains optional `removal_entry_id?: number` and `needs_retest?: number`. `MergeQueueBatchMember` gains optional `merged_diff_id?: string`. `readOpen` already copies non-null batch columns, so `needs_retest` of 0 is present after the migration. Add `merged_diff_id` to the member `SELECT` and mapping. Readers treat a missing `needs_retest` as 0.

Add these methods on `Store.mergeQueue.batches` and the SQLite implementation. Keep every F6 method. `setExpectedTrees` and `replaceBaseAndExpectedTrees` do not mention `needs_retest`, `removal_entry_id`, `merged_diff_id`, `original_base_tree`, or `aborted_at`.

- `deleteQaMemos(batchId: number): void`. Deletes `merge_queue_batch_qa` rows for this batch only.
- `invalidateRemovedStack(id: number, entryId: number, at: number): boolean`. Open batch only. Nulls `qa_class`, `tested_tree`, and `qa_run_id`, sets `inconclusive_retries` to 0, sets `resolve_cursor` to null only when it starts with `bisect:`, sets `removal_entry_id` to `entryId`, and leaves `needs_retest` at 0. Does not change `original_base_tree` or `aborted_at`. Returns false when the batch is not open, with no write.
- `recordMergedDiffIfAbsent(id: number, entryId: number, diffId: string, at: number): boolean`. Sets `merged_diff_id` only when the open batch's unremoved member has that column null and `diffId` is non-empty.
- `clearReviewRun(id: number, entryId: number, expectedRunId: string, at: number): boolean`. Sets `review_run_id` to null only when it still equals `expectedRunId`.
- `commitRestack(id: number, previousBase: string, newBase: string, survivors: readonly { entry_id: number; expected_tree: string; merged_diff_id: string }[], clearReviewEntryIds: readonly number[], at: number, needsRetest: boolean): boolean`. The same open-batch, previous-base, and non-terminal survivor checks as `replaceBaseAndExpectedTrees`. On success, sets `base_tree`, each survivor's `expected_tree` and `merged_diff_id`, nulls `head_sha`, nulls the qa fields, zeroes retries, and nulls `resolve_cursor`. It returns false with no write when `resolve_cursor` starts with `uncertain_merge:`, so that prefix is never cleared here. It calls the same update as `clearReviewRun` for each id in `clearReviewEntryIds`. When `needsRetest` is true it sets `needs_retest` to 1 and `removal_entry_id` to null. When false it leaves both columns as they were. It does not change `original_base_tree` or `aborted_at`. `replaceBaseAndExpectedTrees` stays for callers that have no diff ids.
- `attachQaRun` sets `needs_retest` to 0 in the same `UPDATE` that stores `qa_run_id`.
- `closeAfterRemoval(id: number, at: number): boolean`. The post-apply close. Same open-batch check and same unremoved-member check as `closeTerminal`: every member `readOpen` still returns is `merged` or `failed`, or none remain. `readOpen` hides `removed_at`, so do not add `bounced` or `dequeued` to `BATCH_MEMBER_TERMINAL`. On success, one `UPDATE` in that transaction sets `state = 'closed'`, `closed_at`, `duration_ms` to `at - claimed_at`, `updated_at`, `removal_entry_id = NULL`, and `needs_retest = 0`, with `WHERE id = ? AND state = 'open'`. Returns false with no write when the batch is not open or any unremoved member is not `merged` or `failed`. Does not change `original_base_tree` or `aborted_at`. Do not put this clear on `closeTerminal`. Transaction 1's last-member close still calls `closeTerminal`, which never sets `removal_entry_id`. The S3 store assertion in `test/store/batches.test.ts` passes in this task.

`closeTerminal` stays limited to unremoved members whose queue state is `merged` or `failed`. `readOpen` hides removed members, so a removed bounce is not in that set. Do not add `bounced` or `dequeued` to `BATCH_MEMBER_TERMINAL`. Its `UPDATE` does not mention `removal_entry_id` or `needs_retest`.

Run `npm run test:file -- test/store/migrations.test.ts test/store/batches.test.ts`.

### Task 3. Identify a merged diff with git patch-id

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/queue/merged-diff.ts, src/worktree/worktree.ts
**Covers:** S20

Add `src/queue/merged-diff.ts`:

```ts
export type MergedDiffPort = {
  patchId(parentTree: string, resultTree: string): string;
};

export function gitPatchId(repo: string, env: Record<string, string>, parentTree: string, resultTree: string): string;
export function gitMergedDiff(repo: string, env: Record<string, string>): MergedDiffPort;
```

Add `gitWithInput(checkout: string, env: Record<string, string>, input: string, ...args: string[]): string` next to `git` in `src/worktree/worktree.ts`. It runs `execFileSync` the same way `git` does (`-C`, the passed `env`, `WorktreeError` from stderr) except stdin is `"pipe"` and the `input` option carries the patch. Do not set stdin to `"ignore"`. Do not read `process.env`. Do not shell-pipe. No other task edits this file. Task 4 keeps calling `git`.

`gitPatchId` runs `git diff-tree -p <parentTree> <resultTree>` through `git` with the passed `env`. It then runs `gitWithInput(repo, env, patch, "patch-id", "--stable")`. The id is the first whitespace-separated field. Empty output throws. No caller reads `process.env`. `gitMergedDiff` returns a port whose `patchId(parentTree, resultTree)` closes over `repo` and `env` and calls `gitPatchId`.

S20 is the only caller that uses a real repository. Acceptance tests pass Task 1's `mergedDiffFromScripts` port. They do not call `gitPatchId`.

Run `npm run test:file -- test/queue/merged-diff.test.ts`.

### Task 4. Check out the derived batch base

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/queue/boundaries.ts, src/queue/stack-git.ts, test/queue/stack-git.test.ts
**Covers:** S11

Add `checkoutTree(batchId: number, path: string, tree: string): void` to `StackBoundary`. Implement it on `createStackGitBoundary`. When `tree` equals the prepared base tree, do the same work as `resetStack`. Otherwise walk `git rev-list --first-parent` in that stack worktree, find a commit whose `^{tree}` equals `tree`, and `git reset --hard` to that commit. Use `git` from `src/worktree/worktree.ts` with `options.env ?? {}`. Do not fetch. Do not read `origin/main`. If no such commit exists, throw. The existing `resetStack` body stays, including its check that the tree still equals the prepared base (`src/queue/stack-git.ts`).

The F13 fake from Task 1 records `{ op: "checkout", baseTree }` and does not fetch. This task does not edit the fake.

In `test/queue/stack-git.test.ts`, add one direct case on a temporary repository: checkout of the prepared base matches `resetStack`, checkout of a later first-parent tree resets to that commit, a missing tree throws, and the commands include no `fetch`. S11 in `member-removal.test.ts` stays red until Task 5 calls `checkoutTree` from the removal.

Run `npm run test:file -- test/queue/stack-git.test.ts`.

### Task 5. Remove one member and restack the survivors

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1, Task 2, Task 3, Task 4
**Files:** src/queue/member-removal.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S16, S17, S18, S19, S21, S22, S24

Add `src/queue/member-removal.ts` with `reviewerRejection` and `removeMemberAndRetest`. Export the result types from Global constraints.

`reviewerRejection(store, batch, entry)` reads the same report object as `approvalOf`: the attached run's `report.result`, role `reviewer`, cwd equal to the owner worktree. It returns undefined when `review_run_id` is null, the run has no `concluded_at`, or `reviewerVerdict` is true. Otherwise it returns the concluded result folded to one line and cut at 500 characters, or `reviewer verdict is not approve` when that text is empty.

`RemovalDeps` supplies the store, the clock, a `StackBoundary` that includes `checkoutTree`, `diff: MergedDiffPort`, `applySurvivors` inputs (`lockIdentity`, `checkoutRoot`), and an optional `stop(ids)`. Production passes `gitMergedDiff(repo, env)`. Acceptance tests pass Task 1's `mergedDiffFromScripts` adapter. There is no `restackDiff(pr)` argument. Each phase calls `diff.patchId(parentTree, resultTree)` itself.

`removeMemberAndRetest(batch, entryId, outcome, deps)`:

1. Refuse, with no write, for an unresolved incident for this batch (`incident`), a cursor starting with `uncertain_merge:` (`uncertain_merge`), an entry that is not an unremoved member (`not_member` or `terminal`), a `dequeued` outcome whose entry is `merging` (`merging`), or a `merged` member of the prefix that has no `expected_tree` (`missing_expected_tree`).
2. Derive the base as in Global constraints, before any write.
3. When `removal_entry_id` is already set, finish that pending checkout and transaction 2 before starting a different entry. A second git throw returns `pending` and does not start the other removal. One checkout at a time.
4. Before `store.tx`, for each remaining unremoved survivor in position order, call `diff.patchId(parentTree, currentExpectedTree)`. `parentTree` is the derived base for the first and the previous survivor's current expected tree after that. Hold those before ids. A throw here, including the fake `unscripted`, writes nothing. Transaction 1 is the CAS, `removeMember`, and either `closeTerminal` or `deleteQaMemos` plus `invalidateRemovedStack` plus `recordMergedDiffIfAbsent` for each held before id. Capture the previous `qa_run_id` and stop it after the commit. Closing here returns `closed` and does not dispatch. `closeTerminal` leaves `removal_entry_id` null because this branch never sets it.
5. `checkoutTree` the derived base, then `applySurvivors` on the unmerged, unremoved survivors in FIFO order. Already `merged` and `failed` members are not applied and keep their SHAs and expected trees. A dirty or `non_trivial` bounce inside `applySurvivors` keeps F3's reason. If that leaves no non-terminal unremoved member, call `closeAfterRemoval`, not `closeTerminal`. That one write closes the batch, sets `removal_entry_id` to null, and keeps `needs_retest` at 0. Return `closed`. Do not dispatch qa. Do not call `commitRestack`. The S3 arrangement where `applySurvivors` bounces the last active survivor passes in this task.
6. For each survivor that remains, call `diff.patchId(parentTree, newExpectedTree)`. `parentTree` is the derived base for the first and the previous remaining survivor's new expected tree after that. Compare that after id with the before id. Equal keeps the review. Different, or a missing before id, adds the entry to `clearReviewEntryIds`. A throw from this call returns `pending`. `commitRestack(..., needsRetest: true)` plus the survivor reason for this removed PR. Return `retest`. A false `commitRestack` or a checkout throw returns `pending`.

A class from the removed stack is unusable because `qa_run_id` is null and the memo rows are gone. `recordQaVerdict` then rejects the old id through the check already in `src/queue/verdict.ts`. Do not edit `verdict.ts`. Do not edit `resolve.ts`, `render.ts`, or `queue.ts`.

Run `npm run test:file -- test/queue/member-removal.test.ts test/queue/verdict.test.ts test/queue/batch-merge.test.ts test/store/batches.test.ts test/queue/status.test.ts test/queue/render.test.ts`.

### Task 6. Apply the own-diff rule on an external-move restack

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1, Task 2, Task 3
**Files:** src/queue/batch-restack.ts
**Covers:** S13

`restackSurvivors` keeps its signature, its fetch of `origin/<mainRef>`, and its `prepareStack` / `applySurvivors` rebuild. `src/mcp/worker.ts` keeps its current call. Capture the stored `batch.base_tree` before the fetch. Before `removeStack`, call `patchId(parentTree, currentExpectedTree)` on `gitMergedDiff(main.repo, main.env)`. For the first reapplied survivor, that parent is the stored base. For each later one, it is the previous survivor's old expected tree. The fetched tree is not a before parent. Using it would fold the external main change into the before id and void an approve whose own lines did not change. After apply, call `patchId(parentTree, newExpectedTree)` on that same port. For the first reapplied survivor, that parent is the fetched `origin/<mainRef>` tree. For each later one, it is the previous survivor's new expected tree. A throw from the before call happens before `removeStack`. A throw from the after call does not call `commitRestack`. The S13 test `an external move keeps review_run_id when the own diff is unchanged` passes in this task. Call `commitRestack` with `needsRetest: false` instead of `replaceBaseAndExpectedTrees`. A changed id, or a missing before id, goes in `clearReviewEntryIds`. An equal id leaves `review_run_id`. This call does not set `removal_entry_id` or `needs_retest`, does not delete memo rows, and does not write the removal sentence. The external-move sentence stays in `batch-merge.ts`, written after this function returns. Do not call `applySurvivors` from `mergeStack`'s half derivation.

Run `npm run test:file -- test/store/batches.test.ts test/queue/member-removal.test.ts test/queue/batch-merge.test.ts`.

### Task 7. Dispatch the F4 retest without a new qa path

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1, Task 2
**Files:** src/queue/retest-dispatch.ts, src/mcp/worker.ts
**Covers:** S2, S5, S8, S9, S13

Add `src/queue/retest-dispatch.ts` with the option builders the batch branch of the `dispatch` tool already constructs, and `dispatchRetest(batch, deps)`. `deps` is the store, the clock, an injected `dispatch`, the stack cwd, the generation run id, a `setup` boolean, the qa brief, and a reviewer brief for one entry. Tests pass F13's `dispatch`. The production driver passes the real one in Task 10.

`batchQaDispatchOptions` returns one `qa` request: stack cwd, `test: true`, `setup` from the caller (the worker still computes it with `batchSetupNeeded`), lease priority 1, and `queue_child_of` the generation run. `batchReviewerDispatchOptions` returns one reviewer request: owner cwd, no lease priority. In `src/mcp/worker.ts`, the batch `qa` and `reviewer` arms of the `dispatch` tool call those builders and then keep today's checks: second-qa refusal while `qa_run_id` is set, second-reviewer refusal while `review_run_id` is set, head push before qa, allowlist, and `attachQaRun` / `attachReviewRun`. Leave the one-entry dispatch path and F6's `qa_result` tool on their current lines.

`dispatchRetest` returns without a dispatch unless `needs_retest` is 1, `qa_run_id` is null, `removal_entry_id` is null, `aborted_at` is unset, every unremoved survivor has an expected tree, and the batch is open. It then dispatches one reviewer for each unremoved survivor whose `review_run_id` is null, and the one qa, and only then waits. A set `review_run_id` adds zero reviewer calls. `attachReviewRun` runs for each new reviewer. `attachQaRun` stores the qa id and clears `needs_retest`. A second call sees the non-null `qa_run_id` and does not attach another qa.

Run `npm run test:file -- test/queue/member-removal.test.ts test/queue/driver.test.ts test/mcp/worker.test.ts`.

### Task 8. Remove a member from the shared merge loop

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 1, Task 5, Task 7
**Files:** src/queue/batch-merge.ts, src/queue/boundaries.ts, src/mcp/worker.ts
**Covers:** S1, S22

Add `diff: MergedDiffPort` to `BatchMergeDeps` in `src/queue/boundaries.ts`. Do not add `restackDiff(pr)`. In the `mergeBatch` wiring in `src/mcp/worker.ts`, pass `diff: gitMergedDiff(repo, ctx.env)`, using the `repo` that block already binds to `ctx.cfg.mainCheckout`. `removeMemberAndRetest` receives that port and calls `patchId(parentTree, resultTree)` once before transaction 1 and once after `applySurvivors`. Leave Task 7's dispatch option builders, refusal checks, and F6's `qa_result` tool as they are.

Edit the shared member loop that `mergeBatch` and `mergeStack` both use. Leave the external-move arm on `restackSurvivors`. Leave F6's `advanceBase` on the verified-merge path. Leave the `not_green`, `read_error`, `uncertain_merge`, `pending_comparison`, and `confirmed_mismatch` results on their current arms.

On a gate refusal, call `removeMemberAndRetest` with `{ kind: "bounced", reason }` where the reason stays `<name>: <detail>` joined by `"; "`, or `pr_merge refused` when the failing-gate list is empty. On `reviewerRejection`, call it with that findings string before the `validMember` precondition return. A missing or still-running reviewer still returns `handoff` / `precondition` and bounces nobody. Map `closed` to `closed`. Map `retest` and `pending` to `handoff` / `gate_refused` for a gate refusal, and to `handoff` / `precondition` for a reviewer removal. Do not add a handoff reason. A `refused` result does not bounce. Incident and `uncertain_merge:` still return `stop` before the loop.

The success observables of F5 S4 stay: the refused member is `bounced` with the gate detail, no other member is bounced, the activity reason is the existing removal sentence, the result is `handoff` / `gate_refused`, and `qa_run_id` is null. A thrown checkout leaves the member removed, the class null, and `removal_entry_id` set. The `restackSurvivors` seam is not the gate-refusal implementation.

Do not edit `src/queue/resolve.ts`. Do not edit the F5 tests Task 1 left unchanged.

Run `npm run test:file -- test/queue/batch-merge.test.ts test/queue/member-removal.test.ts`.

### Task 9. Restack when a batch member is dequeued

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 1, Task 5
**Files:** src/queue/ops.ts
**Covers:** S4, S14, S15, S24

In `queueDequeue`, when `readOpen({ entry_id })` returns a batch for the open entry, call `removeMemberAndRetest` with `{ kind: "dequeued" }`. Build the stack boundary and the diff port from `ctx`, passing `ctx.env` into git. A `refused` / `merging` result throws `QueueError` with message `merge queue: pr <pr> is merging` and code `merging`. The member stays in the batch. Any other `refused` result throws the existing no-entry or illegal-transition error and writes nothing. A `queued` entry that is not an unremoved member of an open batch stays on `dequeueEntry`. That path does not create a batch row and does not call `removeMember`.

Leave `batchActivity` on its current rules. A cleared `bisect:` cursor lets the existing removal reason show for `testing` and `integrating`. Do not widen `batchActivity` to `reviewing` or `merging`. Do not edit `src/queue/render.ts` or `src/queue/queue.ts`. Dequeue stores the same survivor reason and does not add a footer, because the removed entry is `dequeued`.

Run `npm run test:file -- test/queue/queue.test.ts test/queue/member-removal.test.ts test/queue/render.test.ts test/queue/status.test.ts`.

### Task 10. Drain reviewer rejections in the driver before resolve

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 5, Task 6, Task 7, Task 8, Task 9
**Files:** src/queue/driver.ts
**Covers:** S1, S13, S17, S21

Depends on Tasks 6, 8, and 9 so the suite below runs after the external-move write, the merge loop, and dequeue exist. This file calls `removeMemberAndRetest` and `dispatchRetest`. It does not edit their files.

In the generation loop, before F6's bisect-ready predicate and before the merge-queue role dispatch:

- While `removal_entry_id` is set, call `removeMemberAndRetest` once to finish that checkout. Do not dispatch qa, do not merge, and do not call `resolve`. A second throw ends the generation and leaves the column for F8.
- While the generation's role run is still polling, read reviewer runs tagged `queue_child_of` that generation. A concluded not-approve calls `removeMemberAndRetest`, then `stop` from `src/dispatch/stop.ts` for the role run. Do not call `queueStop`. `aborted_at` stays unset.
- Drain every other concluded not-approve one at a time. Finish a `pending` removal before starting the next rejection. Dispatch the retest only after a pass finds none left.
- When `aborted_at` is set, do not dispatch the retest qa and do not dispatch the role. Leave the flag set. `needs_retest` may stay 1. Closing the batch on the last removal is still allowed.
- When the retest gate in Task 7 holds, call `dispatchRetest` and do not call `resolve` and do not dispatch the role. A `precondition` handoff is F6's empty handoff only when `needs_retest` is 0, `removal_entry_id` is null, and the class was not cleared.
- A fresh batch with a null class and zero removed members does not call the removal helper.

Keep the literal `timeoutMin: 120`. Do not read `process.env`. Do not set `BATCH_ENABLED`. Do not edit `src/queue/window.ts`, `src/queue/resolve.ts`, or `src/queue/render.ts`.

Run `npm run test:file -- test/queue/driver.test.ts test/queue/member-removal.test.ts test/queue/queue.test.ts test/queue/batch-merge.test.ts`.

After Wave 5 integrates, rerun `npm run test:file -- test/queue/member-removal.test.ts test/queue/merged-diff.test.ts test/queue/driver.test.ts test/queue/verdict.test.ts test/queue/render.test.ts test/store/batches.test.ts test/queue/queue.test.ts test/queue/batch-merge.test.ts test/store/migrations.test.ts test/queue/status.test.ts test/mcp/worker.test.ts`. Then acquire the heavy-command lease, run `npm run test:quiet` once, release the lease, and report the pass and failure totals.

# Resume a batch across runs
**Status:** Approved
**Feature:** F8 Resume a batch across runs (#247)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@01b857789c5965551eed7485433c57142c8504a4
**User-visible:** no — recovery is internal. `BATCH_ENABLED` stays false, so the live drain still claims one entry. This slice adds no status key, wait field, terminal state, or operator sentence. `merge_queue_status` and pending `merge_queue_wait` keep the shapes F5, F6, and F9 already publish. No UX document and no sign-off seed.

Verified on `915c1c6` (main, which contains #325 at `c94c65e` and `30b4666`). These are facts, not the design below.

`resetActive` (`src/queue/queue.ts:143-160`) skips every member of an open batch whose `claimedMemberCount` is at least 2 and requeues every other active entry. `claimedMemberCount` counts every member row, removed or not (`src/store/sqlite.ts:962-964`). A requeued one-entry batch is closed by `dropSoloBatchOf` (`src/queue/queue.ts:182-189`). Callers today: `queueDriverConclude` (`src/queue/ops.ts:416-424`), the replacement claim inside `ensureQueueDriver` (`src/queue/driver.ts:305-316`, after `closeSettledBatches`), and `stallDriver` only when `hasLiveBisectSurvivor` is false (`src/queue/driver.ts:403-411`). `hasLiveBisectSurvivor` (`src/queue/driver.ts:136-138`) is any open, unaborted batch with a non-terminal survivor, including a one-entry batch.

`closeSettled` (`src/store/sqlite.ts:1153-1164`) closes an open batch only when every member entry is merged, failed, bounced, or dequeued, and then clears `removal_entry_id`, `needs_retest`, and a `bisect:` cursor. It leaves `uncertain_merge:` and `aborted_at`. `ensureQueueDriver` sweeps aborted settled batches first (`src/queue/driver.ts:255`), then refuses to start while any open batch still has `aborted_at` unless `resumeAborted` is set, in which case it calls `clearAborted` (`src/queue/driver.ts:256-258`, `src/store/sqlite.ts:1247-1249`). Operator resume passes `resumeAborted: true` from session kickoff (`src/session/deps.ts:48`), `merge_queue_resume` (`src/mcp/tools.ts:316`), and `maestro queue resume` (`src/cli/main.ts:921`). Enqueue and `merge_queue_wait` call `ensureQueueDriver` without that flag (`src/queue/ops.ts:141`, `src/queue/ops.ts:393`).

The batch row already stores base, stack path, qa class, tested tree, qa run id, inconclusive retries, resolve cursor (`src/store/migrations.ts:523-532`), original base and `aborted_at` (`src/store/migrations.ts:638-639`), and `removal_entry_id` / `needs_retest` (`src/store/migrations.ts:676-677`). Members store position, expected tree, review run id (`src/store/migrations.ts:540-545`), head, source, and pushed SHAs (`src/store/migrations.ts:604-606`), and merged diff id (`src/store/migrations.ts:675`). Memo rows live in `merge_queue_batch_qa` (`src/store/migrations.ts:640-659`). `run_qa_results` stores a qa run's class (`src/store/migrations.ts:663-667`). Incidents are `pending_comparison` or `confirmed_mismatch` (`src/store/migrations.ts:607-620`). `recordIncident` inserts one row per batch (`src/store/sqlite.ts:1169-1170`). `latestUnresolvedIncident` returns the newest row with no state filter (`src/store/sqlite.ts:1179-1187`). There is no step column.

`continueGeneration` bumps the lock generation and clears `run_id` and `run_allowlist` (`src/queue/driver.ts:146-152`). The next generation's allowlist is only queued and still-valid bounced owner worktrees (`src/queue/driver.ts:445-461`). `addStackToRunAllowlist` appends the canonical stack path only while the lock is running for a specific run id (`src/queue/stack.ts:26-43`). The canonical path is `.maestro/worktrees/merge-queue-stack-<batch id>` (`src/queue/stack.ts:15-17`). `buildStack` is not called from the driver.

The worker refuses `wait` and `stop` for any run whose `queue_child_of` tag is not this queue run (`src/mcp/worker.ts:145-150`, tools at `683-690` and `693-698`). Batch qa and reviewer launches stamp `queue_batch_id` and `queue_attempt` (`src/mcp/worker.ts:600-601`) and attach the id after launch (`src/mcp/worker.ts:658-667`). A death between those two lines leaves a child with no recorded id. F6 dispatch stamps the same batch tag plus `f6_memo` (`src/queue/driver.ts:623-625`). `dispatchRetest` does not stamp `queue_batch_id` (`src/queue/retest-dispatch.ts:61-88`). F6 already adopts a missing memo run id by the `f6_memo` tag and vanishes a gone run as inconclusive (`src/queue/resolve.ts:251-273`). `resolve` replays from the top; the cursor names the open pair and is not a program counter (`src/queue/resolve.ts:104-117`, entry at `552`).

`mergeMembers` writes `uncertain_merge:<entry id>:<time>` when the merge result is a merge-op error or a success with no SHA, and returns stop (`src/queue/batch-merge.ts:265-269`). A post-merge tree read that fails records `pending_comparison` with a null actual tree and leaves the entry `merging` with `merge_sha` set (`src/queue/batch-merge.ts:283-290`). A real mismatch records `confirmed_mismatch` and fails every other non-terminal member (`src/queue/batch-merge.ts:292-307`). A member already `merged` whose expected tree equals current main advances the base and does not call `prMerge` again (`src/queue/batch-merge.ts:240-248`). `commitRestack` refuses a cursor that starts with `uncertain_merge:` (`src/store/sqlite.ts:1116`). `restackSurvivors` ignores the base it is passed and fetches `origin/<main>` (`src/queue/batch-restack.ts:10-25`).

The role timeout and the fresh bisect budget are both 120 minutes (`src/queue/driver.ts:45`, `src/queue/driver.ts:988`). The bisect deadline calls `continueGeneration` and does not call `resetActive` (`src/queue/driver.ts:671-673`). `BATCH_ENABLED` is false (`src/queue/window.ts:2`); `effectiveWindow` returns the first queued entry (`src/queue/window.ts:32`). Status and pending wait shapes are `src/queue/ops.ts:146-149` and `src/queue/ops.ts:382`. An incident forces `driver: stopped (tree mismatch)` (`src/queue/ops.ts:255-260`). F13's `reopen()` closes and reopens the store (`test/helpers/fake-queue.ts:18`).

The decisions below are proposed F8 behavior.

## Decisions

### Derive the open step from columns that already exist

Add `src/queue/continuation.ts`. It exports one function, `continueBatch`, that reads the open batch and returns `resume` or `hold`. It does not store a step name. The open step is whatever the columns already say, in this order, for an open batch whose `claimedMemberCount` is at least 2:

| Derived step | What is already stored | What continuation does |
| --- | --- | --- |
| Aborted | `aborted_at` set | No write. No qa, merge, resolve, restack, or cursor clear. |
| Mismatch stop | incident `confirmed_mismatch` for this batch | No merge, no restack, no incident write. |
| Post-merge tree unknown | incident `pending_comparison`, or `merging` plus a `merge_sha` and no incident | Reconcile remote PR state and main. |
| Merge outcome unknown | `resolve_cursor` starts with `uncertain_merge:`, or a survivor is `merging` with no `merge_sha` and no incident | Reconcile remote PR state and main. |
| F7 checkout pending | `removal_entry_id` set | Leave the row. The existing drain finishes that checkout. |
| F7 retest pending | `needs_retest` is 1 and `qa_run_id` is null | Leave the flag. The existing retest dispatch launches one qa. |
| Qa in flight or lost | `qa_run_id`, a memo `qa_run_id`, or a reviewer `review_run_id` | Adopt that id. A live run is waited on. A gone run with no class is one inconclusive attempt. |
| Orphan launch | no recorded id, one run tagged `queue_child_of` a predecessor, `queue_batch_id` of this batch, and the current `queue_attempt` | Attach that id, then treat it as recorded. A reviewer also matches the member's owner cwd. |
| Stack unfinished | expected trees incomplete, or the canonical stack path is missing | No qa. A base move before any stack is `advanceBase` only. |
| External main move | main's tree differs from `base_tree` after the cases above | Continuation writes nothing and returns `resume`. A merged member whose expected tree already equals main is still `advanceBase` only. The driver dispatches the role; F5's `mergeBatch` restacks there. |
| Otherwise | cursor, memos, class, and member states as F6 left them | Hand the batch to the existing driver loop. |

A one-entry batch is not passed to this table. `resetActive` already requeued it.

No migration. The CHECK on `merge_queue_batch_incidents.state` already allows the two incident states (`src/store/migrations.ts:615`). F5's match path marks the pending incident resolved and resumes the remaining members. Status publishes an incident only while `latestUnresolvedIncident` returns a row, and that read is the newest row in the table with no state filter (`src/store/sqlite.ts:1179-1180`). `queueStatus` then forces `driver: stopped (tree mismatch)` (`src/queue/ops.ts:255-260`). A matched `pending_comparison` is deleted in the settle transaction. That is what makes the unresolved read empty. The same transaction stores the match F5 requires: the member `merged`, its `merge_sha`, and the advanced `base_tree`.

F5's row that must survive closure is the confirmed mismatch: preserve that incident after the batch closes, and render it as the unresolved incident object. A match is the other branch, and the status contract for anything no longer unresolved is `incident: null`. A mismatch is an `UPDATE` of the pending row to `confirmed_mismatch` with the observed tree. A confirmed row is never updated and is never deleted. F9's ETA reads `merge_queue_batches.duration_ms` from closed rows that have a qa class. It does not read `merge_queue_batch_incidents`. Duration is written only by `closeEmpty` and `closeTerminal` on the batch row (`src/store/sqlite.ts:1065-1078`, `src/store/sqlite.ts:1153-1164`). Deleting a matched pending row removes no duration sample. A confirmed mismatch stays an open batch with a null `duration_ms`, which is the row F9 already leaves out of the median. `leases.db` is unchanged. `src/store/migrations.ts` is not edited.

Rejected: a new cursor or step column, and a migration that adds a `resolved` incident state. The CHECK cannot grow without rebuilding the table, F6 already rejected a program counter, and the merged member plus `merge_sha` is the record of a comparison that matched. Leaving the pending row in place would keep `driver: stopped (tree mismatch)` after F5 has resumed. Also rejected: treating `resolve_cursor` as a program counter and resuming mid-function. F6 replays from the top; the next memo miss is the open pair.

### Run continuation once per driver generation, before resolve or merge

`runQueueDriver` calls `continueBatch` once at the start of each generation, after the lock is claimed and the allowlist is widened, and before `drainReviewerRemovals`, `takeOverBisect`, and the merge-queue role dispatch (`src/queue/driver.ts:939-988`). Ordinary conclusion and the bisect deadline both call `continueGeneration`, which bumps the generation, so the next loop iteration is that re-entry. Crash and replacement start a new driver process, which enters the same loop. A second call in the same generation is safe: recorded ids and vanished memo rows are already there, so it does not attach twice and does not insert another attempt.

A `hold` for `pending_comparison`, an unknown remote merge, or `orphan_ambiguous` stays inside this `runQueueDriver` process. It does not return, does not `clearLock`, and does not dispatch the role, `prMerge`, or `resolve`. Each iteration writes `heartbeat_at` on the same `driver_id` and generation, the same `setLock` the role poll already uses (`src/queue/driver.ts:1108-1112`), then `deps.sleep` with the dispatch backoff cap of 10 seconds (`src/queue/driver.ts:998`). `DRIVER_STALE_HEARTBEAT_MS` is 10 minutes (`src/queue/driver.ts:42`). A heartbeat younger than that stays off the hung branch of `queueDriverHealth` (`src/queue/driver.ts:397-400`). `ensureQueueDriver` returns the observed running lock and does not claim a replacement while the state is `running` and the process is alive (`src/queue/driver.ts:288-290`), which is before the claim at `305`. `queueWait` polls that ensure about every 100 ms (`src/queue/ops.ts:389-412`) and reports hung only when the running result carries the stale-heartbeat diagnostic (`src/queue/ops.ts:398`). Enqueue calls the same ensure (`src/queue/ops.ts:141`). The hold does not spawn a second driver and does not end the wait as hung. At this generation's 120-minute budget it calls `resetActive`, then `continueGeneration`, which also writes `heartbeat_at` (`src/queue/driver.ts:151`), and the outer loop starts a fresh budget in the same process. A `hold` for `confirmed_mismatch` does not dispatch the role and does not call `resolve` or `mergeBatch`. The driver returns without clearing the incident. Status already prefers that incident over health (`src/queue/ops.ts:260`). A `hold` for `aborted` does not dispatch the role and does not call `resolve`. The driver still runs `drainReviewerRemovals`, which may commit a pending F7 checkout and does not dispatch qa, then returns because `hasAbortedBatch` is true. Status prefers `aborted` over health (`src/queue/ops.ts:261`). Neither hold calls `clearAborted`. `stallDriver` is not used for a hold.

Rejected: running continuation from `ensureQueueDriver` before a driver exists. The allowlist and the child `wait` belong to the generation's run. Also rejected: a new long-lived watchdog process. The driver loop is already the place that survives a generation bump.

### Preserve every open multi-member batch, and keep today's one-entry reset

These five boundaries leave every open batch with `claimedMemberCount >= 2` out of `resetActive`: ordinary `queueDriverConclude`, the 120-minute deadline, `stallDriver`, a crash, and the replacement claim in `ensureQueueDriver`. Membership, qa class, tested tree, expected trees, inconclusive-retry count, resolve cursor, memo rows, incidents, `removal_entry_id`, and `needs_retest` stay. A depth-1 batch keeps today's reset: `resetActive` requeues the entry, `dropSoloBatchOf` closes that one-entry batch, and the next run starts the solo procedure from the beginning.

`queueDriverConclude` and the replacement claim already call `resetActive`. Two call sites do not:

- `stallDriver` skips `resetActive` whenever `hasLiveBisectSurvivor` is true, which includes a one-entry batch that is still in flight. Change it to call `resetActive` first. After that reset, keep today's live-bisect lock when an open batch has `aborted_at` unset, `claimedMemberCount >= 2`, and a non-terminal survivor: `clearLock`, then `setLock` with `state: "running"`, no `driver_id`, `stalled_reason`, and `generation + 1` (`src/queue/driver.ts:413-416`). That is the lock `assertF6DurableStall` checks (`test/queue/driver.test.ts:1343-1350`). The three F6 round-4 stalls are two-member batches whose members are `testing` (`test/queue/driver.test.ts:1401`, `1430`, `1458`). `resetActive` skips those members (`src/queue/queue.ts:148-150`), so the batch, memo, cursor, and member snapshots stay, and `queueWait` still sees `stalled` and does not relaunch. A depth-1 stall requeues through `resetActive` and `dropSoloBatchOf`. Its lock uses the existing non-survivor arm: `state: "legacy"`, and `stalled_reason` when a queued entry remains (`src/queue/driver.ts:412-416`). `ensureQueueDriver` returns `stalled` while that reason is set (`src/queue/driver.ts:261-262`), so the 100 ms wait poll does not spawn a replacement. Operator resume passes `restartStalled`, and the replacement starts the solo procedure. The keep-running predicate still requires `aborted_at` unset, matching `hasLiveBisectSurvivor` (`src/queue/driver.ts:136-138`). #325's abort tests call `queueStop` and `ensureQueueDriver`, not `stallDriver` (`test/queue/abort-recovery.test.ts`). They depend on `abortOpen`, `clearAborted`, `closeSettled`, and the `resumeAborted` split (`src/queue/driver.ts:255-258`). Those functions stay. An implicit ensure of an aborted live multi-member batch still returns `aborted` before the claim's `resetActive` (`test/queue/abort-recovery.test.ts:128-148`). A window-1 resume still requeues through that same `resetActive` (`test/queue/abort-recovery.test.ts:151-160`).
- The bisect deadline (`src/queue/driver.ts:671-673`) continues the generation without `resetActive`. Call `resetActive` there before `continueGeneration`. Members of a multi-member batch stay. A one-entry batch is requeued. The `bisect:` cursor is not cleared by either call.

A crash writes nothing. The next `ensureQueueDriver` claim already runs `closeSettledBatches` and then `resetActive` (`src/queue/driver.ts:311-312`). Continuation does not add a second reset on that path.

`continueBatch` never calls `clearAborted`. Implicit ensure keeps an operator stop in place. Operator resume may clear `aborted_at` before the new driver starts, and that generation then resumes from the columns. F6's rule holds for every path that is not that operator flag: do not clear `aborted_at`, and do not dispatch qa, merge, or `resolve` while it is set. The existing drain may still finish a pending F7 checkout while the flag is set; `retestReady` already refuses the qa (`src/queue/driver.ts:751-754`).

Rejected: preserving a one-entry batch because `hasLiveBisectSurvivor` is true. That helper was the bisect guard, and the depth-1 acceptance criterion is a solo restart. Also rejected: calling `clearAborted` from continuation or from enqueue and wait. #325 limited that clear to operator resume.

### Put the member worktrees on the dispatch snapshot and the stack on the lock's allowlist only

The stack worktree is created detached (`git worktree add --detach`, `src/queue/stack-git.ts:103`). Merge-queue role dispatch revalidates the `queueWorktrees` tag through `resolveQueueGitPaths` both when building that tag (`src/dispatch/launch.ts:346`) and when a retry or escalation reads it back (`src/dispatch/launch.ts:604`), and that revalidation throws for a detached HEAD (`src/dispatch/launch.ts:201-204`, "HEAD is detached, invalid, or on the default branch"). So the canonical stack path must never enter the `queueWorktrees` snapshot. The worker instead authorizes the stack cwd straight from the lock: `preparedBatchStack` and the batch-dispatch tool both build `allowed` from `lock.run_allowlist` only when `lock.run_id === runId` and `lock.state === "running"` (`src/mcp/worker.ts:213`, `src/mcp/worker.ts:591`), never from `queue_worktrees`.

`allowlist` drops every in-flight owner worktree and never includes the stack, and `continueGeneration` clears `run_allowlist`. Before the generation snapshots `queueWorktrees`:

- The role dispatch's `queueWorktrees` snapshot is today's allowlist unioned with, for each open multi-member batch, the real path of each unremoved member's owner worktree, when it sits under the owned `.maestro/worktrees` root. The detached canonical stack is never added here.
- The lock's `run_allowlist`, written by both `setLock` calls around that snapshot, is that same member-worktree list unioned with the canonical stack path for each such batch, when `stack_worktree` is that path and the directory exists. After the generation's run id is attached, call the existing `addStackToRunAllowlist` (`src/queue/stack.ts:26-43`) again for each such batch whose stack path is persisted; that call unions the canonical path into `lock.run_allowlist` under the generation's own `run_id` and `generation`, which the pre-attach `setLock` writes above could not yet carry.

A path `resolveQueueGitPaths` drops because it is missing is omitted from the dispatch snapshot. A path that throws (the existing escape check) still stalls through today's allowlist error. A false return from `addStackToRunAllowlist` does not by itself fail the generation; the lock write before dispatch already carries the stack path whenever the generation's run id was already known at that point, and the post-attach call only widens it further once the run id is.

An open batch with no `stack_worktree`, and a directory at the canonical path, is not a complete stack. Continuation does not create a second worktree and does not call `buildStack`. When no member is merged and no expected tree is stored and `mainTree()` differs from `base_tree`, it `advanceBase`s the candidate to that main tree and writes no expected trees. When main cannot be read, the recorded base stays. `setStack` still requires the stored base (`src/store/sqlite.ts:966-970`). The role, or a later `buildStack`, is what creates the stack. A second batch is not claimed: the open row still has non-terminal members.

Rejected: rebuilding the allowlist from queued entries only. The next run would then refuse the stack cwd. Also rejected: deleting an orphan canonical directory during recovery. Presence is not a complete stack, and a later prepare resets it onto the batch base. Also rejected: putting the detached stack in `queueWorktrees`. `resolveQueueGitPaths` rejects a detached HEAD, so a resumed batch's role dispatch would fail at the first revalidation.

### Adopt a recorded child, and attach one orphan launch by its tags

Recorded ids are `merge_queue_batches.qa_run_id`, `merge_queue_batch_members.review_run_id`, and `merge_queue_batch_qa.qa_run_id`. Continuation waits on a live recorded qa id through the driver's existing `wait` and does not dispatch another qa for that attempt. A recorded reviewer id is left in place so F4's "already dispatched" refusal still holds.

An orphan is a qa or reviewer run that has both `queue_child_of` and `queue_batch_id` equal to this batch, and whose parent run is not the run id this generation has already attached. `queue_child_of` names a predecessor only when that id is a different run id with its own row in the store; a never-dispatched id has no row and so cannot be a predecessor, and an orphan whose `queue_child_of` names such an id is not attached by that tag. `dispatchRetest` stamps those two tags, using the same `queue_attempt` fingerprint the worker already computes (`src/mcp/worker.ts:598-601`), on the retest qa and on each retest reviewer. F6's `f6_memo` tag stays the memo-row adopt path inside `resolve`.

Exactly one qa run whose `queue_attempt` equals the current fingerprint is attached with `attachQaRun`. A reviewer orphan uses that same fingerprint, `role === "reviewer"`, and a realpath of `cwd` equal to that member's owner worktree, and only when that member's `review_run_id` is null. `attachReviewRun` stores it. The worker already requires the reviewer cwd to be exactly one unremoved member (`src/mcp/worker.ts:638-646`), so inside one attempt the cwd names the member. It does not name the attempt. `commitRestack` clears `review_run_id` only for members whose own merged diff changed (`src/store/sqlite.ts:1130-1131`), and F7 and F5 pass those ids (`src/queue/member-removal.ts:105-114`, `src/queue/batch-restack.ts:61-66`). The previous reviewer row stays in `runs` with the same owner cwd and the previous `queue_attempt`. `dispatchRetest` launches a reviewer only when `review_run_id` is null (`src/queue/retest-dispatch.ts:70-78`) and stamps the current fingerprint. The current fingerprint leaves the previous reviewer out of the match. A member that still has `review_run_id` is not an attach candidate, so an approve that survived the restack stays on its original run. Zero matches means there was no launch for this attempt. More than one match on the same fingerprint attaches nothing and does not launch a replacement.

Orphan ambiguity holds before anything is attached, for either role: if the qa orphan set has more than one current-fingerprint match, or if any member with an empty reviewer slot has more than one current-fingerprint match, continuation returns `{ kind: "hold", reason: "orphan_ambiguous" }` and attaches nothing for that batch on this call — not just the ambiguous role's candidates, and not a partial attach of the unambiguous side. Continuation holds that batch for the generation budget, then continues the generation and looks again. A recorded id is never overwritten.

A reviewer run that is already recorded, has concluded, and fails `reviewerVerdict` is one `removeMemberAndRetest` call even when `queue_child_of` names a predecessor. `generationRejections` only sees children of the current generation (`src/queue/driver.ts:737-738`), so a crash after that verdict and before removal would otherwise leave the member in the batch. Continuation drains those predecessor verdicts one entry at a time before the driver loop. A live reviewer is not removed and is not redispatched.

Rejected: dispatching a second qa whenever `qa_run_id` is null. That is the F4 gap: the child can exist before the id is stored. Also rejected: adopting every run that merely shares `queue_child_of` with a predecessor, and attaching a reviewer by owner cwd alone. The batch tag binds the child to this batch, and the current `queue_attempt` binds it to this stack. The previous F7 reviewer keeps the cwd after `review_run_id` is cleared.

### Count a vanished qa with no class as one F6 inconclusive attempt

Continuation takes a recorded qa id's liveness from the injected `wait` port only (`deps.wait(runId)`, returning `"live" | "concluded" | "gone"`); it never looks the id up in the store to decide liveness, for attempt 1 or attempt 2. When that port reports a run as gone for the open pair `(S, base)`, or reports it concluded with no `run_qa_results` row and no stored class, continuation records one inconclusive attempt and does not treat it as `real_red`. `(S, base)` is the pair in a `bisect:` cursor when that cursor is present, otherwise the unremoved member list on `base_tree`. The write is the existing memo path: `insertQa` as `dispatched` attempt 1 when that row is absent, `attachQaMemoRun` with the recorded id, then `vanishQa`. `vanishQa` stores class `inconclusive` and reason `timeout` (`src/store/sqlite.ts:1333-1338`). Attempt 2 is not inserted here. If attempt 1 is already `vanished` or `classified`, continuation does not insert another row. If attempt 2 is `dispatched` and `deps.wait` reports that run as gone with no class, continuation vanishes that existing row through the same port call and does not insert attempt 3. Attempt 2's liveness is not read from `store.getRun`: a dispatched run's row may not exist in a test's store even though the run itself is live, and the store's `concluded_at` is not the authority the host-side `wait` already is for attempt 1.

A concluded run that already has a parsed class is stored once with `recordQa` when `qa_class` is null, using the final expected tree when the sequence is complete. F6's `copyF4` then consumes that class and does not dispatch. Continuation does not bump `inconclusive_retries`. That column stays the F4 counter. The single retry for the pair remains F6's attempt 2, including across a later continuation.

Rejected: failing the batch closed on a missing result, and granting a fresh retry on every continuation. The PRD amended F8 to use F6's one retry. Also rejected: storing the missing result as `real_red`.

### Reconcile an uncertain merge against GitHub and main, and do not merge remotely a second time

Continuation reads the pull through an injected port. Production calls `prClient.get` (`src/pr/github-pr.ts:69-71`) and uses `merged`, `state`, and `mergeSha`. Tests inject the port. A thrown read is `unavailable`. Main comes from the existing `mainTree()` boundary. Either port unavailable leaves the cursor or the `pending_comparison` row as they are, holds, and does not call `prMerge`.

`uncertain_merge:<entry id>:<time>` and a `merging` survivor with no `merge_sha` are the same reconcile:

- `merged: true` and a non-empty `mergeSha`, and main equals that member's expected tree: in one transaction mark the member `merged` with that SHA, `advanceBase` from the current base to that expected tree, and `setResolveCursor` to null only when the cursor still starts with `uncertain_merge:`. Do not call `prMerge`.
- `merged: true` and main differs from the expected tree: mark the member `merged` with that SHA, fail every other non-terminal member with F5's reason `batch stopped after tree mismatch; expected_tree=<that member's expected tree>; actual_tree=<observed main tree>`, and record `confirmed_mismatch` when no incident exists, or update the pending row to `confirmed_mismatch`. Do not restack and do not call `prMerge`.
- `merged: true` but the SHA or main is missing: hold. If the SHA is known and no incident exists, record `pending_comparison` with a null actual tree. Do not invent a tree id.
- `merged: false` on a successful read: the remote merge did not land. Clear an `uncertain_merge:` cursor. Leave the entry `merging` when it already is, so the existing member loop may call `prMerge` once. That call is the first landed merge.
- A GitHub SHA that disagrees with a SHA already stored on the entry or the incident: hold. Do not pick one and do not call `prMerge`.

`pending_comparison` uses the same tree compare. The stored `merge_sha` and entry id must match the remote pull. On a match, one transaction marks the member `merged` if it is not already, advances the base, and deletes that pending incident row. On a mismatch, one transaction updates the pending row to `confirmed_mismatch`, marks the landed PR merged, and fails the survivors. The confirmed row is then immutable. `mergeBatch` already returns stop while an incident exists (`src/queue/batch-merge.ts:37-46`); after a matched delete, the rest of the batch is eligible for F5 again, and only after qa class, approvals, and heads are rechecked by that existing loop.

Several `merging` survivors are reconciled in `position` order. The first hold stops the walk.

Rejected: calling `prMerge` again while the remote result is unknown, or treating a failed network call as "GitHub did not merge". Also rejected: a second remote merge after `merged: true`. The landed SHA is already the merge.

### Continuation does not restack on an external main move; it hands the move to the role run, keeps a mismatch stop, and resumes F7 through the existing drain

`continueBatch` runs at the start of a driver generation, before the generation's role run id is attached to the lock: `continueGeneration` clears `run_id` on the bump (`src/queue/driver.ts:169`), and the role dispatch that later attaches a fresh run id happens after `applyContinuation` has already returned (`src/queue/driver.ts:1160`). A real `restackSurvivors` call unconditionally calls `addStackToRunAllowlist` and throws when it returns false (`src/queue/batch-restack.ts:57`), and `addStackToRunAllowlist` returns false unless `lock.run_id === identity.run_id` for the identity passed in (`src/queue/stack.ts:38-39`). Continuation has no such identity available, so it cannot call `restackSurvivors` itself.

External move is detected only after the reconcile above, and only when main was read, main differs from `base_tree`, no incident remains, the cursor does not start with `uncertain_merge:`, and every unremoved survivor has an expected tree. On that detection, continuation writes nothing and returns `resume`; it does not restack and does not dispatch a qa. A merged member whose expected tree already equals main, while `base_tree` is still the previous base, is still `advanceBase` only — that is the crash before `advanceBase`, which `mergeMembers` already treats as a verified merge (`src/queue/batch-merge.ts:240-248`), not a foreign move.

The driver then dispatches the merge-queue role as it does today. F5's `mergeBatch` already restacks on an external main move inside that role run, where a valid run identity exists: `handoffExternalMove` calls `deps.restackSurvivors` (`src/queue/batch-merge.ts:65`), wired in production from `preparedBatchStack`'s `lockIdentity: { run_id: runId, generation: lock.generation! }` (`src/mcp/worker.ts:837-838`). That call bounces nobody for the move itself — a dirty or `non_trivial` apply inside the helper still bounces that PR under F3's own rule — and is called with `needsRetest: false`, so the class, tested tree, qa run id, and cursor are cleared and F7's removal flag is not set. The next generation's role runs the one new stack qa.

A `confirmed_mismatch` skips restack and skips merge, exactly as before. The incident's public fields stay the ones F5 stored. Status keeps `driver: stopped (tree mismatch)`, `TREE MISMATCH`, `DRAIN STOPPED`, and `NEXT STEP`. Continuation does not add a sentence.

`removal_entry_id` and `needs_retest` are not cleared by continuation. After `continueBatch` returns `resume`, the existing `drainReviewerRemovals` finishes one pending checkout and, when `needs_retest` is 1, `qa_run_id` is null, and `aborted_at` is unset, dispatches one F4 retest. A predecessor not-approve was already turned into a removal by continuation. The driver loop's `resolve` and `mergeBatch` then run under the same 120-minute budget they have today.

Rejected: restacking from continuation. It runs before the generation's role run id exists, so `addStackToRunAllowlist` refuses it and the real `restackSurvivors` throws; a stub or bypassed allowlist check would let continuation write a stack under no verified run identity. Also rejected: giving the driver loop its own allowlist identity so continuation could restack under it. That would let a path other than the role's own dispatch authorize a stack write, widening who can open a stack qa. Also rejected: restacking while a merge outcome is still unknown. `commitRestack` already returns false for an `uncertain_merge:` cursor, and a restack would drop the only record of the attempt. Also rejected: a new qa path for the external move or the retest. F4 and F7 already have those dispatches.

### Allow wait and stop for an id recorded on the open multi-member batch

`ownedChildren` (`src/mcp/worker.ts:145-150`) still requires the caller to own the running lock. An id tagged `queue_child_of` this queue run stays allowed. An id is also allowed when a new store read, `childRecorded`, finds it on an open batch whose `claimedMemberCount` is at least 2, as that batch's `qa_run_id`, a member's `review_run_id`, or a memo `qa_run_id`. Any other id is still refused with today's `not dispatched by this queue run` error. A depth-1 batch and a closed batch do not qualify. The host driver wait (`src/queue/driver.ts:81`, used at `628`) does not consult `queue_child_of`; the recorded id is what that wait already accepts. Adopting the id before the role runs means the role's `wait` hits the recorded-id exception rather than the predecessor tag.

`childRecorded` and `listQa(batchId)` are store reads over existing tables. `settlePendingComparison` is the one new write: update a `pending_comparison` row to `confirmed_mismatch`, or delete it, in the transaction that records the member outcome. No new public MCP tool and no skill edit. F11 describes resume in the merge-queue skill.

Rejected: allowing every id that carries `queue_batch_id`, or allowing an id recorded only on a one-entry batch. The first waits on a child continuation refused to attach. The second changes solo `wait` and `stop`.

### Remove the stack worktree only after the batch is closed, and do not enable batching

After `closeSettled` or `closeTerminal` succeeds, and again at the start of a generation, remove the canonical worktree for a batch that is not open. `removeStack` already refuses a symlink and a path whose real path is not the one it prepared (`src/queue/stack-git.ts:189-196`). Continuation uses that check against `canonicalPath`. A failed remove is logged and retried on the next generation. The batch stays closed. An open batch's worktree is left in place, including an orphan directory for a stack that never finished.

`BATCH_ENABLED` stays false. This feature does not assign it and does not call `effectiveWindow` from the drain. The role `timeoutMin` stays 120 and `FRESH_BISECT_BUDGET_MS` stays `120 * 60 * 1000`. A 4-member `real_red` that runs past that budget ends the generation with the `bisect:` cursor still naming the open subset and base. The next generation's `resolve` continues from the next memo miss. The product does not raise the timeout.

Rejected: deleting the worktree while the batch is open, and flipping `BATCH_ENABLED` in this slice. F2's release is the one build that contains F3 through F8 and F11 together. F8 is not that build. Also rejected: raising the 120-minute deadline so a bisect finishes in one run.

## Reuse

- F3's batch row, `canonicalPath`, `addStackToRunAllowlist`, `advanceBase`, `setStack`, and the open-batch claim block. Continuation does not claim a second batch and does not call `buildStack`.
- F4's `attachQaRun` / `attachReviewRun`, the `queue_batch_id` and `queue_attempt` tags, stack cwd, and the single full-suite dispatch per attempt. The retest stamps those tags through `dispatchRetest`.
- F5's `mergeBatch` / `mergeMembers`, `pending_comparison`, `confirmed_mismatch`, `uncertain_merge:` cursor, `advanceBase` after a verified merge, and the status incident block. `restackSurvivors` stays F5's own call inside the role run (`src/queue/batch-merge.ts:65`, wired at `src/mcp/worker.ts:837-838`); continuation never calls it. No new merge tool and no new status sentence.
- F6's `resolve` replay, `merge_queue_batch_qa`, `insertQa`, `attachQaMemoRun`, `vanishQa`, `recordQa`, the `bisect:` cursor, `resetActive`'s multi-member skip, `continueGeneration`, and the 120-minute budget. Continuation does not add a third attempt and does not clear `aborted_at`.
- F7's `removeMemberAndRetest`, `drainReviewerRemovals`, `removal_entry_id`, `needs_retest`, and `retestReady`'s refusal while aborted. The retest qa stays `dispatchRetest`.
- #325's `closeSettled` / `closeSettledBatches` and the `resumeAborted` split in `ensureQueueDriver`. Operator resume may clear `aborted_at`. Implicit ensure and continuation may not.
- F13's `createFakeDrain`, `reopen()`, and the injected dispatch, wait, `prMerge`, and `mainTree` seams. The GitHub pull read is one more injected port on the same boundary. No new fake service.
- The worker `wait` and `stop` tools. The ownership check grows by one store read. `merge_queue_wait` is unchanged.

## Interfaces

Suggested contracts. Names can follow the file they land in. String unions, not enums. Relative imports end in `.ts`. No port reads `process.env`.

```ts
type ContinuationHold =
  | "aborted"
  | "confirmed_mismatch"
  | "pending_comparison"
  | "uncertain_merge"
  | "orphan_ambiguous";

type ContinuationResult = { kind: "resume" } | { kind: "hold"; reason: ContinuationHold };

type PullView = { merged: boolean; state: "open" | "closed"; mergeSha: string | null };

continueBatch(ctx: Ctx, deps: {
  pull(pr: number): Promise<PullView | "unavailable">;
  mainTree(): string | undefined;
  wait(runId: string): Promise<"live" | "concluded" | "gone">;
  readRunQaResult(runId: string): { qa_result: string } | undefined;
  now(): number;
}): Promise<ContinuationResult>;
```

`pull` is `prClient.get` in production and an F13 script in tests. `unavailable` covers a thrown GitHub or main read. `continueBatch` writes only through the store methods below and through `removeMemberAndRetest`, `advanceBase`, and `vanishQa`. It does not call `prMerge`, `dispatch`, `clearAborted`, or `restackSurvivors`.

```ts
batches.listQa(batchId: number): BatchQa[];
batches.childRecorded(runId: string): boolean;
batches.settlePendingComparison(batchId: number, action:
  | { kind: "matched"; at: number }
  | { kind: "mismatched"; actualTree: string; at: number }
): boolean;
```

`listQa` returns every memo row for that batch. `childRecorded` is true only for an open batch with `claimedMemberCount >= 2` that stores `runId` on the batch, on a member, or on a memo. `settlePendingComparison` affects one row whose state is `pending_comparison`. `matched` deletes it. `mismatched` sets `confirmed_mismatch` and `actual_tree` together so the existing CHECK holds. A confirmed row returns false and is not written. The member transitions and `advanceBase` stay in the same `Store.tx` as that settle.

`ownedChildren` treats an id as owned when its `queue_child_of` tag is this queue run or `childRecorded` is true. The refusal string for every other id stays `not dispatched by this queue run`.

Invariants: a multi-member batch's members are not requeued by conclusion, deadline, stall, crash, or replacement. A one-entry batch is. `aborted_at` changes only through `abortOpen` and through `clearAborted` from operator resume. An `uncertain_merge:` cursor is cleared only after a successful remote read that either landed and was recorded or positively did not land. A `confirmed_mismatch` incident is immutable. Attempt 3 is never inserted for one `(S, base, phase)`. The canonical stack directory is removed only when the batch row is not open. `BATCH_ENABLED` remains false.

## Data flow

1. A generation claims the lock. Continuation widens the dispatch's `queueWorktrees` snapshot with member worktrees only, and widens the lock's `run_allowlist` with those member worktrees plus the canonical stack, then `continueBatch` reads the open multi-member batch.
2. Recorded qa and reviewer ids are adopted. One orphan that carries `queue_child_of`, `queue_batch_id`, and the current `queue_attempt` is attached. A reviewer orphan also matches that member's owner cwd. A live qa id is waited on. A gone qa with no class becomes one vanished memo for that `(S, base)`.
3. A `merging` member, an `uncertain_merge:` cursor, or a `pending_comparison` incident is reconciled against the injected pull and `mainTree`. A landed match advances the base and deletes the pending incident. A landed mismatch becomes `confirmed_mismatch` and stops. An unknown remote holds, with no `prMerge`.
4. When main has moved and the merge outcome is known, `advanceBase` records a verified prefix that simply was not published; any other move is left for the role run, where F5's `mergeBatch` rebuilds the survivors on the fetched main through `restackSurvivors`. Continuation writes nothing for that case. A mismatch incident skips this step.
5. A pending `removal_entry_id` or `needs_retest` falls through to `drainReviewerRemovals` and `dispatchRetest`. A predecessor not-approve is removed before that drain.
6. The existing loop then runs `resolve` and `mergeBatch` for whatever the columns still say. F6 replays from the top. The `bisect:` cursor still names the open subset and base. Deadline calls `resetActive` and `continueGeneration`. The next generation starts at step 1.
7. `closeSettled` or `closeTerminal` closes a batch whose members are all settled. Continuation removes that batch's canonical worktree, retrying a failed remove on a later generation. The incident row, when the close was a mismatch, stays for status.

`merge_queue_status` and `merge_queue_wait` read the same rows they read today. A resumed batch keeps its `batch_id`. Pending wait still returns `entry_id`, `pr`, `pending`, `state`, `position`, `batch_id`, and `eta_s`, plus `batch_activity` when F5 or F6 already set one. Terminal results stay `merged` with `merge_sha`, `bounced` with `reason` and `next_step`, `failed` with `reason`, and `dequeued`.

## Failure handling

- Operator abort: `aborted_at` stays set unless `resumeAborted` was passed to `ensureQueueDriver`. Continuation writes nothing. The driver does not dispatch. A pending F7 checkout may still commit through the existing drain, and the retest qa stays undispatched.
- Implicit enqueue or wait while aborted: `ensureQueueDriver` returns `aborted` and does not clear the flag, does not reset members, and does not start a driver.
- Deadline, stall, conclusion, crash, replacement: multi-member rows stay. Depth-1 is requeued and its solo batch is closed. The next generation derives the step again.
- Child created, id not attached: one tagged orphan is attached. Two orphans hold the batch and do not launch a third qa.
- Qa run gone, no class: one `vanished` inconclusive memo. The retry, if unused, is F6 attempt 2. A later continuation does not add attempt 3.
- Remote or main unreadable after a possible merge: keep `pending_comparison` or the `uncertain_merge:` cursor, hold inside the 120-minute budget, and do not call `prMerge`. Each retry refreshes `heartbeat_at` before the capped sleep. The next budget tries the read again. `queueWait` and enqueue keep observing the running lock.
- Remote says merged and main matches: record the SHA, advance the base, delete the pending incident, and let F5 merge the rest only through its existing checks.
- Remote says merged and main differs: `confirmed_mismatch`, landed PR `merged`, survivors `failed` with F5's reason, no further merge, no restack.
- Remote says not merged: clear the uncertain cursor and let the existing loop call `prMerge` once.
- External main move: continuation writes nothing and returns `resume`; the dispatched role's `mergeBatch` calls `restackSurvivors`, no bounce for the move, one new stack qa by the existing role path before any further merge.
- Stack directory missing or expected trees incomplete: no qa and no second worktree. A base change before any expected tree is `advanceBase` of the candidate. The open batch keeps blocking the next claim.
- Worktree remove fails after close: the batch stays closed, the next generation retries the same canonical path, and an open batch is not deleted.
- `addStackToRunAllowlist` false because the run id is not attached yet: the widened snapshot still carries the path. The helper runs again after the run id is stored.

## Risks

- **Remote and store still are not one transaction.** Continuation narrows the window by reconciling before `prMerge`. A crash during the settle transaction rolls the store back and the next generation reconciles again. A GitHub merge that lands during a `merged: false` read and a following `prMerge` is the remaining race. The assumption test injects the pull as not merged, then as merged, and asserts a single `prMerge` only on the not-merged script.
- **`latestUnresolvedIncident` is the newest row in the table.** Deleting a matched pending row is what makes status leave the stopped incident. F5's confirmed mismatch stays. F9's median never reads the incident table; it reads `duration_ms` on the batch row. The assumption test reopens the store after a matched settle and asserts `incident` is null, the member is `merged`, and the closed-batch duration query is unchanged. A confirmed row is still returned after the same reopen.
- **Hold retries inside one process.** An unreadable remote, and an ambiguous orphan, sleep on the existing backoff until the 120-minute budget, refreshing `heartbeat_at` every iteration so health stays `running`. The sleep is at most 10 seconds and the stale threshold is 10 minutes, so one late write still leaves the lock fresh. The process stays the lock's pid, so `ensureQueueDriver` returns running and does not claim another driver. `queueWait` therefore keeps polling. The hold does not set `stalled_reason`. A `confirmed_mismatch` or an abort returns instead of sleeping, and status already reports those reasons before it reads health.
- **External-move qa is fully the role's job, not continuation's.** Continuation cannot call `restackSurvivors` itself — it runs before the generation's role run id is attached, so `addStackToRunAllowlist` would refuse it. The dispatched role's `mergeBatch` calls `restackSurvivors`, which clears the class and does not set `needs_retest`. The next generation dispatches the merge-queue role, which is what F5 and F6 already do. F11 has to describe that qa. F8 does not add a dispatcher and does not set `BATCH_ENABLED`, so this path is not live on the drain until the batch-enabled release.
- **Allowlist snapshot versus lock.** The stack reaches the worker through the lock's `run_allowlist`, not through the dispatch snapshot: `resolveQueueGitPaths` rejects a detached worktree, so the stack can never sit in `queueWorktrees` (`src/dispatch/launch.ts:201-204`, `346`, `604`), and `preparedBatchStack` and the batch-dispatch tool authorize the stack cwd from `lock.run_allowlist` for the matching `run_id` and `running` state (`src/mcp/worker.ts:213`, `591`). Member worktrees go in the dispatch snapshot before dispatch, since the role's `queue_worktrees` tag is fixed at dispatch and widening the lock afterward would not let that run see a member it did not already have.
- **Release sequencing.** Live `claimNext` stays one entry until F3 through F8 and F11 are in one build. This slice must not set `BATCH_ENABLED`.

Key assumption tests, all on F13, with `reopen()` where a restart is claimed. No test calls GitHub or a model CLI.

- A multi-member batch in `testing`, with a `bisect:` cursor, a class, expected trees, and `inconclusive_retries` 1, is still in that batch after `queueDriverConclude`, after the bisect deadline, after `stallDriver`, and after a replacement `ensureQueueDriver`. A one-entry batch beside it is `queued` and its batch is closed.
- `stallDriver` on a one-entry in-flight batch requeues it, closes that batch, and leaves `stalled_reason` set so a following `queueWait` does not spawn a driver. The same stall on a two-member batch leaves both members in their states, keeps `state: "running"` with no `driver_id`, and matches the F6 durable-stall lock. An aborted multi-member batch is not kept as that running stall. `ensureQueueDriver` without `resumeAborted` still returns `aborted` for the #325 live batch, and a window-1 resume still requeues.
- `ensureQueueDriver` without `resumeAborted` leaves `aborted_at` set and does not dispatch. The same call with `resumeAborted: true` clears it, and continuation then waits on the recorded qa id.
- Reopen the store with `qa_run_id` pointing at a live run tagged `queue_child_of` a predecessor and `queue_batch_id` of this batch. The new generation's wait receives that id. Dispatch is not asked for a second qa. The members stay in the batch. `wait` and `stop` from the worker accept that id and refuse a different id.
- A qa id that is gone, with no class and no memo, becomes one `vanished` inconclusive row for that `(S, base)`. A second continuation does not insert attempt 2 or attempt 3. `resolve` may dispatch attempt 2 once.
- Two orphan qa runs for the same fingerprint attach neither and do not launch a third. A reviewer run tagged with the previous fingerprint and the member's owner cwd is left unattached. One reviewer run tagged with the current fingerprint and that cwd is attached when `review_run_id` is null. A member that still has `review_run_id` is not attached to a second run.
- A `queue_child_of` tag naming a run id that was never dispatched, and so has no row in the store, is not treated as a predecessor: that id cannot count as the parent of an orphan, and continuation does not attach by it.
- A scripted pull of `merged: true` and a matching main tree marks the member merged, advances the base, deletes `pending_comparison`, and records one `prMerge` count of 0. Status `incident` is null. A differing main tree writes `confirmed_mismatch`, fails the other member with that member's expected tree and the actual tree, and does not restack. An unavailable pull leaves the cursor, records no `prMerge`, and the lock's `heartbeat_at` advances across the sleeps while `queueDriverHealth` stays `running` and `ensureQueueDriver` is not asked to spawn.
- A recorded qa id's liveness comes only from the injected `wait` port, never from a store lookup: a live run and a gone run both answer through `deps.wait`, and continuation does not separately query the store to decide liveness before treating a `gone` result as the vanished-memo case.
- Main moved, no incident: continuation makes no `restackSurvivors` call and bounces nobody; the batch resumes to the role run, which restacks there, and no merge runs before the replacement qa.
- `removal_entry_id` set, store reopened: the next generation finishes the checkout and does not call `resolve` first. `needs_retest` 1 and a null `qa_run_id` dispatch one qa through `dispatchRetest`.
- A 4-member `real_red` whose budget expires mid-`resolve` keeps the `bisect:` cursor. The next generation's `resolve` does not re-dispatch a memo that already has a class. `timeoutMin: 120` is still the literal in `driver.ts`.
- `BATCH_ENABLED` is still false after this slice. Status and pending wait JSON have the same keys as before.

## Acceptance criteria

PRD F8, mapped onto the decisions above.

- **Persisted step survives conclusion, deadline, stall, crash, and replacement.** `resetActive` already skips `claimedMemberCount >= 2`. Stall and the bisect deadline call it too, so a one-entry batch is what gets requeued. Continuation does not clear class, trees, retry count, or the `bisect:` cursor. The next generation derives the step from those columns and hands them to the existing loop.
- **Live predecessor qa.** The id is recorded, or attached from `queue_child_of` plus `queue_batch_id`, and `wait` / `stop` allow it. A second qa is not dispatched for that attempt. An id that is not recorded and not this run's child is refused.
- **Gone qa, no class.** One `vanishQa` for that `(S, base)`. The class is inconclusive, not `real_red`. Attempt 2 stays F6's single retry. A later continuation does not insert another attempt.
- **Merged members, main still the batch base.** Reconcile publishes a verified base that was not advanced, then the existing F5 loop merges the rest. **External main.** Continuation writes nothing and resumes; the dispatched role's `mergeBatch` calls `restackSurvivors`, no bounce for the move, one new qa before any further merge. **Mismatch.** `confirmed_mismatch` stays, with F5's status block, and continuation does not merge or restack.
- **Depth 1.** `resetActive` requeues the entry on conclusion, deadline, stall, and replacement. The next run is the solo procedure. Continuation does not adopt that batch.
- **4-member red past 120 minutes.** The deadline continues the generation. The cursor still reads `bisect:<subset>@<base>`. The next `resolve` replays from the top and the next memo miss is that pair. The timeout literal stays 120.
- **Store restart and a live predecessor qa id.** `reopen()` plus an injected live run. The new generation waits on that id and the members remain in the same batch.

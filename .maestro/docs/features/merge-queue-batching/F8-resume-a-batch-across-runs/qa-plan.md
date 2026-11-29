# QA Plan: Resume a batch across runs
**Status:** Approved
**Feature:** F8 Resume a batch across runs (#247)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@01b857789c5965551eed7485433c57142c8504a4

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
| --- | --- | --- | --- | --- | --- |
| S1 | A persisted multi-member batch survives ordinary conclusion, deadline, stall, process/store restart, and replacement-driver claim with membership, verdicts, expected/tested trees, retry count, and resolve cursor intact. Reopened state resumes the recorded step; no member becomes an unrelated solo queued entry. | F8 | automated | n | `test/queue/continuation.test.ts` — `multi-member batch survives conclusion, deadline, stall, crash and replacement` |
| S2 | In the same recovery paths, a depth-1 batch is requeued, its batch closes, and the next run follows the solo procedure from the beginning. A one-member stall preserves the stalled lock so `queueWait` does not start a driver. | F8 | automated | n | `test/queue/continuation.test.ts` — `depth-1 recovery requeues the entry and retains the stalled lock` |
| S3 | An aborted #325 multi-member batch stays aborted across implicit ensure/enqueue/wait and is not reset or dispatched. `ensureQueueDriver` without `resumeAborted` returns aborted; explicit operator resume clears the flag and continues. A window-1 resume keeps the existing depth-1 requeue behavior. | F8 | automated | n | `test/queue/continuation.test.ts` — `#325 abort blocks implicit start and explicit resume clears the abort` |
| S4 | A stalled two-member batch keeps member states and reports a running lock with no driver id; an aborted batch does not masquerade as that durable stall. | F8 | automated | n | `test/queue/continuation.test.ts` — `multi-member stall remains running without a driver and abort stays distinct` |
| S5 | After `reopen()`, a recorded live predecessor qa id is adopted and waited on exactly once; no second qa dispatch occurs and membership remains unchanged. The worker permits `wait` and `stop` for the recorded id and refuses an unrecorded id with the existing refusal. | F8 | automated | n | `test/queue/continuation.test.ts` — `reopened continuation adopts recorded qa and worker wait/stop ownership` |
| S6 | A single orphan qa tagged to the predecessor queue run, this batch, and the current attempt is attached and adopted. Two matching orphans are ambiguous: neither is attached and no third qa is launched. | F8 | automated | n | `test/queue/continuation.test.ts` — `attaches one current-fingerprint orphan and holds on ambiguous orphans` |
| S7 | A reviewer orphan with the prior attempt fingerprint remains unattached even when its owner cwd matches; a current-fingerprint reviewer orphan with that cwd attaches only when the member has no recorded reviewer id. | F8 | automated | n | `test/queue/continuation.test.ts` — `reviewer orphan requires current fingerprint, owner cwd and empty reviewer slot` |
| S8 | A gone qa with no class or memo creates exactly one `vanished` inconclusive record for that (S, base), never `real_red`. Repeating continuation creates neither attempt 2 nor attempt 3; F6 resolve may use only its one retry. | F8 | automated | n | `test/queue/continuation.test.ts` — `vanished qa is one inconclusive attempt and later continuation adds no attempt` |
| S9 | For an uncertain merge or pending comparison, remote `merged: true` plus matching main tree records the merged member/SHA, advances base, deletes the pending incident, and makes status incident null; remaining work proceeds through F5 with zero duplicate merge calls for the landed member. | F8 | automated | n | `test/queue/continuation.test.ts` — `matched uncertain merge settles pending comparison and resumes remaining members` |
| S10 | Remote `merged: true` with a mismatching main tree records immutable `confirmed_mismatch`, marks survivors failed with their own expected and actual trees, and performs no further merge or restack. After close/reopen the confirmed incident remains available to status. | F8 | automated | n | `test/queue/continuation.test.ts` — `mismatched landed merge confirms immutable incident and stops survivors` |
| S11 | Remote `merged: false` positively clears the uncertain cursor and permits the existing merge path exactly once. A thrown/unavailable pull or main read holds the cursor/incident, calls no merge, and retries without guessing. | F8 | automated | n | `test/queue/continuation.test.ts` — `not-merged reconciliation retries one merge while unavailable reads hold` |
| S12 | When reconciliation disagrees about the landed SHA, continuation holds without advancing base, clearing the cursor, writing a confirmed result, or calling another merge. | F8 | automated | n | `test/queue/continuation.test.ts` — `SHA disagreement holds uncertain merge without mutation` |
| S13 | A matched `pending_comparison` is deleted; a confirmed mismatch incident is neither updated nor deleted. Reopen proves both behaviors, and F9 closed-batch duration samples/query are unchanged by deleting the matched incident. | F8 | automated | n | `test/queue/continuation.test.ts` — `pending comparison deletion preserves confirmed incident and F9 duration samples` |
| S14 | During repeated unavailable-remote hold sleeps, heartbeat advances and health stays running; the held generation does not dispatch a merge-queue driver or spawn replacement work, and each sleep respects the cap. | F8 | automated | n | `test/queue/continuation.test.ts` — `remote hold refreshes heartbeat without spawning a driver` |
| S15 | With no unresolved incident, a changed external main is handled by F5 restack: no member is bounced because main moved, and no merge runs before the replacement stack qa. A matched pending comparison does not leave stale status incident data. | F8 | automated | n | `test/queue/continuation.test.ts` — `external main move restacks survivors without bounce or pre-qa merge` |
| S16 | A reopened batch with `removal_entry_id` finishes the pending F7 checkout before resolve. A batch with `needs_retest` and no qa id dispatches exactly one retest qa; continuation does not consume stale pre-removal memo/class data. | F8 | automated | n | `test/queue/continuation.test.ts` — `F7 removal and retest flags resume before resolve` |
| S17 | A four-member `real_red` crosses the 120-minute deadline during resolve: the generation ends with the open subset/base `bisect:` cursor, and the next generation continues from that cursor without redispatching a memoized class. The timeout remains 120 minutes. | F8 | automated | n | `test/queue/continuation.test.ts` — `four-member red continues from bisect cursor after 120-minute deadline` |
| S18 | Before driver dispatch, continuation adds each unremoved member worktree to the role's `queueWorktrees` snapshot and to the lock's `run_allowlist`; the canonical batch stack (when `stack_worktree` is that path and the directory exists) goes into the lock's `run_allowlist` only, never the dispatch snapshot, and `addStackToRunAllowlist` registers it after the run id is attached. A dispatch whose snapshot is revalidated by `resolveQueueGitPaths` succeeds with a real detached stack worktree present. | F8 | automated | n | `test/queue/continuation.test.ts` — `continuation widens allowlist before dispatch and keeps the stack in the lock allowlist` |
| S19 | Closing a settled batch removes its canonical stack worktree; a failed cleanup is retried on a later generation. An open batch's stack path is never removed. | F8 | automated | n | `test/queue/continuation.test.ts` — `stack cleanup follows closed batch state and retries failed removal` |
| S20 | `BATCH_ENABLED` remains false and live claim remains one entry. `merge_queue_status` and pending `merge_queue_wait` JSON retain their existing keys and terminal-state shapes through continuation and incident reconciliation. | F8 | automated | n | `test/queue/continuation.test.ts` — `continuation keeps batching disabled and status/wait JSON keys stable` |
| S21 | Regression run keeps existing driver, resolve, abort-recovery, member-removal, and batch-merge suites green using F13 fakes; no case calls GitHub or a model CLI. | F8 | automated | n | `test/queue/driver.test.ts`, `test/queue/resolve.test.ts`, `test/queue/abort-recovery.test.ts`, `test/queue/member-removal.test.ts`, `test/queue/batch-merge.test.ts` — existing suites |

### Seed data and fixtures

Use the existing F13 fake project/store fixtures in `test/helpers/fake-queue.ts`, `createFakeDrain`, and `reopen()`. Seed named multi-member batches with persisted member order, base/expected/tested trees, qa class/run ids, memo rows, retry counts, cursor, incident state, and lock generation as appropriate. Inject predecessor and orphan run records, scripted pull/main results, and cleanup failures through fakes; do not use GitHub or a model CLI.

### Accounts

None. All scenarios are automated against fakes.

### Flags and config

Keep `BATCH_ENABLED` false. Use fake clocks to exercise deadline and heartbeat transitions, and scripted fake queue/worker state for abort, crash/reopen, and replacement.

### Services

None. No services, network ports, or external credentials are required.

### Stubs and reset

Use F13 `createFakeDrain` and fake pull, queue, worker, dispatch, and worktree cleanup ports. Call `reopen()` where restart durability is asserted; recreate only process-local state while preserving the fake store. Reset scripts and dispatch logs between scenarios. Assert zero GitHub and model CLI calls.

### Setup command

`npm ci`

## Risk areas

- **Accidental flattening:** any conclude, deadline, stall, crash, or replacement path that calls `resetActive` incorrectly can split a multi-member batch into unrelated solo work. Keep depth-1 recovery explicitly distinct.
- **Abort semantics:** implicit starts must preserve `aborted_at`; only operator resume clears it. Mixing aborted batches with durable stalls can either dispatch work that was explicitly stopped or strand a resumable batch.
- **Child ownership and duplicate work:** recorded ids, orphan fingerprints, member owner cwd, and ambiguity rules must prevent both refusal of legitimate predecessor children and duplicate qa/reviewer dispatch.
- **Merge uncertainty:** a remote read, main read, SHA mismatch, or post-merge tree mismatch cannot be guessed through. Pending incidents are removable only after a confirmed match; confirmed mismatch evidence is immutable and must continue to block progress.
- **F6/F7 continuation state:** vanished qa retries, bisect cursors, removal checkout, and retest flags must preserve their existing one-retry and ordering rules across reopen.
- **Liveness and allowlist:** hold sleeps must refresh heartbeat without spawning drivers. Cleanup must not remove an open batch's worktree.
- **Detached-stack revalidation:** the canonical batch stack is created detached, and `resolveQueueGitPaths` rejects a detached HEAD when it revalidates the role's `queueWorktrees` snapshot. That snapshot holds unremoved member worktrees only. The lock's `run_allowlist` holds those members plus the canonical stack, and `addStackToRunAllowlist` registers the stack after the run id is attached. A snapshot that includes the detached stack fails dispatch.
- **Release and API compatibility:** keep `BATCH_ENABLED` false and status/wait shapes stable while exercising the real continuation code through F13 fakes.

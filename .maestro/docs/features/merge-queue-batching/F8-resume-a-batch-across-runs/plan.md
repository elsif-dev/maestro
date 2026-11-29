# Resume a batch across runs build plan

**Status:** Approved
**Feature:** F8 Resume a batch across runs (#247)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@01b857789c5965551eed7485433c57142c8504a4
**Architecture:** .maestro/docs/features/merge-queue-batching/F8-resume-a-batch-across-runs/architecture.md@24de7098e8e3164a6c3c3897be686d31bc9679ca
**QA plan:** .maestro/docs/features/merge-queue-batching/F8-resume-a-batch-across-runs/qa-plan.md@c0ed9a4b22d0048bb41719f7d6eddaea45e4d9a4

## Global constraints

- **Final-review correction, no new task.** A final review of the architecture found continuation cannot restack on an external main move: `continueBatch` runs before the generation's role run id is attached, so a real `restackSurvivors` call fails `addStackToRunAllowlist` and throws. Task 5 and Task 7 below are corrected to match: continuation writes nothing and resumes on that step, and F5's `mergeBatch` restacks inside the dispatched role run instead. No task is added for this; it is a fix to Tasks 5 and 7's existing scope.
- Work test first. Task 1 writes the automated tests for every scenario S1–S21 before production implementation. There is no manual scenario and no UX document: this slice is not user-facing. Recovery adds no status key, wait field, terminal state, or operator sentence. No sign-off seed, no throwaway account, and no service is required. `npm ci` is the existing setup command; this plan adds no setup task. Preserve the approved PRD, architecture, and QA contracts. The controller reviews each diff with `git diff` and the `reviewer` role.
- **No start-after constraint.** F6, F7, and #325 are already on main. The base is `915c1c6` (#325 is `c94c65e` and `30b4666`). Do not vendor those branches. Use the symbols named below as they exist on this base.
- Follow AGENTS.md: Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties), `.ts` suffixes on relative imports, no new dependencies or native modules. Only `src/config/` and `src/runner/` read `process.env`, except the existing out-of-process OpenCode plugin. This slice adds no `process.env` read. Tests never call GitHub or a model CLI. Run targeted files with `npm run test:file -- <files>`, never bare `node --test`. A name filter is `npm run test:file -- --test-name-pattern '<text>' <file>`. After Task 8, acquire the heavy-command lease, run `npm run test:quiet` once, and release the lease. `Tier: pool` means no explicit tier override. No task needs a named tier. Every task's role is `dev`.
- **No migration.** Do not edit `src/store/migrations.ts`. Do not add a step column, a cursor column, or a `resolved` incident state. The incident CHECK already allows `pending_comparison` and `confirmed_mismatch`. `leases.db` is unchanged.
- Keep `BATCH_ENABLED = false` (`src/queue/window.ts`) and the live one-entry `claimNext` drain unchanged. Do not edit `src/queue/window.ts`. Do not call `effectiveWindow` from the drain. F11 owns `plugin/skills/merge-queue/SKILL.md` and the rest of `docs/`. This plan has no tech-writer task and does not edit those files.
- Do not edit `src/queue/queue.ts`, `src/queue/resolve.ts`, `src/queue/ops.ts`, `src/queue/render.ts`, `src/queue/batch-merge.ts`, `src/queue/batch-restack.ts`, or `src/queue/member-removal.ts`. `resetActive` already skips every member of an open batch whose `claimedMemberCount` is at least 2 and requeues every other active entry. `claimedMemberCount` counts removed rows. A requeued one-entry batch is closed by `dropSoloBatchOf`. Continuation calls `removeMemberAndRetest`, `advanceBase`, `vanishQa`, `insertQa`, `attachQaMemoRun`, `recordQa`, and `transition`. It does not reimplement them, and it does not call `restackSurvivors`: that stays F5's `mergeBatch`, called inside the dispatched role run under a valid run identity (`src/queue/batch-merge.ts:65`, wired at `src/mcp/worker.ts:837-838`), since `continueBatch` runs before the generation's role run id is attached.
- **Result contract.** String unions, not enums. Task 5 exports these from `src/queue/continuation.ts`. Task 1 asserts against this shape and does not add the production module:

  ```ts
  type ContinuationHold =
    | "aborted"
    | "confirmed_mismatch"
    | "pending_comparison"
    | "uncertain_merge"
    | "orphan_ambiguous";

  type ContinuationResult = { kind: "resume" } | { kind: "hold"; reason: ContinuationHold };

  type PullView = { merged: boolean; state: "open" | "closed"; mergeSha: string | null };
  ```

  `PullView` is exported from `src/queue/pull-view.ts` (Task 4). `continuation.ts` imports that type. `continueBatch` does not sleep, does not call `prMerge`, `dispatch`, or `clearAborted`, and does not store a step name.
- **Derived step.** For an open batch whose `claimedMemberCount` is at least 2, `continueBatch` reads columns in this order: aborted (`aborted_at`), mismatch stop (`confirmed_mismatch`), post-merge tree unknown (`pending_comparison`, or `merging` plus `merge_sha` and no incident), merge outcome unknown (`resolve_cursor` starts with `uncertain_merge:`, or a survivor is `merging` with no `merge_sha` and no incident), F7 checkout pending (`removal_entry_id`), F7 retest pending (`needs_retest` is 1 and `qa_run_id` is null), qa in flight or lost (recorded qa or reviewer id), orphan launch, stack unfinished, external main move (`continueBatch` runs before the generation's role run id is attached, so it does not restack here: it writes nothing beyond an `advanceBase` for a member already merged onto main, and returns `resume`; the dispatched role's `mergeBatch` restacks under its own run identity), otherwise hand the columns to the existing driver loop. A one-entry batch is not passed through this table. `resetActive` already requeued it.
- **Tests.** Use F13 `createFakeDrain` (`test/helpers/fake-drain.ts`) and `reopen()` (`test/helpers/fake-queue.ts`, already on the fake file store). `reopen()` closes and reopens the same database and recreates only process-local state. Automated tests start no model CLI and no GitHub client. Script pull, main, cleanup failure, and orphan runs through the fakes. Do not edit `src/queue/render.ts`. Task 7 is user-approved to make one setup-only edit to `boundedDriverSeams` in `test/queue/driver.test.ts`, so its fake `wait` keeps a dispatched qa id pending instead of concluding it immediately — a run only concludes once a result is recorded. No other edit to the five regression suites is approved outside what Task 8 already allows.
- The 120-minute literals stay. `timeoutMin: 120` in the role dispatch and `FRESH_BISECT_BUDGET_MS = 120 * 60 * 1000` are not raised. `DRIVER_STALE_HEARTBEAT_MS` stays 10 minutes. A hold sleep is at most 10 seconds.

## Waves

Wave 1 is Task 1 alone. It writes every S1–S21 test. Cases that already match shipped F6, F7, or #325 behavior stay green and are reported as such. Missing F8 behavior fails, and a missing export fails with the message named in Task 1. Wave 2 is Tasks 2, 3, and 4: store methods, retest tags, and the pull-view port. They depend only on Task 1 and touch disjoint files. Wave 3 is Tasks 5 and 6: `continueBatch`, and worker `wait` / `stop` ownership. Task 5 depends on Tasks 2, 3, and 4. Task 6 depends on Task 2. Neither depends on the other, and their files are disjoint. Wave 4 is Task 7, the driver, which depends on Tasks 3 through 6 so the integrated suite runs after those paths exist. Wave 5 is Task 8, the regression run. No two tasks in the same wave touch the same file.

Scenario ownership after Task 1: S1 Task 7; S2 Task 7; S3 Task 7; S4 Task 7; S5 Tasks 5 and 6 (the store predicate is Task 2); S6 Tasks 3 and 5; S7 Tasks 3 and 5; S8 Tasks 2 and 5; S9 Tasks 2, 4, and 5; S10 Tasks 2 and 5; S11 Tasks 4 and 5; S12 Tasks 4 and 5; S13 Tasks 2 and 5; S14 Task 7; S15 Task 5; S16 Tasks 3, 5, and 7; S17 Task 7; S18 Task 7; S19 Task 7; S20 Task 7; S21 Task 8.

### Task 1. Write failing tests for all F8 automated scenarios

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/queue/continuation.test.ts, test/helpers/fake-drain.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15, S16, S17, S18, S19, S20, S21

Do not add production behavior. Load `continueBatch`, `readPullView`, `batchAttemptFingerprint`, `listQa`, `childRecorded`, and `settlePendingComparison` with a dynamic `import()`. When the export is missing, fail that test with `F8 continueBatch is not implemented`, `F8 readPullView is not implemented`, `F8 batchAttemptFingerprint is not implemented`, `F8 listQa is not implemented`, `F8 childRecorded is not implemented`, or `F8 settlePendingComparison is not implemented`, so the file still loads. Keep every existing test in `test/helpers/fake-drain.ts`. Use the QA plan titles verbatim. `reopen()` is the existing method on `createFakeDrain`. Do not edit `test/helpers/fake-queue.ts`.

On `createFakeDrain`, add `scriptPull(pr: number, result: { merged: boolean; state: "open" | "closed"; mergeSha: string | null } | "unavailable")`. `pull(pr)` returns that script or `"unavailable"` when the pr was not scripted. Add `scriptPullThrow(pr: number)` so the next `pull(pr)` rejects. Add `scriptStackRemove(error?: Error)`. `removeClosedStack(batchId, path)` pushes `{ op: "remove", batchId, path }` onto `stackCalls` and, when an error is scripted, throws it once and then succeeds. The fake still does not call GitHub or a model CLI. Reset scripts and dispatch logs between tests with `close()`.

Drive the store through one `createFakeDrain`. Inject `pull`, `mainTree`, `wait`, and `readRunQaResult` into `continueBatch`. Pass `restackSurvivors` and `removalDeps` as recording fakes unless the scenario says the real helper runs. A recording `restackSurvivors` pushes a call and does not fetch. A recording removal fake records the entry id and can set `removal_entry_id` without git. Assert `merges` for `prMerge` counts. Insert predecessor and orphan runs with `store.insertRun`, including `queue_child_of`, `queue_batch_id`, `queue_attempt`, `role`, `cwd`, and `concluded_at`.

- S1 `multi-member batch survives conclusion, deadline, stall, crash and replacement`. A batch of at least two members in `testing`, with a `bisect:` cursor, a qa class, expected trees, and `inconclusive_retries` 1, is still that batch after `queueDriverConclude`, after the bisect deadline inside `runQueueDriver`, after `stallDriver` reached through an allowlist failure, and after a replacement `ensureQueueDriver`. Membership, verdicts, expected trees, tested tree, retry count, and the cursor bytes are unchanged. No member is a solo `queued` entry. `reopen()` then resumes the recorded step: `continueBatch` returns `resume` and does not clear those columns. A one-entry batch beside it is out of scope here; S2 owns that entry.
- S2 `depth-1 recovery requeues the entry and retains the stalled lock`. On conclude, deadline, stall, and replacement, a one-entry batch is requeued and `dropSoloBatchOf` closes it. The next run is the solo procedure: `continueBatch` is not given that batch. A one-member stall leaves `stalled_reason` set and `state` `legacy`, so a following `queueWait` does not spawn a driver.
- S3 `#325 abort blocks implicit start and explicit resume clears the abort`. An aborted multi-member batch stays aborted across `ensureQueueDriver` with no `resumeAborted`, enqueue, and wait. Those calls do not clear `aborted_at`, do not reset members, and do not dispatch. The ensure result is `aborted`. The same ensure with `resumeAborted: true` clears the flag, and continuation then waits on the recorded qa id. A window-1 resume still requeues the depth-1 entry. If the #325 half is already green, report it.
- S4 `multi-member stall remains running without a driver and abort stays distinct`. After the stall, both members keep their states. The lock is `state: "running"`, `driver_id` absent, `stalled_reason` set, generation bumped. An aborted multi-member batch is not given that running stall.
- S5 `reopened continuation adopts recorded qa and worker wait/stop ownership`. After `reopen()`, `qa_run_id` points at a live run tagged `queue_child_of` a predecessor and `queue_batch_id` of this batch. The new generation's `wait` receives that id once. No second qa is dispatched. Members stay in the batch. Boot the worker the way `workerClient` in `test/queue/driver.test.ts` does, against this project store. `wait` and `stop` accept the recorded id and refuse a different id with `not dispatched by this queue run`. Split the worker half into the same test so Task 6 can turn it green without a second scenario id. The adopt half calls `continueBatch` directly.
- S6 `attaches one current-fingerprint orphan and holds on ambiguous orphans`. No recorded qa id. One qa run tagged `queue_child_of` a predecessor, `queue_batch_id` of this batch, and `queue_attempt` equal to the current fingerprint is attached with `attachQaRun` and then adopted. Two such qa runs attach neither and dispatch no third qa. `continueBatch` returns `{ kind: "hold", reason: "orphan_ambiguous" }`.
- S7 `reviewer orphan requires current fingerprint, owner cwd and empty reviewer slot`. A reviewer run with the previous fingerprint and the member's owner cwd stays unattached. One reviewer run with the current fingerprint, `role` `reviewer`, and `realpath(cwd)` equal to that owner worktree is stored with `attachReviewRun` only when `review_run_id` is null. A member that already has `review_run_id` is not attached to a second run. `dispatchRetest` on a batch with a null reviewer stamps `queue_batch_id` and `queue_attempt` equal to `batchAttemptFingerprint` on the retest qa and on that reviewer. `queue_child_of` stays the generation run id.
- S8 `vanished qa is one inconclusive attempt and later continuation adds no attempt`. A gone qa id with no class and no memo becomes one `vanished` row for that `(S, base)`, class `inconclusive`, reason `timeout`, not `real_red`. A second `continueBatch` inserts neither attempt 2 nor attempt 3. A later `resolve` may dispatch attempt 2 once. `listQa` shows that single row.
- S9 `matched uncertain merge settles pending comparison and resumes remaining members`. Script `pull` as `merged: true` with a non-empty `mergeSha`, and `mainTree` as that member's expected tree. The member is `merged` with that SHA, the base advances, the `pending_comparison` row is gone, status `incident` is null, and `merges` is empty. Remaining work is eligible for the existing F5 loop. `reopen()` keeps `incident` null.
- S10 `mismatched landed merge confirms immutable incident and stops survivors`. `merged: true` and a main tree that differs from the expected tree records `confirmed_mismatch`, marks the landed PR `merged`, and fails every other non-terminal member with `batch stopped after tree mismatch; expected_tree=<that survivor's expected tree>; actual_tree=<observed main tree>`. No restack and no `prMerge`. After `reopen()`, status still returns that incident. A second continuation does not update the confirmed row.
- S11 `not-merged reconciliation retries one merge while unavailable reads hold`. A successful `merged: false` clears an `uncertain_merge:` cursor, leaves the entry `merging`, and allows the existing merge path one `prMerge`. A thrown or unscripted pull, and a `mainTree` that returns undefined, leaves the cursor or `pending_comparison` in place, records no `prMerge`, and returns `hold` with `uncertain_merge` or `pending_comparison`. `readPullView` maps a resolved `get` to `{ merged, state, mergeSha }` and a rejected `get` to `"unavailable"`.
- S12 `SHA disagreement holds uncertain merge without mutation`. The scripted `mergeSha` disagrees with `merge_sha` on the entry or `mergeSha` on the incident. Continuation does not advance the base, does not clear the cursor, does not write `confirmed_mismatch`, and does not call `prMerge`. The result is `hold` / `uncertain_merge`.
- S13 `pending comparison deletion preserves confirmed incident and F9 duration samples`. A matched `pending_comparison` is deleted by `settlePendingComparison`. A `confirmed_mismatch` row returns false and is not updated or deleted. `reopen()` shows both. `recentDurations` before the delete equals `recentDurations` after it. Deleting the incident removes no `duration_ms` sample. Do not edit the duration query.
- S14 `remote hold refreshes heartbeat without spawning a driver`. Drive `runQueueDriver` with an unavailable pull. Across the scripted sleeps, `heartbeat_at` advances, the lock keeps the same `driver_id` and generation, `queueDriverHealth` stays `running`, and `ensureQueueDriver` is not asked to spawn. Each sleep is at most 10000 ms. No `prMerge` and no replacement role.
- S15 `external main move restacks survivors without bounce or pre-qa merge`. No incident, cursor not `uncertain_merge:`, every unremoved survivor has an expected tree, and `mainTree` differs from `base_tree`. The recording `restackSurvivors` is called. No member is bounced because main moved. No `prMerge` runs before the replacement stack qa. A matched pending comparison does not leave a status incident.
- S16 `F7 removal and retest flags resume before resolve`. `removal_entry_id` set: after `reopen()`, the next `runQueueDriver` generation finishes that checkout and does not call `resolve` first. `needs_retest` is 1 and `qa_run_id` is null: exactly one retest qa is dispatched, and continuation does not apply a stale pre-removal class or memo. A predecessor not-approve whose `queue_child_of` is not this generation becomes one `removeMemberAndRetest` before that drain. A live reviewer is not removed.
- S17 `four-member red continues from bisect cursor after 120-minute deadline`. Four members, class `real_red`, budget expires mid-`resolve`. The generation ends with the `bisect:` cursor still naming the open subset and base. The next generation's `resolve` does not redispatch a memo that already has a class. `timeoutMin: 120` is still the literal in `driver.ts`.
- S18 `continuation widens allowlist before dispatch and keeps the stack in the lock allowlist`. Before the role dispatch, the dispatch `queueWorktrees` snapshot contains each unremoved member worktree under the owned `.maestro/worktrees` root and never the canonical stack. The lock's `run_allowlist`, written by both `setLock` calls around that snapshot, contains those member worktrees plus the canonical stack path when `stack_worktree` is that path and the directory exists, including when `addStackToRunAllowlist` would still return false because the run id is not attached yet. A missing path is omitted from either list. An escaped queued path still stalls with today's allowlist error. A dispatch whose `queueWorktrees` snapshot is revalidated by `resolveQueueGitPaths` succeeds, because the detached stack is never in that snapshot.
- S19 `stack cleanup follows closed batch state and retries failed removal`. Closing a settled batch removes its canonical stack directory. The injected `removeClosedStack` is called for that closed id. A thrown remove is called again on the next generation. An open batch's canonical directory is never passed to the remover.
- S20 `continuation keeps batching disabled and status/wait JSON keys stable`. Import `BATCH_ENABLED` and assert it is false. `queueStatus` still has `entries`, `queue`, `lock`, `driver`, and `incident`. A pending `merge_queue_wait` still has `entry_id`, `pr`, `pending`, `state`, `position`, `batch_id`, and `eta_s`, plus `batch_activity` only when F5 or F6 already set one. Terminal results stay `merged` with `merge_sha`, `bounced` with `reason` and `next_step`, `failed` with `reason`, and `dequeued`. No new key appears through continuation or incident reconciliation.
- S21 `regression suites stay on F13 fakes`. Do not edit `test/queue/driver.test.ts`, `test/queue/resolve.test.ts`, `test/queue/abort-recovery.test.ts`, `test/queue/member-removal.test.ts`, or `test/queue/batch-merge.test.ts`. This test only records that those suites are the regression surface and that this file constructs no GitHub client and no model CLI. Task 8 runs them.

Run `npm run test:file -- test/queue/continuation.test.ts`. Report which cases are red for missing F8 behavior and which are already green. Do not add production stubs to hide failures.

### Task 2. Add the continuation store reads and the pending-comparison settle

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/store/store.ts, src/store/sqlite.ts
**Covers:** S5, S8, S9, S10, S13

Add these methods on `Store.mergeQueue.batches` and the SQLite implementation. Keep every existing method. Do not edit `src/store/migrations.ts`. Do not add a column.

- `listQa(batchId: number): BatchQa[]`. Every `merge_queue_batch_qa` row for that batch, open or closed, ordered by `id`. Map with the existing memo row mapper. No state filter.
- `childRecorded(runId: string): boolean`. True only when some open batch has `claimedMemberCount` at least 2 and stores `runId` as that batch's `qa_run_id`, a member's `review_run_id` (removed members included), or a memo `qa_run_id`. A depth-1 batch, a closed batch, and an unknown id return false. No write.
- `settlePendingComparison(batchId: number, action: { kind: "matched"; at: number } | { kind: "mismatched"; actualTree: string; at: number }): boolean`. Affects the row whose `state` is `pending_comparison` for that batch. `matched` deletes it. `mismatched` sets `state` to `confirmed_mismatch` and `actual_tree` to `actualTree` in one update, so the existing CHECK holds. `actualTree` must be non-empty; otherwise return false and write nothing. A confirmed row returns false and is not written. A missing row returns false. `at` is not written onto the incident. `detected_at` stays. The method uses the same reentrant `tx` as the other batch writes. The caller puts member transitions and `advanceBase` in that same outer `store.tx`.

`latestUnresolvedIncident` stays the newest incident row with no state filter. Deleting the matched pending row is what makes that read empty. `recentDurations` is not edited.

The direct store assertions in S5, S8, S9, S10, and S13 pass in this task. Tests that call `continueBatch` stay red until Task 5.

Run `npm run test:file -- --test-name-pattern 'listQa|childRecorded|pending comparison|confirmed incident|duration' test/queue/continuation.test.ts`.

### Task 3. Stamp the batch fingerprint on a retest dispatch

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/queue/retest-dispatch.ts
**Covers:** S6, S7, S16

Export `batchAttemptFingerprint(batch: MergeQueueBatch): string` from this file. It is the formula already inlined at `src/mcp/worker.ts` for the batch dispatch tool. Do not edit `src/mcp/worker.ts` in this task.

```ts
const trees = batch.members.map(member => ({ entry_id: member.entry_id, expected_tree: member.expected_tree ?? "" }));
return createHash("sha256").update(JSON.stringify([batch.id, batch.base_tree, trees])).digest("hex");
```

`readOpen` hides removed members, and `dispatchRetest` already re-reads the open batch. Hash that re-read row, not the caller's stale argument. Key order is `entry_id` then `expected_tree`. Member order is `position` order.

`dispatchRetest` already sets `queueChildOf` to the generation run id, which launch stores as `queue_child_of`. Also pass `tags` on the retest qa and on each retest reviewer:

```ts
tags: { queue_batch_id: String(current.id), queue_attempt: batchAttemptFingerprint(current) }
```

Do not put `queue_child_of` inside `tags`. Launch drops a caller copy of that tag. Do not add `f6_memo`. The gate is unchanged: no dispatch unless `needs_retest` is 1, `qa_run_id` is null, `removal_entry_id` is null, `aborted_at` is unset, expected trees are complete, and the batch is open. A set `review_run_id` still adds zero reviewer calls.

S6 and S7 tag assertions pass in this task. Orphan attach inside `continueBatch` stays red until Task 5. The driver retest count stays red until Task 7.

Run `npm run test:file -- --test-name-pattern 'fingerprint|orphan|retest' test/queue/continuation.test.ts`.

### Task 4. Map prClient.get onto PullView

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/queue/pull-view.ts
**Covers:** S9, S11, S12

Add `src/queue/pull-view.ts`. This is the production pull port. Tests call `readPullView` with a fake `get`. They do not call `prClient`.

```ts
export type PullView = { merged: boolean; state: "open" | "closed"; mergeSha: string | null };

export async function readPullView(
  pr: number,
  get: (pr: number) => Promise<{ merged: boolean; state: "open" | "closed"; mergeSha: string | null }>,
): Promise<PullView | "unavailable">;

export function productionPull(ctx: Ctx): (pr: number) => Promise<PullView | "unavailable">;
```

`readPullView` returns `{ merged, state, mergeSha }` from a resolved `get(pr)`. `mergeSha` null stays null. A thrown `get` returns `"unavailable"`. It does not treat the throw as `merged: false`. `productionPull(ctx)` closes over `ctx` and calls `readPullView(pr, n => prClient({ repo: resolveRepo(ctx.cfg, ctx.cfg.mainCheckout, ctx.env), env: ctx.env }).get(n))`. It reads no `process.env`. The driver task is what passes `productionPull(ctx)` into `continueBatch`. This task does not edit `src/queue/driver.ts`.

S11's `readPullView` assertions pass here. Reconcile behavior stays red until Task 5.

Run `npm run test:file -- --test-name-pattern 'readPullView|unavailable' test/queue/continuation.test.ts`.

### Task 5. Derive the open step and reconcile it

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2, Task 3, Task 4
**Files:** src/queue/continuation.ts
**Covers:** S1, S3, S5, S6, S7, S8, S9, S10, S11, S12, S13, S15, S16, S17

Add `src/queue/continuation.ts` with `continueBatch` and the hold types from Global constraints. Import `PullView` from `./pull-view.ts` and `batchAttemptFingerprint` from `./retest-dispatch.ts`. Do not edit those files. Do not edit `src/queue/driver.ts`.

```ts
continueBatch(ctx: Ctx, deps: {
  pull(pr: number): Promise<PullView | "unavailable">;
  mainTree(): string | undefined;
  wait(runId: string): Promise<"live" | "concluded" | "gone">;
  readRunQaResult(runId: string): { qa_result: string } | undefined;
  now(): number;
  removalDeps(batch: MergeQueueBatch): RemovalDeps;
}): Promise<ContinuationResult>;
```

`continueBatch` takes no `restackSurvivors` dep and never calls it: it runs at the start of a generation, before that generation's role run id is attached to the lock (`continueGeneration` clears `run_id` on the bump, `src/queue/driver.ts:169`), and a real `restackSurvivors` call unconditionally calls `addStackToRunAllowlist`, which refuses without `lock.run_id === identity.run_id` (`src/queue/stack.ts:38-39`) and throws (`src/queue/batch-restack.ts:57`). The `removalDeps` dep is how this function calls `removeMemberAndRetest` without fetching inside a unit test. Production passes the real function. A test that does not reach that step passes a function that throws `unscripted`. An external main move is the dispatched role's job: F5's `mergeBatch` already calls `restackSurvivors` there under its own run identity (`src/queue/batch-merge.ts:65`, wired at `src/mcp/worker.ts:837-838`).

Walk open batches with `claimedMemberCount >= 2` in id order. A one-entry batch is skipped with no write. The first hold is the return value. If every such batch resumes, return `{ kind: "resume" }`.

Apply the derived-step order from Global constraints.

- **Aborted.** `aborted_at` set: write nothing. Do not call `clearAborted`. Return `{ kind: "hold", reason: "aborted" }`.
- **Mismatch stop.** Incident `confirmed_mismatch` for this batch: no merge, no restack, no incident write. Return `{ kind: "hold", reason: "confirmed_mismatch" }`.
- **Reconcile.** Post-merge tree unknown and merge outcome unknown share one walk. Several `merging` survivors go in `position` order. The first hold stops the walk. Call `pull` only on this step. `pull` returning `"unavailable"`, or `mainTree` returning undefined or throwing, is unavailable: leave the cursor and the `pending_comparison` row, do not call `prMerge`, return `hold` / `uncertain_merge` or `hold` / `pending_comparison` matching what is stored. Never treat an unavailable read as `merged: false`.
  - `merged: true`, non-empty `mergeSha`, main equals that member's expected tree: one `store.tx` marks the member `merged` with that SHA, `advanceBase` from the current base to that expected tree, deletes the pending incident with `settlePendingComparison` `matched` when that row exists, and `setResolveCursor` to null only when the cursor still starts with `uncertain_merge:`. Do not call `prMerge`. Then resume so the remaining members are eligible for F5.
  - `merged: true` and main differs from the expected tree: one `store.tx` marks the member `merged` with that SHA, fails every other non-terminal member with `batch stopped after tree mismatch; expected_tree=<that survivor's expected_tree>; actual_tree=<observed main>`, and records `confirmed_mismatch` when no incident exists, or `settlePendingComparison` `mismatched` when the row is pending. Do not restack. Do not call `prMerge`. Return `hold` / `confirmed_mismatch`.
  - `merged: true` but the SHA or main is missing: hold. When the SHA is known and no incident exists, `recordIncident` of `pending_comparison` with a null actual tree. Do not invent a tree id.
  - `merged: false` on a successful read: clear an `uncertain_merge:` cursor. Leave the entry `merging` when it already is. Do not call `prMerge` here. Return `resume` so the existing member loop may call `prMerge` once.
  - A GitHub SHA that disagrees with a SHA already stored on the entry or the incident: hold. Do not advance the base, do not clear the cursor, do not write a confirmed result, and do not call `prMerge`.
- **F7 checkout pending.** `removal_entry_id` set: do not clear it, do not adopt a stale class or memo, do not call `resolve`. Return `resume`. The driver drain finishes that checkout.
- **F7 retest pending.** `needs_retest` is 1 and `qa_run_id` is null: leave the flag. Do not dispatch. Return `resume`.
- **Predecessor reviewer.** Before returning `resume` from a later step, a reviewer id that is already recorded, has `concluded_at`, and fails `reviewerVerdict` is one `removeMemberAndRetest` call even when `queue_child_of` names a predecessor. One entry at a time. A live reviewer is not removed and is not redispatched. A `pending` result leaves `removal_entry_id` set and returns `resume`.
- **Recorded qa.** Wait on a live recorded qa id through `deps.wait` exactly once for this call. Do not dispatch. A gone recorded qa for the open pair `(S, base)`, or a concluded run with no `run_qa_results` row and no stored class, is one inconclusive attempt, not `real_red`. `(S, base)` is the pair in a `bisect:` cursor when that cursor is present (split on the last `@`), otherwise the unremoved member ids in position order joined by comma, on `base_tree`. The phase is `classify` unless the open missing result is an existing `confirm` row. The write is `insertQa` as `dispatched` attempt 1 when that row is absent, `attachQaMemoRun` with the recorded id, then `vanishQa`. Do not insert attempt 2. If attempt 1 is already `vanished` or `classified`, insert nothing. If attempt 2 is `dispatched` and that run is gone with no class, `vanishQa` that row and do not insert attempt 3. A concluded run that already has a parsed class is stored once with `recordQa` when `qa_class` is null. Do not bump `inconclusive_retries`. Do not clear a `bisect:` cursor.
- **Orphan.** An orphan has `queue_child_of` and `queue_batch_id` for this batch, and its parent is not the run id already on the lock. Exactly one qa run whose `queue_attempt` equals `batchAttemptFingerprint` of the re-read batch is attached with `attachQaRun` using the stored expected trees, then treated as recorded. Zero matches is not a hold. More than one match attaches nothing, does not launch a replacement, and returns `{ kind: "hold", reason: "orphan_ambiguous" }`. A reviewer orphan also has `role === "reviewer"`, the same fingerprint, `realpath(cwd)` equal to that member's owner worktree, and `review_run_id` null. `attachReviewRun` stores it. A recorded id is never overwritten. A previous fingerprint is not a match.
- **Stack unfinished.** Expected trees incomplete, or the canonical stack path missing: no qa and no second worktree. Do not call `buildStack`. When no member is merged, no expected tree is stored, and `mainTree()` differs from `base_tree`, `advanceBase` the candidate to that main tree and write no expected trees. When main cannot be read, the recorded base stays.
- **External main move.** Only after reconcile, only when main was read, main differs from `base_tree`, no incident remains, the cursor does not start with `uncertain_merge:`, and every unremoved survivor has an expected tree. A merged member whose expected tree equals main, while `base_tree` is still the previous base, is `advanceBase` only. Any other difference is left to the dispatched role: continuation writes nothing and returns `resume`. It never calls `restackSurvivors` itself, because the generation's role run id is not attached yet at this point and `addStackToRunAllowlist` would refuse it. The move bounces nobody once F5's `mergeBatch` restacks there. Continuation does not dispatch the replacement qa. A `confirmed_mismatch` skips this step.
- **Otherwise.** Return `resume`. F6 replays from the top. The `bisect:` cursor is left as stored.

A second call in the same generation does not attach twice and does not insert another attempt. S1's column-preservation assertion, S3's "continuation writes nothing while aborted", and the direct `continueBatch` cases for S5–S13, S15, S16, and S17 pass in this task. Driver wiring stays red until Task 7. The worker refusal stays red until Task 6.

Run `npm run test:file -- --test-name-pattern 'continueBatch|orphan|vanished|uncertain|mismatch|external main|removal' test/queue/continuation.test.ts`.

### Task 6. Allow wait and stop for a recorded multi-member child

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2
**Files:** src/mcp/worker.ts
**Covers:** S5

In `ownedChildren`, an id tagged `queue_child_of` this queue run stays allowed. An id is also allowed when `ctx.store.mergeQueue.batches.childRecorded(id)` is true. Any other id is still refused with `not dispatched by this queue run`, and the error still names the foreign ids. A depth-1 batch and a closed batch do not qualify, because `childRecorded` is false there. Do not allow every id that merely carries `queue_batch_id`. Do not edit `continueBatch`, the dispatch tool, or the one-entry dispatch path. The host driver wait does not consult `queue_child_of`.

The S5 worker half passes: `wait` and `stop` accept the recorded predecessor qa id and refuse an unrecorded id. The existing `#202` refusal in `test/mcp/worker.test.ts` stays green. Run that file too. Do not edit it.

Run `npm run test:file -- --test-name-pattern 'recorded qa|not dispatched' test/queue/continuation.test.ts test/mcp/worker.test.ts`.

### Task 7. Wire continuation into the driver generation

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 3, Task 4, Task 5, Task 6
**Files:** src/queue/driver.ts
**Covers:** S1, S2, S3, S4, S14, S16, S17, S18, S19, S20

Depends on Tasks 3, 5, and 6 so the retest tags, the step derivation, and the worker ownership exist before this integrated run. This file calls `continueBatch`, `productionPull`, and `readPullView`'s type only through that import. It does not edit their files.

`runQueueDriver` calls `continueBatch` once at the start of each generation, after the lock is claimed and the allowlist is widened, and before `drainReviewerRemovals`, `takeOverBisect`, and the merge-queue role dispatch. Ordinary conclusion already calls `resetActive` and then `continueGeneration`. Crash and replacement already call `resetActive` from `ensureQueueDriver` after `closeSettledBatches`. Do not add a second reset on those two paths.

Build the deps from the generation. `pull` is `productionPull(ctx)`. `mainTree` is the stack boundary's `mainTree`, and a throw becomes undefined. `wait` is the existing `qaWaitStatus` wrapper around `deps.wait`. `readRunQaResult` reads the store. `removalDeps` is the object `drainReviewerRemovals` already builds. `restackSurvivors` is the real export. Call `pull` and `mainTree` only from inside `continueBatch`, and only on the steps Task 5 names, so an existing driver test that never reconciles a merge does not construct a GitHub request.

Hold handling, still inside this process:

- `pending_comparison`, `uncertain_merge`, and `orphan_ambiguous`: do not return, do not `clearLock`, and do not dispatch the role, `prMerge`, or `resolve`. Each iteration writes `heartbeat_at` on the same `driver_id` and generation, the same `setLock` the role poll uses, then `deps.sleep` for at most 10000 ms (`Math.min(1000 * 2 ** attempt, 10_000)`). When this generation's 120-minute budget is spent, call `resetActive`, then `continueGeneration`, and let the outer loop start a fresh budget. Do not set `stalled_reason`.
- `confirmed_mismatch`: do not dispatch the role, do not call `resolve` or `mergeBatch`, do not clear the incident, and do not sleep. Return.
- `aborted`: do not dispatch the role and do not call `resolve`. Do not call `clearAborted`. Still run `drainReviewerRemovals`, which may commit a pending F7 checkout and does not dispatch qa, then return because `hasAbortedBatch` is true.
- `resume`: fall through to today's drain, bisect takeover, and role dispatch. A pending `removal_entry_id` is finished by that drain before `resolve`. A ready retest is `dispatchRetest`, which now carries the Task 3 tags.

`stallDriver` calls `resetActive` first, including when a survivor exists. After that reset, keep the durable running lock only when an open batch has `aborted_at` unset, `claimedMemberCount >= 2`, and a non-terminal survivor: `clearLock`, then `setLock` with `state: "running"`, no `driver_id`, `stalled_reason`, and `generation + 1`. That is the lock `assertF6DurableStall` checks. The three F6 round-4 stalls are two-member `testing` batches; `resetActive` skips those members, so those tests stay green. A depth-1 stall uses the non-survivor arm: `state: "legacy"`, and `stalled_reason` when a queued entry remains. Do not use `hasLiveBisectSurvivor` as the reason to skip `resetActive`. An aborted multi-member batch is not kept as the running stall. `queueDriverConclude`'s use of `hasLiveBisectSurvivor` stays in `ops.ts` and is not edited.

The bisect deadline in `takeOverBisect` calls `resetActive` and then `continueGeneration`. It does not clear a `bisect:` cursor. A one-entry batch is requeued. A multi-member batch stays. The F6 budget test still sees 13 `resolve` calls, no role dispatch between the two budgets, a live lock, and the batch open. `continueBatch` on that already-classed bisect returns `resume` without holding and without a qa dispatch. Vanishing a gone memo once must not add a role dispatch or a second 120-minute budget.

Widen the allowlist before the generation snapshots `queueWorktrees`. Start from today's `allowlist`. A throw there still stalls through today's allowlist error, before any dispatch. When the owned `.maestro/worktrees` root is missing, keep that list and do not throw. For each open multi-member batch, add the real path of each unremoved member's owner worktree when it sits under that root and `resolveQueueGitPaths` keeps it. The dispatch's `queueWorktrees` snapshot is that member-only list. The canonical stack path is never added to it: the stack worktree is detached (`git worktree add --detach`, `src/queue/stack-git.ts:103`), and `resolveQueueGitPaths` rejects a detached HEAD on both the dispatch build and the retry revalidation (`src/dispatch/launch.ts:201-204`, `346`, `604`), so a stack path in that snapshot would fail a resumed batch's role dispatch. The lock's `run_allowlist`, written by both `setLock` calls around that snapshot, is the member-only list unioned with the canonical stack path when `stack_worktree` is that path and the directory exists; a missing path is omitted from either list. After the generation's run id is attached, call `addStackToRunAllowlist` for each such batch whose stack path is persisted. A false return does not fail the generation. The worker authorizes the stack cwd from `lock.run_allowlist` only, for the matching `run_id` and `running` state (`src/mcp/worker.ts:213`, `591`), not from `queue_worktrees`.

Stack cleanup stays in this file. At the start of each generation, and after `closeSettledBatches` in this file, remove the canonical directory for a batch that `listOpen` does not contain. `lstat` must not be a symlink, and `realpath` must equal `canonicalPath`. Then `git` from `src/worktree/worktree.ts` runs `worktree remove` with `ctx.env`. Do not call `createStackGitBoundary().removeStack`. That helper throws when this process never prepared the stack. A missing directory is success. A failed remove is logged with `deps.out` and retried on the next generation. The batch stays closed. An open batch's directory is never removed, including an orphan directory for a stack that never finished. Tests pass an injected `removeClosedStack` on `DriverDeps`. When it is absent, use the git path above. Existing tests that have no canonical directory do not spawn git.

Do not set `BATCH_ENABLED`. Do not edit `src/queue/window.ts`. Do not add a status key. Keep the literal `timeoutMin: 120`.

The integrated cases S1, S2, S3, S4, S14, S16, S17, S18, S19, and S20 pass in this task. The three F6 durable-stall tests and the F6 120-minute budget test stay green.

User-approved setup-only edit: `boundedDriverSeams` in `test/queue/driver.test.ts` may be adjusted so its fake `wait` keeps dispatched qa ids pending, because a run only concludes once a result is recorded. That edit is setup for this task's own assertions, not a weakening of an existing assertion.

Run `npm run test:file -- test/queue/continuation.test.ts test/queue/driver.test.ts test/queue/abort-recovery.test.ts`.

### Task 8. Regress the queue suites and the full suite

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 7
**Files:** test/queue/driver.test.ts, test/queue/resolve.test.ts, test/queue/abort-recovery.test.ts, test/queue/member-removal.test.ts, test/queue/batch-merge.test.ts
**Covers:** S21

S21 is the regression run. These five suites stay green on F13 fakes. No case calls GitHub or a model CLI. Do not weaken an assertion to hide a flatten, a second qa, a cleared `aborted_at`, a deleted `confirmed_mismatch`, or a GitHub call. The three F6 round-4 two-member stalls keep `state: "running"`, no `driver_id`, and `stalled_reason`. The F6 budget test keeps 13 `resolve` calls and no role dispatch between budgets. `#325` still refuses an implicit resume and still requeues a window-1 resume.

Run `npm run test:file -- test/queue/driver.test.ts test/queue/resolve.test.ts test/queue/abort-recovery.test.ts test/queue/member-removal.test.ts test/queue/batch-merge.test.ts test/queue/continuation.test.ts`.

If a suite fails because this feature changed a contract, fix the cause in the production file that owns that behavior. Do not edit these suites except to update an assertion that required a one-entry in-flight stall to keep the running lock. That lock is now `legacy` with `stalled_reason`, and the entry is `queued`.

Then acquire the heavy-command lease, run `npm run test:quiet` once, release the lease, and report the pass and failure totals.

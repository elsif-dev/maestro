# Bisect only a real red build plan

**Status:** Draft
**Feature:** F6 Bisect only a real red (#245)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@01b857789c5965551eed7485433c57142c8504a4
**Architecture:** .maestro/docs/features/merge-queue-batching/F6-bisect-only-a-real-red/architecture.md@9631c2166958f509b634b5a101f38dc2c4d6c932
**UX:** .maestro/docs/features/merge-queue-batching/F6-bisect-only-a-real-red/ux.md@b1df21b4f0733610c1b53ff63a114b767fc2ea45
**QA plan:** .maestro/docs/features/merge-queue-batching/F6-bisect-only-a-real-red/qa-plan.md@382850f2817fd933d74ca09c41fc3ad7480ba64c

## Global constraints

- Work test first. Task 1 writes failing automated tests for every scenario S1–S41 before production implementation. Preserve the approved PRD, architecture, UX, and QA contracts. The controller reviews each diff with `git diff` and the `reviewer` role.
- Follow AGENTS.md: Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties), `.ts` suffixes on relative imports, no new dependencies or native modules. Only `src/config/` and `src/runner/` read `process.env`, except the existing out-of-process OpenCode plugin. This slice adds no `process.env` read under `src/`. The sign-off directory variable `F6_SIGNOFF_DIR` is read only by `test/queue/status.test.ts` and `scripts/f6-bisect-signoff.ts`.
- `src/store/migrations.ts` is append-only. Add exactly one new entry, `2026-11-19-merge-queue-bisect`, after `2026-11-18-merge-queue-batch-incidents-and-heads` (the current last id; `2026-11-18-session-audit-captures` stays where it is). Never edit, reorder, remove, or reuse an existing id. Do not change `leases.db` schema or major version.
- Keep `BATCH_ENABLED = false` (`src/queue/window.ts`) and the live one-entry `claimNext` drain unchanged. The harness calls `resolve` and the driver branch directly. Do not edit `src/queue/window.ts`.
- Tests use F13 `createFakeDrain` (`test/helpers/fake-drain.ts`) for dispatch, merge, tree, head, and store-reopen, plus the Task 1 qa map. Never start a model CLI, a real GitHub request, or a real cmux/herdr session. No accounts, passwords, GitHub tokens, or `.maestro/signoff/*.local.json`. Sign-off sqlite files live only under `/tmp/maestro-f6-bisect-signoff`.
- **Result unions, string unions, not enums.** Task 3 adds `MergeStackResult` in `src/queue/boundaries.ts`. Task 5 exports `ResolveResult` from `src/queue/resolve.ts`. Task 1 asserts against this shape without adding production behavior:

  ```ts
  type ResolveResult =
    | { kind: "done" }
    | { kind: "stop"; reason: "confirmed_mismatch" | "pending_comparison" | "uncertain_merge" | "aborted" }
    | { kind: "handoff"; reason: "external_move" | "gate_refused" | "read_error" | "precondition" };

  type MergeStackResult =
    | { kind: "merged" }
    | { kind: "closed" }
    | { kind: "handoff"; reason: "precondition" | "external_move" | "gate_refused" | "read_error" }
    | { kind: "stop"; reason: "confirmed_mismatch" | "pending_comparison" | "uncertain_merge" };
  ```

  `done` means the members of `S` are terminal, or a green merge of `S` finished. `stop` is only a post-merge tree mismatch, a pending comparison, an uncertain merge, or an operator abort. Deadline expiry, a no-op handoff, and a member of `S` already `bounced` or `dequeued` are `{ kind: "handoff", reason: "precondition" }`: the architecture's union has no fourth kind, and folding those into `stop` would set the abort meaning F8 must not see. `merged` from `mergeStack` means `S` merged and the batch is still open. `closed` means `closeTerminal` succeeded.
- **Memo and cursor.** The memo key is batch id, ordered entry ids joined by commas with no spaces (`member_key`), base tree, and phase `classify` or `confirm`. Each key has at most two attempts. The cursor written before the first dispatch is `bisect:<member_key>@<base tree>` (example `bisect:9101,9102@8a3f9c20d14b672e9f0c31a86bd47210c5e83f61`). It is not a program counter. A cursor that starts with `uncertain_merge:` is never passed to `setResolveCursor`.
- **`mergeBatch` stays the F5 entry point.** It still returns `handoff` / `not_green` for a stored `real_red` or `inconclusive` class and still makes no `prMerge` call in that case. `mergeStack` does not read `batch.qa_class`. The shared member loop must keep today's `mergeBatch` result kinds for the existing `test/queue/batch-merge.test.ts` cases. Do not edit those F5 tests. `mergeBatch` and `mergeStack` both publish a verified merge through `advanceBase` on that same path.
- **Durable base advance.** `advanceBase(batchId, fromBase, toBase, at)` is a compare-and-set. It updates `base_tree` and `updated_at` only, and only when the open batch's `base_tree` is still `fromBase` and `toBase` is non-empty. It does not clear `qa_class`, `tested_tree`, `qa_run_id`, `inconclusive_retries`, `resolve_cursor`, `original_base_tree`, `aborted_at`, memo rows, expected trees, or `head_sha`. `replaceBaseAndExpectedTrees` is the restack writer and still clears `qa_class` and the cursor; it is not how a half merge publishes its prefix. The shared member loop calls `advanceBase` in the same `store.tx` as each verified `merged` transition, after the post-merge main tree equals that member's expected prefix. `store.tx` is reentrant and `transition` already opens one, so the two writes commit or roll back together. A crash after `prMerge` and before `advanceBase` is recovered on replay: the member is already `merged` and main equals the expected prefix, so the next pass advances and does not call `prMerge` again. B's classify memo is reused only when the durable `batch.base_tree` still equals that memo's base.
- **F4 failure names.** The only production source of `{ failures, failure_names }` for a consumed F4 `real_red` is the qa run's stored report: `store.getRun(qa_run_id)?.report`. Accept the names only when `report` is an object, `report.qa` is an object, and `classifyQa(report.qa)` is `real_red`. `Report` in `src/dispatch/report.ts` has no `qa` field; `Run.report` is `unknown` JSON, and tests write `qa` onto that object. Do not widen `Report` and do not change `queueUpdate` to persist the payload. A missing or unusable report is not a silent no-op. Task 6 wires this lookup in `src/queue/driver.ts` for both the `resolve` port and the one-entry backstop.
- **Original base and abort survive restack.** `original_base_tree` and `aborted_at` are nullable columns on `merge_queue_batches`. `setExpectedTrees` and `replaceBaseAndExpectedTrees` do not mention them, so a restack leaves both values in place. `claimedMemberCount` already counts every member row, including removed rows (`src/store/sqlite.ts`). The `resetActive` guard uses that count as the original claim size. `advanceBase` does not mention them either.
- **Status projection order** on the existing `driver` object: unresolved incident, then `aborted_at`, then a live bisect. No new status key, no `phase` field, no `eta_s`. F6 does not add F9's `eta_s`; sign-off tests do not fail when it is absent. Full tree ids and SHAs go through `redactQueueLine`, which does not apply `redactQueueText`'s 64-hex scrub.
- **F5 frame compatibility.** Deleting the `handed to F6 bisect` fallback changes `test/helpers/f5-signoff-fixtures.ts` frame `non-green-bisect`, which today gets that sentence from `batchActivity`. Task 7 updates only that helper so the approved F5 mockup still renders. Do not edit F5's mockup, plan, or qa-plan.
- Run targeted files with `npm run test:file -- <files>`, never bare `node --test`. After Wave 6, acquire the heavy-command lease, run `npm run test:quiet` once, and release the lease. `Tier: pool` means no explicit tier override. No task needs a named tier.

## Waves

Wave 1 is Task 1 alone and makes every S1–S41 assertion red for missing F6 behavior. Cases that already match shipped F5 or F2 behavior stay green and are reported as such. Wave 2 is Task 2 and Task 4: the store accessors and the sign-off script. They depend only on Task 1 and touch disjoint files. Wave 3 is Task 3 alone, `mergeStack`, which calls Task 2's `clearHeads` and `advanceBase` and depends on Task 1 and Task 2. Wave 4 is Task 5, `resolve`, which needs the store and `mergeStack`. Wave 5 is Task 6, the driver, `resetActive`, and `queueStop`, which needs `resolve` and the abort column. Wave 6 is Task 7, status and render, which edits `src/queue/ops.ts` only after Task 6's `queueStop` change has landed. No two tasks in the same wave touch the same file.

### Task 1. Write failing tests for all F6 automated scenarios

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/queue/resolve.test.ts, test/helpers/f6-qa-map.ts, test/queue/status.test.ts, test/queue/ops.test.ts, test/queue/driver.test.ts, test/store/migrations.test.ts, test/store/batches.test.ts, test/queue/batch-merge.test.ts, test/queue/window.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15, S16, S17, S18, S19, S20, S21, S22, S23, S24, S25, S26, S27, S28, S29, S30, S31, S32, S33, S34, S35, S36, S37, S38, S39, S40, S41

Do not add production behavior. Load `resolve` and `mergeStack` with a dynamic `import()`. When the export is missing, fail that test with the message `F6 resolve is not implemented` or `F6 mergeStack is not implemented` so the file still loads and each scenario fails on its own assertion. Keep every existing test in the touched files.

Add `test/helpers/f6-qa-map.ts`. The key is the ordered entry ids, the base tree, and the phase `classify` or `confirm`. The value is a sequence of scripted classes: `{ class: "green", testedTree }`, `{ class: "real_red", testedTree, failures, failure_names }`, `{ class: "inconclusive", reason }`, `{ vanished: true }`, or `{ live: true }`. The helper consumes one entry per dispatch for that key, records the run id, and can reopen through `createFakeDrain`. It never spawns a model CLI or calls GitHub. `resolve.test.ts` and the sign-off cases in `status.test.ts` both use this helper.

In `test/queue/resolve.test.ts`, drive `resolve` through that map and `createFakeDrain` merge and tree fakes. Use the QA plan's test titles:

- S1 `F6 AC1: consumed F4 real_red does not dispatch before the halves`. The first `resolve` copies the stored class into the `classify` memo as attempt 1 and dispatches no qa for that full stack. Half qas are later dispatches. Both halves green: the confirming retest is a later dispatch on phase `confirm` and does not reuse the F4 row.
- S2 `F6 AC2: confirming green merges the four and not the halves`. Four PRs, both halves green, confirming qa green. All four merge through `mergeStack` from the confirming tested tree. Neither half is merged as its own stack. No second split. A confirming green whose merge returns `stop` returns that `stop`.
- S3 `F6 AC3: confirming real_red fails all four and bounces none`. Every full-list qa is `real_red`, both halves green, confirming qa `real_red`. All four are `failed` with `red did not isolate; base=<base>; tested_tree=<tree>`. None are `bounced`.
- S4 `F6 AC4: every non-empty stack real_red bounces each leaf`. The map returns `real_red` for every non-empty stack of 4, 3, and 2. Each PR is `bounced` with its own `realRedReason` (failure count and names on the classify memo). None are `merged`. Splits are 2+2, 2+1, and 1+1. Each `real_red` recurse is on a strictly shorter list and is not qa'd again once that class is known.
- S5 `F6 AC5: double inconclusive fails the earlier half and merges the later half from its memo`. Full list `real_red`, earlier half attempt 1 and its retry inconclusive, later half green on the original base. The earlier two are `failed` with the infra token and are not bisected. They are not `merged`, so `advanceBase` is not called for them: `base_tree`, `qa_class`, `tested_tree`, memos, `original_base_tree`, `aborted_at`, and the cursor stay as they were. The later two are `merged` from the memo because the durable batch base still equals that half's classify base, with no new qa for that half.
- S6 `F6 AC6: earlier-half mismatch stops and does not merge the later half`. `mergeStack` returns `stop` / `confirmed_mismatch`. `resolve` returns that `stop`, does not call `resolve` on the later half, and does not act on a class already read for it. Members F5 marked keep those states, including the landed `merge_sha` and each survivor's own expected and actual trees. `resolve` adds no marks. The incident survives `createFakeDrain`'s reopen.
- S7 `F6 AC7: one-entry real_red matches the F1 bounce string`. A one-entry batch whose stored class is `real_red` is `bounced` with `realRedReason` and `next_step` `fix, then merge_queue_enqueue again`. Names come from the classify memo, or, when that memo has none, from `store.getRun(qa_run_id).report.qa` when `classifyQa` returns `real_red`. It is not split. A PR `recordQaVerdict` already bounced is not bounced again. When `qa_run_id` is null, the run is missing, `report` is missing, `report.qa` is absent, or `classifyQa` is not `real_red`, the entry is `failed` with `qa report missing` when `qa_run_id` is null or blank, otherwise `qa report missing for run <qa_run_id>`. It is not bounced, not left `testing`, and the result is not a no-op handoff. The same missing-evidence fail applies to a one-PR step 4 leaf whose memo and report both lack names: `failed` with that reason, `done`, no bounce. A multi-member consumed F4 `real_red` still copies the class and splits when the report has no names; it does not invent names and does not fail the stack for that gap.
- S8 `F6 AC8: qa map and fakes only, and a 4-member red may span the deadline`. Assert the run recorded no GitHub client call and no model CLI spawn. A 4-member red whose steps pass `deadline_at` may stay non-terminal. The cursor remains. The result is `handoff` / `precondition`, not `stop`.
- S9 `F6 step 1: missing class dispatches once and a shorter list does not copy the batch class`. With no stored F4 class, the first `resolve` of the full stack dispatches exactly one `classify` qa. A shorter list never copies the batch-level class. A green or `real_red` attempt 1 does not dispatch attempt 2.
- S10 `F6 step 2: one retry, then the second result becomes R or fails the stack`. An inconclusive attempt 1 dispatches one retry of the same list and base. A green or `real_red` retry becomes R. A second inconclusive on the full stack marks every non-terminal member `failed` with the infra token, does not split, does not bounce, and returns `done`.
- S11 `F6 step 3: green merges S from the tested tree and derived prefixes`. Green R merges `S` through `mergeStack` using the qa-tested tree and prefix trees derived for `S` on that base. The fake records `resetStack` and `apply`, and records no `applySurvivors` and no `setExpectedTrees` from that call. Returns `done` when the merge finishes. A green stack is not bisected.
- S12 `F6 step 3: stop and precondition return without sibling marks`. `mergeStack` `stop` for `confirmed_mismatch`, `pending_comparison`, and `uncertain_merge` is returned with no sibling and no further merge. A base that is not the current batch base, a last derived tree that differs from `testedTree`, or a head that cannot be recorded returns `handoff` / `precondition` with no merge and no member marks from `resolve`. Heads for `S` are cleared and re-pushed only when the manifest tree differs from the derived tree. `S` may be one half of the batch: `clearHeads` nulls `head_sha` and `pushed_sha` for that subset only. A `confirmed_mismatch` stop does not call `advanceBase`, so `base_tree` stays put.
- S13 `F6 step 4: a leaf on the original base bounces and stays on resolve`. A leaf whose base equals `original_base_tree` is `bounced` with `realRedReason` and `resolve` returns `done`. A survivor of a batch whose `claimedMemberCount` is at least 2 stays on `resolve` when one member remains. It does not take the one-entry claim path and it does not qa a different base.
- S14 `F6 step 4: later-base leaf re-qas on the original base, then bounces, combination-fails, or infra-fails`. A leaf that is `real_red` only on a later base is qa'd alone on `original_base_tree` with one `classify` retry. `real_red` there bounces it. Green there fails it with `combination: real_red on <later base>; green on original base <original base>` and does not bounce or merge it. A second inconclusive fails it with the infra token. Already-merged siblings stay `merged`.
- S15 `F6: null original base fails with original base was not recorded`. A single-PR `real_red` whose base is not the original base and whose `original_base_tree` is null is `failed` with `original base was not recorded`. It is not bounced. The current base is not qa'd under the original-base rule. The test clears the column with SQL on the throwaway file after `open`, because production has no clear API.
- S16 `F6 step 5: B's class is reused only when the base is unchanged`. A is handled before B. A `real_red` A recurses with the known class and is not qa'd again. An A already `failed` on a second inconclusive stays `failed`. B's class is used only when the durable `batch.base_tree` still equals the base on B's `classify` row. When A merges, `advanceBase` sets `base_tree` to A's expected prefix in the same transaction as A's `merged` transition, and leaves `qa_class`, `tested_tree`, memos, `original_base_tree`, `aborted_at`, and the cursor in place. B's classify base then differs, so B's class is discarded and `resolve(B, current base)` dispatches a new qa on the new base. A's `handoff` does not start B. Crash replay: A is already `merged`, main equals A's expected prefix, and `base_tree` is still the old base. Reopen the store. The next `mergeStack` calls `advanceBase`, does not call `prMerge` again, and B is then re-qa'd on the new base. The F4 class is not copied onto that new base.
- S17 `F6 step 5: a second confirming inconclusive fails the stack`. Both halves green, confirming qa inconclusive twice. Every PR in the original `S` is `failed` with the infra token. Nobody is bounced. The halves are not merged. The `confirm` phase has its own one retry and does not consume the F4 `classify` row.
- S18 `F6 stop rule: stop and handoff start no sibling and add no marks`. A `stop` (`confirmed_mismatch`, `pending_comparison`, `uncertain_merge`, or `aborted`) returns immediately and starts no sibling subset, no confirming qa, and no further merge. `resolve` does not mark members F5 has not already marked. `fail` and `bounce` skip an already-terminal member, so an F5 mismatch reason is kept. A `handoff` (`external_move`, `gate_refused`, `read_error`, or `precondition`) also returns immediately with no sibling and no further merge.
- S19 `F6: one retry per memo key across continuations and store reopen`. Close the store, reopen it, and run `resolve` again, including a second continuation: no attempt 3 is inserted. A green or `real_red` attempt 1 inserts no attempt 2. A copied F4 inconclusive whose `inconclusive_retries` is already at least 1 is stored as attempt 2 and step 2 does not dispatch. `batch.inconclusive_retries` stays the F4 counter. `confirm` does not share the `classify` budget.
- S20 `F6: a vanished qa is one timeout attempt`. A `dispatched` row whose run is gone and left no class becomes `vanished` with class `inconclusive` and reason `timeout`, and that counts as the one attempt. It is not treated as `real_red`. A later continuation does not grant another attempt. The vanished row survives store reopen. An operator abort does not convert a live dispatch into that attempt.
- S21 `F6: a live dispatched row is not redispatched`. A live `dispatched` row with no class yet is waited on. It is not replaced, not dispatched a second time, and not counted as the inconclusive retry. The next `resolve` waits on that same qa run id.
- S22 `F6: deadline expiry is not stop`. Budget expiry mid-wait leaves the in-flight memo `dispatched`, leaves the cursor, and bounces or fails nobody. The result is `handoff` / `precondition`. The next `resolve` waits on that same id.
- S23 `F6: queueStop returns aborted with no sibling and no new marks`. After `aborted_at` is set, `resolve` returns `stop` / `aborted`, writes no class for the open attempt, starts no sibling, and adds no marks. A dispatched row stays `dispatched`.
- S24 `F6: an uncertain_merge cursor is not overwritten`. When the current cursor starts with `uncertain_merge:`, `setResolveCursor` is not called and `resolve` returns `stop` / `uncertain_merge`. The stored cursor bytes are unchanged across the call and across store reopen.
- S25 `F6: mergeBatch on a red batch still returns not_green`. In `test/queue/resolve.test.ts`, `mergeBatch` on a batch whose class is `real_red` or `inconclusive` returns `handoff` / `not_green`, makes no `prMerge` call, and does not merge. `advanceBase` is not called on that path.
- S29 `F6: classify dispatches no reviewer, and a bounced member ends the split`. Classify dispatches no reviewer. At the same boundaries as abort, a member of `S` that is already `bounced` or `dequeued` makes `resolve` return `handoff` / `precondition` and drop the old split. This slice does not run F7's removal retest.
- S32 `F6: restart after B is memoized does not act on B when A stopped`. B is memoized, A's merge returns `stop`. The next call does not dispatch qa, does not merge B, and does not act on B's class. `advanceBase` is not called. `base_tree` is unchanged.

In `test/queue/batch-merge.test.ts`, keep the existing `S7: consumed red and inconclusive QA classes hand off without merging or redispatch` assertion unchanged (S25). Do not edit the other existing F5 cases. Add direct `mergeStack` cases for S11 and S12 that fail until the export exists: derived prefixes via `resetStack` and `apply`, no `setExpectedTrees`, `stop` for the three F5 stop reasons, and `handoff` / `precondition` when the base or the tested tree or the head record does not match. Add the S16 crash replay on `mergeStack`: a member already `merged`, main equal to that member's expected prefix, `base_tree` still the previous base; the call advances the base and does not call `prMerge` again. A `confirmed_mismatch` stop does not advance (S32).

In `test/store/migrations.test.ts`, add `F6: bisect migration is append-only and leaves leases.db unchanged` (S26). The new id appears once, immediately after `2026-11-18-merge-queue-batch-incidents-and-heads`. No earlier id changes. `leases.db` user version and table list stay as in the existing lease-schema test. This assertion is red until Task 2.

In `test/store/batches.test.ts`, add `F6: original base and aborted_at survive restack and reopen` (S26, S19, S20). `open` writes `original_base_tree` from the claim base. `buildStack` fills a null original base when no member is `merged`. `setExpectedTrees` and `replaceBaseAndExpectedTrees` leave both new columns unchanged across restack and store reopen. Memo rows round-trip with the documented checks: at most attempts 1 and 2, `vanished` implies `inconclusive` / `timeout`, and a second insert of the same unique key fails. Call the new accessors; until they exist the assertion `typeof accessor === "function"` fails. `advanceBase` on a matching `fromBase` changes only `base_tree` and `updated_at`. A wrong `fromBase` returns false and writes nothing, including `qa_class`, `tested_tree`, `qa_run_id`, `inconclusive_retries`, `resolve_cursor`, `original_base_tree`, `aborted_at`, memo rows, expected trees, and `head_sha` (S5, S16, S32). `clearHeads` on one half of the unremoved members nulls `head_sha` and `pushed_sha` for that half only and does not touch `source_sha` or the other half. An empty list, a duplicate, an unknown id, or a removed member returns false and writes nothing.

In `test/queue/ops.test.ts`, extend `F5 pending wait projects batch activity from durable restack and QA state`: the restack activity stays. The real_red batch with no `bisect:` cursor no longer has `batch_activity` `real_red; handed to F6 bisect; no merge attempted` (S27). Add `F6: queueStop sets aborted_at and leaves the cursor` (S23): `queueStop` sets `aborted_at` on every open batch in the same transaction that disarms the lock, leaves `resolve_cursor` and member states unchanged, and writes no incident. Add `F6: pending wait carries the bisect activity and the handoff sentence is gone` (S27).

In `test/queue/driver.test.ts`, add:

- S18 `F6: a no-op handoff ends the generation once`. A `handoff` that changed nothing ends the generation once and does not call `stallDriver`. A `handoff` that cleared the class leaves the batch for the next generation's stack qa.
- S22 `F6: multi-member resetActive skip, one-entry reset, and the 120-minute literal`. `resetActive` leaves members of an open batch whose `claimedMemberCount` is at least 2. A one-entry batch still resets. Deadline, `stallDriver`, driver replacement, and the takeover `stop` do not set `aborted_at`. Read `src/queue/driver.ts` and assert it still contains `timeoutMin: 120` and does not contain `process.env`.
- S30 `F6: the bisect harness does not enable batching`. The new driver branch leaves `BATCH_ENABLED` false.
- S31 `F6: takeover stops the role without aborting, then resolve runs`. A generation whose open batch has a complete expected-tree sequence and is bisect-ready does not leave bisect to the role. Ready means `qa_class` is set, or a `bisect:` cursor whose base equals the current `base_tree` and whose entry ids are all currently unremoved members, or a memo row whose `base_tree` equals the current batch `base_tree` and whose `member_key` ids are all currently unremoved members. A half whose ids are still unremoved counts. A key or cursor that includes a removed member does not. A memo or cursor for a previous base does not count, including memos restack left behind after `replaceBaseAndExpectedTrees` cleared `qa_class` and `resolve_cursor`. That batch is not ready, and the driver still dispatches the role for stack QA. While that role run is still the generation's run, the driver stops it with the dispatch `stop` helper, not `queueStop`, and then calls `resolve`. A member already in `merging` is not stopped and `resolve` is not started until that `prMerge` returns. A later generation with the same ready batch skips the role dispatch and calls `resolve` under a fresh 120-minute budget from the injected clock. Takeover does not set `aborted_at`.
- S7 driver backstop: `claimedMemberCount` is 1, stored class is `real_red`, and the entry is still active. Names on the classify memo, or on `store.getRun(qa_run_id).report.qa` when `classifyQa` returns `real_red`, bounce with `realRedReason` and do not call `resolve`. An already bounced PR is left alone. A null or blank `qa_run_id`, a missing run, a missing report, a report with no `qa`, or a `qa` that does not classify as `real_red` fails the entry with `qa report missing` or `qa report missing for run <qa_run_id>`. It does not bounce, does not call `resolve`, does not invent `failure_names`, and does not return a handoff that leaves the entry active.

In `test/queue/window.test.ts`, leave `F2 S6 effective window stays one while BATCH_ENABLED is false` (S30) as it is. It is already green because the flag is already false. Report it as already green.

In `test/queue/status.test.ts`, add `F6: bisect activity and driver reason` (S27) and `F6: incident beats abort beats bisect` (S28). Add one test per sign-off frame, titled `F6 sign-off frame: <frame>`, for S33–S41, using the mockup file of that name and the ids in the QA plan (batch-204 PRs 481–484 entries 9101–9104 on base `8a3f9c20d14b672e9f0c31a86bd47210c5e83f61`, batch-205 entry 9105 PR 485). Each frame scripts the qa map. The tree-mismatch frame also scripts `prMerge` and main trees. Assert text and JSON from `queueStatus`, `renderQueueStatus`, and `queueWait` against the mockup tokens: full untruncated ids, FIFO order, and the driver, reason, and wait fields named in the QA plan. Do not assert `eta_s`. When `F6_SIGNOFF_DIR` is set, write `status.txt`, `status.json`, and `wait-<pr>.json` under `<dir>/<frame>/` before the assertion, and refuse a directory other than `/tmp/maestro-f6-bisect-signoff` or a child of it. When the variable is unset, assert in memory and write nothing.

Run `npm run test:file -- test/queue/resolve.test.ts test/queue/status.test.ts test/queue/ops.test.ts test/queue/driver.test.ts test/store/migrations.test.ts test/store/batches.test.ts test/queue/batch-merge.test.ts test/queue/window.test.ts`. Report which new cases are red for missing F6 behavior and which existing cases stayed green.

### Task 2. Append the bisect migration and store accessors

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/store/migrations.ts, src/store/store.ts, src/store/sqlite.ts, src/queue/stack.ts
**Covers:** S5, S16, S19, S20, S26, S32

Append migration `2026-11-19-merge-queue-bisect` with the architecture's SQL: nullable `original_base_tree` and `aborted_at` on `merge_queue_batches`, and `merge_queue_batch_qa` with the phase, attempt, state, and class checks, the unique key `(batch_id, member_key, base_tree, phase, attempt)`, and index `merge_queue_batch_qa_lookup`. Do not edit any previous migration. `leases.db` is untouched.

On `Store.mergeQueue.batches` and the SQLite implementation, add:

- `open` writes `original_base_tree` from the claim `base_tree`. The existing `open` argument list stays the same.
- `recordOriginalBaseIfAbsent(id, tree, at): boolean`. Sets `original_base_tree` only when the batch is open, the column is null, `tree` is non-empty, and no member is `merged`. Otherwise returns false and writes nothing.
- `abortOpen(at): number`. Sets `aborted_at` on every open batch that does not already have it. Returns how many rows changed. Does not change `resolve_cursor`, member states, or incidents.
- `clearHeads(id, entryIds, at): boolean`. Open batch only. `entryIds` may be any non-empty subset of the unremoved members, including one half of `S`, not only the full member set. Sets `head_sha` and `pushed_sha` to null for those members and does not touch `source_sha` or members outside the subset. An empty list, a duplicate, an unknown id, or a removed member returns false with no write.
- `advanceBase(batchId, fromBase, toBase, at): boolean`. Compare-and-set on an open batch whose `base_tree` is still `fromBase`, with `toBase` non-empty. Updates only `base_tree` and `updated_at`. Does not clear or rewrite `qa_class`, `tested_tree`, `qa_run_id`, `inconclusive_retries`, `resolve_cursor`, `original_base_tree`, `aborted_at`, memo rows, expected trees, or `head_sha`. A wrong `fromBase`, an empty `toBase`, or a batch that is not open returns false and writes nothing.
- Memo accessors, camelCase like `BatchIncident`: `insertQa`, `qaFor(batchId, memberKey, baseTree, phase)`, `classifyQa` (`dispatched` to `classified` once), and `vanishQa` (`dispatched` to `vanished` with class `inconclusive` and reason `timeout`). `insertQa` returns false on a unique-key conflict. `failure_names` is a JSON array text. Export the row type from `src/store/store.ts`.

The S5, S16, and S32 behavioral assertions stay red until Tasks 3 and 5. This task turns the `batches.test.ts` compare-and-set and half-subset assertions green.

Add `original_base_tree?: string` and `aborted_at?: number` to `MergeQueueBatch`. `readOpen` already copies non-null extra columns. `setExpectedTrees` and `replaceBaseAndExpectedTrees` must not add the new columns to their `UPDATE` lists.

In `buildStack` (`src/queue/stack.ts`), after the batch is known open and before members are applied, call `recordOriginalBaseIfAbsent` with `batch.base_tree` when `original_base_tree` is absent. Do not call it when any member is `merged`. Do not change `buildStack`'s expected-tree or bounce behavior.

Run `npm run test:file -- test/store/migrations.test.ts test/store/batches.test.ts test/queue/stack.test.ts`.

### Task 3. Extract mergeStack and keep mergeBatch

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1, Task 2
**Files:** src/queue/batch-merge.ts, src/queue/boundaries.ts
**Covers:** S5, S6, S11, S12, S16, S25, S32

Add `MergeStackResult` next to `BatchMergeResult` in `src/queue/boundaries.ts`. In `src/queue/batch-merge.ts`, extract the member loop so `mergeBatch` and `mergeStack` share external-move restack, gate refusal, post-merge comparison, `pending_comparison`, `confirmed_mismatch`, and `uncertain_merge:`. The loop takes the ordered members and the expected tree for each member as arguments. `mergeBatch` still runs `green()` first, including `handoff` / `not_green` for `real_red` and `inconclusive`, and still passes each member's stored `expected_tree`. Its returned kinds for the existing suite stay the same. Do not delete `not_green`. Do not edit the existing F5 tests. `not_green` does not call `advanceBase`.

`mergeStack(batch, entryIds, base, testedTree, deps)` does not read `batch.qa_class`. It derives prefix trees for `S` on `base` with `StackBoundary.resetStack` and `apply`, and does not call `applySurvivors` or `setExpectedTrees`. It returns `handoff` / `precondition` when `base` is not the current batch base, when the last derived tree does not equal `testedTree`, when the stack path is missing, or when a head cannot be recorded. It calls Task 2's `clearHeads` for the members of this `S`, which may be one half, and then the existing head push only when a recorded manifest tree differs from that member's derived tree. A missing head is recorded with the existing `recordHead` and is not a clear. A finished `S` whose batch is still open returns `merged`. A finished batch returns `closed` after `closeTerminal`. `stop` and the other `handoff` reasons keep F5's meanings. On `confirmed_mismatch`, the existing transaction still fails every not-yet-merged batch member, including a later half `resolve` has not started, and does not call `advanceBase` (S32).

After the post-merge main tree equals that member's expected prefix, the shared loop calls `advanceBase(batch.id, fromBase, expectedPrefix, at)` in the same `store.tx` as the verified `transition(..., "merged")`. `fromBase` is the batch base this member was merged onto. If `advanceBase` returns false, throw so that merge transition rolls back. `mergeBatch` uses this helper on the same verified-merge path, so a green F5 merge publishes `base_tree` the same way. Today's local `base` variable and the column stay in step. `replaceBaseAndExpectedTrees` stays the restack path. Do not use it to publish a half-merge prefix.

Crash between `prMerge` and `advanceBase`: before merging a member, if that member is already `merged`, `boundaries.mainTree()` equals that member's expected prefix, and `batch.base_tree` is still the previous base, call `advanceBase` and continue. Do not call `prMerge` again. If `base_tree` already equals the target, the step succeeds without a second write. If the member is `merged` but main does not equal the expected prefix, keep the existing mismatch `stop` and do not advance (S16, S32). An earlier half that is `failed` and not `merged` leaves `base_tree` unchanged, so a later half can still reuse a memo on that base (S5).

Run `npm run test:file -- test/queue/batch-merge.test.ts test/queue/resolve.test.ts`.

### Task 4. Commit the idempotent sign-off setup

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** scripts/f6-bisect-signoff.ts
**Covers:** none

This is the committed setup asset for the QA plan command. No manual steps. No account, no password, no GitHub token, and no credential file.

`scripts/f6-bisect-signoff.ts` deletes `/tmp/maestro-f6-bisect-signoff` and then runs the QA plan command: `F6_SIGNOFF_DIR=/tmp/maestro-f6-bisect-signoff npm run test:file -- --test-name-pattern "F6 sign-off frame" test/queue/status.test.ts`. It accepts no other directory. It refuses to delete any path that is not that directory. The child test opens sqlite files only under that directory, using F13 fakes, and does not connect to the maestro port. `BATCH_ENABLED` stays false. A second run deletes the directory and writes the frames again. The script exits with the test process status. The frames match the mockups only after Tasks 5–7; until then the command is red for the same assertions as Task 1.

The human setup command remains the one in `qa-plan.md`. This script is that command with the `rm -rf` included, so the worktree has a repeatable entry point.

### Task 5. Implement resolve

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 1, Task 2, Task 3
**Files:** src/queue/resolve.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15, S16, S17, S18, S19, S20, S21, S22, S23, S24, S29, S32

Add `src/queue/resolve.ts` with `resolve(batch, entryIds, base, ports): Promise<ResolveResult>` and export `ResolveResult` from that file. `ports` supplies dispatch, wait, merge (`mergeStack` and `mergeBatch`), stack boundary, head manifest, clock, `deadlineAt`, abort and original-base reads, bounce, fail, and `f4Evidence(qaRunId)`. No port reads `process.env`. Git, GitHub, and the model are reached only through those ports. `resolve` does not call `store.getRun` itself. Task 6 wires `f4Evidence` in `src/queue/driver.ts`: it reads `store.getRun(qaRunId)?.report` and returns `{ failures, failure_names }` only when `report` is an object, `report.qa` is an object, and `classifyQa(report.qa)` is `real_red`. Otherwise it returns no names. Tests of `resolve` pass that same function, writing `qa` onto the run report. Do not widen `Report` and do not change `queueUpdate`.

Follow architecture data flow and PRD F6 steps 1–5. Resume reruns from the top. Memo hits and members already `merged`, `bounced`, `failed`, or `dequeued` cause no new qa and no second terminal write.

- Write the `bisect:` cursor before the first dispatch. If the stored cursor starts with `uncertain_merge:`, return `stop` / `uncertain_merge` and do not call `setResolveCursor`.
- At each boundary, before a dispatch, a merge, a confirming qa, or a sibling: if `aborted_at` is set, return `stop` / `aborted` and write no class for the open attempt. A `dispatched` row stays `dispatched`. If a member of `S` is already `bounced` or `dequeued`, return `handoff` / `precondition` and do not keep the old split.
- Use the injected clock on `ports`, never `Date.now`. If `ports.deadlineAt` is set and the clock has passed it mid-wait, return `handoff` / `precondition`. Leave the `dispatched` row and the cursor. Bounce or fail nobody.
- Step 1. The first `classify` of the full unremoved member list copies the stored F4 class into attempt 1 and does not dispatch only when `qa_class` is set, `base` equals the current `batch.base_tree`, and no `classify` row exists yet for that `member_key` on any base. A copied `real_red` stores `failure_count` and `failure_names` only when `f4Evidence(batch.qa_run_id)` returns them. A missing or unusable report does not block the copy or the split and does not invent names. Leaf bounces use the leaf qa's own names. A copied inconclusive whose `inconclusive_retries` is already at least 1 is stored as attempt 2, and step 2 does not dispatch. A shorter `S` never reads the batch-level class. A `classify` row for that `member_key` on an older base means the F4 class was already consumed: do not copy it onto the base `advanceBase` published; dispatch a new qa for this base instead. Otherwise dispatch one qa.
- Dispatch uses the driver's injected dispatch with F4's rules: stack cwd, `test: true`, setup from `batchSetupNeeded`, lease priority 1, and `queueChildOf` the generation run. Role `qa` only. No reviewer dispatch. A live `dispatched` row is waited on, not replaced, and is not the retry. A gone run with no class becomes `vanished` (`timeout`) and counts as that attempt.
- Step 2. Inconclusive attempt 1 dispatches attempt 2 on the same key. A second inconclusive fails every non-terminal member of `S` with that inconclusive reason (a vanished attempt's reason is `timeout`) and returns `done`. Do not split and do not bounce. Subset retries live only in the memo table. `batch.inconclusive_retries` is not incremented here.
- Step 3. Green calls `mergeStack` with the qa-tested tree. `stop` or `handoff` returns to the caller. `merged` or `closed` returns `done`. Do not bisect a green stack.
- Step 4. One PR and `real_red`. When `base` equals `original_base_tree`, bounce with `realRedReason` from the memo, or from `f4Evidence` when the memo has no names, and return `done`. When the memo and `f4Evidence` both lack names, `transition` that PR to `failed` with `qa report missing` when `qa_run_id` is null or blank, otherwise `qa report missing for run <qa_run_id>`, return `done`, and do not bounce. When `original_base_tree` is null and `base` is not known to be original, fail with `original base was not recorded`, do not bounce, and do not qa the current base. When `base` is a later verified prefix, qa that PR alone on `original_base_tree` with one `classify` retry. `real_red` there bounces from that leaf qa's own names. Green there fails with the combination reason and does not bounce or merge. A second inconclusive fails with the infra token. A one-entry batch (`claimedMemberCount` is 1) uses this same bounce, or the same missing-report fail, and is not split. Skip a PR that is already `bounced`.
- Step 5. Longer `real_red`. Split `|A| = ceil(|S| / 2)`, B the later remainder, order kept. Classify both halves on this base before either merge. Both green: one `confirm` qa of the original `S` on this base, with its own one retry, not the F4 row. Confirming green merges the original `S` through `mergeStack`, not the halves, and does not split again. Confirming `real_red` fails every non-terminal member with `red did not isolate; base=<base>; tested_tree=<tree>` and bounces nobody. A second confirming inconclusive fails them with the infra token and bounces nobody. Otherwise handle A, then B. A's `stop` or `handoff` does not start B. A `real_red` A calls `resolve(A, base)` with the known class so A is not qa'd again. Use B's memo only when the durable `batch.base_tree` column equals the base on B's `classify` row. That column is what `advanceBase` updated when A merged. Do not read a local `base` variable `mergeStack` left behind. If the column changed, discard B's class and call `resolve(B, current base)`, which dispatches a new qa.
- `fail` and `bounce` skip a member already in `merged`, `bounced`, `failed`, or `dequeued`. Use `transition` for terminal writes. Do not call `recordQaVerdict` for subset terminals.
- `done` with every original member terminal calls `closeTerminal` and clears a `bisect:` cursor. It does not clear an `uncertain_merge:` cursor. `stop` leaves F5's marks.

A restart after B is memoized, when A's merge returns `stop`, dispatches nothing for B and does not read B's class as a reason to merge. That is S32.

Run `npm run test:file -- test/queue/resolve.test.ts test/queue/batch-merge.test.ts test/store/batches.test.ts`.

### Task 6. Take over bisect in the driver and abort on queueStop

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 1, Task 2, Task 5
**Files:** src/queue/driver.ts, src/queue/queue.ts, src/queue/ops.ts
**Covers:** S7, S18, S22, S23, S30, S31

In `resetActive` (`src/queue/queue.ts`), skip members of an open batch whose `claimedMemberCount` is at least 2. Leave their states. A one-entry batch still resets. Do not set `aborted_at` here. `stallDriver`, `queueDriverConclude`, and `ensureQueueDriver` keep calling `resetActive` and inherit this guard.

In `queueStop` (`src/queue/ops.ts`), set `aborted_at` by calling `abortOpen` in the same `store.tx` that disarms the lock to `legacy`. Do not clear `resolve_cursor`, do not change member states, and do not write an incident. Leave the rest of `queueStop` (stop the run, close the pane) as it is.

In `runDriverLoop` (`src/queue/driver.ts`), keep the literal `timeoutMin: 120` and do not read `process.env`. Define that 120 once and use it for the fresh bisect budget (`now + 120 * 60 * 1000` on the injected clock). Wire `f4Evidence` in this file and pass it to `resolve`. It loads `store.getRun(qaRunId)?.report` and returns `{ failures, failure_names }` only when `report` is an object, `report.qa` is an object, and `classifyQa(report.qa)` is `real_red`. The one-entry backstop calls that same function. Do not add a second lookup and do not read `process.env`.

A generation whose open batch has a complete expected-tree sequence and is bisect-ready does not leave bisect to the role. Ready means `qa_class` is set, or a `bisect:` cursor whose base equals the current `base_tree` and whose entry ids are all currently unremoved members, or a memo row whose `base_tree` equals the current batch `base_tree` and whose `member_key` ids are all currently unremoved members. A half whose ids are still unremoved counts. A key or cursor that names a removed member does not. A memo or cursor for a previous base does not count. Restack leaves historical memos and clears `qa_class` and `resolve_cursor`, so those memos must not skip the role's stack QA. `advanceBase` does not clear `qa_class`, so an in-progress bisect stays ready and this loop calls `resolve` instead of starting a new stack QA:

- While the role run is still this generation's run and no unremoved member is `merging`, call `stop` from `src/dispatch/stop.ts` for that run id. Do not call `queueStop`. Then call `resolve` on the full survivor list and `batch.base_tree` with `deadlineAt` taken from `store.getRun(runId).deadline_at`.
- A member in `merging` means `prMerge` is in progress. Do not call `stop` and do not call `resolve` until that call has returned.
- A later generation that finds the same ready batch skips the merge-queue role dispatch and calls `resolve` under the fresh 120-minute budget.
- Takeover does not set `aborted_at`.

When `resolve` returns `stop` / `aborted`, or `aborted_at` is already set, do not call `resolve` again and do not dispatch the merge-queue role for that batch. `ensureQueueDriver` does not enter the claim transaction (the one that calls `resetActive` and `setLock`) while any open batch has `aborted_at`. Unmarked members stay in their current state. The batch stays open.

On `handoff` / `precondition` or any handoff that changed nothing, end the generation once and do not call `stallDriver`. On a handoff that cleared the class through restack, leave the batch for the next generation's stack qa. Deadline expiry is that no-op handoff. Do not treat it as `stop`.

One-entry backstop, before `resolve`: if `claimedMemberCount` is 1, the stored class is `real_red`, and the entry is not already `bounced`, bounce it with `realRedReason` from the classify memo, or from `f4Evidence(batch.qa_run_id)` when the memo has no names. Do not split and do not call `resolve`. When `qa_run_id` is null or blank, the run or report is missing, `report.qa` is absent, or `classifyQa` is not `real_red`, `transition` the entry to `failed` with `qa report missing`, or `qa report missing for run <qa_run_id>` when the id is non-empty. Do not bounce, do not invent `failure_names`, do not call `resolve`, and do not return a handoff that leaves the entry `testing`. An entry `recordQaVerdict` already bounced is not bounced again.

Do not set `BATCH_ENABLED`. Do not edit `src/queue/window.ts` or `src/queue/render.ts`.

Run `npm run test:file -- test/queue/driver.test.ts test/queue/ops.test.ts test/queue/resolve.test.ts test/queue/window.test.ts`.

### Task 7. Project bisect activity and retire the handoff sentence

**Role:** dev
**Tier:** pool
**Wave:** 6
**Depends on:** Task 1, Task 2, Task 5, Task 6
**Files:** src/queue/ops.ts, src/queue/render.ts, test/helpers/f5-signoff-fixtures.ts
**Covers:** S23, S27, S28, S33, S34, S35, S36, S37, S38, S39, S40, S41

In `batchActivity` (`src/queue/ops.ts`), delete the `real_red` / `inconclusive` fallback that returns `handed to F6 bisect`. A cursor that starts with `bisect:` renders, for every member row of that open batch, as `bisect PRs ` plus the open subset's PR numbers in FIFO order, each prefixed with `#` and separated by one space, plus ` on ` plus the full base tree. The in-progress string is exactly `bisect PRs #481 #482 on 8a3f9c20d14b672e9f0c31a86bd47210c5e83f61`. Look up each entry id on the batch, including removed members. A cursor that does not parse as `bisect:<ids>@<tree>`, including `uncertain_merge:`, is returned unchanged. Pending `queueWait` already spreads `batchDetails`, so it picks up the same `batch_activity` with no new wait key.

`queueStatus` chooses `driver` in this order, still on the existing object. An unresolved incident stays `{ state: "stopped", reason: "tree mismatch" }`, including when `lock` is null. Else if any open batch has `aborted_at`, `{ state: "stopped", reason: "aborted" }`. Else if a bisect activity is showing and `queueDriverHealth` is `running` with no reason, set `driver.reason` to `bisect`. Widen the stopped-driver union from `reason: "tree mismatch"` to `reason: "tree mismatch" | "aborted"`. Do not add `phase` or `eta_s`. Leave `queueStop` as Task 6 wrote it.

In `renderQueueStatus`, the existing `driver: <state> (<reason>)` line then prints `driver: running (bisect)` and `driver: stopped (aborted)`. Delete the `handed to F6` prefix that inserts `batch QA `. Keep incident lines `TREE MISMATCH`, `DRAIN STOPPED`, and `NEXT STEP` on `redactQueueLine`. A half-merge `confirmed_mismatch` uses that F5 block unchanged.

`src/cli/main.ts` already writes `renderQueueStatus` for `queue status`. Do not edit it.

In `test/helpers/f5-signoff-fixtures.ts`, update only the `non-green-bisect` seed so the approved F5 mockup still renders after the fallback and the prefix are gone: set `resolve_cursor` to `real_red; handed to F6 bisect; no merge attempted` and set each row's `reason` to `batch QA real_red; handed to F6 bisect; no merge attempted`. Do not change the other five frames. Do not edit F5 docs or mockups.

Run `npm run test:file -- test/queue/status.test.ts test/queue/ops.test.ts test/cli/queue.test.ts`. Then run the Task 1 file list again. Then acquire the heavy-command lease, run `npm run test:quiet` once, release the lease, and report the pass and failure totals.

The sign-off setup command, after this task is green, is:

`rm -rf /tmp/maestro-f6-bisect-signoff && F6_SIGNOFF_DIR=/tmp/maestro-f6-bisect-signoff npm run test:file -- --test-name-pattern "F6 sign-off frame" test/queue/status.test.ts`

`node scripts/f6-bisect-signoff.ts` runs that same command. No account and no credentials.

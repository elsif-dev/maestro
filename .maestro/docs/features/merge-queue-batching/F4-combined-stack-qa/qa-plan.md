# QA Plan: Combined-stack qa
**Status:** Approved
**Feature:** F4 Combined-stack qa (#243)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@a771d64

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
| --- | --- | --- | --- | --- | --- |
| S1 | Dispatching QA for an original multi-member batch accepts only the registered stack cwd whose realpath matches the stack realpath; requires the current lock allowlist and a complete expected-tree sequence, with the final survivor as k = n. A missing, stale, foreign, duplicate, or incomplete tree is refused, including a stale expected tree after restack. | F4 AC1 | automated | n | `test/mcp/worker.test.ts` — batch QA stack cwd realpath, allowlist, registration, duplicate and stale-tree refusals |
| S2 | A batch QA child always gets `test: true`; `setup` is derived from injected combined-diff paths and is true only for a listed manifest or lockfile, regardless of caller flags. A diff error, base/tip mismatch, or absent test command refuses QA. | F4 AC1 | automated | n | `test/mcp/worker.test.ts` — forced test, setup true/false from combined diff, and invalid diff/config refusals |
| S3 | Each stack attempt launches exactly one QA run with lease priority 1 and no second lease. The drain's `merge-queue` dispatch still omits `leasePriority`; `leases.db` schema and major version remain unchanged. | F4 AC2 | automated | n | `test/queue/driver.test.ts` — merge-queue dispatch options; `test/mcp/worker.test.ts` — one QA, priority and lease observations; `test/store/migrations.test.ts` — leases store schema/version unchanged |
| S4 | Every unremoved batch member receives exactly one reviewer in its own owner worktree, in parallel with QA, with no host commands or lease. Foreign, duplicate, ambiguous, or removed-member cwd is refused. `wait` and `stop` accept only QA/reviewer children tagged to the owning queue run and reject foreign child ids. | F4 AC3 | automated | n | `test/mcp/worker.test.ts` — reviewer per member/cwd, no lease, duplicate and foreign cwd refusals, wait/stop ownership |
| S5 | Structured QA results store F1's `green`, `real_red`, or `inconclusive` class and the exact k = n expected stack tree only when the recorded QA run, surviving batch member, and captured tip tree match. No shorter prefix is stored as tested. With one surviving member from an originally multi-member batch, no solo bounce or fail-all is applied; no member is merged. | F4 AC4 | automated | n | `test/queue/verdict.test.ts` — batch-target class/tree validation and one-survivor behavior; `test/queue/driver.test.ts` — no `prMerge` or merged-state write |
| S6 | The F13 drain fake exercises batch QA, reviewer, lease, and structured-result boundaries without launching a model CLI; one QA is dispatched for the attempt and no retry is launched after an unconfirmed dispatch failure. | F4 AC5 | automated | n | `test/queue/driver.test.ts` — fake dispatch and QA result boundaries, one-attempt launch failure behavior |
| S7 | Dispatch routing uses original claimed member count: an F3 batch with one survivor stays on the batch path, while an original one-entry claim (including a solo-labeled PR) retains the existing solo dispatch options and behavior. | F4 | automated | n | `test/mcp/worker.test.ts` — original claim size routing and unchanged solo path |
| S8 | Stack construction stores and allowlists an absolute canonical worktree path under this checkout's `.maestro/worktrees`; path ownership is checked by realpath, not suffix or raw-string equality. Stack timestamps use the injected clock. | F4 | automated | n | `test/queue/stack.test.ts` — absolute stack path, allowlist and injected clock; `test/queue/stack-git.test.ts` — absolute adapter path |
| S9 | Reopening the project store preserves the batch QA run id, class, tested tree, and member reviewer run ids; a new expected-tree set invalidates prior QA metadata. | F4 | automated | n | `test/store/batches.test.ts` — close/reopen persistence and expected-tree invalidation |
| S10 | The attempt owns only its QA/reviewer children: duplicate QA and reviewer launches are refused, `wait`/`stop` cannot claim another queue run's child, and launch/attachment conditions reject a changed batch or unset-id race. | F4 | automated | n | `test/mcp/worker.test.ts` — duplicate child and ownership refusal; `test/store/batches.test.ts` — conditional child-id attachment |

### Seed data and fixtures

Use `createFakeDrain` from `test/helpers/fake-drain.ts` to seed an original batch with two or more ordered members, owner worktree paths, a base tree, a registered stack path, complete expected prefix trees, and an allowlisted stack realpath. Inject the combined-diff paths, stack tip tree, deterministic clock, child dispatch results, lease observations, structured QA reports, reviewer results, and project-store close/reopen. Exercise a second case with an originally multi-member batch whose only surviving member remains, plus an original one-entry batch. No model CLI, GitHub call, or cmux session is used.

### Accounts

None. All scenarios use local fakes and temporary stores.

### Flags and config

Keep `BATCH_ENABLED` false and preserve the effective window of one. Supply `workflow.test_command` in dispatch fixtures. The F4 QA dispatch forces `test: true` and derives `setup`; reviewers have neither `setup` nor `test`. No `leases.db` migration or version change is expected.

### Services

No services or ports are required.

### Stubs and reset

Use the F13 drain and worker fakes plus injected combined-diff, clock, and lease boundaries. Do not invoke real model CLIs, GitHub, or cmux. Use a temporary project-store path for restart coverage and close/reopen it within the test; clean up fixtures after each case.

### Setup command

`npm run test:file -- test/mcp/worker.test.ts test/queue/driver.test.ts test/queue/verdict.test.ts test/queue/stack.test.ts test/queue/stack-git.test.ts test/store/batches.test.ts test/store/migrations.test.ts`

## Risk areas

- **Stack authority and tree completeness:** QA must run at the registered stack realpath under the owned worktrees root, present in the current lock allowlist, against the complete expected-tree set and exact final tree. Stale or foreign paths and incomplete or stale trees must fail closed.
- **Exactly-once child scheduling:** One QA attempt gets one full-suite run and one priority-1 lease; reviewers are one per surviving member, have no lease, and cannot be duplicated. A launch/attachment gap must not cause an in-attempt retry.
- **Setup correctness:** The injected combined diff must be compared with the approved manifest/lockfile basename list. Caller flags cannot suppress required setup or request unnecessary setup; diff and test-command failures cannot produce a valid QA dispatch.
- **Batch versus solo verdicts:** A batch originally claimed with multiple entries must retain batch semantics after bounces. Store only the QA class and the k = n tree, without solo bounce/fail-all behavior or merge side effects.
- **Ownership and persistence:** QA/reviewer ids remain scoped to the current queue run for `wait` and `stop`, and persisted metadata survives project-store reopen. A new expected-tree sequence must invalidate prior QA metadata atomically.
- **F3 seams and release boundary:** The stack path and injected clock fixes must be covered. The drain's merge-queue dispatch remains unleasable, `leases.db` remains unchanged, and F4 does not merge members or change the solo path.

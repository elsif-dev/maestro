# Combined-stack qa build plan

**Status:** Approved
**Feature:** F4 Combined-stack qa (#243)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@a771d64
**Architecture:** .maestro/docs/features/merge-queue-batching/F4-combined-stack-qa/architecture.md@bd627f4
**UX:** none — no UX document exists; the approved architecture marks F4 user-visible: no. No sign-off, seed data, throwaway accounts, flags, services, or ports are needed.
**QA plan:** .maestro/docs/features/merge-queue-batching/F4-combined-stack-qa/qa-plan.md@79b85bc

## Global constraints

- Work test first. Task 1 writes failing automated tests for all approved S1–S10 scenarios before production changes. Preserve the approved PRD, architecture, and QA contracts. The controller reviews each diff with `git diff` and the `reviewer` role.
- Follow AGENTS.md: Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties), `.ts` suffixes on relative imports, no new dependencies or native modules. Only `src/config/` and `src/runner/` read `process.env`, except the existing out-of-process OpenCode plugin; inject environment, clock, and probe elsewhere.
- Keep `src/store/migrations.ts` append-only and untouched: F10 already added the required batch columns. Do not change `leases.db` schema or major version. Use the existing SQLite store for file-backed and in-memory fixtures; there is no separate in-memory store implementation to update.
- Keep `BATCH_ENABLED = false` and the live one-entry `queueNext → claimNext` path unchanged. F4 does not merge members, change the drain procedure, or implement F5–F8 recovery and isolation. F11 owns batch procedure text; the skill edit here preserves its explicit manifest list and adds a drift check against the code-owned set.
- Use F13's `createFakeDrain`, temporary local stores and git repositories, injected combined-diff and clock boundaries, and host dispatch/lease fakes. Never start a model CLI, GitHub request, or real cmux/herdr session. Clean up temporary fixtures. No seed script, account, flag, service, port, or sign-off setup is required.
- Run targeted files with `npm run test:file -- <files>`, never bare `node --test`. Run `npm run test:quiet` after integration, acquiring and releasing the heavy-command lease if available. The controller schedules the cheapest-cloud-tier qa run before the PR. `Tier: pool` means no explicit tier override.

## Waves

Wave 1 contains Task 1 alone and makes every S1–S10 assertion red where F4 is missing. Wave 2 contains Tasks 2–4; they edit disjoint production files and establish the stack, store, and diff contracts. Wave 3 contains Tasks 5 and 6, which depend on Wave 2 outputs but edit disjoint files. Wave 4 contains Task 7, which integrates those contracts in the existing worker tool. No tasks in the same wave share a file.

### Task 1. Write failing tests for all F4 scenarios

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/mcp/worker.test.ts, test/queue/driver.test.ts, test/queue/verdict.test.ts, test/queue/stack.test.ts, test/queue/stack-git.test.ts, test/store/batches.test.ts, test/store/migrations.test.ts, test/helpers/fake-drain.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10

Use `createFakeDrain` and extend only its scripted dispatch, QA, reviewer, lease, combined-diff, clock, and launch-failure observations needed by the scenarios. In `worker.test.ts`, assert stack and reviewer cwd realpath/allowlist authority, complete and unchanged expected trees, original claim size routing, forced QA test and derived setup, exactly one priority-1 QA lease, reviewer concurrency with no host commands or lease, duplicate refusal, and `wait`/`stop` ownership. Include one surviving member from an original multi-member batch and a true one-entry claim. In `driver.test.ts`, assert one-attempt dispatch behavior, no `prMerge` or merged write, and no lease priority on the drain's merge-queue role. In `verdict.test.ts`, assert structured classes, exact final tree and recorded run, idempotence, no solo effect on a batch target, and stale/shorter-tree refusal. In the stack tests, assert the absolute canonical path, realpath ownership, adapter acceptance, and injected timestamps; call Task 2's new `buildStack` signature with a checkout root (or worktrees root) and injected clock. In store tests, assert conditional child-id attachment, reopen persistence, QA invalidation on new expected trees, and unchanged leases schema/version.

Run the approved setup command: `npm run test:file -- test/mcp/worker.test.ts test/queue/driver.test.ts test/queue/verdict.test.ts test/queue/stack.test.ts test/queue/stack-git.test.ts test/store/batches.test.ts test/store/migrations.test.ts`. Report F4-red assertions and existing green checks; do not add production stubs to hide failures.

### Task 2. Fix the F3 stack path and clock seam

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/queue/stack.ts
**Covers:** S8

Derive the batch-specific absolute stack path under this checkout's `.maestro/worktrees` before creating, persisting, or allowlisting it. `buildStack`'s signature gains a checkout-root (or worktrees-root) parameter and an injected clock; replace its direct `Date.now()` reads. Require canonical ownership by path and realpath, not suffix matching. `src/queue/stack-git.ts` needs no edit because it already requires an absolute path. Keep F3's stack and bounce behavior, including no QA/reviewer dispatch or merge. Run `npm run test:file -- test/queue/stack.test.ts test/queue/stack-git.test.ts` and report results.

### Task 3. Add conditional batch child-id persistence

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/store/store.ts, src/store/sqlite.ts
**Covers:** S4, S7, S9, S10

Add original claimed-member count, including removed rows, and conditional `attachQaRun` and `attachReviewRun` accessors. QA attachment requires an open batch, unset run id, and the same complete ordered expected-tree sequence; reviewer attachment requires an open batch, an unremoved member, and unset reviewer id. Reuse these accessors in both file-backed and in-memory SQLite fixtures. Preserve `setExpectedTrees`'s atomic clearing of prior batch QA class, tested tree, and run id. F4 retains reviewer ids on restack; F7 later adds own-diff invalidation. Add no migration. Run targeted store tests and report results.

### Task 4. Add the combined-diff and setup boundary

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/queue/batch-qa.ts (new), src/queue/combined-diff.ts (new)
**Covers:** S2

Own the exact manifest/lockfile basename list from the approved architecture in `batch-qa.ts`; `batchSetupNeeded` matches repository-relative paths, including subdirectories. Expose an injected combined-diff boundary for the worker. Implement the production boundary in `combined-diff.ts` using local git name-only, NUL-delimited tree diff between the recorded base tree and registered stack tip, with explicit errors for missing or invalid trees/diff. No network, model, or direct environment reads. Use Task 1's injected paths in tests and run targeted worker/stack-git tests as they become runnable.

### Task 5. Preserve batch semantics when recording QA verdicts

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1, Task 3
**Files:** src/queue/verdict.ts, src/queue/ops.ts
**Covers:** S5, S7, S9

Keep F1's `classifyQa` and `recordQaVerdict`. In `recordQaVerdict`, apply strict prepared-attempt validation only when the original claim had at least two members and expected trees were recorded: require the recorded QA run, a live member, the complete expected-tree sequence, and the exact final expected tree against the captured stack tip in the same store transaction as verdict recording. Otherwise preserve F1's class-only and inconclusive-retry semantics (F1 S4/S10). At the public `merge_queue_update` boundary in `src/queue/ops.ts`, refuse any QA verdict for a batch originally claimed with at least two members unless its expected-tree sequence is complete, `qa_run_id` matches the recorded run, and `tested_tree` is the final expected tree. Preserve idempotent identical reports. Key the solo bounce/fail effect on original claim size, so an originally multi-member batch with one survivor stays batch-scoped. Keep true one-entry behavior and the public schema unchanged. Do not merge members or copy a red result to each member. Run targeted verdict tests and report results.

### Task 6. Keep the skill's setup list synchronized with code

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1, Task 4
**Files:** plugin/skills/merge-queue/SKILL.md, src/queue/batch-qa.ts, test/skills/merge-queue.test.ts
**Covers:** S2

Keep the explicit manifest/lockfile enumeration in the existing solo setup instruction: this skill ships with the plugin and runs in other projects where `src/queue/batch-qa.ts` does not exist. Export `SETUP_FILES` from `src/queue/batch-qa.ts` and add a drift check in `test/skills/merge-queue.test.ts` asserting that the skill lists exactly that set. Leave the batch procedure for F11. Run the targeted skill test and report results.

### Task 7. Route batch children through the existing worker tools

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 1, Task 2, Task 3, Task 4, Task 5
**Files:** src/mcp/worker.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S10

Before the current `claimedEntry` solo path, find the lock-owning open batch and route by original claim size. For multi-member claims, require its registered absolute stack realpath under the owned worktrees root and current lock allowlist, a complete stable expected-tree sequence, and a matching stack tip. Dispatch QA once with `test: true`, `setup` derived only from the injected combined diff, configured `workflow.test_command`, and priority 1; reject caller flag overrides, missing/mismatched diff, stale tree, or duplicate run. Attach its confirmed id conditionally and stop the attempt after an indeterminate launch. Today's dispatch sets `leasePriority` for both roles at `src/mcp/worker.ts:479-489`; reviewers must stop getting it. Dispatch one read-only reviewer per unremoved owner worktree without `setup`, `test`, or `leasePriority`; validate exact owner identity against the frozen run snapshot and current allowlist before conditional attachment. Keep `queue_child_of` so existing `wait`/`stop` ownership checks apply. Route structured `merge_queue_update` to Task 5's batch verdict target only after validating the recorded QA id, member, and final tree. Keep true one-entry dispatch options and behavior unchanged. If the diff grows too large, the controller may split this into Task 7a (routing plus QA dispatch) and Task 7b (reviewer dispatch plus verdict routing).

Run the approved setup command after integration and read its output. Then acquire the heavy-command lease if available, run `npm run test:quiet` once, release the lease, and report actual totals and failures to the controller. No sign-off environment is needed.

# Green merge against expected trees build plan

**Status:** Draft
**Feature:** F5 Green merge against expected trees (#244)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@01b857789c5965551eed7485433c57142c8504a4
**Architecture:** .maestro/docs/features/merge-queue-batching/F5-green-merge-against-expected-trees/architecture.md@14f3dfe
**UX:** .maestro/docs/features/merge-queue-batching/F5-green-merge-against-expected-trees/ux.md@a19c0d5
**QA plan:** .maestro/docs/features/merge-queue-batching/F5-green-merge-against-expected-trees/qa-plan.md@3280cac

## Global constraints

- Work test first. Task 1 writes failing automated tests for every automated scenario S1–S12 before production implementation. S13 (disposable-PR required-check compatibility proof) and S14 (six UX frames) are manual; no test file covers them. Preserve the approved PRD, architecture, UX, and QA contracts. The controller reviews each diff with `git diff` and the `reviewer` role.
- Follow AGENTS.md: Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties), `.ts` suffixes on relative imports, no new dependencies or native modules. Only `src/config/` and `src/runner/` read `process.env`, except the existing out-of-process OpenCode plugin.
- `src/store/migrations.ts` is append-only: add exactly one new entry, `2026-11-18-merge-queue-batch-incidents`, after `2026-11-16-feature-gate-events`. Never edit, reorder, remove, or reuse an existing id. Do not change `leases.db` schema or major version.
- Keep `BATCH_ENABLED = false` (`src/queue/window.ts`) and the live one-entry `queueNext → claimNext` drain unchanged. F5 adds the merge orchestrator, store incident support, and status/wait rendering that batching will use once F6–F8 and F11 land together; it does not flip the release gate.
- `src/pr/merge.ts`'s `prMerge` keeps its existing gates, signature, and behavior unchanged; F5 calls it, never edits it. `mergeBatch`'s injected `MergeBoundary.mainTree()` follows the existing `StackBoundary.mainTree()` convention in `src/queue/boundaries.ts` (a synchronous `string`, read with `execFileSync` in production — see `src/queue/stack-git.ts`), not the architecture doc's illustrative `Promise<string>`.
- Use F13's `createFakeDrain` (`test/helpers/fake-drain.ts`) and its existing `prMerge`, `mainTree`, `setMain`/`moveMain`, and `compare` fakes, extended only as each task needs (head manifest, `mainTree` read failure, external-move scripting, replay durations). Never start a model CLI, real GitHub request, or real cmux/herdr session in automated tests. The disposable-PR proof (S13) is manual, requires explicit user confirmation before creating any PR, and is out of scope for these tasks.
- Run targeted files with `npm run test:file -- <files>`, never bare `node --test`. Run `npm run test:quiet` once after integration, acquiring and releasing the heavy-command lease (`lease_acquire`/`lease_poll`/`lease_release`) around it. The controller schedules the cheapest-cloud-tier `qa` run before the PR. `Tier: pool` means no explicit tier override.

## Waves

Wave 1 contains Task 1 alone and makes every S1–S12 assertion red where F5 production code is missing. Wave 2 contains Tasks 2–4: they add disjoint store/boundary/orchestrator files with no cross-dependency among themselves beyond Task 1's fixtures and pinned types. Wave 3 contains Tasks 5 and 6, which depend on Wave 2's orchestrator and store contracts but edit disjoint files (worker routing vs. status/CLI rendering). Wave 4 contains Task 7, the replay/throughput suite, which depends on the orchestrator and worker routing being real. No two tasks in the same wave touch the same file.

### Task 1. Write failing tests for all F5 automated scenarios

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/queue/batch-merge.test.ts (new), test/queue/batch-replay.test.ts (new), test/queue/driver.test.ts, test/queue/verdict.test.ts, test/queue/status.test.ts (new), test/store/batches.test.ts, test/helpers/fake-drain.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12

Pin the shared types `MergeBoundary`, `BatchMergeDeps`, and `BatchMergeResult` in `src/queue/boundaries.ts` (a sibling of the existing `StackBoundary`/`compareTrees`), so later tasks never edit one another's type declarations. `MergeBoundary` exposes `prMerge(member): MergeResult` and `mainTree(): string`, matching `StackBoundary`'s synchronous convention; a read failure throws rather than returning a sentinel. `BatchMergeDeps` carries the store, clock, head manifest (entry id → pushed head SHA, keyed per attempt), approval lookup, and restack/retest handoff callbacks that F7 will implement — stub them minimally (e.g. `restackSurvivors(batch, reason): void`) so `mergeBatch`'s signature is fixed without doing F7's work.

Extend `createFakeDrain` only for what these scenarios need: a scriptable `mainTree()` that can throw (pre- and post-merge read failure), a head-manifest fixture (`scriptHead(entryId, sha)` / `headOf(entryId)`), an external-move helper (`moveMain` already exists — add assertions, not new behavior), and approval/QA-class fixtures reusing F1/F3/F4's existing store rows (`recordQa`, `attachReviewRun`) rather than inventing new scripting primitives. Do not add a second fake merge boundary; reuse the existing `prMerge`/`mainTree`/`compare` fakes.

In `test/queue/batch-merge.test.ts`, assert (new file):
- S1: a green, fully approved four-member batch merges every member in FIFO order through `prMerge`, each recording a distinct nonempty `merge_sha`; an unapproved member, a changed head against the manifest, or a stale QA generation blocks the first merge with no `prMerge` call.
- S2: after each of k verified merges, `mainTree()` equals that member's expected prefix tree; the final tree equals the F4-tested stack tree.
- S3: an external main move before the next merge bounces nobody, restacks only unmerged members via the stubbed F7 handoff, replaces base/expected trees atomically through the new store op (Task 2), invalidates the old QA class/tested tree/run id, and requires exactly one new F4 QA attachment before the next merge; already-merged members keep their SHAs.
- S4: a `prMerge` gate refusal (`merged: false`) bounces only that member with its gate details, removes it from membership, and hands remaining members to the F7 stub for restack on the current verified base and a new F4 QA; it does not touch other members' bounce/QA state.
- S5: a successful merge followed by a tree mismatch returns `"stop"`; the landed PR stays `merged` with its SHA, every unmerged member fails with its own expected tree and the shared observed actual tree, and no further merge or restack call happens in the same `mergeBatch` invocation.
- S6: (store-level, in `test/store/batches.test.ts` — see below) the incident and stopped driver survive store close/reopen.
- S7: a consumed `real_red` or `inconclusive` class makes no `prMerge` call and `mergeBatch` returns a value that signals "hand to F6" (document this as `"stop"` per the architecture's two-value result) without dispatching a duplicate QA.
- S8: missing comparison capability (no `mainTree`), an incomplete expected-tree sequence, or a `mainTree()` that cannot be read before the first merge prevents any `prMerge` call.
- S9: a `mainTree()` read failure after a known successful merge persists `pending_comparison` (via Task 2's `recordIncident`) with the returned SHA and `actual_tree: null`, stops work, keeps unmerged members non-terminal, and a second `mergeBatch` call for the same attempt never calls `prMerge` again.
- S12: pushed head SHAs in the manifest must match their corresponding expected prefix trees before merging that member; changing a head in the manifest after it was recorded invalidates the attempt (no merge call) rather than silently proceeding.

In `test/store/batches.test.ts`, add (alongside F3/F4's existing cases): S3's `replaceBaseAndExpectedTrees` CAS (same open batch, exact prior base, exact survivor id set — any mismatch returns `false` and changes nothing); S6/S9's `recordIncident`/`latestUnresolvedIncident` persistence across a store close/reopen, including `pending_comparison` with a null actual tree and the immutability of a `confirmed_mismatch` record (a second `recordIncident` call for the same batch throws or returns `false`); S10's open-batch claim guard already in `claimBatch` (`src/queue/queue.ts`) still blocks a new claim while any member of a batch with an unresolved incident remains non-terminal, including after a simulated process restart (reopen the store, call `claimBatch` again).

In `test/queue/verdict.test.ts`, add S3/S7 assertions that `recordQaVerdict`/`queueUpdate` still refuse to consume a batch's F4 verdict a second time, and that a restacked batch's invalidated QA metadata (cleared by the new `replaceBaseAndExpectedTrees` op) requires a fresh `qa_run_id` before `mergeBatch` will merge — i.e., the existing F4 contracts compose correctly with F5's restack path without F5 touching `verdict.ts` production code.

In `test/queue/driver.test.ts`, add S4's "F7 retest coordination" assertion at the level this repo already tests driver behavior: the live one-entry drain (`BATCH_ENABLED` false) is unaffected by any F5 addition — `claimNext`/`runQueueDriver` make no batch-merge or incident call. (F5 does not change `driver.ts`; this guards against an accidental edit in a later task.)

In `test/queue/status.test.ts` (new), assert the `queueStatus` JSON/CLI-text contract once Task 6 implements it: `entries`/`queue` carry `batch_id` on every row including merged/failed/removed ones; a merged row carries `merge_sha`; a failed row carries the exact per-member reason string from the architecture (`batch stopped after tree mismatch; expected_tree=<...>; actual_tree=<...>`); an unresolved incident appears as `incident` with all documented fields and renders `driver: stopped (tree mismatch)` / `TREE MISMATCH` / `DRAIN STOPPED` / `NEXT STEP` in the text form even when `lock` is `null`; a non-incident status has `incident: null`; an active batch shows `batch_progress` (`member_index`, `total`, `merged`). Use `mockups/green-progress.txt` and `mockups/tree-mismatch.txt` field names verbatim as the fixtures for this test (do not invent field names).

Run the approved setup command: `npm run test:file -- test/queue/batch-merge.test.ts test/queue/batch-replay.test.ts test/queue/driver.test.ts test/queue/verdict.test.ts test/queue/status.test.ts test/store/batches.test.ts`. `test/queue/batch-replay.test.ts` scaffolding (S11) can assert only its shape in this task (it depends on Task 7's throughput wiring to actually run); mark its body with the real S11 assertions once Task 7 exists, or write it now against the pinned `mergeBatch` signature if that is sufficient — report which cases are genuinely red for missing F5 behavior versus already green, and do not add production stubs to hide failures.

### Task 2. Add batch base/incident store persistence

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/store/store.ts, src/store/sqlite.ts, src/store/migrations.ts
**Covers:** S3, S6, S9, S10

Append migration `2026-11-18-merge-queue-batch-incidents` (after `2026-11-16-feature-gate-events`, never reordering or editing prior entries) creating `merge_queue_batch_incidents`: `id INTEGER PRIMARY KEY`, `batch_id INTEGER NOT NULL REFERENCES merge_queue_batches(id)`, `entry_id INTEGER NOT NULL REFERENCES merge_queue(id)` (the landed member), `merge_sha TEXT NOT NULL`, `expected_tree TEXT NOT NULL`, `actual_tree TEXT` (nullable), `state TEXT NOT NULL CHECK (state IN ('pending_comparison', 'confirmed_mismatch'))`, `drain TEXT NOT NULL CHECK (drain IN ('stopped'))`, `next_step TEXT NOT NULL`, `detected_at INTEGER NOT NULL`. Add an index on `batch_id`. A `CHECK` (or application-level validation in the accessor) enforces `actual_tree IS NOT NULL` whenever `state = 'confirmed_mismatch'`.

Add to the `Store.mergeQueue.batches` interface and its SQLite implementation:
- `replaceBaseAndExpectedTrees(id, previousBase, newBase, survivors: readonly { entry_id: number; expected_tree: string }[], at): boolean` — inside one transaction, requires the batch is open, its current `base_tree` equals `previousBase` exactly, and `survivors` is exactly the batch's current unremoved member id set (no fewer, no more, no duplicates); on success atomically sets `base_tree = newBase`, replaces each survivor's `expected_tree`, and clears `qa_class`/`tested_tree`/`qa_run_id` (same clearing semantics as the existing `setExpectedTrees`). Any mismatch returns `false` with no write. Original member positions are untouched.
- `recordIncident(input: { batchId: number; entryId: number; landedPr: number; mergeSha: string; expectedTree: string; actualTree: string | null; state: "pending_comparison" | "confirmed_mismatch"; drain: "stopped"; nextStep: string; at: number }): boolean` — inserts one row; rejects (returns `false`) a second call for the same `batchId` once an unresolved or `confirmed_mismatch` row already exists for it (immutable once confirmed). `landedPr` is denormalized for read convenience; `entryId`/`batchId` are the foreign keys.
- `latestUnresolvedIncident(): BatchIncident | undefined` — the most recent incident whose `state` is not superseded (for now, F5 never resolves one; this read supports F8's later `confirmed_mismatch`/resolution work and today just returns the most recent row across open and closed batches). Export the `BatchIncident` type (mirroring the migration's columns, camelCased) from `src/store/store.ts`.

Keep `open`, `readOpen`, `listOpen`, `claimedMemberCount`, `setStack`, `setExpectedTrees`, `attachQaRun`, `attachReviewRun`, `removeMember`, `closeEmpty`, and `recordQa` signatures and semantics unchanged. Implement both accessors in the file-backed SQLite store only (there is no separate in-memory implementation). Run `npm run test:file -- test/store/batches.test.ts test/store/migrations.test.ts` and report results.

### Task 3. Implement the production merge boundary

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/queue/merge-boundary.ts (new)
**Covers:** S1, S2, S9

Implement `MergeBoundary` (pinned in Task 1) against the repository's local git, following `src/queue/stack-git.ts`'s pattern: `mainTree()` runs `git rev-parse --verify <mainRef>^{tree}` with `execFileSync`, validates a 40–64 hex-char tree id, and throws on git failure or an invalid result (never fabricates a tree). `prMerge(member)` delegates to the existing `src/pr/merge.ts` `prMerge(ctx, { cwd: ownerWorktree })` unchanged — this file only adapts the call shape (resolving the member's owner worktree) so `mergeBatch` depends on the narrow `MergeBoundary` interface instead of `Ctx`. No network call beyond what `prMerge`/git already make; no new dependency. This file has no test of its own beyond what Task 1's fakes already exercise through the interface — a thin smoke test may be added to `test/queue/batch-merge.test.ts` if the controller's diff review asks for one, but do not create a new test file for it.

### Task 4. Implement the batch merge orchestrator

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/queue/batch-merge.ts (new)
**Covers:** S1, S2, S3, S4, S5, S7, S8, S9, S12

Implement `mergeBatch(batch: MergeQueueBatch, boundaries: MergeBoundary & BatchMergeDeps): BatchMergeResult` (`"done" | "stop"`), a pure function with no GitHub, model, or cmux call of its own — every side effect goes through `boundaries` and `store.tx`. Preconditions checked once before any merge, each causing an immediate `"done"`-with-no-merge return (not a thrown error, matching S7/S8): the batch's QA class must be `"green"`; `tested_tree` must equal the last member's `expected_tree`; every remaining member must have a non-empty `expected_tree` and a recorded approval; every remaining member's manifest head must match its expected tree; `boundaries.mainTree()` must be readable. A `real_red`/`inconclusive` class or any of these gaps returns without calling `prMerge`, leaving the batch for F6/F7.

For each unremoved member in FIFO (`position`) order: re-read the member, approval, head, and QA generation fresh inside the loop (not from a stale snapshot) and stop (no merge, return `"stop"`... actually return without merging and let the caller re-invoke later — do not treat a mid-loop staleness as the S5 incident path) if any precondition no longer holds. Compare `boundaries.mainTree()` to the running batch base (the batch's `base_tree` initially, then each verified prefix): if it differs and does not equal this batch's last verified merge tree, treat it as an external move — call `boundaries.restackSurvivors` (the F7 stub), and return without merging so the caller re-invokes after the restack and a fresh F4 QA attach. Otherwise call `boundaries.prMerge(member)`. If `merged: false`, record the member `bounced` with the gate reason, call `store.mergeQueue.batches.removeMember`, hand remaining members to `boundaries.restackSurvivors`, and return without merging further (F4/F7 own the retest). If `merged` is true but the result is otherwise unusable (missing `merge_sha`), treat it as an uncertain operation: do not merge, do not retry, and surface this to the caller to escalate (F8's territory) rather than silently continuing.

After a reported `merged: true` with a `merge_sha`, read `boundaries.mainTree()` again. If the read throws, call `store.mergeQueue.batches.recordIncident` with `state: "pending_comparison"`, `actualTree: null`, transition the member to `merged` with its `merge_sha` in the same transaction, leave every unmerged member non-terminal, and return `"stop"` — never call `prMerge` again for this batch. If the read succeeds, compare it to the member's `expected_tree`: on a match, transition the member to `merged` with its `merge_sha`, advance the running base to that expected tree, and continue the FIFO loop. On a mismatch, in one `store.tx`: transition the landed member to `merged` with its `merge_sha`, transition every other unmerged member to `failed` with reason `` `batch stopped after tree mismatch; expected_tree=${member's own expected tree}; actual_tree=${observed actual tree}` ``, call `recordIncident` with `state: "confirmed_mismatch"` and the real `actualTree`, and return `"stop"`.

After the final member merges cleanly, if every original member has a terminal outcome, close the batch (`closeEmpty`) and return `"done"`. Never call `prMerge` twice for the same member in one invocation; never invent a tree when a read is unavailable; never bypass `prMerge`'s own gates.

### Task 5. Route batch merges through the existing worker tool

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1, Task 2, Task 3, Task 4
**Files:** src/mcp/worker.ts
**Covers:** S1, S2, S3, S4, S5, S7, S8, S9, S12

Extend the `pr_merge` tool registration (currently calling `prMerge(ctx, { cwd: entry.worktree, dryRun })` for the solo `claimedEntry` only). Before the solo path, detect the lock-owning open batch the same way the `dispatch` tool already does (`ctx.store.mergeQueue.batches.listOpen()` filtered to multi-member batches whose members' worktrees are in this run's frozen `queue_child_of` snapshot — reuse that existing filtering logic rather than re-deriving it). When such a batch exists, require `a.cwd` to resolve to the registered, allowlisted stack worktree (reuse the existing `preparedStack()` validation already in the `dispatch` handler, including the `batch.qa_class === "green"` check at the type level before calling `mergeBatch`), build the head manifest from the batch's recorded members (owner worktree head SHA per member — read via the owner worktree's current HEAD, which must match what was recorded at stack-build time), and call `mergeBatch(batch, boundaries)` using `createMergeBoundary` (Task 3) plus the store/clock already available on `ctx`, with `restackSurvivors` wired to call `buildStack` (F3, already implemented in `src/queue/stack.ts`) against the current verified base and attach no QA — just leave the batch ready for the driver's next `dispatch("qa", ...)` call, which existing F4 routing in this same file already handles.

Return the `mergeBatch` result (`"done" | "stop"`) alongside enough of the batch/member state for the calling skill to decide its next step (e.g. `{ batch_done: true }` or `{ stopped: true, incident: ... }` using `latestUnresolvedIncident()` when a `"stop"` resulted from a confirmed mismatch or pending comparison). Keep the true one-entry `pr_merge` dispatch options and behavior byte-for-byte unchanged when no open batch owns this run's worktrees.

Run `npm run test:file -- test/mcp/worker.test.ts test/queue/batch-merge.test.ts`. If the diff grows too large for one review pass, the controller may split this into Task 5a (batch detection and head-manifest/precondition wiring) and Task 5b (the `restackSurvivors` wiring and `mergeBatch` result shaping).

### Task 6. Extend queue status with batch and incident fields

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1, Task 2
**Files:** src/queue/ops.ts, src/queue/render.ts, src/cli/main.ts
**Covers:** S6, S10

In `queueStatus` (`src/queue/ops.ts`), add `batch_id` (stable `batch-<id>` string) to every `QueueEntry` row that belongs to a batch, including merged/failed/removed members (read via `listOpen()` plus a read of recently closed batches through the member's `entry_id` — reuse `readOpen({ entry_id })` where it still resolves, and fall back to the member's last known batch id recorded on the row itself if `readOpen` no longer finds it open; do not invent a lookup that requires a new store method beyond `latestUnresolvedIncident` and the existing batch reads). Add `batch_progress: { member_index, total, merged }` for the currently merging member of an open batch, and `batch_activity` as a short human string describing restack/retest/bisect state already visible on the batch row (QA class, stack path presence) — this is a projection of existing durable fields, not a new log. Add top-level `incident: BatchIncident | null` from `latestUnresolvedIncident()`; when non-null, set `driver: { state: "stopped", reason: "tree mismatch" }` regardless of `lock`. Keep the existing `entries`/`queue`/`lock`/`driver` envelope and both arrays' FIFO ordering unchanged otherwise.

In `src/cli/main.ts`'s `queue status` text renderer (currently `driver: ${...}\n${entries.map(...)}`), render the mockups' exact frames for the non-JSON path: per-row `batch_id=batch-<id>` suffix, `(k of n)` progress for a merging batch member, and — when `incident` is set — the four-line block `TREE MISMATCH: batch=<id> landed_pr=<pr> merge_sha=<sha>`, `expected_tree=<...>`, `actual_tree=<...>`, `DRAIN STOPPED: no further merges or automatic restack.`, `NEXT STEP: <next_step>`, with `driver: stopped (tree mismatch)` on the first line. Use `redactQueueText` from `src/queue/render.ts` on any string field before printing, consistent with the rest of that module. Do not add a new CLI flag; this extends the existing `--json`/text branches.

Run `npm run test:file -- test/queue/status.test.ts test/queue/ops.test.ts test/cli/main.test.ts` (use whichever CLI test file already exercises `queue status`; if none does, add the minimal assertion to `test/queue/status.test.ts` instead of creating a new CLI test file) and report results.

### Task 7. Write and run the paired width-1/width-4 replay

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 1, Task 4, Task 5
**Files:** test/queue/batch-replay.test.ts
**Covers:** S11

Finish `test/queue/batch-replay.test.ts` (scaffolded in Task 1): script eight ordered FIFO entries with identical injected setup, QA, and per-PR check durations, run once at effective width 1 (today's `claimNext`/solo `prMerge` path, unaffected by F5) and once at width 4 using `claimBatch` + `buildStack` + `mergeBatch`, under both a serial and an overlapping required-check schedule (vary only the injected `ci_wait_ms`-style timing on the fake merge/QA scripts, not real timers — use the existing deterministic clock pattern from `test/helpers/fake-drain.ts`). Assert the width-4 run reaches at least 3× the width-1 run's merges-per-simulated-hour and dispatches no more than two "happy path" QA runs (one per two-batch stack of four), and that the serial-schedule result does not by itself satisfy the overlap assertion (assert the overlapping-schedule case specifically, not just that some run passed). No real timer waits — compute throughput from the injected clock's recorded timestamps, not wall time.

Run `npm run test:file -- test/queue/batch-replay.test.ts`.

After Wave 4 integrates, rerun the full setup command: `npm run test:file -- test/queue/batch-merge.test.ts test/queue/batch-replay.test.ts test/queue/driver.test.ts test/queue/verdict.test.ts test/queue/status.test.ts test/store/batches.test.ts`, then acquire the heavy-command lease, run `npm run test:quiet` once, release the lease, and report the exact pass/failure totals to the controller. S13 (disposable-PR compatibility proof) and S14 (six UX frame comparisons) remain manual sign-off steps outside this plan's tasks; flag them to the controller for scheduling before the batch-enabled release, per the architecture's release-sequencing risk.

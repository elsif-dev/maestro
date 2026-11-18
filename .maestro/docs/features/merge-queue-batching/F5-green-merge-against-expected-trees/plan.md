# Green merge against expected trees build plan

**Status:** Draft
**Feature:** F5 Green merge against expected trees (#244)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@01b857789c5965551eed7485433c57142c8504a4
**Architecture:** .maestro/docs/features/merge-queue-batching/F5-green-merge-against-expected-trees/architecture.md@14f3dfe
**UX:** .maestro/docs/features/merge-queue-batching/F5-green-merge-against-expected-trees/ux.md@a19c0d5
**QA plan:** .maestro/docs/features/merge-queue-batching/F5-green-merge-against-expected-trees/qa-plan.md@3280cac

## Global constraints

- Work test first. Task 1 writes failing automated tests for every automated scenario S1–S12 before production implementation. S13 (disposable-PR required-check compatibility proof) and S14 (six UX frame comparisons) are manual sign-off steps; Tasks 10 and 11 prepare their fixtures and procedure but never execute them. Preserve the approved PRD, architecture, UX, and QA contracts. The controller reviews each diff with `git diff` and the `reviewer` role.
- Follow AGENTS.md: Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties), `.ts` suffixes on relative imports, no new dependencies or native modules. Only `src/config/` and `src/runner/` read `process.env`, except the existing out-of-process OpenCode plugin.
- `src/store/migrations.ts` is append-only: add exactly one new entry, `2026-11-18-merge-queue-batch-incidents-and-heads`, after `2026-11-16-feature-gate-events`, covering every schema change this feature needs (incident table, head-SHA column). Never edit, reorder, remove, or reuse an existing id. Do not change `leases.db` schema or major version.
- Keep `BATCH_ENABLED = false` (`src/queue/window.ts`) and the live one-entry `queueNext → claimNext` drain unchanged. F5 adds the merge orchestrator, head push/record/validate, restack, store incident support, and status/wait rendering that batching will use once F6–F8 and F11 land together; it does not flip the release gate. Pushing pre-stacked heads (Task 4) is real production code, but it only runs from the batch path that `BATCH_ENABLED` gates off; enabling batching for real stays conditional on S13's explicitly user-authorized disposable-PR proof (Task 11), and a failed proof sends the schedule back to the architect for redesign rather than enabling it anyway.
- **Result contract.** `mergeBatch` returns one discriminated `BatchMergeResult`, pinned in `src/queue/boundaries.ts`:
  ```ts
  export type BatchMergeResult =
    | { kind: "closed" }                                                               // every original member reached a terminal outcome; batch closed
    | { kind: "handoff"; reason: "not_green" | "precondition" | "gate_refused" | "external_move" }
    | { kind: "stop"; reason: "pending_comparison" | "confirmed_mismatch" | "uncertain_merge" };
  ```
  `"closed"` and every `"handoff"` reason mean "this call's work is done; a caller (F6's `resolve`, F7's retest loop, or the driver) may act again later." Only `"stop"` means abort: no sibling subset starts, no confirming QA, no further merge or restack for this batch until F8 reconciles. `"not_green"` (consumed `real_red`/`inconclusive`, no `prMerge` call) hands control to F6, not `stop`.
  F5's own proof is narrower than "F6 behaves correctly": Task 1/Task 7 show only that `mergeBatch`'s `"stop"` is unambiguous — a small test-local loop that calls `mergeBatch` for subset A, sees `stop`, and never calls `mergeBatch` for subset B. **This is not a verification of F6's `resolve`.** F6 (the bisect/bounded-concurrent-merge driver named in the PRD and architecture) has no code and no feature folder in this repository; the real assertion that `resolve` itself propagates `stop` without starting a sibling subset, confirming QA, restacking, or merging is F6's own required test, to be written when F6 is planned, not something this plan can satisfy or claim satisfied.
- `src/pr/merge.ts`'s `prMerge` keeps its existing gates, signature (`Promise<MergeResult>`), and behavior unchanged; F5 calls it and reads its `gates` array, but never edits it. `MergeBoundary.prMerge` and `mergeBatch` are therefore both `async`/`Promise`-returning. `MergeBoundary.mainTree()` stays **synchronous** (`string`, not `Promise<string>`), matching the existing `StackBoundary.mainTree()` convention in `src/queue/boundaries.ts` and the `execFileSync` pattern in `src/queue/stack-git.ts` — a deliberate, architect-accepted deviation from the architecture doc's illustrative `Promise<string>`; `prMerge` is the only truly asynchronous edge.
- **Uncertain vs. refused merges.** `src/pr/merge.ts:59-68` can return `merged: false` for two different reasons: a genuine, certain gate failure (any named gate `ok: false`, including `pr-open` set to `"head moved"` when the PR head changed before merge — this is definite, observed evidence and bounces as a normal gate refusal), or the `merge` gate pushed by the `catch` around `client.merge()` when that call itself threw — in that case we do not know whether GitHub's merge actually completed before the error. The orchestrator (Task 7) classifies a result as **uncertain** (never a gate refusal, never an incident) when either: `merged === false` and the *only* failing gate is named `"merge"`, or `merged === true` with no usable `merge_sha`. An uncertain result bounces nobody, records no incident (an incident requires a known `merge_sha` and `expected_tree`), leaves the member `merging` (non-terminal), persists an uncertain-operation cursor on the batch for F8 via `batches.setResolveCursor` (Task 2 — reusing the existing `resolve_cursor` column F10 already added), and returns `{ kind: "stop", reason: "uncertain_merge" }`.
- Use F13's `createFakeDrain` (`test/helpers/fake-drain.ts`) and its existing `prMerge`, `mainTree`, `setMain`/`moveMain`, and `compare` fakes, extended only as each task needs (head push/record, `mainTree` read failure, external-move scripting, replay durations). Never start a model CLI, real GitHub request, or real cmux/herdr session in automated tests. The disposable-PR proof (S13) is manual, requires explicit user confirmation before creating any PR, and Task 11 prepares its procedure without executing it.
- Run targeted files with `npm run test:file -- <files>`, never bare `node --test`. Run `npm run test:quiet` once after integration, acquiring and releasing the heavy-command lease (`lease_acquire`/`lease_poll`/`lease_release`) around it. The controller schedules the cheapest-cloud-tier `qa` run before the PR. `Tier: pool` means no explicit tier override.

## Waves

Wave 1 contains Task 1 alone and makes every S1–S12 assertion red where F5 production code is missing. Wave 2 contains Tasks 2, 3, 10, and 11: independent additions (store, merge boundary, sign-off fixtures, sign-off procedure doc) that depend only on Task 1 and touch disjoint files. Wave 3 contains Tasks 4, 5, and 6, which depend on Task 2's store methods but are mutually independent and file-disjoint (head push/record/validate touching `head-manifest.ts`/`stack-git.ts`/the `dispatch` tool in `worker.ts`; survivor-only restack in a new `batch-restack.ts`; status/CLI rendering in `ops.ts`/`render.ts`/`cli/main.ts`). Wave 4 contains Task 7, the orchestrator, which depends on Tasks 2–6. Wave 5 contains Task 8, worker routing for the `pr_merge` tool, which depends on Task 7 and follows Task 4's separate edit to the same file (`worker.ts`) in an earlier wave — the two never touch it in the same wave. Wave 6 contains Task 9, the replay suite, which depends on Tasks 7 and 8. No two tasks in the same wave touch the same file.

### Task 1. Write failing tests for all F5 automated scenarios

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/queue/batch-merge.test.ts (new), test/queue/batch-replay.test.ts (new), test/queue/driver.test.ts, test/queue/verdict.test.ts, test/queue/status.test.ts (new), test/store/batches.test.ts, test/mcp/worker.test.ts, test/cli/queue.test.ts, test/helpers/fake-drain.ts, src/queue/boundaries.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12

Pin the shared types in `src/queue/boundaries.ts` (siblings of the existing `StackBoundary`/`compareTrees`): `BatchMergeResult` (defined above, in Global constraints), `MergeBoundary` (`prMerge(member): Promise<MergeResult>`, `mainTree(): string`), and `BatchMergeDeps` (store, clock, approval lookup, a `StackBoundary`-typed handle plus `checkoutRoot`/lock identity for restack, and the head-manifest accessor from Task 4 — reference its exported type by name once Task 4 exists; until then declare the minimal shape Task 1's fakes need). Fix this signature now so Tasks 2–9 never renegotiate it.

Extend `createFakeDrain` only for what these scenarios need: a scriptable `mainTree()` that can throw (pre- and post-merge read failure), a head push/record fixture (`scriptHeadPush(entryId, sha, tree)` recording push order and `headOf(entryId)` returning the recorded SHA/tree, so tests can assert FIFO push order and drift independent of Task 4's real git plumbing), and assertions on the existing `moveMain`/`compare` fakes for external-move scripting. Reuse F1/F3/F4's existing store rows (`recordQa`, `attachReviewRun`, `attachQaRun`) for approval/QA-class fixtures rather than inventing new scripting primitives.

In `test/queue/batch-merge.test.ts` (new), assert, all against the pinned `BatchMergeResult`:
- S1: a green, fully approved four-member batch merges every member in FIFO order through `prMerge`, each recording a distinct nonempty `merge_sha`, and returns `{ kind: "closed" }`. An unapproved member, a changed head against the manifest, or a stale QA generation returns `{ kind: "handoff", reason: "precondition" }` with no `prMerge` call.
- S2: after each of k verified merges, `mainTree()` equals that member's expected prefix tree; the final tree equals the F4-tested stack tree.
- S3: an external main move before the next merge returns `{ kind: "handoff", reason: "external_move" }`, bounces nobody, calls Task 5's survivor-only restack (atomic `replaceBaseAndExpectedTrees` for the non-terminal survivors only, plus a fresh stack rebuild at the new base), and invalidates the old QA class/tested tree/run id and the survivors' recorded head SHAs (so Task 4's record-once semantics apply again for the new attempt) — the caller dispatches the next F4 QA on its next call; `mergeBatch` never dispatches QA itself. Already-merged members keep their SHAs, positions, and rows untouched.
- S4: a `prMerge` gate refusal (a genuine, certain gate failure — any named gate `ok: false` other than the lone synthetic `"merge"` gate, including `pr-open`'s `"head moved"`) bounces only that member with its gate details (`transition(..., "bounced", { reason })` + `removeMember`), then runs the same survivor-only restack as S3 for the remaining non-terminal members, and returns `{ kind: "handoff", reason: "gate_refused" }`; it does not touch other members' bounce/QA state, and the caller — not `mergeBatch` — dispatches the retest. (This is the F7 "restack/retest" handoff from the architecture; F7's reviewer-reapproval rule is not built and is explicitly out of scope — this task only exercises the mechanical restack F5 owns.)
- S5: a successful merge followed by a tree mismatch returns `{ kind: "stop", reason: "confirmed_mismatch" }`; the landed PR stays `merged` with its SHA, every unmerged member fails with its own expected tree and the shared observed actual tree, and a second `mergeBatch` call for the same attempt makes no further `prMerge` call. Add a same-file contract test for the bullet above: a small test-local loop that calls `mergeBatch` for subset A, observes `stop`, and asserts it never calls `mergeBatch` for subset B — a comment must say this proves only `mergeBatch`'s own guarantee, not F6's `resolve` (which has no code in this repository and needs its own test once planned).
- S7: a consumed `real_red` or `inconclusive` class makes no `prMerge` call and returns `{ kind: "handoff", reason: "not_green" }` without dispatching a duplicate QA.
- S8: missing comparison capability (no `mainTree`), an incomplete expected-tree sequence, or a `mainTree()` that cannot be read before the first merge returns `{ kind: "handoff", reason: "precondition" }` with no `prMerge` call.
- S9: a `mainTree()` read failure after a known successful merge does **not** mark that member `merged`. It records `pending_comparison` (via Task 2's `recordIncident`, `actualTree: null`) with the returned `merge_sha` attached to the still-non-terminal member via a direct same-state `store.mergeQueue.cas` (not `transition`, since `"merging" → "merging"` is not a listed legal transition), returns `{ kind: "stop", reason: "pending_comparison" }`, and a second `mergeBatch` call for the same attempt never calls `prMerge` again and returns the same `stop`.
- New: a `merged: false` result whose only failing gate is the synthetic `"merge"` gate (`client.merge` threw) bounces nobody, records no incident, sets the batch's `resolve_cursor` (Task 2's `setResolveCursor`) to an uncertain-operation marker naming the member, leaves that member `merging`, and returns `{ kind: "stop", reason: "uncertain_merge" }`. A `merged: true` result with no usable `merge_sha` takes the identical path. Distinguish both from S4 (genuine gate refusal, which still bounces) with a case where a *different* named gate also fails alongside `"merge"` is absent (only `"merge"` fails) versus present (a real gate also failed → genuine refusal, not uncertain).
- S12: pushed head SHAs recorded for this attempt (Task 4) must have a tree equal to the corresponding expected prefix tree before merging that member; assert push order is FIFO (position 1 pushed before position 2, etc., via the new fake's recorded call order); a head recorded, then changed, after checks are considered started invalidates the attempt (`{ kind: "handoff", reason: "precondition" }`, no merge call) rather than silently proceeding; a restack (S3/S4) must have cleared and allow re-recording heads for the new attempt.

In `test/store/batches.test.ts`, add: S3/S4's `replaceBaseAndExpectedTrees` CAS — now scoped to the batch's **non-terminal unremoved** member set only (merged/failed rows are left completely untouched, including their `expected_tree`, `merge_sha`, and position); any mismatch (wrong prior base, a survivor list that includes a terminal member, or one that omits/duplicates a non-terminal member) returns `false` with no write, and clears the listed survivors' `head_sha` alongside their `expected_tree` and the batch's QA metadata; S5's `batches.closeTerminal` (succeeds only when every unremoved member is in a terminal queue state, unlike `closeEmpty`'s zero-member case; a non-terminal member or an already-closed batch returns `false`); S6/S9's `recordIncident`/`latestUnresolvedIncident` persistence across a store close/reopen, including `pending_comparison` with a null actual tree and the immutability of a `confirmed_mismatch` record (a second `recordIncident` call for the same batch returns `false`); the new `setResolveCursor(id, cursor, at): boolean` (open-batch-conditional, overwritable, read back via the existing `MergeQueueBatch.resolve_cursor` field — no new column, reusing F10's); S10's open-batch claim guard (already in `claimBatch`, `src/queue/queue.ts`) still blocks a new claim while any member of a batch with an unresolved incident or a set `resolve_cursor` remains non-terminal, including after a simulated process restart (reopen the store, call `claimBatch` again); S12's `recordHead`/`headOf` accessor (record-once semantics per attempt, read-back, the "already recorded and now different" drift case, and that `replaceBaseAndExpectedTrees` clears it for the affected survivors); and S7/S10's new `forEntry(entryId): number | undefined` lookup finding a batch id for a merged, failed, *and* bounced-and-removed member, including after the batch closes and the store reopens.

In `test/queue/verdict.test.ts`, add S3/S7 assertions that `recordQaVerdict`/`queueUpdate` still refuse to consume a batch's F4 verdict a second time, and that a restacked batch's invalidated QA metadata (cleared by `replaceBaseAndExpectedTrees`) requires a fresh `qa_run_id` before `mergeBatch` will merge — i.e., the existing F4 contracts compose correctly with F5's restack path without F5 touching `verdict.ts` production code.

In `test/queue/driver.test.ts`, add an assertion that the live one-entry drain (`BATCH_ENABLED` false) is unaffected by any F5 addition — `claimNext`/`runQueueDriver` make no batch-merge, incident, restack, or head-manifest call. (F5 does not change `driver.ts`; this guards against an accidental edit in a later task.)

In `test/queue/status.test.ts` (new), assert the `queueStatus` JSON contract once Task 6 implements it: `entries`/`queue` carry `batch_id` (via `forEntry`) on every row including merged/failed/bounced-and-removed ones; a merged row carries `merge_sha`; a failed row carries the exact per-member reason string from the architecture (`batch stopped after tree mismatch; expected_tree=<...>; actual_tree=<...>`); an unresolved incident appears as `incident` with every documented field and the full (unredacted, un-truncated) 40/64-character tree ids and SHA; `driver: { state: "stopped", reason: "tree mismatch" }` renders even when `lock` is `null`; a non-incident status has `incident: null`; an active batch shows `batch_progress` (`member_index`, `total`, `merged`). Use `mockups/green-progress.txt` and `mockups/tree-mismatch.txt` field names and id values verbatim as fixtures (do not invent field names or truncate the sample ids).

In `test/mcp/worker.test.ts`, add end-to-end assertions once Tasks 4 and 8 implement routing: the `dispatch` tool's batch branch pushes member heads in FIFO order and records them before dispatching QA (S12); calling the `pr_merge` tool against an open multi-member batch calls `mergeBatch` under the hood and returns its `BatchMergeResult` (plus, on `stop`, the current `latestUnresolvedIncident()` or `resolve_cursor` as applicable); a gate refusal (S4) leaves the batch open with the refused member bounced and removed and the stack rebuilt; a tree mismatch (S5) leaves the tool's response showing `stop` and the confirmed incident. Assert the true one-entry `pr_merge` and `dispatch` paths (no open batch) are unchanged.

In `test/cli/queue.test.ts`, add end-to-end status assertions once Task 6 implements rendering: `maestro queue status` (non-JSON) prints the exact `TREE MISMATCH` / `DRAIN STOPPED` / `NEXT STEP` block from `mockups/tree-mismatch.txt` with full, unredacted 40/64-character tree/SHA ids (regression-test specifically that `redactQueueText`'s existing 64-hex-char scrub is *not* applied to these fields — construct a fixture using a 64-character tree id and assert it appears verbatim in both the text and JSON output), and that a `batch_id`/`(k of n)` progress suffix renders per `mockups/green-progress.txt`.

Run the approved setup command: `npm run test:file -- test/queue/batch-merge.test.ts test/queue/batch-replay.test.ts test/queue/driver.test.ts test/queue/verdict.test.ts test/queue/status.test.ts test/store/batches.test.ts test/mcp/worker.test.ts test/cli/queue.test.ts`. `test/queue/batch-replay.test.ts` gets its real S11 assertions now (eight ordered entries, identical injected setup/QA/check durations at width 1 and width 4, serial and overlapping check schedules, ≥3× throughput, ≤2 happy-path QA dispatches, asserted against the simulated clock, not wall time) — Task 9 only wires the production width-4 path (`claimBatch`/`buildStack`/`mergeBatch`/worker routing) so these assertions turn green; it does not add new assertions. Report which cases are genuinely red for missing F5 behavior versus already green, and do not add production stubs to hide failures.

### Task 2. Add batch base/incident/head-manifest/close/resolve-cursor store persistence

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/store/store.ts, src/store/sqlite.ts, src/store/migrations.ts
**Covers:** S3, S4, S5, S6, S9, S10, S12

Append migration `2026-11-18-merge-queue-batch-incidents-and-heads` (after `2026-11-16-feature-gate-events`, never reordering or editing prior entries). It does two things in one append-only entry:
- Creates `merge_queue_batch_incidents`: `id INTEGER PRIMARY KEY`, `batch_id INTEGER NOT NULL REFERENCES merge_queue_batches(id)`, `entry_id INTEGER NOT NULL REFERENCES merge_queue(id)` (the landed member), `landed_pr INTEGER NOT NULL`, `merge_sha TEXT NOT NULL`, `expected_tree TEXT NOT NULL`, `actual_tree TEXT` (nullable), `state TEXT NOT NULL CHECK (state IN ('pending_comparison', 'confirmed_mismatch'))`, `drain TEXT NOT NULL CHECK (drain IN ('stopped'))`, `next_step TEXT NOT NULL`, `detected_at INTEGER NOT NULL`, with a `CHECK` enforcing `actual_tree IS NOT NULL` whenever `state = 'confirmed_mismatch'`, and an index on `batch_id`. (The `uncertain_merge` stop reason is deliberately **not** an incident row — it has no known `merge_sha`/tree pair to record — and uses `resolve_cursor` instead; see below.)
- `ALTER TABLE merge_queue_batch_members ADD COLUMN head_sha TEXT;` — the pre-stacked head SHA pushed/recorded for this member's *current* stack attempt (distinct from `expected_tree`, the resulting combined-stack tree). A restack clears this column for the affected survivors so a new attempt re-records fresh heads; there is no separate "attempt" counter.

Add to the `Store.mergeQueue.batches` interface and its SQLite implementation (file-backed store only; there is no separate in-memory implementation):
- `replaceBaseAndExpectedTrees(id, previousBase, newBase, survivors: readonly { entry_id: number; expected_tree: string }[], at): boolean` — one transaction; requires the batch open, its current `base_tree` equal to `previousBase` exactly, and `survivors` exactly the set of the batch's unremoved members whose **queue-entry state is not terminal** (merged/failed members are excluded from `survivors` and from this call's effect entirely — their `expected_tree`, `merge_sha`, `head_sha`, and position are untouched). On success, atomically sets `base_tree = newBase`, replaces each listed survivor's `expected_tree`, clears each listed survivor's `head_sha`, and clears the batch's `qa_class`/`tested_tree`/`qa_run_id` (same clearing semantics as the existing `setExpectedTrees`). Any mismatch (wrong prior base, a terminal member included, a non-terminal member omitted or duplicated) returns `false` with no write. This is the one atomic store operation both the S3 external-move and S4 gate-refusal restack paths perform (Task 5 is the sole caller); it is intentionally narrower than the existing `setExpectedTrees` (which still requires *every* unremoved member and is unsuitable once some members have already merged).
- `closeTerminal(id, at): boolean` — succeeds only when the batch is open and every unremoved member's queue entry is in a terminal state (`merged` or `failed`); records `closed_at`/`duration_ms`/`updated_at` atomically, same shape as `closeEmpty` but for the "fully merged" case `closeEmpty` cannot reach (it requires zero unremoved members). `closeEmpty` is unchanged and still used by F3's `buildStack` for the all-bounced case.
- `recordIncident(input: { batchId; entryId; landedPr; mergeSha; expectedTree; actualTree: string | null; state: "pending_comparison" | "confirmed_mismatch"; drain: "stopped"; nextStep; at }): boolean` — inserts one row; rejects (returns `false`) a second call for the same `batchId` once an unresolved or `confirmed_mismatch` row already exists for it (immutable once confirmed).
- `latestUnresolvedIncident(): BatchIncident | undefined` — the most recent incident row (across open and closed batches); F5 never resolves one (that is F8's later work). Export `BatchIncident` from `src/store/store.ts`, camelCased from the migration's columns.
- `setResolveCursor(id, cursor: string | null, at): boolean` — open-batch-conditional; overwrites the existing `resolve_cursor` column F10 already added to `merge_queue_batches` (no new column). F5 uses this only for the `uncertain_merge` marker (a short string naming the stuck entry id and detection time); F6/F8 own its longer-term bisect/continuation use. Reading it is already free via `readOpen`/`listOpen`'s existing `MergeQueueBatch.resolve_cursor` field.
- `recordHead(id, entryId, headSha, at): boolean` — conditional on an open batch and unremoved member with an unset `head_sha`; record-once per attempt (a restack clears it via `replaceBaseAndExpectedTrees` above, after which this call succeeds again for the new attempt).
- `forEntry(entryId): number | undefined` — a plain read-only lookup (no `removed_at IS NULL` or `state = 'open'` filter) returning the batch id, if any, this entry ever belonged to — including bounced/removed members and members of closed batches. Used by `queueStatus` (Task 6) and by status/wait wherever a stable `batch_id` must survive the member's own terminal transition.

Keep `open`, `readOpen`, `listOpen`, `claimedMemberCount`, `setStack`, `setExpectedTrees`, `attachQaRun`, `attachReviewRun`, `removeMember`, `closeEmpty`, and `recordQa` signatures and semantics unchanged. Run `npm run test:file -- test/store/batches.test.ts test/store/migrations.test.ts` and report results.

### Task 3. Implement the production merge boundary (async)

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/queue/merge-boundary.ts (new)
**Covers:** S1, S2, S9

Implement `MergeBoundary` (pinned in Task 1) against the repository's local git for `mainTree()` — following `src/queue/stack-git.ts`'s pattern: `git rev-parse --verify <mainRef>^{tree}` via `execFileSync`, validating a 40–64 hex-char tree id, throwing on git failure or an invalid result (never fabricating a tree). `prMerge(member)` is `async` and delegates to the existing `src/pr/merge.ts` `prMerge(ctx, { cwd: ownerWorktree })` unchanged, awaiting its `Promise<MergeResult>` and returning the full result (including `gates`) untouched — this file only adapts the call shape (resolving the member's owner worktree from the entry) so `mergeBatch` depends on the narrow `MergeBoundary` interface instead of `Ctx`; the uncertain-vs-refused classification described in Global constraints reads `result.gates` and happens in the orchestrator (Task 7), not here. No network call beyond what `prMerge`/git already make; no new dependency. A thin smoke test may be added to `test/queue/batch-merge.test.ts` if the controller's diff review asks for one; do not create a new test file for it.

### Task 4. Push, record, and validate pre-stacked member heads

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1, Task 2
**Files:** src/queue/head-manifest.ts (new), src/queue/stack-git.ts, src/mcp/worker.ts
**Covers:** S12

This is in scope for F5 per architecture decision 1 ("prepare each remaining PR head as the recorded main base plus its earlier FIFO members plus that PR; push those heads before waiting for required checks"). It runs only from the batch path `BATCH_ENABLED` gates off; enabling batching in production still requires Task 11's S13 proof to pass first.

In `src/queue/stack-git.ts`, add two small exports used only by this task: `stackCommitAt(stackPath, baseCommit, position): string` — after F3's `buildStack` has applied all members (a sequence of `git merge --no-ff --no-edit` commits), reads the ordered, first-parent commit list between `baseCommit` and `HEAD` (`git rev-list --first-parent --reverse <baseCommit>..HEAD`) and returns the commit at `position` (1-indexed, matching member FIFO position) — this is the local commit whose tree already equals that member's `expected_tree`, since it is exactly the state `buildStack` recorded; and `pushStackHead(repo, branch, commit): void` — `git push --force origin <commit>:refs/heads/<branch>`, throwing on a rejected or failed push (a protected branch that refuses a force-push to its own PR branch is a precondition failure the orchestrator must surface, not a silent no-op).

In `src/queue/head-manifest.ts`, implement a `HeadManifest` boundary: `pushAndRecord(batch, member, stackPath, baseCommit): void` — computes the member's commit via `stackCommitAt`, verifies its tree equals the member's recorded `expected_tree` (defensive re-check against drift between stack build and push), calls `pushStackHead`, re-reads the PR's remote head via the existing `prClient(...).get(pr).head` (reused from `src/pr/github-pr.ts`, already used by `prMerge`) to confirm the push landed as the pushed SHA (catching a race or a rejected non-fast-forward push), and records it via Task 2's `store.mergeQueue.batches.recordHead`; and `validateHead(batch, member): void` — called by the orchestrator (Task 7) immediately before merging a member: reads the recorded `head_sha`, recomputes its tree (`<head_sha>^{tree}`, never comparing a commit SHA to a tree SHA directly), and fails the precondition if that tree no longer equals the member's `expected_tree`, if the member's current owner-branch head no longer equals the recorded `head_sha` (detecting a push to the PR branch after checks started), or if no head was ever recorded for the current attempt.

In `src/mcp/worker.ts`, wire `pushAndRecord` into the existing `dispatch` tool's batch branch (the section that already computes `preparedStack()`/the combined diff before dispatching `qa`), calling it once per unremoved member in FIFO position order *before* that QA dispatch — so required CI for every member can start overlapping as the architecture intends — and before any reviewer dispatch for that member. Do not touch the `pr_merge` tool registration in this task; Task 8 owns that edit to the same file, in a later wave.

Extend `createFakeDrain`'s head push/record fixture from Task 1 only if its shape needs adjusting to match this boundary's real signature; do not duplicate scripting primitives. Run `npm run test:file -- test/queue/batch-merge.test.ts test/store/batches.test.ts test/mcp/worker.test.ts`.

### Task 5. Implement survivor-only stack restack

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1, Task 2
**Files:** src/queue/batch-restack.ts (new)
**Covers:** S3, S4

F3's `buildStack` (`src/queue/stack.ts:~98`) cannot be reused as-is for F5's restack: its loop requires every one of `batch.members` (which still includes already-merged rows, since merging never calls `removeMember`) to be in state `integrating`, and its sibling `setExpectedTrees` likewise requires the complete unremoved member set. Both would reject a restack attempted after some members have genuinely merged.

Implement `restackSurvivors(store, batchId, newBaseTree, boundary: StackBoundary, lockIdentity, checkoutRoot, clock): { expectedTrees: { entry_id: number; expected_tree: string }[] }` for exactly that case: read the open batch, partition its unremoved members into already-terminal (merged/failed — left completely alone) and non-terminal survivors; `boundary.removeStack(batchId, batch.stack_worktree)` the existing stack worktree, then `boundary.prepareStack(batchId, path, newBaseTree)` to rebuild fresh at the new base (this is safe to call again for the same `batchId` once `removeStack` has run, per `stack-git.ts`'s existing `prepared`-map bookkeeping — no `stack-git.ts` change needed); apply each survivor's branch in FIFO position order exactly as `buildStack` does (reusing its `reasonFor`/dirty/conflict bounce handling — duplicate the small amount of logic needed rather than exporting internals from `stack.ts`, to avoid growing that file's own test surface); and finish by calling Task 2's `replaceBaseAndExpectedTrees` with the survivors' freshly-applied trees (this also clears their `head_sha`, so Task 4's record-once semantics apply again for the new attempt). A conflict or dirty-worktree hit during this restack bounces only that one survivor (same reason strings as `buildStack`) and retries the remaining survivors, capped at the survivor count, exactly mirroring `buildStack`'s own bounded-attempts behavior. This function does not start QA or reviewer dispatch; that is the caller's job on its next turn.

Run `npm run test:file -- test/queue/batch-merge.test.ts test/store/batches.test.ts`.

### Task 6. Extend queue status with batch and incident fields

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1, Task 2
**Files:** src/queue/ops.ts, src/queue/render.ts, src/cli/main.ts
**Covers:** S6, S10

In `queueStatus` (`src/queue/ops.ts`), add `batch_id` (stable `batch-<id>` string, via Task 2's `forEntry`) to every `QueueEntry` row that has ever belonged to a batch, including merged/failed/bounced-and-removed and closed-batch members — `forEntry` alone makes this correct for all three cases without any additional lookup. Add `batch_progress: { member_index, total, merged }` for the currently merging member of an open batch (derived from the open batch's existing members/positions), and `batch_activity` as a short human string describing restack/retest state from fields already on the batch row (QA class, stack path presence, `resolve_cursor` if set — including the `uncertain_merge` marker) — a projection of existing durable fields, not a new log. Add top-level `incident: BatchIncident | null` from `latestUnresolvedIncident()`; when non-null, set `driver: { state: "stopped", reason: "tree mismatch" }` regardless of `lock`. Keep the existing `entries`/`queue`/`lock`/`driver` envelope and both arrays' FIFO ordering unchanged otherwise.

In `src/queue/render.ts`, add a dedicated incident formatter that does **not** route tree/SHA fields through `redactQueueText`'s blanket `/\b[A-Fa-f0-9]{64}\b/g` scrub (which would destroy a full 64-character SHA-256 git object id). Export a narrower helper (e.g. `redactQueueLine`, applying only the env-token and control-character rules, not the hex-hash rule) for use on incident/`batch_id`/`merge_sha`/`expected_tree`/`actual_tree` text, while `redactQueueText` keeps its current behavior for driver transcript lines where a 64-hex string is far more likely to be an unrelated secret than a tree id. Add a regression test (in Task 1's `test/cli/queue.test.ts` additions) asserting a 64-character fixture tree id survives unredacted.

In `src/cli/main.ts`'s `queue status` text renderer (currently `driver: ${...}\n${entries.map(...)}`), render the mockups' exact frames for the non-JSON path: per-row `batch_id=batch-<id>` suffix, `(k of n)` progress for a merging batch member, and — when `incident` is set — the block `TREE MISMATCH: batch=<id> landed_pr=<pr> merge_sha=<sha>`, `expected_tree=<...>`, `actual_tree=<...>`, `DRAIN STOPPED: no further merges or automatic restack.`, `NEXT STEP: <next_step>`, with `driver: stopped (tree mismatch)` on the first line, using the new unredacted-for-ids helper. Do not add a new CLI flag; this extends the existing `--json`/text branches.

Run `npm run test:file -- test/queue/status.test.ts test/queue/ops.test.ts test/cli/queue.test.ts` and report results.

### Task 7. Implement the batch merge orchestrator

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 1, Task 2, Task 3, Task 4, Task 5, Task 6
**Files:** src/queue/batch-merge.ts (new), src/queue/queue.ts
**Covers:** S1, S2, S3, S4, S5, S7, S8, S9, S12

In `src/queue/queue.ts`, add `"merging"` to `integrating`'s legal transition targets in `LEGAL_TRANSITIONS` (`integrating: ["testing", "reviewing", "merging", "bounced", "failed"]`). Batch members never pass through the solo `reviewing` state (their approval is tracked via `review_run_id` on the batch-member row, not queue-entry state), so the orchestrator transitions a member directly from `integrating` to `merging`; this one-line addition does not change solo behavior (solo code never calls `transition(..., "merging")` from `integrating`).

Implement `async function mergeBatch(batch: MergeQueueBatch, boundaries: MergeBoundary & BatchMergeDeps): Promise<BatchMergeResult>` — no GitHub, model, or cmux call of its own; every side effect goes through `boundaries` and `store.tx`.

Preconditions, checked once before any merge, each returning `{ kind: "handoff", reason: "not_green" }` or `{ kind: "handoff", reason: "precondition" }` immediately (never thrown, matching S7/S8): QA class must be `"green"` (`"not_green"` for `real_red`/`inconclusive`); `tested_tree` must equal the last member's `expected_tree`; every remaining member must have a non-empty `expected_tree`, a recorded approval, and a validated head (Task 4's `validateHead`); `boundaries.mainTree()` must be readable.

For each unremoved member in `position` order:
1. Re-read the member, approval, head, and QA generation fresh (not from a stale snapshot). If any precondition no longer holds, return `{ kind: "handoff", reason: "precondition" }` without merging further.
2. Compare `boundaries.mainTree()` to the running batch base (the batch's `base_tree` initially, then each verified prefix). If it differs and does not equal this batch's own last verified merge tree, treat it as an external move: call Task 5's `restackSurvivors` with the new base, and return `{ kind: "handoff", reason: "external_move" }`. The caller dispatches the next F4 QA on a later call; `mergeBatch` never dispatches QA itself.
3. Otherwise, `transition(store, now, member.pr, "merging")`, then `await boundaries.prMerge(member)`.
   - Classify the result using `result.gates` (see Global constraints): if it is **uncertain** (`merged === false` with only the synthetic `"merge"` gate failing, or `merged === true` with no usable `merge_sha`), make no state-terminal change, call `store.mergeQueue.batches.setResolveCursor` with a short marker naming this member and the detection time, leave the member `merging`, and return `{ kind: "stop", reason: "uncertain_merge" }`. Never call `prMerge` again for this attempt.
   - If it is a **genuine gate refusal** (`merged === false` with at least one other failing gate, or the failing gate is `"merge"` but not alone — i.e., any certain, observed gate failure): `transition(..., "bounced", { reason: <gate detail> })`, `store.mergeQueue.batches.removeMember`, call Task 5's `restackSurvivors` on the current verified base for the remaining non-terminal members, and return `{ kind: "handoff", reason: "gate_refused" }`.
   - If `merged: true` with a usable `merge_sha`: read `boundaries.mainTree()` again.
     - If the read throws: **do not** transition the member to `merged`. Attach the `merge_sha` to the still-`merging` member via a direct `store.mergeQueue.cas(entry.id, { state: "merging" }, { state: "merging", merge_sha, updated_at: now })` (bypassing `transition`, since `"merging" → "merging"` is not a listed legal transition and this is a same-state field update), call `recordIncident` with `state: "pending_comparison"`, `actualTree: null`, leave every other unmerged member non-terminal, and return `{ kind: "stop", reason: "pending_comparison" }`. Never call `prMerge` again for this attempt.
     - If the read succeeds and matches the member's `expected_tree`: `transition(..., "merged", { merge_sha })`, advance the running base to that expected tree, and continue the loop.
     - If the read succeeds but mismatches: in one `store.tx`, `transition(..., "merged", { merge_sha })` for the landed member, `transition(..., "failed", { reason: ``batch stopped after tree mismatch; expected_tree=${member's own expected tree}; actual_tree=${observed actual tree}`` })` for every other unmerged member, `recordIncident` with `state: "confirmed_mismatch"` and the real `actualTree`, and return `{ kind: "stop", reason: "confirmed_mismatch" }`.

After the final member merges cleanly, call `store.mergeQueue.batches.closeTerminal` and return `{ kind: "closed" }`. Never call `prMerge` twice for the same member in one invocation; never invent a tree when a read is unavailable; never bypass `prMerge`'s own gates.

Run `npm run test:file -- test/queue/batch-merge.test.ts test/store/batches.test.ts test/queue/verdict.test.ts`.

### Task 8. Route batch merges through the existing worker tool

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 1, Task 2, Task 3, Task 4, Task 5, Task 6, Task 7
**Files:** src/mcp/worker.ts
**Covers:** S1, S2, S3, S4, S5, S7, S8, S9, S12

Extend the `pr_merge` tool registration (currently calling `prMerge(ctx, { cwd: entry.worktree, dryRun })` for the solo `claimedEntry` only) — a different section of this file from Task 4's edit to the `dispatch` tool's batch branch, which already landed in an earlier wave. Before the solo path, detect the lock-owning open batch the same way the `dispatch` tool already does (`ctx.store.mergeQueue.batches.listOpen()` filtered to multi-member batches whose members' worktrees are in this run's frozen `queue_child_of` snapshot — reuse that existing filtering logic rather than re-deriving it, including its `preparedStack()` validation that `batch.qa_class === "green"` et al. before calling `mergeBatch`). When such a batch exists, require `a.cwd` to resolve to the registered, allowlisted stack worktree, call `mergeBatch(batch, boundaries)` using `createMergeBoundary` (Task 3), the head-manifest boundary (Task 4) for precondition validation, the survivor-restack function (Task 5) threaded through `BatchMergeDeps`, and the store/clock already available on `ctx`.

Return the `mergeBatch` result alongside enough state for the calling skill to act: on `{ kind: "closed" }` or any `"handoff"`, return the batch/member rows so the skill knows whether to keep merging, wait for a restack/retest, or stop; on `{ kind: "stop", reason: "pending_comparison" | "confirmed_mismatch" }`, include `latestUnresolvedIncident()`; on `{ kind: "stop", reason: "uncertain_merge" }`, include the batch's `resolve_cursor` instead (there is no incident row for this case). Keep the true one-entry `pr_merge` dispatch options and behavior byte-for-byte unchanged when no open batch owns this run's worktrees.

Run `npm run test:file -- test/mcp/worker.test.ts test/queue/batch-merge.test.ts`. If the diff grows too large for one review pass, the controller may split this into Task 8a (batch detection and `mergeBatch` invocation) and Task 8b (result shaping for the three outcome families).

### Task 9. Write and run the paired width-1/width-4 replay

**Role:** dev
**Tier:** pool
**Wave:** 6
**Depends on:** Task 1, Task 7, Task 8
**Files:** test/queue/batch-replay.test.ts
**Covers:** S11

Task 1 already wrote the real S11 assertions (eight ordered FIFO entries, identical injected setup/QA/check durations, width 1 vs. width 4, serial vs. overlapping schedules, ≥3× throughput, ≤2 happy-path QA dispatches, both read from the deterministic clock, never wall time). This task wires the width-4 path to the real production pieces — `claimBatch` (existing), `buildStack` (existing), head push/record (Task 4), `mergeBatch` (Task 7), and the worker routing (Task 8) — so those assertions turn green, without weakening or rewriting them. If a gap between the injected fixtures and the real call signatures surfaces, fix the fixture in `test/helpers/fake-drain.ts` (coordinate with whoever owns Task 1's fixture surface) rather than loosening the assertions.

Run `npm run test:file -- test/queue/batch-replay.test.ts`.

After Wave 6 integrates, rerun the full setup command: `npm run test:file -- test/queue/batch-merge.test.ts test/queue/batch-replay.test.ts test/queue/driver.test.ts test/queue/verdict.test.ts test/queue/status.test.ts test/store/batches.test.ts test/mcp/worker.test.ts test/cli/queue.test.ts`, then acquire the heavy-command lease, run `npm run test:quiet` once, release the lease, and report the exact pass/failure totals to the controller.

### Task 10. Build resettable fixtures for the six UX sign-off frames

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** test/helpers/f5-signoff-fixtures.ts (new)
**Covers:** none — manual sign-off support (S14) only; no automated scenario

Implement one helper, callable from a throwaway local queue store, that seeds each of the six approved UX frames (`mockups/green-progress.txt`, `batch-merged.txt`, `external-main-move.txt`, `member-bounced.txt`, `tree-mismatch.txt`, `non-green-bisect.txt`) with the exact fixture ids and trees those mockups show, using F13's fake fixtures (no live service, GitHub, model, or cmux). Expose a `reset()` that clears and re-seeds a single named frame so a human sign-off session can step through all six without restarting the process, and a `close()` that tears down the isolated temporary directory. This is test-support code, not covered by an automated pass/fail scenario (S14 is manual); its own correctness is demonstrated by the Task 1/Task 6 `test/cli/queue.test.ts`/`test/queue/status.test.ts` assertions that already exercise the same mockups' field values — reuse those fixture literals here rather than redefining them.

### Task 11. Document the manual sign-off procedure for S13 and S14

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** .maestro/docs/features/merge-queue-batching/F5-green-merge-against-expected-trees/signoff-prep.md (new)
**Covers:** none — manual sign-off procedure (S13, S14) only; no automated scenario

Write a short procedure doc in the feature folder (plain prose and command lists, not code — kept with `dev` rather than `tech-writer` here because it lives under `.maestro/docs/features/...`, outside `docs/**`, which is the only tree `tech-writer` may write) that a human sign-off session follows before the batch-enabled release: (1) for S14, run each of Task 10's six fixtures in turn, compare `maestro merge-queue status` and `merge_queue_wait --pr <fixture-pr>` output against the matching mockup, and record pass/fail per frame; (2) for S13, the disposable-PR required-check compatibility proof — list the exact command sequence (create one disposable branch/PR, merge it, create a second disposable PR whose branch already contains that merge's local prefix tree but not its exact remote commit, and observe whether the host's required-check/branch-protection rules accept it), explicitly keeping the architecture's and QA plan's rule that **no PR is created before the user gives explicit confirmation**, and the cleanup step (delete every disposable branch/PR afterward). State plainly that a positive ancestry requirement (the host demands the exact remote commit, not just a matching tree) means batching must not be enabled as designed, and the schedule returns to the architect for redesign and a new replay — do not soften this into "proceed with a workaround." This document records the procedure only; it does not execute S13 or S14, and it does not change `qa-plan.md` or `ux.md`, which remain the approved source of the scenario text.

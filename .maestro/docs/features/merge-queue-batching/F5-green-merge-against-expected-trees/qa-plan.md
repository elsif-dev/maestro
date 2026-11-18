# QA Plan: Green merge against expected trees
**Status:** Approved
**Feature:** F5 Green merge against expected trees (#244)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@01b857789c5965551eed7485433c57142c8504a4

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
| --- | --- | --- | --- | --- | --- |
| S1 | A green, fully approved batch merges every member in FIFO order through its own `prMerge`; each member records a distinct nonempty `merge_sha`. An unapproved member, changed head or stale QA generation blocks the first merge. | F5 AC1 | automated | n | `test/queue/batch-merge.test.ts` — green FIFO merges, distinct SHAs, and precondition refusals |
| S2 | After each of k verified merges, `main` equals the corresponding expected prefix tree; the final tree equals the complete F4-tested stack tree. | F5 AC2 | automated | n | `test/queue/batch-merge.test.ts` — per-prefix comparisons and final tested-tree equality |
| S3 | An external `main` tree move before the next merge bounces nobody, restacks only unmerged members, replaces base and expected trees atomically, invalidates old QA metadata, and requires exactly one new F4 QA before another merge. Already merged members and SHAs remain intact. | F5 AC3 | automated | n | `test/queue/batch-merge.test.ts`; `test/store/batches.test.ts` — external movement restack, QA invalidation, and base/tree CAS |
| S4 | A per-PR gate refusal bounces only that PR with gate details; survivors restack on the current verified base, undergo F7 reviewer retention/recheck rules and one new F4 QA, and remain unmerged until the new QA is green. | F5 AC4 | automated | n | `test/queue/batch-merge.test.ts` — one-member refusal and survivor handoff; `test/queue/driver.test.ts` — F7 retest coordination |
| S5 | A successful remote merge followed by a tree mismatch returns `stop`: the landed PR stays `merged` with its SHA, each unmerged member fails with its own expected tree and the observed actual tree, and no later merge or restack starts. F6 propagates `stop` without processing a sibling subset. | F5 AC5 | automated | n | `test/queue/batch-merge.test.ts` — mismatch outcomes and stop; `test/queue/verdict.test.ts` — F6 does not continue sibling work |
| S6 | The mismatch incident and stopped driver survive closing/reopening the project store, including batch id, landed PR/SHA, expected/actual trees, next step, and exact per-member failure reasons. | F5 AC5 | automated | n | `test/store/batches.test.ts` — incident persistence after close/reopen; `test/queue/status.test.ts` — unresolved incident projection |
| S7 | A consumed `real_red` or `inconclusive` class never merges in F5 and hands control to F6. No duplicate QA is dispatched for F4's already stored full-stack class. | F5 AC6 | automated | n | `test/queue/batch-merge.test.ts` — non-green refusal; `test/queue/verdict.test.ts` — stored F4 class handoff |
| S8 | Missing comparison capability, incomplete expected trees, or unavailable pre-merge tree prevents any `prMerge` call. | F5 AC6 | automated | n | `test/queue/batch-merge.test.ts` — fail-closed comparison preflight |
| S9 | If the post-merge `mainTree` read fails after a known successful merge, persist `pending_comparison` with the returned SHA and null actual tree, stop work, retain unmerged members as blocking/non-terminal, and never call `prMerge` again for that attempt. | F5 AC6 | automated | n | `test/queue/batch-merge.test.ts` — post-merge read failure; `test/store/batches.test.ts` — pending incident persistence |
| S10 | A later batch cannot be claimed while any member of the active batch is non-terminal, including after a pending comparison or restart. | F5 AC7 | automated | n | `test/queue/driver.test.ts`; `test/store/batches.test.ts` — open-batch claim guard across non-terminal members |
| S11 | F13's paired eight-entry replay uses identical injected setup, QA, and per-PR check durations at width 1 and width 4; it meets at least 3× merges/hour and uses no more than two happy-path QA dispatches. Run both serial and overlapping required-check schedules; the serial result cannot substitute for the overlap result. | F5 | automated | n | `test/queue/batch-replay.test.ts` — paired eight-entry width-1/width-4 replay, serial and overlapping schedules, throughput and QA-count assertions |
| S12 | Pre-stacked member heads match their corresponding expected prefix trees, and a head change after required checks start invalidates the attempt. Production head preparation records the pushed head SHAs. | F5 | automated | n | `test/queue/batch-merge.test.ts` — pushed head/tree manifest correspondence and post-check drift refusal |
| S13 | Run the disposable-PR required-check compatibility proof against the repository's actual protection rules: an earlier GitHub merge creates a commit SHA distinct from the local prefix, then verify whether the later pre-stacked member can pass required checks and merge through the existing gates. Do not create any real PR until the user explicitly confirms this proof. If ancestry is required, stop and return the schedule for redesign and replay; do not enable batching. | F5 | manual | n | Manual: inspect repository protection rules and execute the approved disposable-PR sequence only after explicit user confirmation; record PR ids, check results and ancestry observation |
| S14 | For each of the six approved UX frames, status and wait render the matching FIFO/member results: green progress with per-member SHA, fully merged batch, external move with survivors restacking/retesting and no bounce, one refused member with survivors retesting, durable mismatch with landed SHA/failed survivors/stopped incident, and non-green handoff to bisect. Text and JSON remain selectable, preserve full ids, and agree on durable outcomes. | F5 | manual | y | Manual: compare `merge_queue_status` and relevant `merge_queue_wait` output for each seeded UX frame with its approved mockup |

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
| --- | --- | --- | --- | --- |
| S14 | `maestro merge-queue status` and `maestro merge-queue wait --pr <fixture-pr>` | Load each of the six named UX fixtures in turn; run status and wait for the fixture PR; compare FIFO order, state, merge SHA, activity, incident copy and full ids with the matching approved mockup. | none | Six local F13 fixtures named in Seed data and fixtures |

### Seed data and fixtures

Automated cases use F13's `createFakeDrain` from `test/helpers/fake-drain.ts`, scripted `prMerge` results, `mainTree` values/errors and external-main moves, deterministic clocks, injected check/QA durations, and isolated temporary project stores. Seed ordered batches of four members with base and complete prefix trees, reviewer approvals, QA class/tested tree, and head-to-tree manifests. Add variants for one gate refusal, external movement, mismatch, pre/post comparison failure, non-green QA, and a non-terminal member. Replay cases use eight ordered entries and identical injected durations for width 1 and width 4 under both serial and overlapping check schedules.

For status/wait review, seed a throwaway local queue store once per UX frame using the F13 fake fixtures and reset it between frames. The six source records are `mockups/green-progress.txt`, `mockups/batch-merged.txt`, `mockups/external-main-move.txt`, `mockups/member-bounced.txt`, `mockups/tree-mismatch.txt`, and `mockups/non-green-bisect.txt`. Keep the fixture ids and trees from those frames intact so full identifiers and copy can be compared exactly. Automated tests must not call GitHub, a model CLI, or cmux.

### Accounts

None for local status/wait fixtures. The disposable-PR compatibility proof requires an explicitly confirmed GitHub account with permission to create and delete throwaway PRs; use only disposable branches and PRs, and record no credentials in this plan.

### Flags and config

Keep batch enablement off outside the local replay/fixture configuration. F5 requires F4's green class and full tested tree, complete expected prefix trees, per-member approvals, and recorded head/tree correspondence. Replay uses the same injected setup, QA, and required-check durations at both widths. No live model, GitHub, or cmux boundary is enabled for automated scenarios.

### Services

No local service or port is required for automated tests or CLI status/wait rendering. Use the current worktree's CLI commands as the readiness URLs: `maestro merge-queue status` and `maestro merge-queue wait --pr <fixture-pr>`. The disposable-PR scenario uses the repository's configured GitHub host only after explicit user confirmation; no local port applies.

### Stubs and reset

Use F13's fake drain and injected store, clock, `prMerge`, `mainTree`, head, QA, reviewer and check-duration boundaries. Close and reopen the temporary store in persistence cases, then remove the isolated temporary directory. Reset the throwaway UX fixture store before each seeded frame. Never use a real GitHub call, model CLI or cmux session in automated tests. For S13, create no PR before explicit user confirmation and delete all disposable branches/PRs after the proof.

### Setup command

`npm run test:file -- test/queue/batch-merge.test.ts test/queue/batch-replay.test.ts test/queue/driver.test.ts test/queue/verdict.test.ts test/queue/status.test.ts test/store/batches.test.ts`

## Risk areas

- **Required-check ancestry compatibility:** equal Git trees do not guarantee that host branch protection accepts pre-stacked heads after GitHub creates a different merge commit SHA. The disposable-PR proof is a release gate and requires explicit user confirmation before creating PRs.
- **Comparison and remote/store gap:** tree reads can fail before or after a remote merge. Fail closed before merge; after a known merge persist `pending_comparison`, retain its SHA, stop, and do not retry `prMerge`.
- **Expected-tree and head freshness:** every member head must match its expected prefix tree, and head/QA generation must remain valid through each merge. External movement must atomically replace base/trees and invalidate old QA.
- **Terminal outcome correctness:** a landed mismatch remains merged; survivors fail with their individual expected trees and the actual tree. Gate refusal affects only its PR. F6 must propagate `stop` without starting sibling work.
- **Durability and queue blocking:** mismatch evidence must remain visible after store reopen and batch closure; pending/non-terminal members block later claims.
- **Replay validity:** width 1 and width 4 must use identical injected durations, and both serial and overlapping schedules must be exercised. Verify the 3× throughput target and the two-QA happy-path cap.
- **Operator output consistency:** all six UX frames must agree across status and wait, retain FIFO order and full identifiers, and render an incident even after the active lock is gone.

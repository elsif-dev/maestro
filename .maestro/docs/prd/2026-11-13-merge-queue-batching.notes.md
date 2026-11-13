# Merge queue batching — PRD discovery notes

Source: approved concept `.maestro/runs/ideas/2026-11-13-merge-queue-batching.md` from `maestro:idea`; interview decisions supplied in the brief. Codebase observations were checked against this worktree. The requested GitHub issue #201 could not be retrieved: `gh issue view 201` failed to connect to `api.github.com`. Prior PRDs were read at commit `2310904`.

## Concept (from maestro:idea)
**Pitch:** The merge queue tests the next N queued PRs together on top of main with one full-suite qa, merges them all when green, and bisects only on a real red, so a 20-deep queue drains in about 90 minutes and every owner can see their PR's ETA.

### Problem
The queue drains one PR at a time, at about 18 minutes each (merge main, roughly 8 minutes of full-suite qa, the reviewer in parallel since #202, then pr_merge and the CI wait). That's about 3 merges an hour, while about 7 arrive per hour with 30 controllers running. On sagaly-ex the average time from enqueue to merge was 10.4h on 2026-11-09 and 6.8h on 2026-11-10, with up to 22 entries queued. Controllers count "done" as merged, so they sit idle or hold worktrees for hours.

Measured failure profile (read-only, from the queue stores):
- sagaly-ex: 198 merged, 25 bounced or failed. Only **1** was a real test failure (PR #283, 2 of 1737 tests). The rest were infra: read-only qa sandbox (7), leases.db version skew (12), the pr_watch fix-round cap (2), and stale deps or a dirty worktree (2+).
- maestro: 69 merged, 9 not merged, and none of those 9 were real test failures. They were inconclusive qa (3), a stray `.mcp.json` (2), the fix-round cap (2), a stale MCP (1) and a qa dispatch failure (1).

So combined-tree batches will almost always be green, and the main threat to a batch is an inconclusive or infra qa failure, not a culprit PR.

### Who it's for
- Feature controllers that enqueue PRs and wait on `merge_queue_wait`. They want to be merged sooner and to know when.
- The coordinator or human watching the queue, who wants it drained and its depth and ETA visible.
- Both deep queues (sagaly-ex, 20+ entries, 30 controllers) and short ones (maestro): N adapts to depth and falls back to solo merges when the queue is short.

### The idea
**Optimistic batch.** The drain takes up to N queued entries in FIFO order (N configurable, default 4, capped at the queue depth; a depth of 1 is today's solo path). It stacks them onto current main in that order and runs one setup and one full-suite qa on the combined tree under one merge-queue-priority CPU lease. Per-PR reviewer runs go in parallel with it.
- **Green:** merge all N in FIFO order. Main's final tree equals the tree that was tested.
- **Real red** (qa reports actual test failures): bisect by splitting the batch and retesting the halves. Bounce only the culprit, with the evidence, and merge the innocent PRs.
- **Inconclusive or infra failure** (qa couldn't run, sandbox or lease error, no totals): retry the batch once, never bisect and never bounce anyone for it. If it's still inconclusive, fail the batch with the infra reason, as today's `failed` state does.
- A reviewer finding bounces only that PR. The batch is retested without it, or the rest are merged if the tested tree is unaffected; design decides which.

### What makes it remarkable
**A drain-time ETA.** A 20-deep queue drains in about 90 minutes instead of 6 hours, and `merge_queue_status` and `merge_queue_wait` show each PR's batch, its position and an estimated merge time, so an owner knows when they'll be done.

### Smallest valuable version
- A config knob for the batch size N (default 4), with adaptive sizing of min(N, queue depth). Depth 1 runs exactly as today.
- FIFO stacking onto main, one qa run and one lease per batch, per-PR reviewers in parallel.
- Green merges all in order. Real red bisects and bounces only the culprit. Inconclusive retries once without bisecting.
- Status and wait show the batch membership and ETA for each entry.
- Per-entry outcomes stay in the existing contract (merged with `merge_sha`, bounced, failed or dequeued), so `merge_queue_wait` callers don't change.

### Outcomes
1. With a queue of 8+ mostly-green entries, merges per hour rise by about N× against the solo drain (target: at least 3× at N=4), with no more full-suite runs than batches plus bisect retests.
2. Bisect bounces only the culprit: no PR is bounced for another PR's failure or for an infra or inconclusive qa result.
3. Every merged batch leaves main at the exact tree that qa tested.
4. With a queue depth of 1, behaviour and timing match today's drain.
5. Each queued entry shows a batch id and an ETA in status and wait.

### Not doing
- A speculative train that tests batch k+1 while batch k is still in CI or merging.
- Folding a batch into one combined PR or merge commit; each PR still merges on its own.
- Skipping queue qa because the controller already ran the suite.
- Changing reviewer semantics, the pr_merge gates or the lease broker's schema.

### Directions considered
- Speculative train (bold): more throughput, but rollback and cascading invalidation are costly, and an optimistic batch already gets most of the win at a 0.5% failure rate.
- Trusting the controller's green (1/10th scope): the cheapest option, but it weakens the guarantee that main equals the tested tree, and it doesn't help when main moves under the PR.
- One merge per batch (wild): fewest CI waits, but it loses per-PR merge commits and per-PR gate and sign-off semantics.

### Risks
1. **Inconclusive qa sinks N PRs at once.** Infra failures are the dominant failure mode, so the retry-once and no-bisect rule, and a clear red/inconclusive classification, are critical.
2. **Tested tree vs merged tree.** Merging N PRs one by one through pr_merge, each with its own CI and required checks, must leave main equal to the tested stack. That may mean pushing each PR branch as main plus its FIFO prefix. The CI wait per PR may then dominate the drain time and cap the gain.
3. **Bisect and lease cost on red, and drain deadlines.** Bisect retests stretch a drain past its run deadline and hold the merge-queue lease longer. Continuation runs must resume a batch or bisect mid-way.

### Settled vs. open for P1
**Settled:** The goal is drain throughput. It covers both deep and short queues with adaptive N and a solo fallback. The direction is an optimistic batch, not a speculative train, a combined merge, or skipping qa. Bisect runs only on a real red; inconclusive qa retries once and never bisects. Per-PR outcomes and the `merge_queue_wait` contract are unchanged. The remarkable feature is the per-PR ETA in status and wait. Builds on #202 (parallel qa and reviewer) and the CPU lease broker (one lease per batch).
**Open:** the default N and the adaptive rule beyond min(N, depth). Whether PRs labelled for solo merge (such as table-dropping migrations) are excluded from batches. Whether docs-only PRs skip qa and ride along. How a reviewer bounce mid-batch is handled (retest or merge the rest). How CI waits are pipelined across a green batch's merges. How the ETA is computed (from historical per-step timings?). Recovering a batch or bisect across a continuation run.

## Interview answers (2026-11-13)

- **Batch size:** fixed cap; batch size is `min(merge_queue batch size knob, queue depth)`, default 4. Depth 1 runs today's solo path. No adaptive growth or shrink-after-red in v1.
- **Exclusions:** a solo label (for example, `merge-queue:solo`) keeps a PR out of batches and runs it alone. Docs-only PRs batch like any other; there is no QA skip or ride-along.
- **Reviewer bounce mid-batch:** remove the bounced PR, then rerun QA on the remaining stack. This preserves the invariant that main equals a tested tree.
- **ETA:** rolling median of recent batch durations from the queue store, multiplied by the number of batches ahead of the PR. Fall back to a configured default when there is no history.
- **CI waits across green merges:** the PRD will state the outcome—at least 3× merges per hour at N=4 and main equal to the tested tree—and leave the mechanism to HLD. One candidate is pre-pushing each PR as main plus its FIFO prefix so CI runs in parallel.
- **Continuation recovery:** resuming a batch or bisect mid-way is a requirement; HLD chooses the recovery mechanism.

## Problem

**Problem statement:** FIFO, one-at-a-time integration means each queued PR incurs its own full-suite QA and sequential merge/check wait. When arrival rate exceeds drain rate, queued controllers remain blocked and queue age grows. The product question is whether testing compatible FIFO prefixes together can raise sustainable merge throughput while preserving per-PR review and gate semantics and ensuring the resulting main tree is the tested tree.

The approved concept reports roughly 18 minutes per current entry, about 3 merges/hour versus about 7 arrivals/hour, queue-store outcomes and enqueue-to-merge times. Treat these as **source claims from the concept**, not independently verified measurements: issue #201 was unreachable from this environment and the underlying queue stores were not supplied. Repo code confirms a solo processing procedure; it cannot establish the operational rates or causality.

## Users and needs

- **Feature controllers enqueueing and waiting:** need shorter enqueue-to-merge time and a credible per-entry ETA; they depend on terminal outcomes and may dispute batching if their entry waits behind unrelated or excluded work.
- **Queue operator / coordinator:** needs FIFO progress, queue depth and ETA visibility, predictable recovery after timeouts, and evidence that throughput improved without corrupting merge guarantees.
- **PR reviewers and QA:** need review semantics to remain per PR, QA to distinguish a real test red from inability to run, and no blame assigned to innocent PRs in a failing batch.
- **Maintainers:** need a migration-safe design that retains the existing `merge_queue_wait` outcome contract and lease-store compatibility.

## Recommendation and evidence

Proceed to HLD for a bounded FIFO batch with a fixed cap of four, solo handling for labeled PRs, and re-QA after reviewer removal. The approved concept provides directional motivation and reported low real-test-failure counts, but those counts are not independently verified here. Local code shows the current flow claims and tests one queue head at a time, and stores only per-entry outcomes. This supports exploring batching; it does not establish the 3× target or the concept's 90-minute estimate. Treat both as targets to measure in a representative queue.

| Alternative | Evidence / trade-off | Assessment |
|---|---|---|
| Fixed-cap FIFO optimistic batches | The concept reports low real test-red frequency; user decisions settle cap 4 and single-PR fallback. Requires batch-aware QA, isolation, and recovery. | Recommended for HLD; prove tested-tree/merge equivalence and quantify throughput. |
| Keep solo processing | Current behavior and outcome contract are well understood, but each entry pays its own QA and CI wait. | Safe fallback; does not address the stated arrival/drain gap. |
| Speculative train | Concept identifies higher throughput potential but rollback and cascading invalidation costs. | Defer; broader invalidation and rollback problem. |
| Trust controller QA / skip queue QA | Concept says this weakens assurance when main changes; user explicitly says docs-only entries still receive ordinary batch QA. | Out of scope. |
| One combined PR per batch | Avoids repeated merge waits but loses per-PR merge commits and gate/sign-off semantics. | Out of scope. |

**Assumptions to test:** batch QA cost is close to solo QA cost; CI can validate sequential FIFO-prefix merges in parallel without allowing untested main; queue history is sufficient for stable ETA medians; and solo-label prevalence does not materially starve the rest of the queue. Measure actual merges/hour, queue age, QA runs per merged PR, batch red/inconclusive/reviewer removal rates, and tested-tree equality.

## Codebase facts (explorer run 20261113T174217-explorer-ddf8ed)

- The worker procedure claims the FIFO head and directs `queued` → `integrating` → `testing` → `reviewing` → `merging` (`plugin/skills/merge-queue/SKILL.md:8,13-18`). The state transitions include `bounced`, `failed`, `merged` and `dequeued` (`src/queue/queue.ts:12-24`); `claimNext` selects the first queued entry (`src/queue/queue.ts:62-70`).
- QA red versus inconclusive is determined from QA report prose by the worker instructions; there is no structured inconclusive queue/QA state. This is a gap batching must close before deciding whether to bisect or retry (`plugin/skills/merge-queue/SKILL.md:13-15`, `src/queue/queue.ts:12-24`).
- The `merge_queue` table is introduced at migration 2026-10-21 (`src/store/migrations.ts:252-275`) and `merge_sha` is appended in migration 2026-10-23 (`src/store/migrations.ts:315-328`).
- `merge_queue_wait` returns merged with `merge_sha`, bounced with reason, failed with reason, dequeued, or pending with state and position (`src/queue/ops.ts:119-150`). Preserve this contract.
- Queue drain dispatch uses a 120-minute timeout (`src/queue/driver.ts:323-325`); timeout detection identifies the active entry (`src/queue/driver.ts:417-420`), then continuation dispatch follows (`src/queue/driver.ts:443-448`). The recovery logic requeues in-flight work; a batch-aware implementation must persist enough state to resume a batch or bisect safely.
- The drain dispatch call does not pass `leasePriority` (`src/queue/driver.ts:323-325`); launch defaults omitted priority to `ROUTINE_LEASE_PRIORITY` (`src/dispatch/launch.ts:631`). Thus QA child runs use routine priority 0, a gap against the one-lease-per-batch / merge-queue-priority goal.
- `pr_merge` returns a merge result and uses the checked head SHA in its merge request (`src/pr/merge.ts:13,58-66`); queue storage records `merge_sha` (`src/queue/ops.ts:95-100`). The current flow has no explicit post-merge assertion that main equals the batch's `tested_tree` (`plugin/skills/merge-queue/SKILL.md:17-18`).
- No batching or ETA configuration knobs or queue-history table were found. Command samples in the store include wall time (`wallMs`, `src/store/store.ts:142`), but they are not merge-batch duration history.
- Queue label definitions include only `merge-queue` and `merge-queue:on-deck` (`src/queue/labels.ts:4-9`); the proposed solo label does not exist yet.

## Constraints and non-goals

From the concept's “Not doing” list: no speculative next batch while the current batch awaits CI or merges; no combined PR/merge commit; no skipping queue QA based on controller tests; no change to reviewer semantics, `pr_merge` gates, or lease broker schema. Preserve per-entry outcomes and the `merge_queue_wait` contract.

Repository constraints: migrations are append-only; source must remain erasable TypeScript; no new runtime dependencies; never bump the `leases.db` major from a branch; and do not change the existing `merge_queue_wait` contract. These are implementation constraints, not evidence that any particular batching mechanism is safe.

## Open for design

- Define durable batch membership, FIFO claim semantics, and how a solo-labeled head interacts with batches behind it.
- Define structured QA result classification for green, real test red, and inconclusive/infra outcomes; identify what evidence permits bisect and what an inconclusive retry does.
- Define bisect state/progress persistence and continuation recovery at every interruption point, including QA in flight, bisect between halves, and after reviewer removal.
- Determine how to implement one lease per batch and assign merge-queue priority to the QA workload, given current dispatch defaults to routine priority.
- Prove each per-PR merge and CI wait can complete while guaranteeing main is exactly the tested FIFO-prefix tree. Evaluate the proposed prefix pre-push mechanism and explicitly handle a changed/stale base or merge refusal.
- Specify storage for batch duration history and retention; define ETA calculation precisely (including whether “batches ahead” includes the current partially processed batch), update cadence, and configured fallback.
- Specify how status and wait expose batch id, membership, position, and ETA without altering terminal outcomes or breaking existing wait callers.
- Establish throughput and safety acceptance measurements, sample size, and behavior when observed throughput falls short of the 3× target.
- Validate source claims against issue #201 and queue-store data when network/source access is available; none of the concept's operational numbers were independently confirmed during this discovery pass.

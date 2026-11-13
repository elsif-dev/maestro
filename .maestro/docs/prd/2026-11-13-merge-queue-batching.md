# Merge queue batching
**Status:** Approved
**Source issue:** #201

**Amended (2026-11-13):** Review round 1. The only qa-tested tree is the full stack; prefix trees are expected trees derived from it. The old F3 is split into membership (F3) and the stack qa (F4). `merge_queue.batch_size` is at most 8. **Amended (2026-11-13, round 2):** The first build whose effective window exceeds 1 contains F3, F4, F5, F6, F7, F8, and F11. A red that does not isolate fails the whole stack after one confirming retest. `resolve` returns `stop` to its caller.

## Problem

The merge queue claims one FIFO entry at a time (`claimNext` in `src/queue/queue.ts`) and walks it through `integrating` → `testing` → `reviewing` → `merging` (`plugin/skills/merge-queue/SKILL.md`). Each entry pays its own full-suite qa and its own `pr_merge` check wait. The approved concept for #201 reports about 18 minutes per entry, about 3 merges an hour against about 7 arrivals an hour with 30 controllers, and enqueue-to-merge times of 10.4h (2026-11-09) and 6.8h (2026-11-10) on sagaly-ex with up to 22 entries waiting. Those rates are source claims from the approved concept. This draft could not re-read issue #201 (the tracker rate-limited the lookup) and did not re-measure the queue stores, so the claims are the motivation, not a verified baseline.

The same concept reports that real test failures are rare. On sagaly-ex, 1 of 25 non-merges was a real test failure; the rest were infra (read-only qa sandbox, `leases.db` version skew, the fix-round cap, stale deps, a dirty worktree). On maestro, none of 9 non-merges was a real test failure. Combined-tree batches should usually be green. The failure mode that can take several PRs down together is an inconclusive or infra qa result, which today is judged from qa prose. There is no stored verdict class (`src/queue/queue.ts` states are only the entry lifecycle).

`merge_queue_wait` already returns a durable per-PR outcome (`src/queue/ops.ts`): `merged` with `merge_sha`, `bounced` with `reason` and `next_step`, `failed` with `reason`, `dequeued`, or `pending` with `state` and `position`. Owners block on that result. A batch has to finish each member through that same contract and show, while the entry is still queued, which batch it is in and when it is expected to merge.

The child `dispatch` and `wait` tools are built for one claimed entry. `claimedEntry` returns a single entry in `integrating`, `testing`, `reviewing`, or `merging`, and `entryCwd` refuses any cwd other than that entry's owner worktree (`src/mcp/worker.ts`). `wait` refuses a run id whose `queue_child_of` tag is not the current queue run. `resetActive` (`src/queue/queue.ts`) requeues every active entry, and both ordinary run conclusion (`queueDriverConclude` in `src/queue/ops.ts`) and driver replacement or stall (`src/queue/driver.ts`) call it. A batch that used those paths unchanged would either be unable to test a combined stack or would lose the batch at the first run boundary.

**Amended (2026-11-13):** The product question is whether testing one FIFO stack with one qa, then merging each PR on its own, can raise merges per hour while the final `main` tree equals that qa-tested stack and each merged prefix equals the expected tree derived from it.

## Who it serves

- **Feature controllers that enqueue and call `merge_queue_wait`.** They need a shorter enqueue-to-merge time, a batch id and an ETA while they wait, and the same terminal outcomes they branch on today.
- **Queue operators and the human watching the queue.** They need the depth to drain, each entry's batch and ETA visible in `merge_queue_status`, and a continuation that resumes a batch or a bisect instead of dropping it.
- **Reviewers and QA.** Review stays per PR. QA must separate a real test failure from a run that produced no result, and a batch must not blame an innocent PR for a neighbor's failure or for infra.
- **Maintainers.** Batch membership, verdicts, and duration history have to land in append-only project-store migrations. `leases.db` stays as it is. Existing config files must still load. Tests for these rules must run without GitHub and without a model CLI.

## Outcomes

1. **Amended (2026-11-13):** On a paired replay of at least 8 mostly-green entries (no real-red qa, no inconclusive qa, no reviewer rejection, no `merge-queue:solo` label) with the batch size set to 4, merges per hour are at least 3× the solo arm, and full-suite qa dispatches are at most the number of batches plus any bisect retests. For this happy path that is two qa dispatches, not eight. The protocol is under Measurement for Outcome 1 and does not merge a real PR twice. The concept's 18-minute and 3-per-hour figures stay unverified source claims.
2. A PR is bounced only for its own real test failure, its own reviewer findings, its own non-trivial stack conflict, its own dirty worktree, or its own `pr_merge` gate refusal. It is not bounced because another member failed, and it is not bounced because qa was inconclusive or hit infra. Those cases use `failed` with the reason, or they merge, as the sub-features specify.
3. **Amended (2026-11-13):** Qa runs on the full stack only. After a batch that merges completely, `main`'s tree equals that qa-tested tree. Each shorter FIFO prefix has an expected tree derived from the same stack (the tree of the recorded base plus the first k members in stack order). Those prefix trees are not separately qa-tested. HLD may add further prefix checks. After every member merge, the drain compares `main`'s resulting tree with that member's expected tree. A mismatch stops the batch, fails closed, and is surfaced to the operator (F5). Tree means the git tree, not the commit id: each PR still gets its own merge commit.
4. A queue of depth 1 uses today's solo sequence: one integration, one qa, one reviewer in parallel with that qa, one `pr_merge`. It adds no second dispatched run and no extra CI wait. A `merge-queue:solo` PR is processed by that same sequence even when other PRs are queued behind it.
5. Every non-terminal entry shows a batch id, its queue position, and an ETA in `merge_queue_status` and on the `pending` result of `merge_queue_wait`. Terminal `merge_queue_wait` results stay `merged` with `merge_sha`, `bounced` with `reason` and `next_step`, `failed` with `reason`, and `dequeued`.

The five-controller guidance, reviewer verdict rules, and `pr_merge` gates are unchanged. Outcome 1 is the throughput target; missing it on the replay means this PRD's goal was not met.

### Measurement for Outcome 1

**Amended (2026-11-13):** The gate is a paired replay, not a second merge of live PRs. F13 supplies the fakes. Both arms use the same eight entries and the same injected durations. The solo arm forces the effective window to 1. The batch arm sets `merge_queue.batch_size` to 4. Merges per hour is `8 / elapsed_hours` on each arm. Elapsed time is the sum of injected intervals, not the test's wall clock:

- Each full-suite qa dispatch adds its injected qa duration once.
- Setup adds its injected duration once per qa dispatch whose injected diff touches a lockfile or manifest on the skill's list, and adds zero otherwise. Setup is part of elapsed time and is not an extra full-suite dispatch.
- Each member that merges adds its injected CI/check wait. The fixture runs two schedules with the same per-PR wait: serial (the waits add) and the schedule HLD actually selects (overlapping waits add the overlapping span once). Outcome 1 is met when the HLD schedule is at least 3× the solo arm. A serial schedule that misses 3× does not waive the outcome; it shows that schedule is not enough.
- The CI duration stands in for the checks gate in `src/pr/gates.ts`. The replay does not call GitHub and does not start a model CLI.

A live observation, over a window operators choose, records real merges per hour, qa dispatches, setups, and CI waits from the queue store. It does not re-merge those PRs. It is reported beside the replay and is not a second acceptance gate.

### Terms

- **Totals.** A qa result includes totals when it carries finite integers `tests_run ≥ 0` and `failures ≥ 0`. `green` means totals are present and `failures` is 0. `real_red` means totals are present and `failures ≥ 1`, and the result names that many failures. A missing integer, a dispatch error, a lease or sandbox error, or a timeout with no result is `inconclusive`. Tests pass this structure in. A real qa role's prose, if any remains, is mapped onto this structure before the class is stored. The criteria do not depend on prose wording.
- **Non-trivial conflict.** The skill's rule (`plugin/skills/merge-queue/SKILL.md`): trivial conflicts are lockfiles regenerated by the package manager, pure appends on both sides of an append-only list, import-list unions, and docs ordering. Anything else, including uncertainty, is non-trivial. Tests inject `clean`, `trivial`, or `non_trivial` plus paths. They do not run a real merge on GitHub.
- **Batch base.** Before any member of the batch has merged, the batch base is the `main` tree recorded when the stack was built. After the first k members have merged and each of those merges matched its expected prefix tree, the batch base is that k-prefix expected tree, which is also current `main`. An external move is a `main` tree that differs from the batch base and was not produced by this batch's last verified merge.
- **Expected prefix tree.** When a stack is built, the drain records the git tree after each member is applied, for k = 1..n, on that stack's base. The k = n tree is the one qa tests. The k < n trees are derived from that same stack. They are not a second full-suite.

### Batch-enabled release

**Amended (2026-11-13, round 2):** The effective window stays 1 until one build contains F3, F4, F5, F6, F7, F8, and F11 together. F10, F12, and F13 are in that build because F1, F2, and F3 depend on them. F2 stores and validates `merge_queue.batch_size`, and the live drain keeps calling today's one-entry `claimNext` until that build. There is no runtime switch that turns a partial build's window up, and there is no batching release that omits bisect (F6), reviewer removal (F7), or recovery (F8).

## Sub-features

| Id | Sub-feature | Epic | Serves | Depends on | Issue |
| --- | --- | --- | --- | --- | --- |
| F1 | Structured qa verdict | Verdicts | Feature controllers; reviewers and QA | F10, F13 | #240 |
| F2 | Batch size and solo fallback | Formation | Maintainers; feature controllers | F12 | #241 |
| F3 | Durable batch membership | Drain | Feature controllers; queue operators | F2, F10, F13 | #242 |
| F4 | Combined-stack qa | Drain | Feature controllers; queue operators | F1, F3 | #243 |
| F5 | Green merge against expected trees | Drain | Feature controllers; queue operators | F3, F4 | #244 |
| F6 | Bisect only a real red | Isolation | Feature controllers; reviewers and QA | F1, F4, F5 | #245 |
| F7 | Reviewer bounce retests the rest | Isolation | Feature controllers; reviewers and QA | F4, F5 | #246 |
| F8 | Resume a batch across runs | Drain | Queue operators; feature controllers | F3, F4, F5, F6, F7 | #247 |
| F9 | Batch ETA in status and wait | Visibility | Feature controllers; queue operators | F2, F3, F5, F12 | #248 |
| F10 | Append-only batch migration | Supporting | Maintainers | — | #237 |
| F11 | Merge-queue skill update | Supporting | Queue operators; maintainers | F1, F4, F5, F6, F7, F8 | #249 |
| F12 | Batch config schema and setup docs | Supporting | Maintainers | — | #238 |
| F13 | Queue test fakes | Supporting | Maintainers | — | #239 |
| F14 | Solo label docs | Supporting | Maintainers; feature controllers | F2 | #250 |

Tests for every criterion use F13. None of them call GitHub or a model CLI.

### F1. Structured qa verdict

As a reviewer or queue operator, I want queue qa to record green, real red, or inconclusive, so a solo PR is bounced only when the suite actually failed.

**Amended (2026-11-13):** Totals are the structured counts in Terms. A multi-member batch stores the class and does not apply the solo bounce.

- Given a queue qa result with totals and `failures` 0, When the verdict is recorded, Then the stored class is `green`.
- Given a solo entry (a window of one) whose qa result has totals and `failures ≥ 1`, When the verdict is recorded, Then the stored class is `real_red` and that entry is `bounced` with the failure count and names.
- Given a solo entry whose qa result is inconclusive, When the verdict is recorded, Then the stored class is `inconclusive` and that entry is `failed` with the infra reason, not `bounced`.
- Given the same three result shapes on a multi-member batch, When the verdict is recorded, Then the batch stores the same class and does not bounce or fail every member from this rule. F6 decides retry, bisect, bounce, or fail.
- Given a dirty owner worktree, a non-trivial conflict, a reviewer rejection, or a `pr_merge` gate refusal, When that check fails on the solo path, Then the entry is still `bounced` under today's rule. Those are not qa verdict classes.
- Given the solo path, When F1 is tested, Then the test injects the structured qa result through F13 and asserts the stored class and the entry state. The class is stored by F10's migration.

### F2. Batch size and solo fallback

As a maintainer, I want a fixed batch-size cap and a solo label, so a one-deep queue and a migration PR keep today's one-PR drain, and a config value cannot by itself start a multi-PR claim.

**Amended (2026-11-13):** The v1 maximum is 8. Until the batch-enabled release, the effective window is 1 no matter what the knob says.

- Given project config omits `merge_queue`, When the config loads, Then `merge_queue.batch_size` is 4 and `merge_queue.eta_fallback_s` is 1080. Both are integers. `batch_size` below 1 or above 8 is a config error. `eta_fallback_s` below 1 is a config error. The config document version stays 1, and a file that omits `merge_queue` still loads.
- Given the knob is N (1 through 8) and the queued FIFO prefix contains no `merge-queue:solo` label, When the batch-enabled release computes the next window, Then its length is min(N, the number of queued entries in that prefix). There is no growth past N and no shrink after a red.
- Given a build that does not contain F3, F4, F5, F6, F7, F8, and F11 together, When `batch_size` is 4 or 8 and more than one PR is queued, Then the drain still claims exactly one entry through today's `claimNext`. The stored knob does not change the claim.
- Given a PR carries the label `merge-queue:solo`, When the batch-enabled release computes the window, Then that PR is a window of one and is never a member of a multi-PR batch. The queue reads the label and does not add or remove it. `mirror` and `reconcile` in `src/queue/labels.ts` continue to manage only `merge-queue` and `merge-queue:on-deck`.
- Given the FIFO head is batchable and a later entry is `merge-queue:solo`, When the window is computed in the batch-enabled release, Then the window stops before the solo PR. Entries behind the solo are not pulled forward.
- Given the effective window length is 1, including a queue of depth 1, a solo head, and any build outside the batch-enabled release, When the drain runs, Then it follows today's solo procedure and timing from Outcome 4.
- Given a docs-only PR with no solo label, When the window is computed in the batch-enabled release, Then it is eligible for a batch like any other PR. There is no qa skip and no ride-along.

### F3. Durable batch membership

As a queue operator, I want the next FIFO window stored as one batch that survives a restart, so later slices can test and merge those members without claiming them one by one.

**Amended (2026-11-13):** This slice is only membership, the stack worktree, and conflict handling. Qa dispatch is F4. Merging is F5. Recovery is F8. Shipping F3 alone does not raise the effective window; that wait is F2's rule.

- Given the batch-enabled release and a computed window longer than 1, When the drain claims it, Then one transaction stores one new batch id, the members in FIFO order, and the recorded base tree. Membership survives a process restart and a reopened project store (F13 restarts the store and reads the same batch). No later batch is claimed while this one has a non-terminal member.
- Given the batch is claimed, When it is stacked, Then one stack worktree holds current `main` plus the members in FIFO order. The stack worktree path is stored on the batch and is allowlisted for the queue run. No combined PR is opened and no combined merge commit is created. Expected prefix trees for this stack are recorded as in Terms.
- Given a member is dirty or the injected stack result is `non_trivial`, When the stack is built, Then that PR is `bounced` with the dirty-worktree or conflict-path reason and is dropped from the batch. The remaining members are restacked, and their expected trees are recorded again. Trivial injected results stay in the stack.
- Given this slice has stored the batch, When the drain looks for the next action, Then it does not dispatch qa, does not call `pr_merge`, and does not mark any member `merged`. A test asserts those calls did not happen on the F13 fakes.

### F4. Combined-stack qa

As a feature controller, I want the claimed batch tested with one full-suite qa under one merge-queue-priority lease, with one reviewer per PR, so compatible PRs share a single suite run.

**Amended (2026-11-13):** Batch-scoped dispatch is required. Today's child tool cannot do this: it accepts only one claimed entry's owner worktree as cwd.

- Given a claimed batch with a stack worktree, When qa is dispatched, Then the queue worker accepts that stack worktree as the qa cwd even though more than one member is in a claimed state. The dispatch is one `qa` run with `test: true` for the whole stack, and `setup: true` only when the injected combined diff from the recorded base touches a lockfile or manifest on the skill's list. That run is the only full-suite dispatch for this attempt.
- Given that qa run requests a CPU lease, When the lease is granted, Then its priority is merge-queue priority 1, and that attempt holds no second lease. The new batch dispatch sets this priority the way the current child `dispatch` does (`src/mcp/worker.ts`). The drain's dispatch of the `merge-queue` role (`src/queue/driver.ts`) keeps omitting `leasePriority`. That role stays unleasable. `leases.db` schema and major version do not change.
- Given the batch qa is in flight, When reviewers run, Then each member gets one `reviewer` dispatch with cwd equal to that member's owner worktree, in parallel with the one qa, with today's reviewer brief. Reviewers stay read-only and take no lease. `wait` and `stop` accept the qa id and those reviewer ids for this batch.
- Given the qa result arrives through the F13 fake, When it is stored, Then the batch stores F1's class and the tested tree id, which is the k = n expected tree of this stack. This slice does not merge members and does not apply F1's solo bounce or fail to every member.
- Given a test drives this slice, When it asserts dispatch cwd, lease priority, and the stored class, Then it uses F13's dispatch, qa, reviewer, and lease fakes and does not start a model CLI.

### F5. Green merge against expected trees

As a feature controller, I want a green batch merged in FIFO order through the existing per-PR gates, so `main` ends on the qa-tested tree, each prefix matches the expected tree derived from that stack, and a bad merge stops in a defined way.

HLD chooses how CI runs across the member merges. One candidate is to push each PR as `main` plus its FIFO prefix so the required checks overlap, then merge in order. The replay in Outcome 1 is what proves a schedule meets the 3× target. `pr_merge` today merges through GitHub's merge method after the head check (`src/pr/merge.ts`) and does not compare the resulting tree (`src/pr/gates.ts`). This slice adds that comparison on an injectable boundary.

**Amended (2026-11-13):** Three separate outcomes replace the old combined "retest without the refused PR" rule. **Amended (2026-11-13, round 2):** Bisect and reviewer removal are in the batch-enabled release, so this slice does not keep a second path for a build that omits them. A tree mismatch returns `stop` to F6.

- Given a batch whose qa class is `green` and every remaining member's reviewer approved, When the drain merges it, Then it merges those PRs in FIFO order, each through the injectable `pr_merge`, each with its own merge commit and `merge_sha`. Reviewer rules and gate names are unchanged. The test supplies the gate results and the `main` tree after each merge.
- Given the first k members have merged and `main` has not moved except by those verified merges, When the tree is compared, Then `main`'s tree equals the expected k-prefix tree derived from the qa-tested stack. After the last member, `main`'s tree equals the qa-tested full stack.
- Given `main`'s tree differs from the batch base before the next merge, and this batch did not just record a verified merge, When the drain notices the external move, Then it bounces nobody. It restacks every still-unmerged member onto the new `main`, records a new base and new expected trees, and runs one new qa (F4) before any further merge. Already-merged members stay `merged`.
- Given `pr_merge` refuses one PR because that PR's own gates failed, When the refusal is recorded, Then that PR is `bounced` with the gate detail. No other member is bounced. The remaining unmerged members are restacked on the current batch base and retested under F7.
- Given `pr_merge` reports success and the injected `main` tree differs from that member's expected prefix tree, When the comparison runs, Then the drain returns `stop` to F6. The landed PR is `merged` with its `merge_sha` because the remote merge happened. Every not-yet-merged member is `failed` with the expected tree id and the actual tree id. Status shows an operator-visible mismatch naming the batch id, the expected tree, and the actual tree. The drain does not merge further and does not restack automatically.
- Given the consumed class is `real_red` or `inconclusive`, When F5 would merge that stack, Then it does not merge and F6 runs. Given the mechanism cannot produce the post-merge tree comparison, When the batch is green, Then it does not merge.
- Given the batch has a non-terminal member, When the drain looks for more work, Then it does not start a later batch. Testing the next batch while this one is still merging is out of scope.

### F6. Bisect only a real red

As a feature controller in a batch, I want a deterministic isolation procedure, so a fake qa map tells me exactly which member merges, which one is bounced, and which one fails closed.

**Amended (2026-11-13):** The procedure below is the whole isolation behavior. Each qa key is the ordered member list plus the base id. F13 returns the class for that key. The procedure does not inspect a real suite. **Amended (2026-11-13, round 2):** The first call consumes F4's stored class and does not dispatch a duplicate qa. Both halves green is the non-isolating case. `resolve` returns `done` or `stop`, and a parent that sees `stop` returns immediately.

`resolve(S, base)` returns `done` or `stop`.

1. If this is the first `resolve` of the batch's full stack and F4 stored a class for that stack and base, consume that stored class as R and do not dispatch qa. Otherwise dispatch one qa of S on base and take that class as R.
2. If R is inconclusive, dispatch one more qa of the same S and base. A second inconclusive marks every PR in S `failed` with the infra reason and returns `done`. This pair is the only retry for that (S, base). A continuation must not add another. A green or `real_red` second result becomes R.
3. If R is green, merge S through F5 using this stack's qa-tested tree and the expected prefix trees derived from this stack. If F5 returns `stop`, return `stop`. Otherwise return `done`.
4. If R is `real_red` and S has one PR: when base is the batch's original base, bounce that PR with the failure count and names and return `done`. When base already contains members of this batch that merged, qa that PR alone on the original base (with the same one inconclusive retry). `real_red` on the original base bounces it. `green` on the original base marks it `failed` with the combination evidence and does not bounce it. A second inconclusive `failed`s it with the infra reason. Return `done`.
5. If R is `real_red` and S has more than one PR: split into A and B with `|A| = ceil(|S| / 2)` and B the later remainder, order kept. Classify A and B on this same base (new dispatches, each with step 2's one retry) and do not merge either yet.
   - If both classes are green, the red did not isolate. Dispatch one confirming qa of the original S on this base. The consumed F4 class is not reused. Apply step 2's one retry to that confirming qa. A confirming green merges S through F5 and returns `done` or `stop` as F5 returns. A confirming `real_red` marks every PR in S `failed` with the evidence that the red did not isolate, bounces nobody, and returns `done`. A second confirming inconclusive marks every PR in S `failed` with the infra reason, bounces nobody, and returns `done`.
   - Otherwise handle A, then B. A green A merges through F5; a `stop` from that merge returns `stop` without starting B. A `real_red` A calls `resolve(A, base)` with that known class so A is not qa'd again; a `stop` from that call returns `stop` without starting B. An A that already `failed` on a second inconclusive stays `failed`. Then take B on the current batch base. If that base is still the base B was classified on, use B's class (green merges through F5, `real_red` calls `resolve` with the known class). If the base changed, discard B's class and call `resolve(B, current batch base)`, which dispatches a new qa. Return that call's `done` or `stop`.

`stop` is F5's post-merge tree mismatch, or an external abort of the batch (operator or drain abort). The 120-minute deadline is not `stop`; F8 resumes it. On `stop`, the caller returns `stop` and starts no sibling subset, no confirming qa, and no further merge. Member states F5 already recorded stay as recorded. `resolve` does not mark members F5 has not already marked.

The split of 4 is 2+2, of 3 is 2+1, and of 2 is 1+1. A `real_red` split is on a strictly shorter list, and the both-green branch does not split again, so the procedure ends. Every member is then `merged`, `bounced`, or `failed`, unless a `stop` left F5's marks in place.

- Given F4 stored `real_red` for the full stack, When `resolve` starts, Then it does not dispatch a qa for that stack before the half classifications. The half qas, and a confirming retest if both halves are green, are later dispatches.
- Given the first qa of four PRs is `real_red`, both two-member halves on that base are green, and the confirming qa of those four is green, When `resolve` runs, Then it merges all four through F5 from the confirming green tree and bounces nobody. It does not merge the halves as their own stacks.
- Given every qa of the full list of four is `real_red`, and both two-member halves on that base are green, When `resolve` runs, Then both halves are green so it does not merge them. The confirming qa of the original four is `real_red`. All four are `failed`. None are `bounced`.
- Given the fake returns `real_red` for every non-empty stack, When `resolve` runs, Then each PR is `bounced` with its own leaf evidence and none is `merged`.
- Given the full list is `real_red`, the earlier half's first qa is inconclusive, its retry is inconclusive, and the later half on the original base is `green`, When `resolve` runs, Then the earlier two PRs are `failed` with the infra reason and are not bisected, and the later two are `merged` from that already-taken green class because the batch base did not change.
- Given merging the earlier half makes F5 return `stop` (injected tree mismatch), When `resolve` runs, Then it returns `stop`, does not call `resolve` on the later half, and does not merge that half. A class already read for the later half is not acted on. Members F5 already marked keep those states.
- Given a one-PR batch whose class is `real_red`, When the drain handles it, Then that PR is `bounced` with the failures, which is the F1 solo outcome.
- Given F13's qa map for a case above, When the test runs `resolve`, Then the per-member terminal states match that case and no GitHub call or model CLI is started. A 4-member red is not required to finish inside one 120-minute run; F8 carries the cursor across runs.

### F7. Reviewer bounce retests the rest

As a feature controller, I want a reviewer rejection to drop only that PR and retest whatever remains, so `main` is never merged from a tree that still contains the rejected PR.

**Amended (2026-11-13):** Restack uses the batch base from Terms. External `main` movement and a post-merge tree mismatch stay in F5 and are not this slice. **Amended (2026-11-13):** A remaining member keeps its approve after a restack unless conflict resolution changed that PR's own merged diff.

- Given a member's reviewer result is not approve, including during F6 or during F5's merge, When the drain handles it, Then that PR is `bounced` with the findings and is removed from the batch. Other members are not bounced for those findings.
- Given at least one member remains, When the rejected PR is removed, Then the drain restacks the remainder in FIFO order on the current batch base, records new expected trees, and runs one new qa (F4) before any further merge. A qa result from a stack that included the rejected PR is not used to merge.
- Given the removed PR was the last member, When the bounce is recorded, Then the batch closes and no further qa runs.
- Given an in-flight batch member is dequeued while the batch is non-terminal, When the dequeue commits, Then that PR is `dequeued` and the remainder follows the same restack-and-retest rule. Dequeue of an entry that is still `queued` and not yet in a claimed batch stays today's single-entry dequeue.
- Given a remaining member already has an approve from this batch, and the restack does not change that PR's own diff against main, When the restack qa runs, Then the drain keeps that approve and does not dispatch another reviewer for that PR. The retest qa covers the combined tree. A remaining member that does not yet have a reviewer result still gets one reviewer, in parallel with the retest qa.
- Given a remaining member already has an approve from this batch, and the restack needed a conflict resolution that changed that PR's own merged diff, When the restack qa runs, Then that approve is void and the drain dispatches one fresh reviewer for that PR, in parallel with the retest qa.
- Given a test of this slice, When the reviewer fake returns not-approve for one member, Then the assertions use F13 only: that member `bounced`, the other members unmerged until the new qa is green, and no GitHub call.
- Given a test injects equal before and after merged-diff ids from F13 for a remaining member that already approved, When the restack qa is dispatched, Then that member gets zero new reviewer dispatches and keeps the approve, and the retest qa runs.
- Given a test injects different before and after merged-diff ids from F13 for a remaining member that already approved, When the restack qa is dispatched, Then that approve is void and exactly one fresh reviewer is dispatched for that member, in parallel with the retest qa.

### F8. Resume a batch across runs

As a queue operator, I want an ordinary conclusion, a timeout, a stall, and a driver replacement to leave a multi-member batch resumable, so the 120-minute deadline is a continuation point and not a flattened queue.

**Amended (2026-11-13):** `resetActive` runs on ordinary `queueDriverConclude`, on `stallDriver`, and when a replacement driver is claimed (`src/queue/driver.ts`, `src/queue/ops.ts`). Cross-run `wait` is required. A 4-member red bisect is bounded by continuation, not by a longer timeout. **Amended (2026-11-13, round 2):** F6 ships in the same batch-enabled release, so a lost qa result uses F6's one retry and is not a separate fail-closed path.

HLD chooses how the cursor is stored. The drain timeout stays 120 minutes.

- Given a claimed batch of more than one member has a persisted step (stack built, qa in flight, between F6 subsets, mid-merge, or waiting on an F7 retest), When the queue run concludes normally, hits its deadline, is stalled, crashes, or a replacement driver is claimed, Then those members are not passed through `resetActive` into unrelated solo `queued` entries. The batch id, membership, verdicts, expected trees, tested tree, inconclusive-retry count, and resolve cursor are still there. The next run resumes that step.
- Given the batch qa run is still live and tagged `queue_child_of` the predecessor queue run, When the continuation calls `wait` or `stop` for that id, Then the call is allowed because the id is recorded on this batch. The continuation does not dispatch a second qa for the same attempt. An id that is not recorded on this batch is still refused.
- Given the qa run is gone and left no class, When the continuation resumes, Then that missing result counts as one inconclusive attempt for that (S, base) under F6, and it is not treated as `real_red`. The single retry for that pair is unchanged. A later continuation does not grant another.
- Given some members are already `merged` and `main` still equals the batch base, When the continuation resumes, Then it merges the rest through F5. Given `main` has moved externally, When the continuation resumes, Then it follows F5's restack rule and bounces nobody. Given the last merge's tree mismatched, When the continuation resumes, Then it does not merge further and keeps F5's operator-visible mismatch.
- Given the in-flight work is a single entry, the depth-1 case, When the run concludes, times out, stalls, or the driver is replaced, Then recovery matches today: `resetActive` requeues that entry and the next run starts the solo procedure from the beginning.
- Given a 4-member `real_red` whose F6 steps and serial merge waits exceed 120 minutes, When the deadline fires mid-`resolve`, Then the run ends, the cursor names the subset and base still open, and the continuation continues `resolve` from that cursor. The product does not raise the 120-minute timeout to fit the bisect in one run.
- Given a test of continuation, When F13 restarts the store and injects a live predecessor qa id, Then the new run waits on that id and the members stay in the same batch.

### F9. Batch ETA in status and wait

As a feature controller waiting on `merge_queue_wait`, I want my batch id and an ETA beside the pending result, so I know which batch I am in and how long the queue in front of me should take.

**Assumption:** "batches ahead" includes this PR's own unfinished batch, so a member of the active batch sees one batch duration rather than a zero ETA. **Assumption:** the shipped `merge_queue.eta_fallback_s` is 1080 (18 minutes), the concept's unverified solo cost, used only when no batch duration has been stored. Operators can override it. Omitting it uses 1080. F12 rejects a value below 1.

- Given a batch reaches a terminal state for every member that belonged to it, When the duration is stored, Then the project store appends the wall time from batch claim to batch close, including that batch's qa, inconclusive retry, F6 retests, F7 retest, and merge waits. The row is not a lease-broker command sample and is not written to `leases.db`. F10 holds the row. The retained set is the most recent closed batches up to a documented finite cap; design sets the cap.
- Given at least one retained batch duration exists, When an ETA is computed, Then it is the rolling median of the retained durations multiplied by the number of unfinished batches from the FIFO head through this PR's batch, including that batch. Elapsed time of the active batch is not subtracted.
- Given no retained batch duration exists, When an ETA is computed, Then it uses `merge_queue.eta_fallback_s` in place of the median, with the same batch count.
- Given a non-terminal entry, including one whose batch is only projected from the current FIFO windows, When `merge_queue_status` is read, Then that entry includes its batch id, its existing queue position, and `eta_s` in seconds from the read. Members of one batch share the batch id. A projected id may change until the batch is claimed; after claim it stays stable.
- Given `merge_queue_wait` is called for a PR whose latest entry is non-terminal, When it returns `pending`, Then the pending object still has `entry_id`, `pr`, `pending`, `state`, and `position`, and it also includes the batch id and `eta_s`. Terminal results are unchanged: `merged` with `merge_sha`, `bounced` with `reason` and `next_step`, `failed` with `reason`, and `dequeued`.
- Given a queue of depth 1, When status and wait show a batch id and an ETA, Then the drain still matches Outcome 4. The added fields are store reads, not an extra qa or CI wait.
- Given the Outcome 1 replay, When both arms finish, Then the test records qa-dispatch count, setup time included, and CI time included under the serial schedule and under the HLD schedule, and it asserts the HLD schedule's merges per hour are at least 3× the solo arm.

### F10. Append-only batch migration

As a maintainer, I want batch rows added only by a new migration, so existing project databases keep opening.

- Given the current migration list in `src/store/migrations.ts`, When F10 is added, Then it appends one new `{ id, sql }` entry and does not edit, reorder, remove, or reuse an existing id.
- Given an empty project store after that migration, When a batch is saved, Then the store can hold the batch id, FIFO membership, qa class, tested tree, expected prefix trees, batch base, resolve cursor, child run id, inconclusive-retry count, and closed-batch duration.
- Given a store created before this migration, When Maestro opens it, Then the new migration applies forward and previously stored queue entries remain readable.

### F11. Merge-queue skill update

As a queue operator, I want `plugin/skills/merge-queue/SKILL.md` to describe the batch path that this build actually runs, so the worker does not follow the one-entry procedure against a multi-member batch.

- Given the batch-enabled release, When the skill is read, Then it describes F1's classes, the stack worktree, batch-scoped qa and reviewer dispatch, the post-merge tree comparison, F6's `resolve` (including the consumed F4 class, the one inconclusive retry, the both-green confirming retest, and `stop`), F7's removal retest, and F8's resume, and it still describes the depth-1 path.
- Given a depth-1 queue, When the worker follows the skill, Then the steps match today's solo sequence.

### F12. Batch config schema and setup docs

As a maintainer, I want the two knobs in the config schema and in `docs/setup.md`, so an operator can set them without reading the source.

- Given `docs/setup.md` and the config schema, When an operator reads them, Then both document `merge_queue.batch_size` (default 4, allowed 1 through 8) and `merge_queue.eta_fallback_s` (default 1080, integer at least 1), and they say the effective window stays 1 until the batch-enabled release.
- Given a config file with `batch_size` 0, 9, or a non-integer, When it is loaded, Then loading fails with a config error. Given `batch_size` 8, When it is loaded, Then it is accepted.
- Given a config file that omits `merge_queue`, When it is loaded, Then the defaults apply and the file is accepted.

### F13. Queue test fakes

As a maintainer, I want injectable queue boundaries, so every criterion in this PRD can run without GitHub and without a model CLI.

- Given a test of any F1–F9 criterion, When it drives the drain, Then it can inject dispatch (role, cwd, lease priority), a structured qa result, a reviewer result, a `pr_merge` gate result, the `main` tree after a merge, an external `main` move, a store close/reopen, and each member's merged-diff id before and after a restack, and it can observe lease priority.
- Given a restack test reads a member's own merged diff, When the fake answers, Then it returns that member's merged-diff id from before the restack and from after it. Equal ids mean the restack did not change that PR's own diff against main. Different ids mean conflict resolution changed that merged diff. The comparison does not call GitHub or a model CLI.
- Given those fakes, When the test asserts a terminal entry state or a tree comparison, Then the assertion does not require a network call, a GitHub token, or a model CLI process.
- Given the fakes are the only qa and merge boundary the batch tests use, When a criterion names a report shape or a conflict, Then it uses Terms (`totals`, `non_trivial`) rather than a live run.

### F14. Solo label docs

As a feature controller, I want `merge-queue:solo` documented as a label I apply myself, so I can keep a migration PR out of a batch without the queue rewriting my labels.

- Given `docs/setup.md` (or the queue section it points to), When an operator reads it, Then it says `merge-queue:solo` is applied by a person or a controller, the queue never adds or removes it, and a PR carrying it runs as a window of one once batching is enabled.
- Given a PR has `merge-queue:solo` plus the queue's own labels, When `mirror` or `reconcile` runs, Then `merge-queue:solo` is still present and only `merge-queue` and `merge-queue:on-deck` change with queue state.

## Out of scope

- **A speculative train.** Testing or merging batch k+1 while batch k is still in qa, bisect, or merge. Invalidation across overlapping batches is a larger problem, and a green batch of four already targets the 3× outcome.
- **One combined PR or one merge commit per batch.** Each PR keeps its own merge commit, reviewer sign-off, and `pr_merge` gates.
- **Skipping queue qa.** The controller's own suite does not replace queue qa. A docs-only PR is batched and tested with the batch. Interview decision: no ride-along.
- **Adaptive batch size.** No growth past the knob, and no automatic shrink after a red. The window is min(knob, FIFO batchable prefix), default 4, maximum 8.
- **Separate full-suite qa of each prefix.** Prefixes are expected trees derived from the one tested stack. Extra prefix checks are allowed for HLD and are not a second suite in this PRD.
- **Reviewer-rule or gate changes.** What counts as an approve, and which `pr_merge` gates must pass, stay as they are.
- **Lease-broker schema changes.** No edit to `leases.db`, its major version, or the rule that the merge-queue session itself is never leased.
- **`merge_queue_wait` terminal contract changes.** Callers keep branching on `merged`, `bounced`, `failed`, and `dequeued` with the same required fields. New fields are on `pending` and on status.
- **Rewriting migrations.** F10 appends one migration. Existing ids are not edited, reordered, or reused.
- **Changing the 120-minute drain timeout.** A long bisect continues through F8. This PRD does not lengthen the role timeout.
- **Requeue as the close-out for a red that does not isolate.** F6 marks every member of that stack `failed` and bounces nobody. Requeue would form the same window again.

## Risks and open questions

- **Inconclusive qa fails every member of that stack.** Infra is the common non-merge cause in the concept's counts. F6 retries that stack once and then uses `failed`, not `bounced`. The concept's counts were not re-measured here.
- **CI overlap may miss the 3× target.** F5 leaves the overlapping-check mechanism to HLD. Outcome 1's replay is the proof: if the HLD schedule stays serial, the target can fail even with one qa per batch. That is an architectural assumption this PRD does not treat as already true.
- **A red that does not isolate fails the whole stack.** When both halves are green, F6 runs one confirming qa of the original stack. A confirming `real_red` marks every member `failed` and bounces nobody. Owners re-enqueue. A confirming green merges that stack through F5.
- **Reviewer approve after a neighbor is removed.** Settled in F7. A remaining member keeps its approve after a restack, because the review covers that PR's own diff against main and a restack does not change it. The retest qa covers the combined tree. When the restack's conflict resolution changes that PR's own merged diff, the approve is void and that PR gets one fresh reviewer run, in parallel with the retest qa.
- **ETA inputs are coarse.** The median ignores elapsed time in the active batch, and the 1080-second fallback is the concept's unverified 18-minute solo figure. The inclusive reading of "batches ahead" is labeled on F9. Design still sets the retained-duration cap.
- **Solo labels can erase the gain.** A `merge-queue:solo` PR splits the FIFO prefix. Many such labels keep the queue on the solo path. Outcome 1's replay uses no solo labels.
- **User decision (2026-11-13):** `merge_queue.batch_size` is at most 8 in v1. Values below 1 or above 8 are config errors. The previous open question about an uncapped knob is closed.
- **Continuation has to cover every mid-batch point.** F8 names ordinary conclusion, timeout, stall, and driver replacement, plus a predecessor's live qa. A hole that requeues one member and leaves the others in the batch would merge a tree qa did not test.
- **Source rates are unverified.** Issue #201 was not readable from this environment, and the queue-store counts were not replayed. Outcome 1 is the paired fake-timing replay, plus an optional live observation that does not merge the same PRs again.

**Suggested implementation order:** F10, F12, and F13 first, in any order. Then F1 and F2, in either order. F2 must not be merged in a form that claims more than one entry. The batch-enabled release is one release containing F3, F4, F5, F6, F7, F8, and F11, with F10, F12, and F13 already in that build. Do not merge a window above 1 without all of them. F9 and F14 can land once F3 and F5 record claimed and closed batches and F2's label rule exists.

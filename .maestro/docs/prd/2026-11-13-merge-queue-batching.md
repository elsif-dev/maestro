# Merge queue batching
**Status:** Draft
**Source issue:** #201

## Problem

The merge queue claims one FIFO entry at a time (`claimNext` in `src/queue/queue.ts`) and walks it through `integrating` → `testing` → `reviewing` → `merging` (`plugin/skills/merge-queue/SKILL.md`). Each entry pays its own full-suite qa and its own `pr_merge` check wait. The approved concept for #201 reports about 18 minutes per entry, about 3 merges an hour against about 7 arrivals an hour with 30 controllers, and enqueue-to-merge times of 10.4h (2026-11-09) and 6.8h (2026-11-10) on sagaly-ex with up to 22 entries waiting. Those rates are source claims from the approved concept. This draft could not re-read issue #201 (the tracker rate-limited the lookup) and did not re-measure the queue stores, so the claims are the motivation, not a verified baseline.

The same concept reports that real test failures are rare. On sagaly-ex, 1 of 25 non-merges was a real test failure; the rest were infra (read-only qa sandbox, `leases.db` version skew, the fix-round cap, stale deps, a dirty worktree). On maestro, none of 9 non-merges was a real test failure. Combined-tree batches should usually be green. The failure mode that can take several PRs down together is an inconclusive or infra qa result, which today is judged from qa prose. There is no stored verdict class (`src/queue/queue.ts` states are only the entry lifecycle).

`merge_queue_wait` already returns a durable per-PR outcome (`src/queue/ops.ts`): `merged` with `merge_sha`, `bounced` with `reason` and `next_step`, `failed` with `reason`, `dequeued`, or `pending` with `state` and `position`. Owners block on that result. A batch has to finish each member through that same contract and show, while the entry is still queued, which batch it is in and when it is expected to merge.

The product question is whether testing a short FIFO prefix once, then merging each PR on its own, can raise sustainable merges per hour while main's tree stays the tree qa tested.

## Who it serves

- **Feature controllers that enqueue and call `merge_queue_wait`.** They need a shorter enqueue-to-merge time, a batch id and an ETA while they wait, and the same terminal outcomes they branch on today.
- **Queue operators and the human watching the queue.** They need the depth to drain, each entry's batch and ETA visible in `merge_queue_status`, and a continuation that resumes a batch or a bisect instead of dropping it.
- **Reviewers and QA.** Review stays per PR. QA must separate a real test failure from a run that produced no result, and a batch must not blame an innocent PR for a neighbor's failure or for infra.
- **Maintainers.** Batch membership, verdicts, and duration history have to land in append-only project-store migrations. `leases.db` stays as it is. Existing config files must still load.

## Outcomes

1. On a queue of at least 8 mostly-green entries (no real-red qa, no inconclusive qa, no reviewer bounce, no `merge-queue:solo` label) with the batch size set to 4, merges per hour from the first claim to the last of those merges are at least 3× the solo drain on the same entries. Merges per hour is the merged count divided by the elapsed hours. Full-suite qa runs for that drain are at most the number of batches plus any bisect retests. For this happy path that is two qa runs for eight entries, not eight. The concept's 18-minute and 3-per-hour figures are the unverified source claims; this outcome is the number the feature has to hit when measured.
2. A PR is bounced only for its own real test failure, its own reviewer findings, its own non-trivial stack conflict, its own dirty worktree, or its own `pr_merge` gate refusal. It is not bounced because another member failed, and it is not bounced because qa was inconclusive or hit infra. Those cases use `failed` with the infra reason, or they merge, as the sub-features specify.
3. After every batch that merges, `main`'s tree equals the tree qa tested for that batch. After each FIFO prefix of that merge, `main`'s tree equals the tested tree of that prefix. Tree equality is the git tree, not the commit id: each PR still gets its own merge commit.
4. A queue of depth 1 uses today's solo sequence: one integration, one qa, one reviewer in parallel with that qa, one `pr_merge`. It adds no second dispatched run and no extra CI wait. A `merge-queue:solo` PR is processed by that same sequence even when other PRs are queued behind it.
5. Every non-terminal entry shows a batch id, its queue position, and an ETA in `merge_queue_status` and on the `pending` result of `merge_queue_wait`. Terminal `merge_queue_wait` results stay `merged` with `merge_sha`, `bounced` with `reason` and `next_step`, `failed` with `reason`, and `dequeued`.

The five-controller guidance, reviewer verdict rules, and `pr_merge` gates are unchanged. Outcome 1 is the throughput target; missing it means this PRD's goal was not met.

## Sub-features

| Id | Sub-feature | Epic | Serves | Depends on | Issue |
| --- | --- | --- | --- | --- | --- |
| F1 | Structured qa verdict | Verdicts | Feature controllers; reviewers and QA | — | — |
| F2 | Batch size and solo fallback | Formation | Maintainers; feature controllers | — | — |
| F3 | FIFO batch test under one lease | Drain | Feature controllers; queue operators | F1, F2 | — |
| F4 | Green merge equals the tested tree | Drain | Feature controllers; queue operators | F3 | — |
| F5 | Bisect only a real red | Isolation | Feature controllers; reviewers and QA | F1, F3, F4 | — |
| F6 | Reviewer bounce retests the rest | Isolation | Feature controllers; reviewers and QA | F1, F3, F4 | — |
| F7 | Resume a batch or bisect | Recovery | Queue operators; feature controllers | F3, F4, F5, F6 | — |
| F8 | Batch ETA in status and wait | Visibility | Feature controllers; queue operators | F2, F3, F4 | — |

### F1. Structured qa verdict

As a reviewer or queue operator, I want queue qa to record green, real red, or inconclusive, so a PR is bounced only when the suite actually failed.

- Given a queue qa run whose report includes totals and zero failures, When the verdict is recorded, Then the stored class is `green`.
- Given a solo entry (a window of one) whose qa report includes totals and one or more test failures, When the verdict is recorded, Then the stored class is `real_red` and that entry is `bounced` with those failures in the reason.
- Given a solo entry whose qa did not produce totals, including a dispatch failure, a sandbox or lease error, a timeout before a result, or a report with no pass and fail counts, When the verdict is recorded, Then the stored class is `inconclusive` and that entry is `failed` with the infra reason, not `bounced`.
- Given the same three report shapes on a multi-member batch, When the verdict is recorded, Then the batch stores the same class and does not bounce or fail every member from this rule. F5 decides retry, bisect, bounce, or fail for that class.
- Given a dirty owner worktree, a non-trivial merge conflict, a reviewer rejection, or a `pr_merge` gate refusal, When that check fails on the solo path, Then the entry is still `bounced` under today's rule. Those are not qa verdict classes.
- Given the solo path in `plugin/skills/merge-queue/SKILL.md`, When F1 ships, Then the worker follows the stored class instead of judging red versus inconclusive from prose, and the class is stored by an append-only migration in the project store.

### F2. Batch size and solo fallback

As a maintainer, I want a fixed batch-size cap and a solo label, so a one-deep queue and a migration PR keep today's one-PR drain.

- Given project config omits `merge_queue`, When the drain reads the batch size, Then the size is 4. The field is `merge_queue.batch_size`, an integer greater than or equal to 1. A value below 1 is a config error. Existing config files that omit the object still load, and the config document version stays 1.
- Given the knob is N and the queued FIFO prefix contains no `merge-queue:solo` label, When the next window is computed, Then its length is min(N, the number of queued entries in that prefix). There is no growth past N and no shrink after a red.
- Given a PR carries the label `merge-queue:solo`, When the window is computed, Then that PR is a window of one and is never a member of a multi-PR batch. The queue reads the label and does not add or remove it. `mirror` in `src/queue/labels.ts` continues to manage only `merge-queue` and `merge-queue:on-deck`.
- Given the FIFO head is batchable and a later entry is `merge-queue:solo`, When the window is computed, Then the window stops before the solo PR. Entries behind the solo are not pulled forward.
- Given the computed window length is 1, including a queue of depth 1 and a solo head, When the drain runs, Then it follows today's solo procedure and timing from Outcome 4.
- Given a docs-only PR with no solo label, When the window is computed, Then it is eligible for a batch like any other PR. There is no qa skip and no ride-along.

### F3. FIFO batch test under one lease

As a feature controller, I want the next FIFO batch stacked on main and tested with one full-suite qa under one merge-queue-priority lease, so compatible PRs share a single suite run.

**Release constraint:** a build that lets the computed window exceed 1 also includes F4, so a green batch is not left unmerged.

- Given a computed window longer than 1, When the drain claims it, Then every member is stored in one batch id, in FIFO order, in the project store, and that membership survives a process restart. The claim is one transaction. No later batch starts while this one has a non-terminal member.
- Given the batch is claimed, When it is stacked, Then the stack is current `main` plus the members in FIFO order, in one tree, with no combined PR and no combined merge commit. A member that is dirty or has a non-trivial conflict is `bounced` with today's reason and dropped from the batch. The remaining members are the stack that gets qa. Trivial conflicts stay within today's skill rules.
- Given the remaining stack, When qa runs, Then the drain dispatches one `qa` run with `test: true` for the whole stack, and `setup: true` only when the combined diff from the pre-stack `main` touches a lockfile or manifest on today's list. That run is the only full-suite run for this attempt.
- Given that qa run requests a CPU lease, When the lease is granted, Then its priority is merge-queue priority 1, and that attempt holds no second lease. The queue worker's child `dispatch` already sets this priority (`src/mcp/worker.ts`). The drain's dispatch of the `merge-queue` role (`src/queue/driver.ts`) keeps omitting `leasePriority`; that role stays unleasable, matching the lease broker. `leases.db` schema and major version do not change. Discovery notes tied routine-priority qa to the drain omission; the child path does not do that, and this slice does not lease the merge-queue session.
- Given the batch qa is in flight, When reviewers run, Then each member gets its own `reviewer` dispatch in parallel with the one qa, with today's reviewer brief and gates. Reviewers stay read-only and take no lease.
- Given the qa run finishes, When the result is stored, Then the batch stores F1's verdict class and the tested tree id (the git tree of the stack). This slice does not merge the members and does not apply F1's solo bounce or fail to every member.

### F4. Green merge equals the tested tree

As a feature controller, I want a green batch merged in FIFO order through the existing per-PR gates, so `main` ends on the tree qa tested and I still get my own merge commit.

HLD chooses how CI runs across the member merges. One candidate is to push each PR as `main` plus its FIFO prefix so the required checks overlap, then merge in order. This PRD requires the outcomes below, whatever mechanism is chosen.

- Given a batch whose qa verdict is `green` and every remaining member's reviewer approved, When the drain merges it, Then it merges those PRs in FIFO order, each through `pr_merge`, each with its own merge commit and `merge_sha`. Reviewer rules and `pr_merge` gates are unchanged.
- Given the first k members of that batch have merged and `main` has not otherwise moved, When the tree is compared, Then `main`'s tree equals the tested tree of that FIFO prefix. After the last member, `main`'s tree equals the batch's tested tree.
- Given `main` moved after the test, a member's `pr_merge` refuses, or a prefix tree does not equal the tested prefix, When the drain would merge the next member, Then it does not merge that member onto an untested tree. The refusing member is `bounced` with the gate detail when the refusal is that PR's own gate. The other not-yet-merged members stay unmerged and are retested without the refused PR under F6's retest rule. Already-merged members stay merged only when their prefix tree matched.
- Given the mechanism cannot prove the tree equality above, When the batch is green, Then it does not merge. A merged batch whose final `main` tree differs from the tested tree is a failed outcome for this feature.
- Given the batch has not reached a terminal state for every member, When the drain is looking for more work, Then it does not start a later batch's qa or merge. Testing the next batch while this one is still merging is out of scope.

### F5. Bisect only a real red

As a feature controller in a batch, I want a real test failure to isolate the culprit, so I am merged when my PR is innocent and bounced only when the suite shows that mine failed.

- Given a batch attempt's verdict is `real_red` and the batch has more than one member, When the drain handles it, Then it splits that stack into a FIFO prefix and a FIFO suffix whose sizes differ by at most one, and retests one half at a time. Each retest is one qa run under one merge-queue-priority lease. The split is not done for an `inconclusive` verdict.
- Given a half's verdict is `green` and that half is a FIFO prefix whose base is the `main` the batch stacked on, When the sibling half is still unresolved, Then the green prefix merges through F4. A green suffix that was stacked on a red prefix is not merged until that prefix is resolved and the suffix is retested on the resulting base.
- Given a retest narrows to one PR whose solo verdict is `real_red`, When the culprit is recorded, Then that PR is `bounced` with the failure evidence, and no other member is `bounced` for that failure. Innocent members merge through F4 on a tree qa tested without the culprit.
- Given a batch of one, or a bisect leaf of one, whose verdict is `real_red`, When the drain handles it, Then that PR is `bounced` with the failures, which is the F1 solo outcome.
- Given both halves of a `real_red` stack are `green`, or a red subset cannot be narrowed to one red PR, When isolation ends, Then no member of that subset is `bounced`. The drain retests the original failing stack once. A green retest merges through F4. A second `real_red` that still does not isolate marks those members `failed` with the evidence, not `bounced`.
- Given a batch attempt's verdict is `inconclusive`, When the drain handles it, Then it retries that same stacked tree once, with one new qa run and one lease, and it does not bisect. A `green` or `real_red` retry follows that class. A second `inconclusive` marks every member still in that attempt `failed` with the infra reason, not `bounced`.

### F6. Reviewer bounce retests the rest

As a feature controller, I want a reviewer rejection to drop only that PR and retest whatever remains, so `main` is never merged from a tree that still contains the rejected PR.

- Given a member's reviewer verdict is not approve, including during a bisect or a merge, When the drain handles it, Then that PR is `bounced` with the findings, and it is removed from the batch. Other members are not bounced for those findings.
- Given at least one member remains, When the rejected PR is removed, Then the drain stacks the remainder in FIFO order on the current batch base and runs one new qa on that stack before any further merge. A qa result from the stack that included the rejected PR is not used to merge.
- Given the removed PR was the last member, When the bounce is recorded, Then the batch closes and no further qa runs.
- Given an in-flight batch member is dequeued while the batch is non-terminal, When the dequeue commits, Then that PR is `dequeued` and the remainder follows the same restack-and-retest rule. Dequeue of an entry that is still `queued` and not yet in a claimed batch stays today's single-entry dequeue.
- Given a remaining member already has an approve verdict from this batch, When the restack qa runs, Then the drain does not dispatch a second reviewer for that PR. A member that did not yet have a verdict still gets one reviewer, in parallel with the retest qa.

### F7. Resume a batch or bisect

As a queue operator, I want a continuation run to pick up a batch, a bisect, or a post-removal retest where it stopped, so a 120-minute drain timeout does not flatten the batch back into solo entries.

HLD chooses the recovery mechanism. The drain timeout stays 120 minutes (`src/queue/driver.ts`).

- Given a claimed batch of more than one member is mid-qa, between bisect halves, mid-merge, or waiting on a post-removal retest, When the drain run hits its deadline, crashes, or is continued, Then the continuation keeps the batch id, the membership, the stored verdicts, and the tested tree, and resumes that step. It does not run `resetActive` in a way that turns those members into unrelated solo entries.
- Given the batch qa run is still live when the continuation starts, When the continuation resumes, Then it waits on that same run and does not dispatch a second qa for the same attempt.
- Given the qa run is gone and left no verdict, When the continuation resumes, Then that missing result counts as one `inconclusive` attempt on that tree under F5, and it is not treated as `real_red`. F5's single retry for that tree is the only retry. A later continuation does not grant another one.
- Given some members of a green batch are already `merged` and `main`'s tree still equals the tested prefix, When the continuation resumes, Then it merges the rest through F4. Given the prefix no longer matches, When the continuation resumes, Then it does not merge further and follows F4's fail-closed rule.
- Given the in-flight work is a single entry, the depth-1 case, When the drain run ends mid-entry, Then recovery matches today: the entry is requeued and the next run starts the solo procedure from the beginning.

### F8. Batch ETA in status and wait

As a feature controller waiting on `merge_queue_wait`, I want my batch id and an ETA beside the pending result, so I know which batch I am in and how long the queue in front of me should take.

**Assumption:** "batches ahead" includes this PR's own unfinished batch, so a member of the active batch sees one batch duration rather than a zero ETA. **Assumption:** the shipped `merge_queue.eta_fallback_s` is 1080 (18 minutes), the concept's unverified solo cost, used only when no batch duration has been stored. Operators can override it in config. A value below 1 is a config error. Omitting it uses 1080.

- Given a batch reaches a terminal state for every member that belonged to it, When the duration is stored, Then the project store appends the wall time from batch claim to batch close, including that batch's qa, inconclusive retry, bisect retests, reviewer-removal retest, and merge waits. The row is not a lease-broker command sample and is not written to `leases.db`.
- Given at least one retained batch duration exists, When an ETA is computed, Then it is the rolling median of the retained durations multiplied by the number of unfinished batches from the FIFO head through this PR's batch, including that batch. Elapsed time of the active batch is not subtracted. The retained set is the most recent closed batches up to a documented finite cap; design sets the cap.
- Given no retained batch duration exists, When an ETA is computed, Then it uses `merge_queue.eta_fallback_s` in place of the median, with the same batch count.
- Given a non-terminal entry, including one whose batch is only projected from the current FIFO windows, When `merge_queue_status` is read, Then that entry includes its batch id, its existing queue position, and `eta_s` in seconds from the read. Members of one batch share the batch id. A projected id may change until the batch is claimed; after claim it stays stable.
- Given `merge_queue_wait` is called for a PR whose latest entry is non-terminal, When it returns `pending`, Then the pending object still has `entry_id`, `pr`, `pending`, `state`, and `position`, and it also includes the batch id and `eta_s`. Terminal results are unchanged: `merged` with `merge_sha`, `bounced` with `reason` and `next_step`, `failed` with `reason`, and `dequeued`.
- Given a queue of depth 1, When status and wait show a batch id and an ETA, Then the drain still matches Outcome 4. The added fields are store reads, not an extra qa or CI wait.

## Out of scope

- **A speculative train.** Testing or merging batch k+1 while batch k is still in qa, bisect, or merge. Invalidation across overlapping batches is a larger problem, and a green batch of four already targets the 3× outcome.
- **One combined PR or one merge commit per batch.** Each PR keeps its own merge commit, reviewer sign-off, and `pr_merge` gates.
- **Skipping queue qa.** The controller's own suite does not replace queue qa. A docs-only PR is batched and tested with the batch. Interview decision: no ride-along.
- **Adaptive batch size.** No growth past the knob, and no automatic shrink after a red. The window is min(knob, FIFO batchable prefix), default 4.
- **Reviewer-rule or gate changes.** What counts as an approve, and which `pr_merge` gates must pass, stay as they are.
- **Lease-broker schema changes.** No edit to `leases.db`, its major version, or the rule that the merge-queue session itself is never leased. The batch takes one priority-1 lease on its qa run through the existing child-dispatch field.
- **`merge_queue_wait` terminal contract changes.** Callers keep branching on `merged`, `bounced`, `failed`, and `dequeued` with the same required fields. New fields are on `pending` and on status.
- **Rewriting migrations.** New batch, verdict, and duration storage is append-only in `src/store/migrations.ts`. Existing ids are not edited, reordered, or reused.
- **Changing the 120-minute drain timeout.** Overrun is handled by F7's continuation, not by a longer role timeout in this PRD.

## Risks and open questions

- **Inconclusive qa fails every member of the attempt.** Infra is the common non-merge cause in the concept's counts. F5 retries once and then uses `failed`, not `bounced`, so one sandbox or lease failure still closes N entries together. That is accepted. The counts themselves were not re-measured here.
- **CI wait may miss the 3× target.** F4 leaves the overlapping-check mechanism to HLD. If per-PR required checks stay serial, merges per hour can stay near the solo rate even with one qa per batch. Outcome 1 still applies; a mechanism that cannot meet it does not satisfy this PRD.
- **A red that does not isolate fails the subset.** F5 does not bounce anyone when both halves are green. Those PRs get `failed` after one confirming retest. Owners must re-enqueue. This protects Outcome 2 and can close several innocent PRs when the failure is an interaction or a flake that returned.
- **A kept reviewer approve may be stale after a neighbor is removed.** F6 does not re-review a PR that already approved in the batch, so the 3× target is not spent on a second review. The approve was made against a stack that included the removed PR. HLD should say if a changed integrated diff invalidates that approve. If it must, the extra reviewer runs count against Outcome 1.
- **ETA inputs are coarse.** The median ignores elapsed time in the active batch, and the 1080-second fallback is the concept's unverified 18-minute solo figure. The inclusive reading of "batches ahead" is labeled on F8. Design still sets the retained-duration cap.
- **Solo labels can erase the gain.** A `merge-queue:solo` PR splits the FIFO prefix. Many such labels keep the queue on the solo path. Outcome 1 is measured on a queue with no solo labels.
- **A large knob makes a large bisect.** v1 does not cap `merge_queue.batch_size` above the default of 4, other than by queue depth. An operator-set N of dozens lengthens the lease hold and the bisect. Whether to add a ceiling is open.
- **Continuation must cover every mid-batch point.** F7 states the resume outcomes. A hole that requeues one member and leaves the others in the batch would merge a tree qa did not test. HLD's mechanism has to cover qa in flight, a dead qa with no verdict, a half-finished bisect, a prefix already merged, and a post-removal retest.
- **Source rates are unverified.** Issue #201 was not readable from this environment, and the queue-store counts were not replayed. Outcome 1 is a target to measure on a representative queue of at least 8 mostly-green entries, not a claim that the 3× ratio is already true.

**Suggested implementation order:** F1 and F2 first, in either order. Then F3 and F4 together, before any build lets the window exceed 1. Then F5 and F6, in either order. Then F7. F8 can start once F4 records closed batches, including in parallel with F5–F7.

# QA Plan: Queue test fakes
**Status:** Approved
**Task:** T239 Queue test fakes (merge-queue-batching F13) (#239)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@9ab511c

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
| --- | --- | --- | --- | --- | --- |
| S1 | Harness dispatch injection records the requested role, cwd, lease priority, and each member's merged-diff id before and after restack, and exposes observed lease priority to assertions. | F13 | automated | n | `test/queue/fakes.test.ts` — dispatch and merged-diff id inputs are injectable |
| S2 | Harness injects and returns structured QA results for the Terms classes: green with finite totals and zero failures; real_red with finite totals and named failures; inconclusive for missing totals or dispatch, lease, sandbox, and timeout-without-result errors. | F13 | automated | n | `test/queue/fakes.test.ts` — qa result classification uses totals, not prose |
| S3 | Harness injects reviewer outcomes and `pr_merge` gate outcomes, and the drain receives each supplied outcome without invoking the real boundary. | F13 | automated | n | `test/queue/fakes.test.ts` — reviewer and merge gate outcomes are injectable |
| S4 | Harness injects the resulting `main` tree after a merge and supplies external `main` moves; assertions distinguish the batch's last verified merge from a tree changed outside the batch. | F13 | automated | n | `test/queue/fakes.test.ts` — main tree results and external moves are injectable |
| S5 | Harness can close and reopen the store between drain runs, preserving the persisted queue state needed to resume the same batch. | F13 | automated | n | `test/queue/fakes.test.ts` — close/reopen preserves queue state |
| S6 | Harness compares an injected merge result tree with the supplied expected prefix tree and exposes mismatch inputs without consulting a remote repository. | F13 | automated | n | `test/queue/fakes.test.ts` — merge tree comparison uses injected trees |
| S7 | A terminal entry assertion and a tree comparison run with no GitHub token and no network or model CLI; a guard fails if harness execution attempts a child process, opens a network socket, or reads `GH_TOKEN`/`GITHUB_TOKEN`. | F13 | automated | n | `test/queue/fakes.test.ts` — harness has no process/network/token dependencies |
| S8 | Conflict fixtures inject `clean`, `trivial`, and `non_trivial` classifications with paths, using the merge-queue skill's stated trivial classes; QA fixtures use totals/classification inputs rather than live run reports or prose. | F13 | automated | n | `test/queue/fakes.test.ts` — conflict classes and paths are structured inputs |
| S9 | For each scripted PR, the harness returns that member's before/after restack merged-diff ids; comparison reports unchanged for equal ids and changed for different ids. An unscripted member throws rather than defaulting to unchanged. The case runs under the S7 process/network/token guard. | F13 | automated | n | `test/queue/fakes.test.ts` — restack merged-diff ids compare per PR and reject missing scripts |

## Risk areas

- The F3–F8 batching drain is not implemented yet, so these tests must validate the injected boundary and reusable harness contract without assuming live drain behavior that belongs to later tasks.
- QA classification must treat invalid or absent integer totals as inconclusive; naming a result green or real-red must not override the Terms.
- Tree identity is the git tree, not the commit id. Fixtures need distinct commit identities with matching trees and distinct trees with mismatches to catch incorrect comparisons.
- The no-network/no-process guard must cover the harness and its transitive fake dependencies, while keeping fixture setup itself from accidentally depending on `gh`, model CLIs, or credentials.
- Store reopen coverage should use the project store's actual close/open lifecycle so a test cannot pass by retaining in-memory state.
- Restack reviewer-retention decisions depend on per-PR merged-diff identity: equal ids preserve the approve, while changed ids require a fresh reviewer; missing fake data must fail closed.

### Seed data and fixtures

Use deterministic in-memory or temporary-project fixtures only. Provide structured QA fixtures for green (`tests_run` and `failures` finite nonnegative integers, zero failures), real_red (finite totals and one named failure per reported failure), and inconclusive inputs (missing/invalid totals and modeled dispatch, lease, sandbox, and timeout errors). Provide reviewer and `pr_merge` gate result fixtures; main-tree hashes for base, each expected prefix, matching merge results, mismatches, and external moves; per-PR before/after restack merged-diff id pairs with equal and different cases plus an unscripted member; and conflict fixtures for `clean`, `trivial`, and `non_trivial` with paths. No live run, GitHub fixture, or real CLI process is needed.

### Accounts

None.

### Flags and config

No feature flag or external configuration. The guard fixture should remove `GH_TOKEN` and `GITHUB_TOKEN` from the environment and provide a `PATH` without `gh` or supported model CLI executables.

### Services

None; no services or ports are required.

### Stubs and reset

Inject dispatch, QA, reviewer, merge-gate, post-merge tree, external-main-move, per-member merged-diff ids before/after restack, and store reopen boundaries through the fake harness. Each test owns and closes its temporary store; no network stubs or external state reset is needed. The process/socket/token guard should fail on attempted access rather than relying on a configured external stub.

### Setup command

`npm install`

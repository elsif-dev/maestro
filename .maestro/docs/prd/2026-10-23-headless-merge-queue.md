# Headless merge queue

**Status:** Approved

## Problem

The merge-queue session is today an interactive `claude` controller: `ensureQueueSession` opens a brand-new mux workspace (`ctx.mux.openWorkspace`) and starts an interactive controller in it (`ctx.mux.startController`, `src/queue/session.ts:112-121`), passing the whole prompt as the first turn's argv. Waking it after enqueue relies on the owner sending it a `SendMessage` naming the outcome (`src/worktree/coordination.ts:14`); the session prompt itself tells the controller to idle until a message arrives (`agents/merge-queue.md:9`).

This causes three known problems:

- **#44/#57 (restated):** launch lines get typed into live panes and the main workspace gets relabelled. This is consistent with `startController` reusing or renaming the root pane of a workspace it just opened (`src/mux/herdr.ts:192-223`), and with `openWorkspace`'s rename-back-to-existing-label fallback (`src/mux/herdr.ts:166-168`) only applying to a workspace that already existed — a brand-new "merge-queue"-labelled workspace is exactly what gets opened and left in place today.
- **#62 (restated):** because the session is a long-lived interactive `claude` process rather than a dispatched run, it is never re-hosted with current code — it keeps running whatever `queuePrompt()` returned at the moment it started until it exits or is killed.
- **No clear outcome signal.** An owner that enqueues a PR must stay reachable to receive a `SendMessage`; there is no tool call that blocks on and returns the queue's verdict for a specific PR.

## Who it serves

- **Feature controllers that enqueue PRs.** They call `merge_queue_enqueue` (`src/mcp/tools.ts:201-204` → `queueEnqueue`, `src/queue/ops.ts:29-44`) from their own worktree's write-access session. They need confirmation their PR safely entered the queue and an unambiguous way to learn the outcome (merged, bounced, or failed) without depending on being reachable for a `SendMessage` at the right moment.
- **The human watching the main workspace.** They need to see the queue's current activity (which PR, what step) without a new workspace appearing, without an existing pane being hijacked, and without the main workspace being renamed.
- **Operators without a configured mux.** They still need a way to run the queue manually when no multiplexer is available.

## Outcomes

1. Enqueuing a PR when the queue is idle starts exactly one headless run; enqueuing while a run is already live starts zero additional runs. Measured by: no two live, unconcluded merge-queue runs ever coexist (verified in tests via the singleton lock/liveness check).
2. An owner can learn a specific PR's outcome (merged with `merge_sha`, bounced with reason, or failed with reason) via a single `merge_queue_wait {pr}` call, without needing to be present for a `SendMessage` at the moment it arrives.
3. The main checkout's existing herdr workspace never gains an extra workspace, never has an unrelated pane hijacked, and is never renamed, across repeated drain cycles. Measured by: the `merge-queue` tab exists at most once per workspace and the workspace label is unchanged after any number of enqueue/drain cycles.
4. A crashed or stale merge-queue run's in-flight entries are detected on the next trigger (enqueue, resume, or a concluding run noticing queued/in-flight entries); a run concluded in the store needs no `STALE_MS` wait.
5. Operators without a mux retain a working manual command path with no loss of function versus today.

## Sub-features

| Id | Sub-feature | Epic | Serves | Depends on | Issue |
| --- | --- | --- | --- | --- | --- |
| F1 | Headless merge queue | — | Feature controllers that enqueue PRs; the human watching the main workspace; operators without a mux | — | #63 |

### F1. Headless merge queue

As a feature controller or human watching the main workspace, I want the merge queue to run as a headless, dispatched worker that reports into a single reused tab and answers a direct wait tool, so that enqueuing a PR never hijacks a pane, renames the workspace, or leaves me without a clear outcome.

**Worker capability and outcome contract**

- Given the new `queue` grant, When a `merge-queue` worker is dispatched, Then `merge_queue_next`, `merge_queue_update`, `dispatch`, `wait`, `pr_watch` and `pr_merge` are registered on the worker MCP server (`src/mcp/worker.ts`) with server-side authorization, so a worker with the grant can call them.
- Given a worker without the `queue` grant, When it calls any of `merge_queue_next`, `merge_queue_update`, `dispatch`, `wait`, `pr_watch` or `pr_merge`, Then the call is refused server-side.
- Given the `merge-queue` worker, When it processes an entry, Then it can run the skill's git operations (`git -C <wt> fetch/merge/commit/push/reset`) and its ordinary inbox tools remain available.
- Given an entry reaches a terminal state, When it is merged, bounced, or fails, Then the entry's final result (merged with `merge_sha`, or bounced/failed with reason) is stored durably, via an appended migration if the current schema cannot hold it.
- Given a PR with multiple enqueue attempts, When `merge_queue_wait {pr}` is called, Then it observes the latest entry for that PR as of the call.
- Given a PR with no queue entry, When `merge_queue_wait {pr}` is called, Then it returns a usage error.
- Given a PR whose entry was dequeued before reaching a terminal state, When `merge_queue_wait {pr}` is called, Then it returns `dequeued`.
- Given a PR that is re-enqueued after a prior terminal or dequeued entry, When `merge_queue_wait {pr}` is called, Then it waits on the new entry, not the prior one.

**Singleton lifecycle and recovery**

- Given no merge-queue run is live and none is launching, When a PR is enqueued, Then exactly one headless run is claimed via an atomic run claim with a launch-in-progress state, and that run drains the queue.
- Given a merge-queue run is already live or its launch claim is in progress, When another PR is enqueued, Then no second run is started.
- Given the mux cannot report a run's liveness, When the singleton check runs, Then the run is treated as alive until it concludes in the store.
- Given a headless run is dispatched, When it starts, Then it passes its own run id as the queue `session`.
- Given a run whose id does not hold the current queue lock, When it calls `merge_queue_next`, Then the call is refused.
- Given a run whose id does not hold the current queue lock, When it calls `merge_queue_update`, Then the update is rejected.
- Given entries left in-flight by a prior run, When `merge_queue_enqueue` is called, an explicit queue resume (`merge_queue_next`, or a `maestro queue resume` / MCP equivalent named by design) is called, or a merge-queue run concludes while entries are still queued or in flight, Then those in-flight entries are requeued and, if needed, a fresh run is started.
- Given a run has received `null` from `merge_queue_next` but has not yet concluded, When a PR is enqueued during that window, Then that entry is processed exactly once, either by a run Maestro starts when the old run concludes or by a new run.
- Given a drain reaches its run deadline with entries still queued or in flight, When that deadline is hit, Then the run concludes, its in-flight entry is requeued, and Maestro starts a continuation run automatically. The role's timeout is set explicitly for drains (design picks the value).

**Herdr hosting**

- Given the herdr workspace already open on the main checkout (matched by cwd) has no `merge-queue` tab, When a merge-queue run starts, Then a `merge-queue` tab is created in that workspace and no new workspace is opened.
- Given that workspace already has a `merge-queue` tab containing a pane Maestro itself started there for an earlier merge-queue run, When a new merge-queue run starts, Then that pane is reused or replaced, no new workspace is opened, and the workspace is not renamed.
- Given no herdr workspace matches the main checkout by cwd, When a merge-queue run starts, Then no tab is shown, the run proceeds headless with its log on disk, no workspace is created, and this is reported in the enqueue result.
- Given several herdr workspaces match the main checkout by cwd, When a merge-queue run starts, Then one is picked by a deterministic rule (design decides the rule) and that choice is reported.
- Given any pane not started by Maestro in the `merge-queue` tab for an earlier merge-queue run, When a merge-queue run starts or updates its display, Then no input is written to that pane.
- Given the `merge-queue` role, When it runs, Then no run is launched with `--dangerously-bypass-approvals-and-sandbox`, `bypassPermissions`, or `danger-full-access`.
- Given the `merge-queue` role's model selection, When a run is dispatched, Then its tier is pinned to claude tiers (sonnet, escalating to opus) rather than drawn from the weight pool.
- Given a mux without support for the tab primitives this feature needs (e.g. cmux), When a merge-queue run starts, Then it is treated the same as zero matching workspaces: headless, no tab, reported in the enqueue result. Full cmux tab parity is out of scope.

**Owner wait and notifications**

- Given an owner calls `merge_queue_wait {pr}` for an entry that reaches a terminal state, Then it returns the same outcome recorded for that entry: merged with `merge_sha`, bounced with reason, or failed with reason.
- Given an entry reaches merged, bounced, or failed, When that outcome is recorded, Then the main checkout's workspace is notified with the PR, the outcome, and the `merge_sha` or reason, on a best-effort basis.
- Given no mux or no target pane exists, When an entry reaches a terminal state, Then the notify is skipped without failing the run.

**Manual fallback and docs**

- Given no multiplexer is configured, When a PR is enqueued, Then `merge_queue_enqueue` returns `manual` with a command that runs the same headless merge-queue run in the main checkout, recording outcomes the same way so `merge_queue_wait` works for it.
- Given the headless design replaces the interactive controller, When this feature ships, Then the merge-queue prompt (`agents/merge-queue.md`), the merge-queue skill (`plugin/skills/merge-queue/SKILL.md`), and related docs are updated to describe the headless, dispatched flow instead of the idle-until-messaged interactive controller.

## Out of scope

- Changing the queue's integration and merge policy: trivial-conflict rules and `pr_merge` gates in `plugin/skills/merge-queue/SKILL.md:1-27` are unchanged.
- Full cmux tab parity: a mux without the needed tab support is treated like zero matching workspaces (headless, no tab, reported in the enqueue result), not as an error or a thing to build full parity for.
- Any change to how PRs are integrated, tested, or gated once a run picks them up — only how the run that drains the queue is started, hosted, and reported on changes.

## Risks and open questions

- **Tab targeting in `host()` (design/HLD).** `host()`/`PaneRegistry.claim` always buckets new panes into a `"workers"`/`"workers-N"` tab (`src/store/panes.ts:61-64`, `src/mux/herdr.ts:111-145`); there is no parameter for a caller-chosen, always-reused tab label like `"merge-queue"`. `openTab` (`src/mux/mux.ts:50`) creates a labelled tab but isn't wired to runs, attempts, `pane_ref`, or conclusion tracking. Design/HLD must decide whether to extend `host()`/`HostOpts` with an optional tab label, add a new host-like path built on `openTab` plus manual attempt/pane-ref bookkeeping, or something else.
- **Workspace tie-break rule (design/HLD).** When several herdr workspaces match the main checkout by cwd, design/HLD must decide the deterministic rule for which one is picked.
- **Drain timeout value (design/HLD).** The role's run deadline for a drain must be set explicitly; design/HLD must pick the value.
- **Fate of `findController`/`openWorkspace`/`startController`, and how much of `session.ts` is retired (design/HLD).** If the headless design no longer needs an interactive controller, design/HLD must decide how much of `src/queue/session.ts` is rewritten versus left in place for other call paths (e.g. `startWork`/`createWorktree`/`openWorktree`) that may still use these mux methods.

**Suggested implementation order:** worker capability and outcome contract, then singleton lifecycle and recovery, then herdr hosting, then owner wait and notifications, then manual fallback and docs.

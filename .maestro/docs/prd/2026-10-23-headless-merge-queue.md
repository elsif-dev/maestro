# Headless merge queue

**Status:** Draft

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
2. An owner can learn a specific PR's outcome (merged with `merge_sha`, bounced with reason, or failed with reason) via a single tool call, without needing to be present for a `SendMessage` at the moment it arrives.
3. The main checkout's existing herdr workspace never gains an extra workspace, never has an unrelated pane hijacked, and is never renamed, across repeated drain cycles. Measured by: the `merge-queue` tab exists at most once per workspace and the workspace label is unchanged after any number of enqueue/drain cycles.
4. A crashed or stale merge-queue run no longer strands in-flight queue entries indefinitely — they are detected and requeued without manual intervention.
5. Operators without a mux retain a working manual command path with no loss of function versus today.

## Sub-features

| Id | Sub-feature | Epic | Serves | Depends on | Issue |
| --- | --- | --- | --- | --- | --- |
| F1 | Headless merge queue | — | Feature controllers that enqueue PRs; the human watching the main workspace; operators without a mux | — | #63 |

### F1. Headless merge queue

As a feature controller or human watching the main workspace, I want the merge queue to run as a headless, dispatched worker that reports into a single reused tab and answers a direct wait tool, so that enqueuing a PR never hijacks a pane, renames the workspace, or leaves me without a clear outcome.

- Given no merge-queue run is live, When a PR is enqueued, Then exactly one headless run is started to drain the queue.
- Given a merge-queue run is already live, When another PR is enqueued, Then no second run is started.
- Given a live merge-queue run, When `merge_queue_next` returns `null`, Then the run exits without being replaced by an idle, waiting controller.
- Given the main checkout's existing herdr workspace has no `merge-queue` tab, When a merge-queue run starts, Then a `merge-queue` tab is created in that workspace and no new workspace is opened.
- Given the main checkout's existing herdr workspace already has a `merge-queue` tab, When a new merge-queue run starts, Then that tab is reused, no new workspace is opened, no text is typed into a pre-existing unrelated pane, and the workspace is not renamed.
- Given the `merge-queue` role, When it runs, Then its available tools come from the new `queue` grant only, and no run is launched with `--dangerously-bypass-approvals-and-sandbox`, `bypassPermissions`, or `danger-full-access`.
- Given the `merge-queue` role's model selection, When a run is dispatched, Then its tier is pinned to claude tiers (sonnet, escalating to opus) rather than drawn from the weight pool.
- Given an owner calls `merge_queue_wait {pr}`, When that PR is merged, Then the tool returns a merged result with `merge_sha`.
- Given an owner calls `merge_queue_wait {pr}`, When that PR is bounced, Then the tool returns a bounced result with a reason.
- Given an owner calls `merge_queue_wait {pr}`, When that PR's queue processing fails, Then the tool returns a failed result with a reason.
- Given a PR reaches merged, bounced, or failed, When that outcome is recorded, Then a mux notify fires for the outcome.
- Given no multiplexer is configured, When a PR is enqueued, Then the manual fallback (writing the prompt to a file and printing a `claude "$(cat …)"` command) remains available.
- Given a merge-queue run has crashed or gone stale, When a new enqueue or resume is attempted, Then the crashed/stale run is detected, any entries left in-flight are requeued, and a fresh run is started.
- Given the headless design replaces the interactive controller, When this feature ships, Then the merge-queue prompt (`agents/merge-queue.md`), the merge-queue skill (`plugin/skills/merge-queue/SKILL.md`), and related docs are updated to describe the headless, dispatched flow instead of the idle-until-messaged interactive controller.

## Out of scope

- Changing the queue's integration and merge policy: trivial-conflict rules and `pr_merge` gates in `plugin/skills/merge-queue/SKILL.md:1-27` are unchanged.
- Supporting cmux beyond the existing no-mux/manual behaviour, unless it turns out to be trivial during design — `cmux.ts`'s support for the optional `Multiplexer` methods this feature touches was not surveyed in depth; it may fall back to the manual path the way herdr already can.
- Any change to how PRs are integrated, tested, or gated once a run picks them up — only how the run that drains the queue is started, hosted, and reported on changes.

## Risks and open questions

- **Tab targeting in `host()` (design/HLD).** `host()`/`PaneRegistry.claim` always buckets new panes into a `"workers"`/`"workers-N"` tab (`src/store/panes.ts:61-64`, `src/mux/herdr.ts:111-145`); there is no parameter for a caller-chosen, always-reused tab label like `"merge-queue"`. `openTab` (`src/mux/mux.ts:50`) creates a labelled tab but isn't wired to runs, attempts, `pane_ref`, or conclusion tracking. Design/HLD must decide whether to extend `host()`/`HostOpts` with an optional tab label, add a new host-like path built on `openTab` plus manual attempt/pane-ref bookkeeping, or something else.
- **Identifying "the main checkout's existing herdr workspace" (design/HLD).** `workspaceFor` (`src/dispatch/launch.ts:170-182`) only resolves a saved workspace ref for checkouts created through `worktree/manage.ts`, which never runs for `cfg.mainCheckout`. Herdr's default-workspace fallback (`HERDR_WORKSPACE_ID` env, else a `"maestro"`-labelled workspace) may not be the workspace the human is actually watching. Design/HLD must decide whether a new resolution method is needed (e.g. cwd-matching against any pane, not just agent-bearing ones) or a new mux method.
- **Tool exposure for a `read`-access role (design/HLD).** `dispatch`/`wait`/`pr_watch`/`pr_merge`/`merge_queue_*` are registered unconditionally on the worker MCP server; `claude.ts`'s `command()` only restricts the built-in Claude tool surface by access level, with no existing per-grant allowlist mechanism for these tools analogous to the `issues`-grant pattern. Design/HLD must decide how the new `queue` grant extends `--allowedTools` for a `read`-access `merge-queue` role.
- **Liveness and crash detection for a headless run (design/HLD).** `aliveFor` is built around polling a mux pane ref (`src/queue/session.ts:21-39`); a dispatched run already carries its own conclusion state (`store.getRun(id)?.concluded_at`) and attempt `pane_ref`. Design/HLD must decide whether the singleton "one run per drain" check reads run/attempt state directly instead of, or in addition to, `mux.alive`, and whether `STALE_MS` still applies or a concluded run unambiguously settles liveness.
- **Resume trigger when a run exits mid-drain race (design/HLD).** The run loops `merge_queue_next` until `null`, then exits; `merge_queue_enqueue`/the owner's resume path must then start a new run rather than wake an idle one. Design/HLD must decide the exact trigger mechanism and how it avoids racing a run that has returned `null` but has not yet exited.
- **Fate of `findController`/`openWorkspace`/`startController` for this feature (design/HLD).** If the headless design no longer needs an interactive controller, design/HLD must decide how much of `src/queue/session.ts` is rewritten versus left in place for other call paths (e.g. `startWork`/`createWorktree`/`openWorktree`) that may still use these mux methods.
- **cmux parity (design/HLD).** Whether cmux can show a `"merge-queue"` tab at all, or must always fall back to the manual command, was not verified in discovery and is left to design/HLD.

# Maestro merge queue — design

Date: 2026-10-21. Branch: `feat/merge-queue`. Builds on the gated PR merge (`2026-10-21-maestro-pr-merge-design.md`, PR #13).

## Problem

Many worktree controllers finish in parallel, each branch cut from an older `main`. `pr_merge` requires a reviewer approval of the exact head tree, so after one branch lands every other branch must merge `main`, re-test and be re-reviewed before it can merge. Today the starting session does this by hand, one branch at a time.

## Goal

A controller with a green PR calls `merge_queue_enqueue` and goes idle. One merge-queue session per repo takes entries in order and, for each, integrates `main`, tests, gets a reviewer approval of the integrated tree and merges through `pr_merge`. It reports `merged` or `bounced` back to the owner. The queue never bypasses a `pr_merge` gate.

Success: N parallel branches land without the starting session hand-holding, and every bounce reaches its owner with actionable detail (conflicting files, failing tests, reviewer findings or failing gates).

## Decisions

| Question | Decision |
|---|---|
| Agent form | One long-running interactive Claude session per repo, singleton-locked in the store, started by `startWork`-style plumbing. It has the full `maestro` MCP. It delegates mechanical steps to dispatched runs. |
| Integrate strategy | `git merge origin/main` in the **owner's worktree**, then push. No rebase, no force-push. |
| Where the queue runs | The queue session's cwd is the main checkout. It acts on owner worktrees with `git -C <wt>` and the `cwd` argument of `dispatch`, `pr_watch` and `pr_merge`. It makes no edits in the main checkout. |
| Conflicts and red tests | The queue resolves trivial conflicts only. Anything else, and any red test, bounces to the owner. |
| No GitHub | v1 is GitHub-only. An entry must be an open PR, and merging is always `pr_merge`. With no PR, `merge_queue_enqueue` fails with a usage error. |
| PR labels | GitHub labels mirror the queue on the PRs: `merge-queue` on every coordinated PR, and `merge-queue:on-deck` on the one PR currently being integrated and merged. The store is the source of truth; labels are a visible mirror. |
| Batching | No speculative batching (YAGNI). Exactly one entry is active at a time. |

Why the owner's worktree: `reviewed()` in `src/pr/gates.ts` counts only reviewer runs whose `cwd` is inside the PR's worktree, and `pr_merge` finds its PR from the worktree's `pr` state. Working in the owner's worktree satisfies both gates unchanged. Working in a separate checkout would need branch-keyed variants of both.

## Components

### `src/queue/` (new, deterministic)

- `queue.ts`: entry CRUD, ordering, the state machine and transition validation. It takes a `Store` and a `Clock`, and never reads `process.env`.
- `labels.ts`: the label mirror. It adds and removes labels through an injected PR client and creates missing labels. Label failures are reported and never abort a queue step.
- `session.ts`: the singleton lock and starting the queue session through the multiplexer. A fake mux in tests.

### Store

New append-only migration `2026-10-21-merge-queue`:

```sql
CREATE TABLE merge_queue (
  id INTEGER PRIMARY KEY,
  pr INTEGER NOT NULL,
  branch TEXT NOT NULL,
  worktree TEXT NOT NULL,
  report_to TEXT NOT NULL,
  enqueued_at INTEGER NOT NULL,
  state TEXT NOT NULL,
  tested_tree TEXT,
  reason TEXT,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX merge_queue_active ON merge_queue(pr)
  WHERE state NOT IN ('merged', 'failed', 'dequeued');
CREATE TABLE merge_queue_lock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  session TEXT,
  workspace TEXT,
  heartbeat_at INTEGER NOT NULL
);
```

The `Store` interface gains a `mergeQueue` accessor in both the SQLite and in-memory stores, following the existing accessors.

### States

```
queued → integrating → testing → reviewing → merging → merged
   ↑         │            │          │          │
   └─ (re-enqueue) ← bounced ←───────┴──────────┘
any active → failed (unrecoverable tool error) | dequeued (owner)
```

- Only one entry can be in `integrating`, `testing`, `reviewing` or `merging` at a time.
- `bounced` is not active. The owner re-enqueues after fixing, and the entry returns to `queued` with its **original `enqueued_at`**, so it keeps its place in line.
- `merge_queue_dequeue` is refused while the entry is `merging`.
- Illegal transitions are rejected with a usage error.
- On queue-session start, an entry left in a mid state is reset to `queued` at its original position. Re-running is safe because every step re-checks head and tree.

### Labels

| Event | `merge-queue` | `merge-queue:on-deck` |
|---|---|---|
| enqueue / re-enqueue | add | — |
| `next` claims the entry | — | add |
| merged | (left on the merged PR) | remove |
| bounced / failed / dequeued | remove | remove |

On start, the queue session reconciles: it removes labels from PRs that have no active entry and adds missing ones. The labels are created in the repo if absent.

### MCP tools (with a `maestro queue …` CLI mirror)

| Tool | Caller | Behaviour |
|---|---|---|
| `merge_queue_enqueue {cwd?, report_to}` | Controller | Reads the PR from the worktree's `pr` state (usage error if none). Inserts the entry, or re-queues a `bounced` one. Adds the `merge-queue` label. Ensures the queue session is alive, starting it if not. Returns position, entry and, when the session was already running, `notify` (its session name), which the controller messages with `SendMessage`, since the MCP server cannot send cross-session messages. |
| `merge_queue_status` | Anyone | Ordered entries with state, reason, `tested_tree` and the lock holder. |
| `merge_queue_dequeue {pr?, cwd?}` | Owner | Marks the entry `dequeued` and removes the labels. |
| `merge_queue_next` | Queue session | Heartbeats, claims the oldest `queued` entry as `integrating` and adds on-deck. Returns it, or `null` when the queue is empty or another entry is active. |
| `merge_queue_update {pr, state, tested_tree?, reason?}` | Queue session | Heartbeats, validates the transition, writes it and updates the labels. |

### Singleton session

- `merge_queue_enqueue` reads `merge_queue_lock`. The session counts as alive when the multiplexer's `alive(workspace)` returns true. Under `none` mux, it counts as alive when `heartbeat_at` is within 15 minutes.
- If the session isn't alive, enqueue opens a workspace labelled `merge-queue` at the main checkout and starts `claude` with the merge-queue prompt, then writes the lock.
- If the session is alive, enqueue returns its name as `notify` and the controller messages it. The lock's `session` stays null until the session passes its own `ListAgents` name to `merge_queue_next`.
- When the mux cannot start a controller, enqueue returns the command to run, like `start_work` does.

### Agent prompt and skill

- `agents/merge-queue.md` holds the session prompt. `plugin/skills/merge-queue/SKILL.md` holds the per-entry loop. Because the agent is a session, not a dispatched worker (workers lack `dispatch`, `wait` and `pr_merge`), it is not registered as a role in `agents/agents.yml`. `session.ts` reads the prompt file directly.
- The loop, per entry from `merge_queue_next`:
  1. Message `report_to`: the queue is integrating its branch, so do not commit or push until told.
  2. `git -C <wt> fetch origin`, then `git -C <wt> merge origin/main`. If HEAD already contains `origin/main`, skip to step 5.
  3. On conflict: resolve only trivial conflicts, as defined below. Otherwise `git merge --abort` and bounce with the conflicting paths.
  4. Update to `testing`. Dispatch `qa` with `cwd=<wt>` on the cheapest cloud tier, briefed to run `workflow.test_command` once, edit nothing, and report totals and failures. If red: `git -C <wt> reset --hard` to the pre-merge head (nothing was pushed) and bounce with the failures. If green: push.
  5. Update to `reviewing`, with `tested_tree` set to the head tree. Dispatch `reviewer` with `cwd=<wt>` on the integrated diff, tagged `reviews:` the owner's last review run when known. If the verdict is not approve, bounce with the findings.
  6. `pr_watch {cwd: <wt>}` until green or `no_checks`. Red checks bounce.
  7. Update to `merging`. `pr_merge {cwd: <wt>}`. A refusal bounces with each failing gate's detail. A tool error marks the entry `failed`.
  8. On success, update to `merged` and message `report_to` with the PR, url and `merge_sha`. Then call `merge_queue_next` again.
- **Trivial conflicts are:** lockfiles regenerated by the package manager; pure appends on both sides of an append-only list (for example `src/store/migrations.ts` entries, CHANGELOG, index lists), kept in main-then-branch order; import-list unions; and docs ordering. The queue never edits logic. If unsure, it bounces.
- Bounce means: `merge_queue_update {state: "bounced", reason}`, then message `report_to` with the reason and the next step ("fix, then `merge_queue_enqueue` again").
- When the queue is empty, the session stays idle until an enqueue message wakes it.
- Messages go to `report_to` by `SendMessage`. If the session isn't listed by `ListAgents`, the message goes to the queue's own user.

### Wiring

- `src/worktree/coordination.ts` "When you finish" becomes: PR → `pr_watch` green → `merge_queue_enqueue {report_to: <this session>}` → idle until the queue messages back. On bounce, fix, re-review and re-enqueue. On merged, notify the starter with the `merge_sha` and run the existing teardown.
- A direct `pr_merge` remains allowed when the branch already contains `origin/main` and the queue is empty. The skill says to prefer the queue whenever other entries exist.
- `plugin/skills/pr-merge` and `plugin/skills/pull-request` get the matching text.
- Before editing `coordination.ts`, the skills or `migrations.ts`, coordinate with `feat-inbox-nudge`, which also appends a migration and changes messaging.

## Error handling

- Every tool returns usage errors for bad input: no PR, unknown PR, illegal transition, dequeue while merging.
- GitHub label errors are returned as warnings in the tool result; the queue step proceeds.
- If the mux fails to start the session, enqueue still succeeds and returns the manual command.
- A queue session that crashes leaves the lock stale. The next enqueue detects it with `alive` or the heartbeat and starts a new session, which resets mid-state entries.

## Testing

Tests come first and never call real gh, model CLIs or mux.

- `test/queue/queue.test.ts`: ordering, re-enqueue keeps position, a single active entry, transition validation, dequeue refusal, resetting mid-state entries.
- `test/queue/labels.test.ts`: label adds and removes per transition, and reconciliation, against a fake PR client.
- `test/queue/session.test.ts`: lock alive and stale with a fake mux and clock, start versus message, and the manual-command fallback.
- `test/store/migrations.test.ts`: the new migration applies, and the index rejects a second active entry.
- `test/mcp/queue-tools.test.ts`: tool schemas and results.
- Text assertions for `coordination.ts`, the merge-queue prompt and the skill.

## Out of scope

Speculative batching, rebase, local merge without GitHub, queue-side fixes of app code, and priorities other than FIFO.

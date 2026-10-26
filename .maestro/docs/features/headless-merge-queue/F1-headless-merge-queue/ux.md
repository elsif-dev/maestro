# Headless Merge Queue UX
**Status:** Approved
**Feature:** F1 Headless merge queue (#63)
**PRD:** .maestro/docs/prd/2026-10-23-headless-merge-queue.md@200d3fe

## Flows

### Primary flow: Enqueue and wait for outcome
1. A feature controller or human runs `merge_queue_enqueue {pr, worktree, report_to}` from their worktree.
2. The tool returns immediately with status `started` (new driver launched), `running` (driver already live), `headless` (no workspace found, runs detached with log path), `pending` (launch uncertain, diagnostic shown), or `manual` (no mux configured, command provided).
3. The owner calls `merge_queue_wait {pr}` and keeps calling it while it returns `pending` — there is no idle-until-messaged step. Each call blocks up to the normal `wait` bound.
4. On terminal state, `merge_queue_wait` returns the durable outcome: merged with `merge_sha`, bounced with reason and next step, failed with reason, or dequeued.
5. The main checkout's herdr workspace (if any) receives a best-effort notification with the outcome.

### Observer flow: Watching the queue tab
1. A human has the main checkout open in herdr.
2. When a merge-queue run starts, a `merge-queue` tab appears (or is reused) in that existing workspace — no new workspace is created, no pane is hijacked, the workspace label is unchanged.
3. The tab shows the driver's header, then for each entry one line per state transition, each followed by an indented activity tail: short lines summarizing the tool calls and dispatches that happened in that state (see "Activity tail rendering rules" below), not raw JSONL.
4. Child runs appear in the tail at the state that dispatched them: `qa` under `[TESTING]` (dispatched once integration is clean), `reviewer` under `[REVIEWING]`, and `pr_watch`'s checks line in the tail just before the `[MERGING]` line.
5. The tab remains after the drain completes, showing the final "queue empty, driver exiting" line.

### Recovery flow: Crash or stale driver
1. A driver crashes or becomes unreachable.
2. On next enqueue, explicit `maestro queue resume`, or when a concluding run sees queued/in-flight entries, the system detects the dead driver (via PID + process start identity, or 30s heartbeat grace for concluded run).
3. In-flight entries are requeued, a new driver is launched, and the new driver continues draining.
4. The tab (if any) shows a "recovery: requeued N in-flight entries" notice and continues.

### Deadline flow: Drain deadline and continuation
1. A drain reaches its 120-minute run deadline with an entry still queued or in flight.
2. The tab shows a `[DEADLINE]` notice naming the run that hit its deadline, the entry it requeued, and the continuation run it is starting.
3. A new `[MAESTRO QUEUE]` header line appears for the continuation run, at the next lock generation, marked `(continuation of <prior run>)`.
4. The continuation resumes draining from the requeued entry; already-terminal entries from the prior run are untouched.

### Exit-race flow: Enqueue during the null-to-conclusion gap
1. A run's `merge_queue_next` call returns `null`, but the run has not yet concluded (it is still finishing its final transaction).
2. A PR is enqueued during that window. It cannot be claimed by the departing run, and no second driver is launched while the lock is still held.
3. When the run concludes, its final transaction checks for queued work in the same transaction that would otherwise clear the lock; finding the new entry, it keeps the lock and starts a continuation run instead of exiting empty.
4. The tab shows a `[CONTINUATION]` notice naming the entry that was picked up this way, so the observer can see it was not lost, only delayed to the next run.

### Manual fallback flow: No mux configured
1. Enqueue returns `manual` with a command: `cd <mainCheckout> && maestro queue resume --foreground`.
2. Running that command starts a headless driver that writes its log to disk, rendered with the same lines and activity tails a tab would show.
3. `merge_queue_wait` still works and returns the durable outcome.

## Activity tail rendering rules

Each per-entry state line (`[INTEGRATING]`, `[TESTING]`, `[REVIEWING]`, `[MERGING]`) may be followed by zero or more indented tail lines summarizing what happened while the entry was in that state. These render from the worker's structured tool-call and result events, never from raw JSONL:

- **Which events show:** git operations run against the owner worktree (`fetch`, `merge`, conflict resolution, `add`/`commit`, `reset --hard`, `push`) with their outcome; a `dispatch` call to a child role, rendered as `dispatched <role> <run_id> (<tier note, if any>)`; that child's concluding result, rendered as `<role> <run_id> → <outcome>` once `wait` returns; a `pr_watch` call rendered as `pr_watch <run_id> checks → <green|no_checks|red detail>`; and `pr_merge`'s result. Assistant reasoning text and non-terminal tool arguments are not shown.
- **Format:** `  · <summary>` — two leading spaces, a middot, then the summary. One line per event, in the order it happened.
- **Truncation:** each tail line is truncated to fit the mockups' ~96-column content width (100ch page width minus the 2-space indent and middot); truncated lines end with `…`. File-path lists (e.g. conflicting paths) are shown in full up to that width, then `, …(N more)`.
- **Child runs:** referenced by run ID only (`run_qa_1`, `run_rev_1`, `run_pw_1`), never by their full dispatch arguments; the run ID is the thing an observer can look up with `status`/`wait` if they need more detail.
- **State lines themselves** stay terse (PR, branch, state, and only durable fields like `tested_tree` or `sha`); the activity tail is where the "what happened" detail lives.

See `mockups/tab-happy-path.html`, `mockups/tab-bounce-conflict.html`, `mockups/tab-crash-recovery.html`, and `mockups/tab-deadline-continuation.html` for rendered examples.

## Screens and states

- Herdr tab: Happy path (2 PRs) uses `mockups/tab-happy-path.html`
- Herdr tab: Bounce on trivial fix, red tests, and conflict uses `mockups/tab-bounce-conflict.html`
- Herdr tab: Crash recovery uses `mockups/tab-crash-recovery.html`
- Herdr tab: Drain deadline, continuation, and exit race uses `mockups/tab-deadline-continuation.html`
- Herdr tab: Headless (no workspace) uses `mockups/tab-headless.html`
- Enqueue results uses `mockups/enqueue-results.html`
- Wait results uses `mockups/wait-results.html`
- Status & resume uses `mockups/status-resume.html`
- Notify payloads uses `mockups/notify-payloads.html`
- Owner coordination text uses `mockups/coordination-text.html`

| Screen / State | Mockup | Description |
|----------------|--------|-------------|
| Herdr tab: Happy path (2 PRs) | `mockups/tab-happy-path.html` | Driver header, two PRs progressing through integrating → testing → reviewing → merging → merged, each state line followed by its activity tail (git ops, `qa`/`reviewer`/`pr_watch`/`pr_merge` calls and outcomes), final "queue empty, driver exiting" |
| Herdr tab: Bounce on trivial fix, red tests, and conflict | `mockups/tab-bounce-conflict.html` | Three entries: a trivial lockfile conflict resolved per policy and merged; a red-tests bounce (git reset, failure detail); a non-trivial conflict in `src/queue/ops.ts` and `src/queue/driver.ts` that bounces with the conflicting paths |
| Herdr tab: Crash recovery | `mockups/tab-crash-recovery.html` | Driver notices dead predecessor, shows recovery notice, requeues entries, continues with full activity tails |
| Herdr tab: Drain deadline, continuation, and exit race | `mockups/tab-deadline-continuation.html` | A drain hits its 120-minute deadline mid-entry, shows `[DEADLINE]`, a continuation run's header at the next generation, then a `[CONTINUATION]` notice for a PR enqueued during the null→conclusion exit race |
| Herdr tab: Headless (no workspace) | `mockups/tab-headless.html` | No herdr workspace matches; driver runs detached, its disk log shows the same lines a tab would, log path shown in enqueue result |
| Enqueue results | `mockups/enqueue-results.html` | JSON + human summary for each status: started, running, headless, pending, manual |
| Wait results | `mockups/wait-results.html` | JSON for merged (with merge_sha), bounced (reason, next step), failed, dequeued, pending (state, position), usage error, and the pending→terminal owner polling loop |
| Status & resume | `mockups/status-resume.html` | `merge_queue_status` output and `maestro queue resume` output with driver/lock state |
| Notify payloads | `mockups/notify-payloads.html` | Title, body, and `Notice`-typed level (`info`/`warning`/`error`, per `src/mux/mux.ts`) for merged, bounced, failed notifications |
| Owner coordination text | `mockups/coordination-text.html` | `coordinationSection()` output in `src/worktree/coordination.ts`, showing the old → new diff for the one paragraph this feature changes, telling owners to call `merge_queue_wait` in a loop until terminal instead of staying idle for a message |

## Accessibility

- **No color-only meaning:** Every state has a text label (e.g., `[INTEGRATING]`, `[MERGED]`, `[BOUNCED]`, `[FAILED]`, `[DEQUEUED]`, `[DEADLINE]`, `[CONTINUATION]`, `[RECOVERY]`). Color is decorative only; removing all CSS still leaves a fully readable transcript.
- **Screen-reader friendly:** Lines are plain text with clear labels; no box-drawing characters convey meaning alone. State transitions and activity-tail lines are announced as plain text, in document order.
- **Monospace, fits ~100 columns:** All output uses monospace font; lines wrap cleanly at ~100 chars; activity-tail lines truncate (see rendering rules) rather than overflow.
- **ANSI-safe:** Output reads well with or without color; color is opt-in via standard ANSI codes.
- **High contrast:** Both dark and light themes meet WCAG AA contrast (≥4.5:1) for normal text. `mockups/assets/tokens.css` defines separate color values per `prefers-color-scheme` branch — not just a background/foreground swap — so that accent, warn, error, info, and muted tones that read fine on `#1e1e1e` are darkened enough to stay legible on `#ffffff`.
- **Keyboard accessible:** All interactions (enqueue, wait, status, resume) are CLI commands; no mouse-dependent UI.

## Mockup details

### 1. Herdr tab: Happy path (`mockups/tab-happy-path.html`)
Driver header:
```
[MAESTRO QUEUE] gen=3 driver=abc123 run=run_xyz model=sonnet ws=main session=herdr-1
```
Per-entry lines with activity tails (abridged; full detail in the mockup):
```
#42  feat/auth  [INTEGRATING]
  · git -C wt/feat-auth fetch origin → up to date
  · git -C wt/feat-auth merge origin/main --no-edit → clean
#42  feat/auth  [TESTING]
  · dispatched qa run_qa_1 (cheapest cloud tier) → passed, 128/128
#42  feat/auth  [REVIEWING]  tested_tree=b2c3d4e
  · dispatched reviewer run_rev_1 → approve
  · pr_watch run_pw_1 checks → green
#42  feat/auth  [MERGING]
  · pr_merge → merged
#42  feat/auth  [MERGED]       sha=a1b2c3d
...
[QUEUE EMPTY]  driver exiting
```
Note the `qa` reference moved out of the `[INTEGRATING]` line (it is dispatched once integration is clean, at `[TESTING]`) and `pr_watch`'s checks line sits in the tail directly above `[MERGING]`.

### 2. Herdr tab: Bounce on trivial fix, red tests, and conflict (`mockups/tab-bounce-conflict.html`)
Three entries show the full bounce-policy range from `plugin/skills/merge-queue/SKILL.md`:
- `#42` hits a lockfile conflict, which is trivial per policy; the tail shows it resolved (`add`, `commit --no-edit`) and the entry proceeds through merge.
- `#43` integrates cleanly but its dispatched `qa` run comes back red; the tail shows `git reset --hard` to the pre-merge head (nothing was pushed) and the entry bounces with the failing test names.
- `#44` hits a conflict in `src/queue/ops.ts` and `src/queue/driver.ts` — not trivial — so the tail shows `merge --abort` and the entry bounces naming both conflicting paths, per the skill's "if unsure, it bounces" rule.
```
#43  feat/billing  [TESTING]
  · dispatched qa run_qa_2 (cheapest cloud tier) → failed, 2/87 red (test/billing/invoice.test.ts)
  · git -C wt/feat-billing reset --hard 9c8b7a6 (pre-merge head; nothing was pushed)
#43  feat/billing  [BOUNCED]      reason=red tests: test/billing/invoice.test.ts (2 failing); fix, then merge_queue_enqueue again
#44  feat/db       [INTEGRATING]
  · git -C wt/feat-db merge origin/main --no-edit → conflict in src/queue/ops.ts, src/queue/driver.ts
  · not trivial (logic conflict); git -C wt/feat-db merge --abort
#44  feat/db       [BOUNCED]      reason=conflict in src/queue/ops.ts, src/queue/driver.ts; fix, then merge_queue_enqueue again
```

### 3. Herdr tab: Crash recovery (`mockups/tab-crash-recovery.html`)
```
[MAESTRO QUEUE] gen=4 driver=def456 run=run_uvw model=sonnet ws=main session=herdr-1
[RECOVERY]  previous driver dead (no heartbeat 35s); requeued 2 in-flight entries
#42  feat/auth  [INTEGRATING]
  · git -C wt/feat-auth fetch origin → up to date
  ...
[QUEUE EMPTY]  driver exiting
```
Entries requeued by recovery re-run their full activity tail from the top (integration is re-checked, not resumed mid-step), matching "recheck remote PR state and worktree before acting" in the architecture's exit-race handling.

### 4. Herdr tab: Drain deadline, continuation, and exit race (`mockups/tab-deadline-continuation.html`)
```
[MAESTRO QUEUE] gen=5 driver=ghi789 run=run_aaa model=sonnet ws=main session=herdr-1
#44  feat/db  [TESTING]
  · dispatched qa run_qa_9 (cheapest cloud tier) → running
[DEADLINE] run_aaa hit 120 min; requeued #44; starting continuation run run_bbb
[MAESTRO QUEUE] gen=6 driver=ghi789 run=run_bbb model=sonnet ws=main session=herdr-1 (continuation of run_aaa)
#44  feat/db  [INTEGRATING]
  ...
#44  feat/db  [MERGED]      sha=9f8e7d6
[CONTINUATION] run_bbb saw #45 at conclusion: enqueued while run_aaa awaited null → conclusion (exit race); picked up here, not lost
#45  feat/ui  [INTEGRATING]
  ...
[QUEUE EMPTY]  driver exiting
```
The `[DEADLINE]` notice names the run that hit its bound, the entry requeued, and the continuation run id. The continuation's header line is a normal `[MAESTRO QUEUE]` header at the next generation, with `(continuation of <prior run>)` appended so an observer can tell this is the same drain resuming, not an unrelated new one. The `[CONTINUATION]` notice is distinct from `[RECOVERY]`: recovery responds to a dead process; continuation responds to a deadline or an exit-race entry picked up by a still-healthy driver.

### 5. Herdr tab: Headless (`mockups/tab-headless.html`)
No tab is created. The disk log (`log_path` from the enqueue result) contains the exact same header, state, and activity-tail lines a tab would show. The enqueue result:
```
{
  "status": "headless",
  "entry_id": 42,
  "position": 1,
  "log_path": "/home/user/.maestro/runs/merge-queue/run_xyz.log",
  "reason": "no herdr workspace matched main checkout"
}
```
Human summary: `Enqueued #42 at position 1 (headless: no herdr workspace matched main checkout; log at /home/user/.maestro/runs/merge-queue/run_xyz.log)`

### 6. Enqueue results (`mockups/enqueue-results.html`)

| Status | JSON | Human summary |
|--------|------|---------------|
| `started` | `{"status":"started","entry_id":42,"position":1,"driver_id":"abc123","generation":3,"workspace":"herdr-1","tab":"merge-queue"}` | `Started queue driver (gen 3) in workspace herdr-1 tab merge-queue; enqueued #42 at position 1` |
| `running` | `{"status":"running","entry_id":43,"position":2,"driver_id":"abc123","generation":3,"workspace":"herdr-1","tab":"merge-queue"}` | `Queue already running (gen 3, driver abc123); enqueued #43 at position 2` |
| `headless` | `{"status":"headless","entry_id":44,"position":1,"log_path":"/home/user/.maestro/runs/merge-queue/run_xyz.log","reason":"no herdr workspace matched main checkout"}` | `Enqueued #44 at position 1 (headless: no herdr workspace matched main checkout; log at /home/user/.maestro/runs/merge-queue/run_xyz.log)` |
| `pending` | `{"status":"pending","entry_id":45,"position":1,"diagnostic":"launch claim held by pid 12345 but process not confirmed; lease expires in 25s"}` | `Enqueued #45 at position 1 (pending: launch claim held by pid 12345 but process not confirmed; lease expires in 25s)` |
| `manual` | `{"status":"manual","entry_id":46,"position":1,"command":"cd /home/user/maestro && maestro queue resume --foreground"}` | `No multiplexer configured. Run manually: cd /home/user/maestro && maestro queue resume --foreground` |

### 7. Wait results (`mockups/wait-results.html`)

| Outcome | JSON |
|---------|------|
| Merged | `{"entry_id":42,"pr":42,"state":"merged","merge_sha":"a1b2c3d4e5f6"}` |
| Bounced | `{"entry_id":42,"pr":42,"state":"bounced","reason":"trivial conflict in package-lock.json","next_step":"fix, then merge_queue_enqueue again"}` |
| Failed | `{"entry_id":42,"pr":42,"state":"failed","reason":"pr_merge gate failed: required status check 'ci/build' not found"}` |
| Dequeued | `{"entry_id":42,"pr":42,"state":"dequeued"}` |
| Pending (timeout) | `{"entry_id":42,"pr":42,"pending":true,"state":"reviewing","position":1}` |
| Usage error | `{"error":"usage","message":"PR 999 has no queue entry"}` |

The mockup also shows the owner's expected polling loop: call `merge_queue_wait {pr}`; while the result has `"pending": true`, call it again; stop once the result is a terminal state (`merged`, `bounced`, `failed`) or `dequeued`.

### 8. Status & resume (`mockups/status-resume.html`)

`merge_queue_status` output:
```
{
  "lock": {
    "generation": 3,
    "state": "running",
    "driver_id": "abc123",
    "driver_pid": 12345,
    "driver_start": "2026-10-23T10:15:00.000Z",
    "run_id": "run_xyz",
    "pane_ref": "pane_7",
    "heartbeat_at": 1771726500000
  },
  "queue": [
    {"id":42,"pr":42,"state":"merged","merge_sha":"a1b2c3d"},
    {"id":43,"pr":43,"state":"testing"},
    {"id":44,"pr":44,"state":"queued"}
  ]
}
```

`maestro queue resume` output (when driver was dead):
```
[RESUME]  claimed generation 4; previous driver dead (no heartbeat 35s)
[RESUME]  requeued 2 in-flight entries
[RESUME]  launched driver def456 (run_uvw) in workspace herdr-1 tab merge-queue
```

### 9. Notify payloads (`mockups/notify-payloads.html`)

`level` is always one of the `Notice` type's three values from `src/mux/mux.ts` (`type Notice = { title: string; body: string; level: "info" | "warning" | "error" }`) — never the abbreviation `warn`.

| Event | Title | Body | Level |
|-------|-------|------|-------|
| Merged | `PR #42 merged` | `feat/auth → main at a1b2c3d` | `info` |
| Bounced | `PR #42 bounced` | `trivial conflict in package-lock.json; fix, then merge_queue_enqueue again` | `warning` |
| Failed | `PR #42 failed` | `pr_merge gate failed: required status check 'ci/build' not found` | `error` |

### 10. Owner coordination text (`mockups/coordination-text.html`)

Updated `coordinationSection()` output in `src/worktree/coordination.ts`. Everything is unchanged except the one paragraph immediately after the `merge_queue_enqueue` call, shown here as a diff (`-` is the current source text, `+` is new):

```diff
- If it returns `notify`, SendMessage that session one line naming your PR. Then stay idle;
- do not commit or push until the queue messages you. If it returns a manual command, tell your user to run it.
+ If it returns a manual command, tell your user to run it. Call `merge_queue_wait {pr: <number>}`; while it returns
+ `pending`, call it again. It blocks until the queue reports a terminal outcome: merged (with `merge_sha`), bounced
+ (with reason and next step), failed (with reason), or dequeued.
```

Full updated section, for implementation:

```
## When you finish
The starting session is <target>.
Before the PR, have the full suite run once by a light run instead of reading its log yourself: dispatch `qa` on the config's cheapest cloud tier, briefed to run the project's `workflow.test_command` once to completion (allow several minutes), edit nothing, and report pass/fail totals plus every failure's details. Send failures to `dev`, then repeat the check.
When the work is reviewed and green, open a PR with the maestro:pull-request skill (`pr_create`).
Watch it with `pr_watch` until green or no_checks, fixing red checks per the skill's triage. Then call `merge_queue_enqueue {report_to: <your ListAgents name>}`. If it returns a manual command, tell your user to run it. Call `merge_queue_wait {pr: <number>}`; while it returns `pending`, call it again. It blocks until the queue reports a terminal outcome: merged (with `merge_sha`), bounced (with reason and next step), failed (with reason), or dequeued.
On bounced, fix the reason, have the fix reviewed, and call `merge_queue_enqueue` again; it keeps your place.
If a bounce names a gate you cannot fix yourself (for example signoff or an open blocker), send the starting session and your user its detail, then watch with `pr_watch {until: "merged"}` and a long `timeout_min` for a human merge. Done means merged, not green.
If the PR is closed, the watch has an error or hits its timeout, or you abandon the work: message the starting session and your user, then stop.
Once merged, send <target> one SendMessage with the branch, PR number and url, the queue's `merge_sha`, what landed, and test results.
If that session is not listed by ListAgents, tell your user instead.
As the very last action: `git fetch origin`, stop the worktree server if one is running (`maestro serve --stop`), and call `remove_worktree` on your own branch. It removes the worktree and branch first, then closes the workspace, which ends the session.
```

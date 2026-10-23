# Headless merge queue

**Status:** Draft
**Feature:** F1 Headless merge queue (#63)
**PRD:** .maestro/docs/prd/2026-10-23-headless-merge-queue.md@200d3fe
**User-visible:** yes — owners receive a durable PR outcome through `merge_queue_wait`, and observers see one reusable queue tab or an explicit headless status.

## Context

The approved PRD and its discovery notes describe an interactive queue controller that opens a workspace and waits for `SendMessage`. Verified in this checkout: `src/queue/session.ts` uses `findController`, `openWorkspace`, and `startController`; `src/queue/ops.ts` updates an unfenced session string; `src/mcp/worker.ts` currently exposes only inbox, task, and issue tools; `src/mux/herdr.ts` hosts ordinary runs in `workers` tabs; and a run is concluded by the wait path, not merely by its runner reaching a deadline. No feature UX document exists in this feature folder. The specific hosting, lease, and timeout choices below are architectural decisions, not existing behavior.

The queue's integration policy, trivial conflict rules, review gates, and `pr_merge` semantics remain those of the current merge-queue skill. A drain is one bounded worker run, supervised by one small Maestro driver process. The driver owns the queue lock and the optional visible pane. The worker has no pane of its own.

## Decisions

### Use a driver process as the singleton owner

`merge_queue_enqueue`, `merge_queue_wait`, and explicit `maestro queue resume` (with an MCP `merge_queue_resume` equivalent) invoke the same `ensureQueueDriver` path. A SQLite `BEGIN IMMEDIATE` transaction claims a new lock generation with `state=launching`, a random unguessable `driver_id`, and `heartbeat_at`, before process or mux I/O. At most the claimant launches `maestro _queue-drive --id <driver_id>`; contenders return the current state. Record driver PID plus process start identity and optional pane ref after spawn, guarded by `driver_id`. The driver heartbeats every 10 seconds while waiting and records the active `run_id` on the lock. A later generation fences all writes from an old driver.

The driver dispatches `merge-queue` with `mux: none`, `cwd` set to a dedicated queue runtime directory, `worktree: false`, and `timeout_min: 120`; then it calls the existing `wait` path repeatedly until a report exists. It renders readable activity by tailing the run's view log into its own stdout, prefixing attempt changes and final status, while retaining the complete disk log. A driver without a tab writes its own log under `runsDir`. The process must keep calling `wait` even after the runner exits or reaches its deadline, because `wait` performs conclusion and fallback handling. The 120-minute bound limits one drain; it is not an idle lifetime. On deadline, `wait` concludes the run, and the driver starts a continuation if work remains.

Rejected: an interactive Claude controller, or a worker hosted directly in the tab. Both couple queue state to an agent pane and cannot reliably conclude and continue a timed-out run.

### Fence claims and updates by worker run identity

`merge_queue_next` and `merge_queue_update` require `session`; it must equal the current lock's `run_id`, and the lock must be `running`. The worker learns the ID from its own token-bound MCP context: expose a queue-scoped `merge_queue_identity` response, or include the verified run ID in its generated brief, and require it to pass that value. On worker MCP calls, the server additionally compares `session` with the run ID resolved from the token; a caller cannot impersonate another run by guessing its ID. Full MCP and controller-side calls use the same lock check; only the driver may install or replace the lock's `run_id`. Keep claim/transition and lock verification in the same store transaction. Reject superseded calls with a distinct `stale_queue_run` error and do not update heartbeat, labels, or entry state.

The driver requeues active entries before starting a continuation. After any run conclusion, it transactionally checks the lock generation, requeues `integrating`, `testing`, `reviewing`, and `merging` entries, and inspects queued entries. If none remain, it clears the lock in that same transaction. If work remains, it retains the lock and dispatches a fresh run before continuing the wait loop. A PR enqueued after `merge_queue_next` returned `null` but before the worker concluded is therefore seen by the driver after conclusion. A PR enqueued after the lock was cleared atomically wins a new launch claim. The queue still serializes integration: at most one active entry and one live worker run per lock generation.

Rejected: treating `merge_queue_next(null)` as permission for the worker to idle, or updating the existing `session` string on every caller. Both permit an exit race or stale worker mutation.

### Recover only on evidence of death

On enqueue, resume, or wait, inspect a locked driver's PID plus process start identity and, if present, its registered pane. A definitely missing process or pane makes the driver dead. A concluded run with no fresh driver heartbeat is also recoverable; use a 30-second heartbeat grace for that condition. A lock still marked `launching` with no PID is recoverable after a 30-second launch lease. If a liveness probe cannot answer, preserve the lock as alive until the run is conclusively recorded as concluded; do not steal it merely because `STALE_MS` elapsed. For a pre-run uncertain launch, retain the lease while the launching process identity cannot be disproved and surface `pending` plus diagnostics rather than creating a second driver. On proven death, atomically fence the old generation and requeue in-flight entries, then claim a new launch generation. This is an at-least-once *attempt* guarantee: external git/PR effects are checked again before retry, and `pr_merge` gates remain authoritative.

Rejected: heartbeat age alone as proof of death; a paused or unobservable live process could otherwise be duplicated.

### Host only the driver in an existing main-checkout workspace

Add an optional `screen`/tab label to `HostOpts`, thread it through `PaneRegistry.claim`, and let herdr `create()` use it. The driver uses `merge-queue`, with a single-slot policy, while ordinary runs keep `workers` and its current occupancy limit. Extend the registry's reuse eligibility to a completed **driver generation** as well as a concluded ordinary run; record driver ownership and completion explicitly. Reuse only a live pane whose registry row says Maestro claimed it for a previous queue driver and whose prior process is gone. A matching tab containing foreign panes may receive a newly created Maestro pane, but no command is sent to a foreign pane. If the mux cannot safely create a pane there, run headless. Never rename the workspace or call `openWorkspace`.

Add a herdr read-only lookup of open workspaces and their panes' cwd. Normalize real paths; a workspace matches when at least one pane cwd equals `cfg.mainCheckout`. When several match, prefer a matching workspace in the current `HERDR_SESSION`, then the lexicographically smallest `(session ID, workspace ID)`; report the chosen identifiers in enqueue/status. Within that workspace, use the lowest-numbered `merge-queue` tab if duplicate labels preexist, and do not create another. Pass this exact existing workspace ref to `host`; the queue-specific herdr host path must refuse a missing ref instead of taking the ordinary fallback that can create a workspace. The lookup returns no match on unsupported mux APIs; cmux and zero-match herdr use detached hosting with logs on disk. Herdr creation uses `--no-focus` and never creates a workspace.

Rejected: `openTab` alone, because it bypasses registry ownership and conclusion tracking; the existing default herdr workspace lookup may create or select the wrong workspace.

### Restrict worker capability and writes

Add `queue` to `Grants`, mint a `queue` token scope only for the built-in `merge-queue` role, and register `merge_queue_next`, `merge_queue_update`, `dispatch`, `wait`, `pr_watch`, and `pr_merge` in `src/mcp/worker.ts` only behind fresh per-call scope checks. The queue-scoped server constrains child dispatch to `qa` or `reviewer`, with `cwd` equal to the current entry's validated owner worktree; `pr_watch`/`pr_merge` use that same worktree. Add the six queue tool names plus `merge_queue_identity` to Claude `--allowedTools`. Set the role's default tier to `sonnet` and candidates to only `sonnet`/`opus`; enforce the same two-tier allowlist in the fallback selector, since the current `after()` can climb to intervening `sol` even if it is absent from role candidates. Neither Codex nor OpenCode is eligible. Review their adapters for grant schema compatibility, but do not expose a queue role there.

Use `access: write` for the queue role with a new queue-specific Claude sandbox profile: worker cwd is a dedicated queue runtime directory, not the main checkout; `allowWrite` contains only the validated existing owner worktree paths for the current drain plus required temporary space, with no blanket write on cwd or `cfg.mainCheckout`. The driver constructs this set from stored queue entries and verifies each real path is an owned worktree under the configured worktree root. `merge_queue_next` only returns entries whose worktree is in this run's persisted allowlist; if the oldest queued entry was added later outside that set, it returns `null`, leaving the entry queued for a continuation with a refreshed allowlist. Do not use `denyWrite` on the parent main checkout because Claude's deny takes precedence over nested worktree allows. The queue role gets network access for git/GitHub and uses normal sandboxed commands. It may resolve trivial conflicts within owner worktrees but never edit main-checkout files. The runner and MCP server independently enforce their normal permissions; prompt instructions are additional guidance, not the boundary.

Rejected: `read` plus `writable`, which the current schema forbids and Claude's read sandbox does not apply; ordinary `write` rooted at the main checkout, which would allow unwanted main-checkout edits; bypass flags, which are prohibited.

### Store an entry result and make owners wait on it

Append a migration after `2026-10-21-ux-annotations` adding nullable `merge_sha` to `merge_queue` and explicit driver lock columns described below. `merged` requires a nonempty SHA from `pr_merge`; `bounced` and `failed` require a reason. Terminal result and state are one transaction. `merge_queue_wait {pr, for?}` resolves the latest entry ID for that PR once, at call start (order by ID descending), then polls that ID for at most the normal `wait` default/max seconds, returning `{entry_id, pr, state, merge_sha? , reason?}` or `{entry_id, pr, pending: true}`. No entry is a usage error; `dequeued` returns immediately as `dequeued`. Re-enqueue after a prior terminal/dequeued entry creates or selects the new latest ID. Re-enqueue of a bounced open entry preserves its ID but changes its state back to queued, so a caller already waiting on it continues to observe that attempt. Each poll also invokes recovery.

After a terminal commit, notify the selected main-checkout workspace through `Multiplexer.notify`, targeting its registry-claimed queue driver pane when available, with PR number, `merged`/`bounced`/`failed`, and SHA or reason. Notification is best effort and never changes the durable outcome. Owners use `merge_queue_wait`; `report_to` is retained for correlation and optional best-effort inbox note, never as the sole result channel.

Rejected: `SendMessage` as the outcome protocol, because the owner can be unavailable; an ephemeral return value, because it disappears after a crash.

## Reuse

Reuse `dispatch`, `wait`, `noneMux`, `PaneRegistry`, herdr pane creation, queue transitions/label mirroring, `pr_watch`, `pr_merge`, token minting, and notification primitives. Keep the current integration and merge policy in the skill. Change the narrow boundaries identified above rather than adding another runner or database. The existing queue lock and entry tables are retained and extended by append-only migration.

## Interfaces

| Interface | Contract |
| --- | --- |
| `merge_queue_enqueue` | Atomically stores an entry, ensures one driver, returns entry/position plus `started`, `running`, `headless`, `pending`, or `manual`; include workspace selection or disk log path. |
| `merge_queue_resume` / `maestro queue resume` | Reconciles a dead or absent driver and starts one if queued/in-flight work exists; idempotent while live. |
| `maestro _queue-drive --id` | Internal process in the main-checkout context; validates generation before each transition and supervises one worker run at a time. Manual command is `cd <mainCheckout> && maestro queue resume --foreground`, which enters the same driver loop and uses the same store/worker path. |
| `merge_queue_next {session}` / `merge_queue_update {session, pr, state, ...}` | Queue grant and lock-run identity required; update carries `merge_sha` for merged, reason for bounced/failed. |
| `merge_queue_wait {pr, for?}` | Latest entry at invocation; bounded seconds and pending return; terminal/dequeued result is durable. |
| Child tools | Queue-scoped `dispatch`/`wait` and `pr_watch`/`pr_merge`; owner worktree cwd mandatory and validated server-side. |

`src/mcp/tools.ts` keeps controller-facing queue tools, and `src/mcp/worker.ts` hosts only queue-granted worker operations. `src/worktree/coordination.ts` tells owners to call `merge_queue_wait` until terminal instead of waiting for `SendMessage`. Tool errors must distinguish usage, stale generation, and transient infrastructure failure.

## Data flow

### Data and migration

Append one migration with `merge_queue.merge_sha TEXT` and lock fields `driver_id TEXT`, `state TEXT`, `driver_pid INTEGER`, `driver_start TEXT`, `run_id TEXT`, `pane_ref TEXT`, `heartbeat_at INTEGER`, and launch timestamps (retiring the old `session`/`workspace` meaning in application code without deleting historical columns). Enforce one lock row by its existing primary key. Store a generation-specific driver state so a stale process cannot clear a successor's lock. Do not reuse a lock ID or migration ID. The `merge_queue` latest-by-ID query needs an index on `(pr, id DESC)` if measured polling warrants it; the current table can be small, so this is advisory rather than required for F1.

### Enqueue

Validate the owner's PR/worktree and commit the queue row. Claim or observe the driver lock transactionally. If newly claimed, launch the driver in a registry-owned `merge-queue` pane in the selected existing herdr workspace, or detached with a disk log when display is unsupported/unavailable. Return the display decision. No mux configuration returns `manual` and the foreground command; it must not leave a false live launch claim.

### Drain and continuation

Driver records its PID/start, dispatches the queue role on `sonnet`, records `run_id`, and waits while tailing the view log. Worker gets its run identity through token-bound MCP, calls `merge_queue_next`, performs integration and child QA/reviewer work against the owner worktree, records each result, and repeats until `null`. Driver waits for actual conclusion. On crash, provider failure, or 120-minute deadline, requeue active entries, keep already terminal entries intact, and start the next run when queued work remains. A continuation refreshes its owner-worktree write allowlist and may escalate to `opus` only according to the configured retry/escalation policy; ordinary successful drains start at `sonnet`.

### Exit race and recovery

The final driver transaction both checks for queued work and clears its own lock if empty. If enqueue commits before that transaction, driver sees it and continues; if after, enqueue sees no lock and launches. A dead driver is replaced only after the liveness rule above proves it dead, with old generation fenced first. An old worker may finish a git command, but cannot claim/update queue state or call queue-scoped PR merge after fencing; recovery rechecks remote PR state and worktree before acting.

## Failure handling

- Driver spawn failure releases its own launch claim in a guarded transaction and reports a recoverable error or manual foreground command. A headless display fallback still launches automatically when a mux is configured but cannot provide a safe tab.
- Mux lookup timeout is uncertainty, not proof a pane died. Keep the live lock; emit diagnostics and continue detached display only for a newly claimed driver when no safe workspace can be selected.
- Worker/runner failures and deadline stops pass through `wait` to conclusion; driver requeues active entries and continues. If a worktree has ambiguous merge/push state, the next run checks git and PR state before integration and bounces when it cannot establish safety.
- Label mirror, notification, and optional owner inbox note are best effort; the SQLite result remains authoritative. A wait timeout returns pending with the entry ID and current state.
- A host process crash between lock claim and PID recording is recovered after the launch lease; uncertain process identity does not authorize a duplicate. Expose the pending state and a diagnostic for operator investigation.

## Security and permissions

The queue grant is attached to the built-in role and checked on every worker MCP call against the token. A token from another role cannot call queue tools. An authenticated queue worker still cannot dispatch arbitrary roles, choose another cwd for child tools, or claim an entry from a superseded run. Validate all worktree paths using real paths and ownership metadata before granting write access; reject symlink escapes. Do not pass `--dangerously-bypass-approvals-and-sandbox`, `bypassPermissions`, or `danger-full-access`. The main checkout remains outside the worker's write allowlist. The driver writes only lock/log/runtime state through Maestro's trusted code.

## Testing strategy

Work test first. Add deterministic store/queue tests for two simultaneous enqueue claims; enqueue during the `next=null`/conclusion gap; enqueue concurrent with the empty-and-clear transaction; stale run IDs for both `next` and `update`; dead driver and concluded-run recovery; uncertain mux liveness; launch lease; deadline continuation; and latest-entry wait behavior including dequeued and re-enqueued PRs. Use fake clocks, probes, muxes, and model processes, never real agent CLIs or cmux. Test herdr workspace tie-break, one labelled tab, registry-only reuse, and no pane run/rename on foreign panes. Test worker MCP scope checks and dynamic cwd restrictions, plus Claude sandbox flags and allowed tools; verify Codex/OpenCode remain ineligible. Run targeted files with `npm run test:file -- <files>` and the full `npm run test:quiet` before PR.

For user sign-off, seed one throwaway PR/worktree each for merge, bounce, failure, and dequeue; provide a fresh throwaway owner account/session and a main-checkout herdr workspace with a labelled queue tab plus a foreign pane. A test flag or fake git/GitHub service must make checks, reviewer verdicts, and a slow/dead worker deterministic; reset deletes temporary PRs, queue entries/lock, test tabs, logs, and credentials. A separate no-mux setup shows the `manual` command and durable wait result. The QA plan should make merged SHA, bounce/failure reason, queued/pending, workspace choice, and headless log path directly observable without production PRs.

## Rollout and retirement

Implement in order: append-only schema and result contract; token scope and worker tools; driver lock/fencing plus wait and race tests; herdr display path; owner flow and documentation. Update `agents/agents.yml` and `agents/merge-queue.md` for one run per drain, `plugin/skills/merge-queue/SKILL.md` for result recording, and `docs/setup.md` for wait, resume, and manual use. Retire queue-specific `findController`, `openWorkspace`, `startController`, interactive `queuePrompt()` launch, and prompt-file manual path from `src/queue/session.ts`. Leave those mux methods for worktree controllers and any other existing callers. Replace `src/worktree/coordination.ts`'s wait-for-`SendMessage` instruction with `merge_queue_wait`. Existing queued rows are preserved by migration; on first resume the driver requeues active entries and reconciles labels. Ensure old interactive queue controllers are stopped during rollout before enabling the new driver, or their unscoped old calls could race it.

## Risks

- **Permission confinement:** a writable owner worktree sits under the main checkout on this repository; verify Claude's exact allowlist behavior with a real sandbox smoke check before shipping. If it cannot confine writes to owner worktrees, block deployment of the queue role until a narrower command broker is implemented.
- **Duplicate external effects:** fencing protects store writes, not a git push already in flight. Recheck remote SHA and PR merge state before every retry and use `pr_merge` gates; ambiguous state bounces.
- **Driver launch uncertainty:** a lost spawn response can leave a launch claim without a PID. The lease and process identity probe must avoid both permanent starvation and duplicate drivers; surface diagnostics.
- **Tab API differences:** herdr may return incomplete cwd or pane metadata. Treat an unverified workspace as no match and run headless with a log rather than guessing.
- **Deadline churn:** repeated provider failures can create successive drains. Add bounded backoff and an operator-visible error while retaining queued rows; do not busy loop.

## Open questions

No controller choice is required for the draft. Implementation must verify Claude sandbox confinement for nested worktrees and the exact herdr cwd metadata shape; the safe fallback in either case is to stop that route (permission failure) or run headless (display failure), respectively.

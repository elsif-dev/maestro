# Headless merge queue

**Status:** Approved
**Feature:** F1 Headless merge queue (#63)
**PRD:** .maestro/docs/prd/2026-10-23-headless-merge-queue.md@200d3fe
**User-visible:** yes — owners receive a durable PR outcome through `merge_queue_wait`, and observers see one reusable queue tab or an explicit headless status.

## Context

The approved PRD, approved `ux.md@353ed95`, and its mockups define the owner and observer flows. Verified in this checkout: `src/queue/session.ts` uses `findController`, `openWorkspace`, and `startController`; `src/queue/ops.ts` updates an unfenced session string; `src/mcp/worker.ts` currently exposes only inbox, task, and issue tools; `src/mux/herdr.ts` hosts ordinary runs in `workers` tabs; and a run is concluded by the wait path, not merely by its runner reaching a deadline. The specific hosting, lease, and timeout choices below are architectural decisions, not existing behavior.

The queue's integration policy, trivial conflict rules, review gates, and `pr_merge` semantics remain those of the current merge-queue skill. A drain is one bounded worker run, supervised by one small Maestro driver process. The driver owns the queue lock and the optional visible pane. The worker has no pane of its own.

## Decisions

### Use a driver process as the singleton owner

`merge_queue_enqueue`, `merge_queue_wait`, and explicit `maestro queue resume` (with an MCP `merge_queue_resume` equivalent) invoke the same `ensureQueueDriver` path. A SQLite `BEGIN IMMEDIATE` transaction claims a new lock generation with `state=launching`, a random unguessable `driver_id`, and `heartbeat_at`, before process or mux I/O. At most the claimant launches `maestro _queue-drive --id <driver_id>`; contenders return the current state. Strip `MAESTRO_RUN_TOKEN` from the spawned driver process environment. Record driver PID plus process start identity and optional pane ref after spawn, guarded by `driver_id` and `generation`. The driver heartbeats every 10 seconds while waiting and records the active `run_id` on the lock. On `continue`, `queueDriverConclude` increments `generation` and clears `run_id` in the same transaction; the same driver then installs the continuation run ID. A newly recovered driver gets a new ID and a higher generation. A later generation fences all writes from an old run or driver.

The driver dispatches `merge-queue` with `mux: none`, `cwd` set to a dedicated queue runtime directory, `worktree: false`, and `timeout_min: 120`; then it calls the existing `wait` path repeatedly until a report exists. It renders readable activity by tailing the run's view log into its own stdout, prefixing attempt changes and final status, while retaining the complete disk log. A driver without a tab writes its own log under `runsDir`. The process must keep calling `wait` even after the runner exits or reaches its deadline, because `wait` performs conclusion and fallback handling. The 120-minute bound limits one drain; it is not an idle lifetime. On deadline, `wait` concludes the run, and the driver starts a continuation if work remains.

Rejected: an interactive Claude controller, or a worker hosted directly in the tab. Both couple queue state to an agent pane and cannot reliably conclude and continue a timed-out run.

### Fence claims and updates by worker run identity

`merge_queue_next` and `merge_queue_update` require `session`; it must equal the current lock's `run_id`, and the lock must be `running`. The worker calls a queue-scoped `merge_queue_identity` tool, which returns the run ID resolved from its token, then passes it as `session`. This avoids placing a second identity value in the generated brief and keeps retries tied to the active token. On worker MCP calls, the server additionally compares `session` with the run ID resolved from the token; a caller cannot impersonate another run by guessing its ID. Full MCP and controller-side calls use the same lock check; only the driver may install or replace the lock's `run_id`. Keep claim/transition and lock verification in the same store transaction. Reject superseded calls with a distinct `stale_queue_run` error and do not update heartbeat, labels, or entry state.

The driver requeues active entries before starting a continuation. After any run conclusion, it transactionally checks the lock generation, requeues `integrating`, `testing`, `reviewing`, and `merging` entries, and inspects queued entries. If none remain, it clears the lock in that same transaction. If work remains, it retains the lock and dispatches a fresh run before continuing the wait loop. This includes a `null` from `merge_queue_next` caused by an oldest queued entry outside the run's immutable worktree allowlist: the continuation snapshots the remaining queued entries into a refreshed allowlist, so it cannot repeat the same `null` indefinitely. A PR enqueued after `merge_queue_next` returned `null` but before the worker concluded is therefore seen by the driver after conclusion. A PR enqueued after the lock was cleared atomically wins a new launch claim. The queue still serializes integration: at most one active entry and one live worker run per lock generation.

Rejected: treating `merge_queue_next(null)` as permission for the worker to idle, or updating the existing `session` string on every caller. Both permit an exit race or stale worker mutation.

### Recover only on evidence of death

On enqueue, resume, or wait, inspect a locked driver's PID plus process start identity and, if present, its registered pane. A definitely missing process or pane makes the driver dead. A concluded run with no fresh driver heartbeat is also recoverable; use a 30-second heartbeat grace for that condition. A lock still marked `launching` with no PID is recoverable after a 30-second launch lease. If a liveness probe cannot answer, preserve the lock as alive until the run is conclusively recorded as concluded; do not steal it merely because `STALE_MS` elapsed. For a pre-run uncertain launch, retain the lease while the launching process identity cannot be disproved and surface `pending` plus diagnostics rather than creating a second driver. On proven death, atomically fence the old generation and requeue in-flight entries, then claim a new launch generation. This is an at-least-once *attempt* guarantee: external git/PR effects are checked again before retry, and `pr_merge` gates remain authoritative.

Rejected: heartbeat age alone as proof of death; a paused or unobservable live process could otherwise be duplicated.

### Host only the driver in an existing main-checkout workspace

The driver uses a single-slot `merge-queue` tab; ordinary runs keep their `workers` tabs and PaneRegistry behavior. Queue-tab reuse uses the lock row's retained last-driver `pane_ref`, `driver_pid`, and `driver_start`, with no PaneRegistry row and no new migration. Reuse the pane only when `priorGone` confirms that prior driver process is gone; otherwise leave it untouched. A matching tab containing foreign panes may receive a newly created Maestro pane, but no command is sent to a foreign pane. If the mux cannot safely create a pane there, run headless. Never rename the workspace or call `openWorkspace`.

Add a herdr read-only lookup of open workspaces and their panes' cwd. Normalize real paths; a workspace matches when at least one pane cwd equals `cfg.mainCheckout`. When several match, prefer a matching workspace in the current `HERDR_SESSION`, then the lexicographically smallest `(session ID, workspace ID)`; report the chosen identifiers in enqueue/status. Within that workspace, use the lowest-numbered `merge-queue` tab if duplicate labels preexist, and do not create another. Pass this exact existing workspace ref to `host`; the queue-specific herdr host path must refuse a missing ref instead of taking the ordinary fallback that can create a workspace. The lookup returns no match on unsupported mux APIs; cmux and zero-match herdr use detached hosting with logs on disk. Herdr creation uses `--no-focus` and never creates a workspace.

Rejected: a PaneRegistry row for the queue driver, because the retained lock fields already identify its single reusable pane; the existing default herdr workspace lookup may create or select the wrong workspace.

### Render a structured queue transcript

Put a pure, fixture-testable event formatter in `src/queue/render.ts`; `src/queue/driver.ts` owns file offsets, partial-line buffering, and stdout/disk writes. The driver reads the active attempt's `Attempt.log_path` (`<runsDir>/<run>.<n>.jsonl`) and switches paths when a model retry creates another attempt. It never copies `noneMux`'s `<run>.<n>.view.log` directly, because that general-purpose view contains raw tool inputs and unrelated events. The same formatter output goes to the herdr pane and to `<runsDir>/merge-queue/<driver_id>.log` in headless/foreground mode, whose path is returned as `log_path`.

Emit `[MAESTRO QUEUE] gen=<generation> driver=<driver_id> run=<run_id> model=<tier> ws=<workspace> session=<session>` for each run, adding `(continuation of <prior run>)` when applicable. On every durable entry transition, emit `#<pr>  <branch>  [STATE]` with only `tested_tree`, `sha`, or terminal reason as appropriate. Under the current state, render only structured tool-call/result events for owner-worktree git `fetch`, `merge`, conflict resolution, `add`, `commit`, `reset --hard`, and `push`; `dispatch` and its returned child run ID/tier note; child `wait` outcome; `pr_watch` checks verdict; and `pr_merge` outcome. `qa` belongs under `[TESTING]`, `reviewer` under `[REVIEWING]`, and `pr_watch`'s checks line immediately before `[MERGING]`. Never render assistant reasoning, raw JSONL, credentials, full dispatch arguments, or nonterminal tool arguments. Format each tail line as `  · <summary>` in event order, cap it at 96 display columns with a final `…`, and summarize overflowing path lists as `, …(N more)`.

`pr_watch` is a tool call, not a dispatched run. Its line is `  · pr_watch checks → <verdict>` with **no run ID**. This corrects the `run_pw_*` placeholder in the UX mockups because no such ID exists in the system. On recovery emit `[RECOVERY]` with the prior driver and number of requeued entries; the recovery claimer passes that summary to the new driver. On deadline emit `[DEADLINE]` with the timed-out run, requeued PR, and new run ID, followed by a new continuation header. For an entry caught in the null-to-conclusion exit race, emit `[CONTINUATION]` with the new run and PR; `merge_queue_next` records `empty_seen_at` only when the queue was actually empty, allowing the driver to identify entries enqueued after that point. After the empty-check transaction clears the lock, emit `[QUEUE EMPTY]  driver exiting`; leave the tab and its transcript visible. Plain labels carry meaning without color, and ANSI color remains optional.

Rejected: piping the worker's live view or all JSONL events into the tab; neither provides the concise, state-linked activity specified by UX.

### Restrict worker capability and writes

Add `queue` to `Grants` and enable it by default on the built-in `merge-queue` role. Mint a `queue` token scope only for that role. Register `merge_queue_next`, `merge_queue_update`, `dispatch`, `wait`, `pr_watch`, and `pr_merge` in `src/mcp/worker.ts` only when the token has the queue scope, then re-check the scope on every call. The queue-scoped server constrains child dispatch to `qa` or `reviewer`, with `cwd` equal to the current entry's validated owner worktree; `pr_watch`/`pr_merge` use that same worktree. Add the six queue tool names plus `merge_queue_identity` to Claude `--allowedTools`. Set the role's default tier to `sonnet` and candidates to only `sonnet`/`opus`; enforce the same two-tier allowlist in the fallback selector, since the current `after()` can climb to intervening `sol` even if it is absent from role candidates. Neither Codex nor OpenCode is eligible. Review their adapters for grant schema compatibility, but do not expose a queue role there.

Use `access: write` for the queue role with a new queue-specific Claude sandbox profile. Set worker cwd to `<runsDir>/merge-queue/runtime/<driverId>-g<generation>` (create it as a read-only working directory); the path is known before dispatch allocates its run ID and is not the main checkout. Owner worktrees live under `<main>/.maestro/worktrees/`. The driver constructs an immutable per-run allowlist from stored queued entries, verifies each real path is an owned git worktree under that root, and persists the list on the lock. Linked-worktree git operations also need scoped writes in the main repository's common `.git` directory. Resolve `<common>`, each worktree's `<name>`, and `<default>` from the worktree `.git` file, `commondir`, and the common `HEAD`, without spawning git; reject missing, malformed, escaping, or ambiguous paths before dispatch. The Claude `--settings` JSON for this role has this shape, substituting validated absolute paths at launch (repeat the owner and per-worktree git entries for every owner in the snapshot):

```json
{
  "sandbox": {
    "enabled": true,
    "failIfUnavailable": true,
    "allowUnsandboxedCommands": false,
    "filesystem": {
      "allowWrite": [
        "<main>/.maestro/worktrees/<owner-1>",
        "<common>/worktrees/<name>",
        "<common>/objects",
        "<common>/refs/heads",
        "<common>/refs/remotes",
        "<common>/logs/refs",
        "/tmp"
      ],
      "denyWrite": [
        "<runsDir>",
        "<common>/refs/heads/<default>",
        "<common>/logs/refs/heads/<default>",
        "<common>/config",
        "<common>/hooks",
        "<common>/HEAD",
        "<common>/index",
        "<common>/info"
      ]
    },
    "network": { "allowedDomains": ["*"], "allowLocalBinding": true }
  }
}
```

The owner entries repeat for all worktrees in that run's snapshot; omit them when no queued owner worktree exists. The `refs/heads` and `refs/remotes` directory grants permit Git to create sibling `.lock` files; the listed `denyWrite` paths win over the broader grants. Do not include `cfg.mainCheckout` or the runtime cwd in `allowWrite`. The queue profile must override `claude.ts`'s normal write-access addition of `spec.checkout`, because git toplevel resolution from the runtime directory would otherwise select the main checkout. `merge_queue_next` only returns entries whose worktree is in this run's persisted allowlist; if the oldest queued entry was added later outside that set, it returns `null`, leaving the entry queued for a continuation with a refreshed allowlist. Do not use `denyWrite` on the parent main checkout because Claude's deny takes precedence over nested worktree allows. The queue role gets network access for git/GitHub and uses normal sandboxed commands. It may resolve trivial conflicts within owner worktrees but never edit main-checkout files. The runner and MCP server independently enforce their normal permissions; prompt instructions are additional guidance, not the boundary.

Rejected: `read` plus `writable`, which the current schema forbids and Claude's read sandbox does not apply; ordinary `write` rooted at the main checkout, which would allow unwanted main-checkout edits; bypass flags, which are prohibited.

### Store an entry result and make owners wait on it

Append migration `2026-10-23-headless-merge-queue` after `2026-10-21-ux-annotations`, adding nullable `merge_sha` to `merge_queue` and driver lock columns. `merged` requires a nonempty SHA from `pr_merge`; `bounced` and `failed` require a reason. Terminal result and state are one transaction. `merge_queue_wait {pr, for?}` resolves the latest entry ID for that PR once, at call start (order by ID descending), then polls that ID for at most the normal `wait` default/max seconds. No entry is a usage error; `dequeued` returns immediately as `dequeued`. Re-enqueue after a prior terminal/dequeued entry creates or selects the new latest ID. Re-enqueue of a bounced open entry preserves its ID but changes its state back to queued, so a caller already waiting on it continues to observe that attempt. Each poll also invokes recovery.

After a terminal commit, notify the selected main-checkout workspace through `Multiplexer.notify`, targeting the lock-retained queue driver pane when available. Use `Notice {title, body, level}`: merged → `PR #<pr> merged`, `<branch> → main at <sha>`, `info`; bounced → `PR #<pr> bounced`, `<reason>; fix, then merge_queue_enqueue again`, `warning`; failed → `PR #<pr> failed`, `<reason>`, `error`. Notification is best effort and never changes the durable outcome. Owners use `merge_queue_wait`; `report_to` is retained for correlation and optional best-effort inbox note, never as the sole result channel.

Rejected: `SendMessage` as the outcome protocol, because the owner can be unavailable; an ephemeral return value, because it disappears after a crash.

## Reuse

Reuse `dispatch`, `wait`, `noneMux`, herdr pane creation, queue transitions/label mirroring, `pr_watch`, `pr_merge`, token minting, and notification primitives. Keep the current integration and merge policy in the skill. Change the narrow boundaries identified above rather than adding another runner or database. The existing queue lock and entry tables are retained and extended by append-only migration.

## Interfaces

| Interface | Contract |
| --- | --- |
| `merge_queue_enqueue` | Always `{status, entry_id, position}`; `started`/`running` add `{driver_id, generation, workspace, tab}`; `headless` adds `{log_path, reason}`; `pending` and `configuration_error` add `{diagnostic}`; `manual` adds `{command}`. `status` is exactly `started`, `running`, `headless`, `pending`, `manual`, or `configuration_error`. When a project override removes the `merge-queue` role or its built-in queue grant, store the entry and return `configuration_error` without claiming a driver. |
| `merge_queue_status` | `{lock, queue}`; return the lock row whenever one exists, even if its driver is dead or concluded; `state` conveys liveness. The lock exposes `generation`, `state`, `driver_id`, `driver_pid`, `driver_start`, `run_id`, `pane_ref`, `heartbeat_at`; queue entries expose `id`, `pr`, `state`, and durable result fields. `lock` is `null` only when no row exists. |
| `merge_queue_resume` / `maestro queue resume` | Idempotent while live; JSON response uses the same `status`, `driver_id`, `generation`, `workspace`, `tab`, `log_path`, `reason`, `diagnostic`, `command` fields as enqueue, omitting only `entry_id`/`position` because no PR was enqueued. CLI text prints `[RESUME]` lines for claim, requeue count, and selected host. |
| `maestro _queue-drive --id` | Internal process in the main-checkout context; validates generation before each transition and supervises one worker run at a time. Manual command is `cd <mainCheckout> && maestro queue resume --foreground`, which enters the same driver loop and uses the same store/worker path. |
| `merge_queue_next {session}` / `merge_queue_update {session, pr, state, ...}` | Queue grant and lock-run identity required; update carries `merge_sha` for merged, reason for bounced/failed. |
| `merge_queue_wait {pr, for?}` | Latest entry at invocation; bounded seconds. All successful results include `{entry_id, pr}`. `merged` adds `{state:"merged", merge_sha}`; `bounced` adds `{state:"bounced", reason, next_step:"fix, then merge_queue_enqueue again"}`; `failed` adds `{state:"failed", reason}`; `dequeued` adds `{state:"dequeued"}`; timeout adds `{pending:true, state, position}`. No entry returns `{error:"usage", message}`. |
| Child tools | Queue-scoped `dispatch`/`wait` and `pr_watch`/`pr_merge`; owner worktree cwd mandatory and validated server-side. |

`src/mcp/tools.ts` keeps controller-facing queue tools, and `src/mcp/worker.ts` hosts only queue-granted worker operations. The UX flow's `merge_queue_enqueue {pr, worktree, report_to}` is shorthand; the existing API derives PR/worktree from caller cwd and takes `report_to`, as the PRD specifies. The UX mockup's `driver_start` timestamp is illustrative; store and expose the OS process-start identity needed to reject PID reuse. The UX mockup's `pr_watch run_pw_*` placeholder is replaced by a tool-call line without a run ID, because `pr_watch` creates no run. These executable contracts take precedence over those mockup details.

In `src/worktree/coordination.ts`, replace only the paragraph after `merge_queue_enqueue`: if the result has a manual command, tell the user to run it; call `merge_queue_wait {pr: <number>}` and repeat while `pending`; handle merged with SHA, bounced with reason and next step, failed with reason, or dequeued. Remove the `notify`/`SendMessage` and stay-idle instructions there; keep the later final report to the starter and existing bounce/human-gate rules.

## Data flow

### Data and migration

Append this single migration entry after `2026-10-21-ux-annotations`; never edit or reorder existing entries. The old lock `session`, `workspace`, and `heartbeat_at` columns remain for compatibility, but new code uses the new driver fields and existing heartbeat column:

```sql
-- id: 2026-10-23-headless-merge-queue
ALTER TABLE merge_queue ADD COLUMN merge_sha TEXT;
ALTER TABLE merge_queue_lock ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;
ALTER TABLE merge_queue_lock ADD COLUMN state TEXT NOT NULL DEFAULT 'legacy'
  CHECK (state IN ('legacy', 'launching', 'running'));
ALTER TABLE merge_queue_lock ADD COLUMN driver_id TEXT;
ALTER TABLE merge_queue_lock ADD COLUMN driver_pid INTEGER;
ALTER TABLE merge_queue_lock ADD COLUMN driver_start TEXT;
ALTER TABLE merge_queue_lock ADD COLUMN run_id TEXT;
ALTER TABLE merge_queue_lock ADD COLUMN pane_ref TEXT;
ALTER TABLE merge_queue_lock ADD COLUMN launch_at INTEGER;
ALTER TABLE merge_queue_lock ADD COLUMN run_allowlist TEXT;
ALTER TABLE merge_queue_lock ADD COLUMN empty_seen_at INTEGER;
```

`driver_start` is the OS process-start identity, not a display timestamp; `run_allowlist` is JSON of canonical owner-worktree paths frozen for the current run; `empty_seen_at` is cleared for each continuation. A legacy lock is treated as not owned by the new driver after the old interactive controller is stopped during rollout. Enforce one lock row by its existing primary key and compare both `driver_id` and `generation` on every driver write. The `merge_queue` latest-by-ID query needs an index on `(pr, id DESC)` only if measured polling warrants it; the current table can be small, so this is advisory rather than required for F1.

### Enqueue

Validate the owner's PR/worktree and commit the queue row. If a project override removed the role or its queue grant, return `configuration_error` with a diagnostic without claiming a driver. Otherwise claim or observe the driver lock transactionally. If newly claimed, launch the driver in its lock-owned `merge-queue` pane in the selected existing herdr workspace, or detached with a disk log when display is unsupported/unavailable. Return the display decision. No mux configuration returns `manual` and the foreground command; it must not leave a false live launch claim.

### Drain and continuation

Driver records its PID/start, dispatches the queue role on `sonnet`, records `run_id`, and waits while tailing the view log. Worker gets its run identity through token-bound MCP, calls `merge_queue_next`, performs integration and child QA/reviewer work against the owner worktree, records each result, and repeats until `null`. Driver waits for actual conclusion. On crash, provider failure, or 120-minute deadline, requeue active entries, keep already terminal entries intact, and start the next run when queued work remains. A continuation refreshes its owner-worktree write allowlist and may escalate to `opus` only according to the configured retry/escalation policy; ordinary successful drains start at `sonnet`.

### Exit race and recovery

The final driver transaction both checks for queued work and clears its own lock if empty. If enqueue commits before that transaction, driver sees it and continues; if after, enqueue sees no lock and launches. A dead driver is replaced only after the liveness rule above proves it dead, with old generation fenced first. An old worker may finish a git command, but cannot claim/update queue state or call queue-scoped PR merge after fencing; recovery rechecks remote PR state and worktree before acting.

## Failure handling

- A missing or ungranted merge-queue role returns `configuration_error` after storing the entry, before any driver claim. Driver spawn failure releases its own launch claim in a guarded transaction and reports a recoverable error or manual foreground command. A headless display fallback still launches automatically when a mux is configured but cannot provide a safe tab.
- Mux lookup timeout is uncertainty, not proof a pane died. Keep the live lock; emit diagnostics and continue detached display only for a newly claimed driver when no safe workspace can be selected.
- Worker/runner failures and deadline stops pass through `wait` to conclusion; driver requeues active entries and continues. If a worktree has ambiguous merge/push state, the next run checks git and PR state before integration and bounces when it cannot establish safety.
- Label mirror, notification, and optional owner inbox note are best effort; the SQLite result remains authoritative. A wait timeout returns pending with the entry ID and current state.
- A host process crash between lock claim and PID recording is recovered after the launch lease; uncertain process identity does not authorize a duplicate. Expose the pending state and a diagnostic for operator investigation.

## Security and permissions

The queue grant is attached to the built-in role and checked on every worker MCP call against the token. A token from another role cannot call queue tools. An authenticated queue worker still cannot dispatch arbitrary roles, choose another cwd for child tools, or claim an entry from a superseded run. Validate all worktree and common-git paths using real paths and ownership metadata before granting write access; reject symlink escapes and fail closed. Do not pass `--dangerously-bypass-approvals-and-sandbox`, `bypassPermissions`, or `danger-full-access`. The main checkout's files, default-branch ref and reflog, config, and hooks remain protected. The driver writes only lock/log/runtime state through Maestro's trusted code.

## Testing strategy

Work test first. Deterministic tests use fake clocks, probes, muxes, and model processes, never real agent CLIs or cmux. Cover two simultaneous enqueue claims; enqueue during the `next=null`/conclusion gap; enqueue concurrent with the empty-and-clear transaction; stale run IDs for both `next` and `update`; dead driver and concluded-run recovery; uncertain mux liveness; launch lease; deadline continuation; out-of-allowlist `null` followed by a continuation that admits the entry; and latest-entry wait behavior including dequeued and re-enqueued PRs. Verify `configuration_error` still stores the entry but claims no driver. Test herdr workspace tie-break, one labelled tab, lock-owned pane reuse only after `priorGone`, and no pane run/rename on foreign panes. Test worker MCP scope checks and dynamic cwd restrictions, plus Claude sandbox flags and allowed tools; verify Codex/OpenCode remain ineligible. Render tab transcripts from checked-in Claude JSONL fixtures and assert event ordering, redaction, path-list truncation, notices, and no `pr_watch` run ID. Run targeted files with `npm run test:file -- <files>` and the full `npm run test:quiet` before PR.

S38's documented real-Claude sandbox smoke confirmed that a listed owner worktree is writable, the main root, unlisted sibling, and `runsDir` are denied, and network access works. Extend S38 with a throwaway linked owner worktree and local bare remote: verify `fetch`, `merge`, `commit`, and `push` succeed through the scoped common-git grants; verify `git update-ref` on `<default>`, a commit in the main checkout, and `git config` writes are denied. Keep this a documented manual verification step, separate from automated tests, and record the generated settings JSON, outcomes, and Claude version. If confinement fails or cannot be verified, do not enable the queue role or start any drain, including the foreground manual path; return `pending` with a diagnostic and build a narrower command broker before shipping.

For user sign-off, seed one throwaway PR/worktree each for merge, bounce, failure, and dequeue; provide a fresh throwaway owner account/session and a main-checkout herdr workspace with a labelled queue tab plus a foreign pane. A test flag or fake git/GitHub service must make checks, reviewer verdicts, and a slow/dead worker deterministic; reset deletes temporary PRs, queue entries/lock, test tabs, logs, and credentials. A separate no-mux setup shows the `manual` command and durable wait result. The QA plan should make merged SHA, bounce/failure reason, queued/pending, workspace choice, and headless log path directly observable without production PRs.

## Rollout and retirement

Build in independently testable slices for the plan stage:

1. **Schema and results:** append the migration, update store mappings, enforce terminal fields, and implement latest-entry wait. Extend `test/store/merge-queue-tables.test.ts`, `test/queue/queue.test.ts`, and `test/queue/ops.test.ts`.
2. **Worker boundary and permissions:** add the built-in role, queue token scope, identity and six queue tools, allowlisted child cwd, Claude tier guard, and queue sandbox profile. Extend `test/mcp/worker.test.ts`, `test/runtimes/claude.test.ts`, and `test/routing/pick.test.ts`; run the manual sandbox smoke check before enabling drains.
3. **Driver lifecycle:** replace queue session launch with the claimed driver, wait-driven conclusion, heartbeat, fencing, recovery, continuation, and manual foreground path. Extend `test/queue/session.test.ts`, `test/queue/ops.test.ts`, and `test/cli/queue.test.ts` with the race cases above.
4. **Herdr hosting and transcript:** use the retained lock pane and `priorGone` check for single-slot reuse, select the existing workspace, and add `src/queue/render.ts` with JSONL fixtures. Extend `test/mux/herdr.test.ts` and `test/queue/session.test.ts`, and add `test/queue/render.test.ts`.
5. **Owner flow and documentation:** update coordination text, queue prompt/skill, and setup guide; cover enqueue/wait/status/resume shape and notice payloads in `test/queue/ops.test.ts`, `test/cli/queue.test.ts`, `test/skills/merge-queue.test.ts`, and `test/worktree/coordination.test.ts`.

Update `agents/agents.yml` and `agents/merge-queue.md` for one run per drain, `plugin/skills/merge-queue/SKILL.md` for result recording, and `docs/setup.md` for wait, resume, and manual use. Retire queue-specific `findController`, `openWorkspace`, `startController`, interactive `queuePrompt()` launch, and prompt-file manual path from `src/queue/session.ts`. Leave those mux methods for worktree controllers and any other existing callers. Replace `src/worktree/coordination.ts`'s wait-for-`SendMessage` instruction with `merge_queue_wait`. Existing queued rows are preserved by migration; on first resume the driver requeues active entries and reconciles labels. Ensure old interactive queue controllers are stopped during rollout before enabling the new driver, or their unscoped old calls could race it.

## Risks

- **Scoped git writes:** the worker can write non-default branch refs, remote-tracking refs, and add Git objects in the common repository. The main checkout's files, default branch, config, and hooks remain protected; `pr_merge` gates remain authoritative. S38 must verify the expanded profile before shipping.
- **Duplicate external effects:** fencing protects store writes, not a git push already in flight. Recheck remote SHA and PR merge state before every retry and use `pr_merge` gates; ambiguous state bounces.
- **Driver launch uncertainty:** a lost spawn response can leave a launch claim without a PID. The lease and process identity probe must avoid both permanent starvation and duplicate drivers; surface diagnostics.
- **Tab API differences:** herdr may return incomplete cwd or pane metadata. Treat an unverified workspace as no match and run headless with a log rather than guessing.
- **Deadline churn:** repeated provider failures can create successive drains. Add bounded backoff and an operator-visible error while retaining queued rows; do not busy loop.

## Open questions

No controller choice is required for the draft. S38 confirmed file confinement and network access; its expanded common-git checks and the exact herdr cwd metadata shape remain verification items. The safe fallback is to stop the queue route on a permission failure or run headless on a display failure.

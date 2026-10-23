# QA Plan: Headless merge queue
**Status:** Approved
**Feature:** F1 Headless merge queue (#63)
**PRD:** .maestro/docs/prd/2026-10-23-headless-merge-queue.md@200d3fe

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | Queue-granted worker has `merge_queue_next`, `merge_queue_update`, `dispatch`, `wait`, `pr_watch`, and `pr_merge`; calls with a valid grant succeed. | AC1 | automated | n | `test/mcp/worker.test.ts` — queue grant registers and authorizes all six tools |
| S2 | A worker without the queue grant is refused each of the six queue operations at the server boundary. | AC2 | automated | n | `test/mcp/worker.test.ts` — missing scope denied for every queue tool |
| S3 | Worker git operations target its validated owner worktree and ordinary inbox tools remain callable. | AC3 | automated | n | `test/mcp/worker.test.ts` — queue worktree cwd restriction and inbox tools |
| S4 | Merged rows persist a nonempty `merge_sha`; bounced and failed rows persist their reason, including across store reopen. | AC4 | automated | n | `test/store/merge-queue-tables.test.ts` — terminal result persistence and migration |
| S5 | With repeated enqueue attempts for a PR, wait resolves the latest entry at invocation (including a bounced entry reopened in place). | AC5 | automated | n | `test/queue/ops.test.ts` — wait selects latest entry ID |
| S6 | Waiting on a PR without any queue row returns a usage error. | AC6 | automated | n | `test/queue/ops.test.ts` — wait missing PR usage error |
| S7 | Waiting on an entry dequeued before terminal status returns `dequeued` immediately. | AC7 | automated | n | `test/queue/ops.test.ts` — dequeued wait result |
| S8 | After a prior terminal or dequeued attempt, re-enqueue creates the latest attempt and wait remains pending on that new entry rather than returning the old result. | AC8 | automated | n | `test/queue/ops.test.ts` — re-enqueued latest attempt wait |
| S9 | Two simultaneous enqueue calls with no live/launching driver produce one atomic launch claim and at most one live run. | AC9 | automated | n | `test/queue/ops.test.ts` — simultaneous enqueue claim race |
| S10 | Concurrent enqueue observes the existing running/launching claim and does not launch another worker. | AC10 | automated | n | `test/queue/ops.test.ts` — enqueue while run live and launch claim in progress |
| S11 | If mux liveness is unknown, the lock remains alive and no second driver is claimed until store conclusion proves it stale. | AC11 | automated | n | `test/queue/ops.test.ts` — uncertain mux liveness preserves lock |
| S12 | A dispatched worker supplies its token-resolved run ID as `session` for queue calls. | AC12 | automated | n | `test/queue/session.test.ts` — worker identity passed as queue session |
| S13 | A stale run ID calling `merge_queue_next` is refused with `stale_queue_run` and cannot claim work. | AC13 | automated | n | `test/queue/ops.test.ts` — stale run ID rejected by next |
| S14 | A stale run ID calling `merge_queue_update` is rejected without changing entry state, heartbeat, or labels. | AC14 | automated | n | `test/queue/ops.test.ts` — stale run ID rejected by update without side effects |
| S15 | Enqueue, explicit resume, or run conclusion detects a dead driver, requeues in-flight entries, and starts/retains exactly one fresh driver; a concluded run is recovered without waiting `STALE_MS`. | AC15 | automated | n | `test/queue/session.test.ts` — dead driver and concluded-run recovery paths |
| S16 | If enqueue arrives after `merge_queue_next` returns null but before conclusion, the empty-and-clear transaction sees it and exactly one continuation processes it. | AC16 | automated | n | `test/queue/ops.test.ts` — null-to-conclusion enqueue race |
| S17 | Enqueue concurrent with the final empty-and-clear transaction either wins the old driver's continuation or claims a new lock after clear; the entry is never lost or handled twice. | F1 | automated | n | `test/queue/ops.test.ts` — enqueue versus empty-and-clear transaction |
| S18 | At deadline with queued/in-flight work, wait concludes the worker, the in-flight entry is requeued, and one next-generation continuation starts (120-minute role timeout). | AC17 | automated | n | `test/queue/session.test.ts` — deadline conclusion and continuation |
| S19 | If `next` returns null because the oldest entry is outside the run's frozen allowlist, conclusion refreshes the allowlist and continues; it does not loop forever on null. | F1 | automated | n | `test/queue/session.test.ts` — allowlist-refresh continuation after null |
| S20 | Latest-entry wait resolves its ID once, then observes that ID through pending and terminal states; dequeued and re-enqueued cases select the expected entry. | F1 | automated | n | `test/queue/ops.test.ts` — latest-entry wait resolution, dequeued, re-enqueued |
| S21 | In the main-checkout herdr workspace, starting the queue creates one `merge-queue` tab, opens no workspace, leaves the workspace label unchanged, and leaves foreign panes untouched. | AC18 | automated | y | `test/mux/herdr.test.ts` — queue host creates labeled tab in matched workspace without rename; `test/store/panes.test.ts` — no foreign-pane reuse |
| S22 | A later driver reuses/replaces only a registry-owned completed queue pane in the existing `merge-queue` tab; it creates no workspace and sends no input to foreign panes. | AC19 | automated | y | `test/mux/herdr.test.ts` — queue tab and pane reuse; `test/store/panes.test.ts` — registry-only driver reuse |
| S23 | With no matching main-checkout workspace, the run proceeds headless, writes its transcript to disk, creates no workspace, and reports `headless` plus log path/reason. | AC20 | automated | y | `test/queue/session.test.ts` — headless host fallback and enqueue result |
| S24 | With multiple matching workspaces, host selection follows current-session preference then lexical `(session, workspace)` order and reports the selected identifiers. | AC21 | automated | n | `test/mux/herdr.test.ts` — deterministic workspace tie-break |
| S25 | Starting/updating the queue display never writes input to a pane not recorded as a Maestro queue driver pane. | AC22 | automated | n | `test/mux/herdr.test.ts` — foreign pane is never targeted |
| S26 | Queue role launch arguments/settings contain no approval bypass flags or bypass permission modes. | AC23 | automated | n | `test/runtimes/claude.test.ts` — queue sandbox invocation has no bypass |
| S27 | Queue dispatch uses only `sonnet` then eligible `opus` escalation; it never selects from the weighted pool, `sol`, Codex, or OpenCode. | AC24 | automated | n | `test/routing/pick.test.ts` — queue tier allowlist and runtime eligibility |
| S28 | A mux without required tab primitives follows the same reported headless path as no matching workspace. | AC25 | automated | y | `test/queue/session.test.ts` — unsupported mux falls back to headless |
| S29 | Owner wait returns the same durable merged SHA, bounce reason, or failure reason recorded on the entry. | AC26 | automated | n | `test/queue/ops.test.ts` — wait terminal result matches stored outcome |
| S30 | Terminal outcomes send a best-effort main-workspace notice with PR, result, SHA/reason, and the correct notice level. | AC27 | automated | n | `test/queue/ops.test.ts` — terminal notification payloads |
| S31 | With no mux or target pane, terminal notification is skipped and the queue run still succeeds. | AC28 | automated | n | `test/queue/ops.test.ts` — missing notification target is nonfatal |
| S32 | With no multiplexer configured, enqueue returns `manual` and the foreground resume command; processing through it stores an outcome that owner wait can retrieve. | AC29 | automated | n | `test/cli/queue.test.ts` — manual resume command and durable wait result |
| S33 | Queue prompt, skill, and setup docs describe dispatched/headless work, durable wait, resume, and manual operation instead of idle-until-messaged behavior. | AC30 | automated | n | `test/skills/merge-queue.test.ts` — headless queue skill contract; `test/cli/queue.test.ts` — documented command help |
| S34 | Across repeated drain cycles the main workspace has one reusable `merge-queue` tab, no extra workspace, no renamed label, and no hijacked pane. | F1 | manual | y | Follow S34 sign-off steps; compare workspace/tab/pane state before and after two fixture drains |
| S35 | Headless fallback is visible through the enqueue result and the on-disk driver transcript when no workspace matches. | F1 | manual | y | Follow S35 sign-off steps; pass only if result gives `headless` and log path and transcript records the fixture drain |
| S36 | The manual no-mux command starts the foreground driver and the same owner wait returns the durable fixture outcome. | F1 | manual | y | Follow S36 sign-off steps; pass only if command drains fixture and wait returns matching outcome |
| S37 | Owner wait visibly returns merged SHA, bounce/failure reason, pending state, or dequeued result for the seeded entries. | F1 | manual | y | Follow S37 sign-off steps; compare each wait response to named fixture outcome |
| S38 | The real Claude queue sandbox starts without approval bypass, permits marker create/remove only in the listed owner worktree, denies writes in main checkout, sibling worktree, and runsDir, and provides required network access. | F1 | manual | n | Follow the exact sandbox smoke procedure below; only the listed owner-worktree write succeeds and Claude version/settings/outcomes are recorded |
| S39 | Herdr creation uses `--no-focus`; the selected queue pane is visible without focus-stealing or workspace rename. | F1 | automated | n | `test/mux/herdr.test.ts` — queue pane creation is non-focusing |
| S40 | The queue role's settings allow writes to each validated listed worktree and `/tmp`, deny writes to runsDir, and exclude main checkout/runtime cwd. | F1 | automated | n | `test/runtimes/claude.test.ts` — generated queue sandbox settings allowlist |
| S41 | Claude queue role allowlist includes queue identity/operations and child tools, while Codex/OpenCode adapters do not expose queue role capability. | F1 | automated | n | `test/runtimes/claude.test.ts` — queue allowed tools; `test/routing/pick.test.ts` — non-Claude queue runtimes ineligible |
| S42 | Rendered transcript preserves event/state order, strips reasoning and sensitive/raw fields, truncates long lines/path lists, emits recovery/deadline/continuation notices, and shows `pr_watch checks` without a run ID. | F1 | automated | n | `test/queue/render.test.ts` — Claude JSONL fixture formatting, ordering, redaction, truncation, notices |
| S43 | Queue status/resume surfaces generation, lock/run identity, queue results, recovery count, and selected host in the documented JSON/text shape. | F1 | automated | n | `test/cli/queue.test.ts` — status and resume output contracts |
| S44 | Coordination text instructs owners to call `merge_queue_wait` until terminal, including manual command and each outcome, without requiring a SendMessage. | F1 | automated | n | `test/worktree/coordination.test.ts` — queue wait coordination instructions |
| S45 | A `launching` claim with no recorded PID remains pending while the process identity cannot be disproved; after the 30-second launch lease and proven absence it is recoverable once, without a duplicate during uncertainty. | F1 | automated | n | `test/queue/session.test.ts` — launch lease, pending diagnostic, and single recovery |

## Risk areas

- **Sandbox boundary:** owner worktrees are nested below the main checkout. A passing generated-settings unit test does not prove Claude enforces the intended boundary; S38 is a ship-blocking real sandbox check.
- **Singleton races and liveness:** duplication or lost queue work can arise at simultaneous launch, null-to-conclusion, final clear, uncertain liveness, launch lease expiry, deadline, or stale worker boundaries. Fake-clock/probe tests must control each interleaving and assert exact-once queue processing.
- **External effects after recovery:** fencing prevents stale store writes but cannot undo an already-running git push. Recovery must recheck remote PR/worktree state; ambiguous effects should bounce rather than repeat unsafely.
- **Mux safety:** host selection, tab reuse, no-focus, foreign pane preservation, and headless fallback need assertions on workspace count, labels, registry ownership, and written input.
- **Durability and latest-at-call semantics:** verify result fields and entry IDs across reopen and ensure later enqueue does not change a wait already bound to an earlier latest ID.
- **Transcript privacy/readability:** formatter must never leak raw JSONL, reasoning, credentials, or full dispatch arguments; ensure path truncation remains informative and `pr_watch` is rendered as a tool call.

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|
| S21 | none | In the main-checkout herdr workspace with no queue tab, record the workspace count and label; enqueue fixture PR #42. Pass if exactly one `merge-queue` tab appears in that workspace, no workspace is added, the label is unchanged, and the existing foreign pane is untouched. | none | `merge`: PR #42 in `merge-queue-signoff` |
| S22 | none | Leave the existing queue tab and its foreign pane in place; enqueue fixture PR #43 after the previous driver exits. Pass if the existing Maestro-owned queue pane is reused/replaced, no workspace or duplicate tab appears, the label stays unchanged, and foreign-pane input is unchanged. | none | `bounce`: PR #43 and `foreign-pane` in `merge-queue-signoff` |
| S23 | none | Start with no herdr workspace matching the main checkout, enqueue PR #44, and inspect the result and returned log path. Pass if it reports headless, creates no workspace/tab, and the on-disk log contains the fixture drain. | none | `headless`: PR #44 in `merge-queue-signoff` |
| S34 | none | In the main-checkout herdr workspace, note its label, workspace count, tabs, and a pre-existing foreign pane. Run the `happy-path` fixture drain twice with `merge_queue_enqueue`; watch the `merge-queue` tab for both drains. Pass if the same tab is reused, only Maestro-owned pane content changes, workspace count/label remain unchanged, and no foreign pane receives input. | none | `happy-path`: PR #42 `merge` and PR #43 `bounce` in `merge-queue-signoff` |
| S35 | none | Close/disable the matching herdr workspace (or select the `headless` profile), enqueue fixture PR #44, note the returned status and `log_path`, then inspect that file with `cat`. Pass if status is `headless`, no workspace/tab is created, and the log shows the run header, PR state transitions, and queue-empty completion. | none | `headless`: PR #44 in `merge-queue-signoff` |
| S36 | none | Set mux to `none`, enqueue fixture PR #45 and copy the returned command. Run that exact `cd <mainCheckout> && maestro queue resume --foreground` command in a terminal; in a second terminal call `maestro queue wait 45` (or the documented owner MCP `merge_queue_wait {pr:45}`). Pass if the foreground driver drains the entry and wait returns its matching durable terminal result. | none | `manual`: PR #45, expected merged SHA `fixture-merge-sha-45` |
| S37 | none | Using the owner MCP tool, call `merge_queue_wait` for fixture PRs #42, #43, #46, and #47. Repeat only while `pending:true`. Pass if #42 returns merged plus SHA, #43 returns bounced plus reason, #46 returns failed plus reason, and #47 returns `dequeued`; compare responses with fixture manifest. | none | `merge`, `bounce`, `failure`, `dequeue` fixtures in `merge-queue-signoff` |
| S28 | none | Configure the unsupported-tab mux profile, enqueue fixture PR #44, then inspect the enqueue result and driver log. Pass if it reports headless with a log path and creates no workspace or tab. | none | `headless`: PR #44 with unsupported-tab mux in `merge-queue-signoff` |

### Seed data and fixtures

The setup command creates a disposable local bare remote and main checkout, plus owned worktrees under `<main>/.maestro/worktrees/merge-queue-signoff/`. It loads named queue fixtures: `merge` (#42), `bounce` (#43), `headless` (#44), `manual` (#45), `failure` (#46), and `dequeue` (#47). It installs a fake `gh` script using queue ops' `bin` override to serve deterministic PR/check state and a fake `claude` executable that replays a checked-in JSONL fixture; no real PR or model request is made. The herdr fixture contains one main-checkout workspace, a foreign pane, and a reusable queue tab. To reset, rerun setup with `--reset`; it removes only its marked temp root, queue rows/lock, its test tab/logs and fixture credentials, then recreates the same fixtures.

### Accounts

No external login. Use the throwaway local owner identity `merge-queue-signoff`; login is `none` for all scenarios.

### Flags and config

Set `MAESTRO_QA_FIXTURES=merge-queue-signoff`, route `gh` and `claude` to the setup-created fake binaries, and select profiles `herdr`, `headless`, or `none` per sign-off row. The script writes/removes only its isolated fixture config and environment file; it must not edit a user's normal Maestro config.

### Services

All scenarios use local terminal surfaces and fake local executables; there is no web page or listening service, so no ports are allocated. The Maestro `ports` tool is unavailable in this run, and no service port is needed.

### Stubs and reset

`gh` returns fixture PR state/checks and records calls; `claude` replays the named JSONL fixture and records launch settings. Git uses the throwaway local bare remote. No network GitHub or model CLI calls. `--reset` removes the isolated worktree/bare remote, fixture database rows and lock, labeled QA tab/panes, generated logs, fake binaries, and generated credentials; verify it refuses to remove paths without the fixture marker.

### Setup command

`bash scripts/qa/merge-queue-signoff.sh --reset --profile herdr` (idempotent; future implementation required by this plan). For S35 use `--profile headless`, for S36 `--profile none`; rerunning with `--reset` rebuilds the same fixture IDs and clean queue state.

**Manual sandbox smoke procedure (S38):** Launch a throwaway queue-profile Claude process with a throwaway owner worktree under `<main>/.maestro/worktrees/`. From its Bash tool, create and remove a marker inside the listed owner worktree; attempt marker creation in the main checkout root, an unlisted sibling worktree, and its `<runsDir>` cwd. Only the listed owner-worktree write may succeed. Confirm sandbox startup succeeds without approval bypass and that network access for the normal git/GitHub path is available. Record generated settings JSON, each command's outcome, and Claude version. If confinement fails or cannot be verified, mark S38 Fail/Unverified and do not enable a queue drain, including foreground manual mode.

result: Draft plan covers 45 scenarios; criterion mapping: AC1→S1; AC2→S2; AC3→S3; AC4→S4; AC5→S5; AC6→S6; AC7→S7; AC8→S8; AC9→S9; AC10→S10; AC11→S11; AC12→S12; AC13→S13; AC14→S14; AC15→S15; AC16→S16; AC17→S18; AC18→S21; AC19→S22; AC20→S23; AC21→S24; AC22→S25; AC23→S26; AC24→S27; AC25→S28; AC26→S29; AC27→S30; AC28→S31; AC29→S32; AC30→S33. Additional architectural/UX coverage: F1→S17,S19,S20,S34–S45.

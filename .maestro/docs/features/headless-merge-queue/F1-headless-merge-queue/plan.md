# Headless merge queue build plan

**Status:** Approved
**Feature:** F1 Headless merge queue (#63)
**PRD:** .maestro/docs/prd/2026-10-23-headless-merge-queue.md@200d3fe
**Architecture:** .maestro/docs/features/headless-merge-queue/F1-headless-merge-queue/architecture.md@e7113d9
**UX:** .maestro/docs/features/headless-merge-queue/F1-headless-merge-queue/ux.md@353ed95
**QA plan:** .maestro/docs/features/headless-merge-queue/F1-headless-merge-queue/qa-plan.md@8b7b3b3

## Global constraints

- Work test first: Task 1 writes failing tests for every automated QA scenario before production changes. In each later task, fix the root cause of its failing tests, not the assertion or a symptom. Preserve the approved PRD, architecture, UX, and QA contracts; architecture resolves the UX mockups' illustrative `pr_watch` run ID and `driver_start` timestamp.
- Follow AGENTS.md: Node >=24.16, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties), `.ts` on relative imports, no new runtime or dev dependencies, and `process.env` reads only in `src/config/` and `src/runner/` (apart from the existing out-of-process OpenCode entry point). The only schema migration is the append-only `2026-10-23-headless-merge-queue` entry after `2026-10-21-ux-annotations`; do not edit or reorder existing migrations.
- Never pass approval or sandbox bypass flags (`--dangerously-bypass-approvals-and-sandbox`, `bypassPermissions`, `danger-full-access`). Automated tests use fakes, never a real model CLI or cmux session. Each implementing task runs `npm run test:file -- <its relevant test files>` and reads the result. The final QA task runs `npm run test:quiet` once.
- No task may infer worker authority from prompt text. Queue grant and run identity are verified per MCP call, lock mutations are generation-fenced in the same transaction as queue mutations, and owner worktrees are realpath-validated before the frozen per-run allowlist is generated. Retain the current merge policy and `pr_merge` gates. Keep terminal results durable even when labels, notifications, or display fail.
- Treat S38 as a ship gate: the controller runs the committed real-Claude sandbox smoke procedure before enabling any queue drain, including foreground mode. If confinement cannot be verified, report pending with a diagnostic and stop rollout; the architecture requires a narrower command broker before shipping. This manual check is separate from the fake-based automated suite.
- Before the driver is enabled or merged, the controller confirms no interactive merge-queue controller session is running and stops any it finds. This rollout gate prevents an old unscoped controller from racing the fenced driver; record the check in final verification.
- Dispatch code, `agents/`, `plugin/skills/`, `src/worktree/coordination.ts`, and scripts to `dev`; dispatch only `docs/setup.md` to `tech-writer`. `Tier: pool` means omit a tier override so configured routing balances runtimes. Tasks in a shared wave are independent and have disjoint Files lists. Review each diff and use the reviewer role before commit.

## Waves

Wave 1 contains only Task 1. Wave 2 establishes durable data and independently prepares runtime permission and herdr hosting primitives. Wave 3 wires the worker tools. Wave 4 builds the driver on those tools. Wave 5 adds transcript rendering and owner-facing flow. Wave 6 prepares repeatable sign-off assets. Wave 7 prepares the sandbox smoke procedure and documentation. Wave 8 is the initial full-suite QA gate. Wave 9 corrects herdr discovery against the real CLI and reruns the QA gate and herdr sign-off readiness. Dependencies, rather than the wave number alone, determine readiness.

### Task 1. Write failing automated scenario tests and fakes

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/mcp/worker.test.ts, test/store/merge-queue-tables.test.ts, test/queue/ops.test.ts, test/queue/session.test.ts, test/mux/herdr.test.ts, test/store/panes.test.ts, test/runtimes/claude.test.ts, test/routing/pick.test.ts, test/cli/queue.test.ts, test/skills/merge-queue.test.ts, test/queue/render.test.ts (new), test/worktree/coordination.test.ts, test/fixtures/queue/merge-queue-events.jsonl (new), test/fixtures/queue/merge-queue-redacted.jsonl (new), test/helpers/fake-queue.ts (new), test/helpers/fake-gh.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15, S16, S17, S18, S19, S20, S21, S22, S23, S24, S25, S26, S27, S28, S29, S30, S31, S32, S33, S39, S40, S41, S42, S43, S44, S45

Write a failing assertion for **every** automated scenario in the approved QA plan, in the named test files. Add checked-in Claude JSONL transcript fixtures with ordered tool calls/results, retries, credentials, long path lists, and recovery/deadline/continuation events; add fake `gh`, mux/pane registry, probe, clock, process/runner, and token-bound worker helpers. Cover the concurrent enqueue and final-clear races with controlled barriers, not sleeps. Assert durable results after store reopen, per-call queue grant and token identity, realpath/allowlist restrictions, herdr foreign-pane safety, output shapes, and the no-bypass settings. Do not change production code merely to make tests pass; unresolved imports or failing assertions are the expected output. Run `npm run test:file --` with all listed test files, record the failures against scenario IDs, and give the controller the failure inventory.

**Execution:** Keep Task 1 as the sole wave-1 plan task. The controller dispatches these five file-disjoint test sub-briefs in parallel, then combines their failure inventory. Agree on helper contracts before dispatch: new `createFakeQueue(opts?: {now?: () => number; probe?: FakeProbe; mux?: FakeMux})` returns `{store, cfg, clock, probe, mux, close()}` with deterministic `clock.advance(ms)` and `probe.setProcess(pid, start, state)`. Reuse the existing `fakeGh(dir: string, init?: Partial<FakeGhState>)` contract, which returns `{bin, state(), calls(), set(patch)}`; extend `FakeGhState` with queue fixture fields only if needed, preserving existing callers. The helpers expose fixture behavior only, never real model/mux/GitHub calls. Sub-brief 1a owns and defines `fake-queue.ts`; sub-brief 1e alone owns edits to `fake-gh.ts`. Consumers import those contracts without editing the helper files.

- **1a — store and queue persistence:** `test/store/merge-queue-tables.test.ts`, `test/queue/ops.test.ts`, `test/helpers/fake-queue.ts` (new). Cover S4–S8, S13–S14, S16–S17, S20, S29–S31, plus the ops-side controlled races for S9–S10 and terminal notification behavior. Assert durable results after reopen and no side effects on stale calls.
- **1b — worker MCP:** `test/mcp/worker.test.ts`. Cover S1–S3, worker/token sides of S12–S14 and S41. Assert the token-bound identity and all six operations at the server boundary.
- **1c — driver lifecycle and CLI:** `test/queue/session.test.ts`, `test/cli/queue.test.ts`. Cover S9–S11, session side of S12, S15, S18–S19, S23, S28, S32, S43, S45, and the CLI/help side of S33. Use controlled liveness, deadline, lease, and conclusion barriers.
- **1d — hosting, runtime and routing:** `test/mux/herdr.test.ts`, `test/store/panes.test.ts`, `test/runtimes/claude.test.ts`, `test/routing/pick.test.ts`. Cover S21–S22, S24–S27, S39–S41; exercise the exact `after()` fallback path that would otherwise select non-candidate `sol`.
- **1e — render, skill and coordination:** `test/queue/render.test.ts` (new), `test/skills/merge-queue.test.ts`, `test/worktree/coordination.test.ts`, `test/fixtures/queue/merge-queue-events.jsonl` (new), `test/fixtures/queue/merge-queue-redacted.jsonl` (new), `test/helpers/fake-gh.ts`. Cover S33 skill side, S42, and S44. Include retry, redaction, truncation, and notice-order fixtures.

### Task 2. Persist queue results and make wait entry-bound

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/store/migrations.ts, src/store/sqlite.ts, src/store/store.ts, src/queue/queue.ts, src/queue/ops.ts
**Covers:** S4, S5, S6, S7, S8, S13, S14, S16, S17, S20, S29, S30, S31

Append only migration `2026-10-23-headless-merge-queue` with `merge_sha` and the architecture's lock columns. Map those columns and implement latest-entry lookup, immutable entry ID selection at wait invocation, bounded polling, immediate `dequeued`, pending position, and exact merged/bounced/failed result contracts. Require a nonempty SHA or reason in the same transaction as the terminal transition. Implement atomic claim/transition/empty-clear primitives with `driver_id`, `generation`, and current `run_id` fences; stale calls return `stale_queue_run` without touching heartbeat, entry, or labels. Queue-next records actual empty observation, respects the persisted worktree allowlist, and preserves a later enqueue for continuation. Send terminal `Notice` payloads best effort after commit. Keep the public tool and driver wiring for later tasks. Run `npm run test:file -- test/store/merge-queue-tables.test.ts test/queue/queue.test.ts test/queue/ops.test.ts`.

### Task 3. Define the queue role and Claude sandbox boundary

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** agents/agents.yml, agents/merge-queue.md, src/config/builtin.ts, src/config/schema.ts, src/inbox/tokens.ts, src/dispatch/launch.ts, src/routing/pick.ts, src/routing/after.ts, src/runtimes/runtime.ts, src/runtimes/claude.ts
**Covers:** S26, S27, S40, S41

Make the built-in merge-queue role one 120-minute Claude drain, defaulting to `sonnet` with only eligible `opus` escalation. Guard `after()`'s escalation path so it can never select `sol` or any non-candidate tier for this role, even transiently; test the exact fallback path after rate limit/provider/model failures. Codex and OpenCode cannot receive this role. Add a `queue` grant; mint its token scope in `buildAttempt()` only when the role is the built-in merge-queue role, never from a similarly named custom role or caller-supplied grant. Plumb the driver-dispatched run's immutable, validated owner-worktree allowlist through `src/dispatch/launch.ts` into the `CommandSpec` field in `src/runtimes/runtime.ts`, then into the Claude adapter's generated settings for each attempt, including retries; do not reconstruct it from the runtime cwd or main checkout. Generate Claude settings with `enabled`, `failIfUnavailable`, `allowUnsandboxedCommands:false`, listed owner worktrees plus `/tmp` in `allowWrite`, `runsDir` in `denyWrite`, and required network permissions. Exclude main checkout and runtime cwd; override ordinary write-access checkout addition. Include identity and six queue/child tools in Claude `--allowedTools`, without bypass flags. Adapt grant parsing in other runtimes only if their schema otherwise rejects the new grant; do not expose queue capability there. Run `npm run test:file -- test/runtimes/claude.test.ts test/routing/pick.test.ts`.

### Task 4. Add safe herdr host and registry primitives

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/mux/mux.ts, src/mux/herdr.ts, src/store/panes.ts
**Covers:** S21, S22, S24, S25, S39

Thread optional queue tab label through `HostOpts` and `PaneRegistry.claim`. Add read-only herdr workspace/pane-cwd discovery, canonical main-checkout matching, current-`HERDR_SESSION` preference, then lexical session/workspace tie-break. Select the lowest numbered existing `merge-queue` tab; create a tab or Maestro-owned pane with `--no-focus` only in the exact selected workspace, never rename/open a workspace or send input to a foreign pane. Registry reuse requires a completed prior driver generation and a dead prior process; unsupported APIs return no match for the caller's headless fallback. Ordinary `workers` hosting remains available. Run `npm run test:file -- test/mux/herdr.test.ts test/store/panes.test.ts`.

### Task 5. Gate queue worker MCP operations by run and worktree

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2, Task 3
**Files:** src/mcp/worker.ts, src/mcp/server.ts
**Covers:** S1, S2, S3, S12, S13, S14, S41

Register `merge_queue_identity`, `merge_queue_next`, `merge_queue_update`, `dispatch`, `wait`, `pr_watch`, and `pr_merge` for a freshly checked queue token only. Resolve identity from the token, compare supplied `session` to that run and the running lock, and return `stale_queue_run` for superseded calls. Validate the current entry's real owned worktree under `<main>/.maestro/worktrees/` on each child action; permit dispatch only to `qa` or `reviewer` with that cwd, and force watch/merge to the same cwd. Preserve ordinary inbox tools. Do not trust caller-supplied paths or a prompt assertion. Run `npm run test:file -- test/mcp/worker.test.ts test/queue/ops.test.ts`.

### Task 6. Replace interactive launch with a fenced driver

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 2, Task 3, Task 4, Task 5
**Files:** src/queue/session.ts, src/queue/driver.ts (new), src/mcp/tools.ts, src/cli/args.ts, src/cli/main.ts, src/cli/bin.ts
**Covers:** S9, S10, S11, S12, S15, S16, S17, S18, S19, S23, S28, S32, S43, S45

Make enqueue, wait recovery, MCP `merge_queue_resume`/`merge_queue_wait`, and CLI `maestro queue resume`/`maestro queue wait` use one transactional `ensureQueueDriver` path and Task 2's entry-bound wait. Claim `launching` before external I/O; spawn the internal `maestro _queue-drive --id` process, record PID plus OS start identity, heartbeat each 10 seconds, and install the active run ID under the generation fence. Dispatch queue work with `mux:none`, `worktree:false`, isolated read-only runtime cwd, frozen validated owner-worktree allowlist, and 120-minute timeout. The driver repeatedly invokes existing `wait` to conclusion, then transactionally requeues in-flight rows, refreshes the allowlist, increments generation, and continues if queued work exists; final empty check clears the lock atomically. Recover only on proven process/pane death, a concluded run after heartbeat grace, or a proven expired launch lease; uncertain liveness returns pending diagnostics. Prevent tight failure loops with bounded backoff. Select Task 4's existing herdr host or detached log; no mux returns the foreground manual command and no false launch claim. Expose documented enqueue/status/resume/wait JSON and CLI text. Remove only the queue's calls to `findController`, `openWorkspace`, `startController`, and `queuePrompt()`; retain those mux functions for worktree controllers. Run `npm run test:file -- test/queue/session.test.ts test/queue/ops.test.ts test/cli/queue.test.ts`.

### Task 7. Render the queue transcript from structured events

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 6
**Files:** src/queue/render.ts (new), src/queue/driver.ts (new in Task 6)
**Covers:** S23, S42, S43

Add a pure formatter for the committed JSONL fixtures. Tail each attempt's `<runsDir>/<run>.<n>.jsonl`, track byte offset and partial lines in the driver, and switch on retry; do not copy the generic view log. Emit driver/continuation headers, durable entry state lines, selected git/child dispatch/wait/`pr_watch`/`pr_merge` summaries, and recovery/deadline/exit-race/queue-empty notices in event order. Redact reasoning, raw arguments, secrets, and unrelated events; no `pr_watch` run ID. Cap activity lines at 96 columns and summarize overflow paths. Write identical plain text to the selected pane and `<runsDir>/merge-queue/<driver_id>.log`, returning the latter as `log_path` for headless operation. Run `npm run test:file -- test/queue/render.test.ts test/queue/session.test.ts`.

### Task 8. Change owner instructions and queue policy prose

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 5, Task 6
**Files:** src/worktree/coordination.ts, plugin/skills/merge-queue/SKILL.md
**Covers:** S33, S44

Replace only the post-enqueue paragraph of `coordinationSection()`: report a manual command when supplied, call `merge_queue_wait {pr}`, repeat while pending, handle merged SHA, bounce reason/next step, failure reason, and dequeued; remove idle-for-`SendMessage` and notify-based outcome instructions while preserving the later starter report and bounce/human-gate rules. Update the merge-queue skill for one bounded dispatched drain, token identity, durable terminal updates, recovery-safe external rechecks, headless/manual behavior, and current conflict/test/review/merge gates. Run `npm run test:file -- test/worktree/coordination.test.ts test/skills/merge-queue.test.ts`.

### Task 9. Commit idempotent local sign-off setup

**Role:** dev
**Tier:** pool
**Wave:** 6
**Depends on:** Task 7, Task 8
**Files:** scripts/qa/merge-queue-signoff.sh (new), scripts/qa/merge-queue-fake-gh.sh (new), scripts/qa/merge-queue-fake-claude.sh (new), scripts/qa/merge-queue-signoff-manifest.json (new), scripts/qa/fixtures/merge-queue-replay.jsonl (new)
**Covers:** S21, S22, S23, S28, S34, S35, S36, S37

Implement `bash scripts/qa/merge-queue-signoff.sh --reset --profile herdr|headless|none` as a repeatable setup command. Create only a marked throwaway temp root containing a local bare remote, main checkout, owned worktrees, isolated Maestro config/store/runs, and local owner identity; seed stable fixture PRs #42 merge, #43 bounce, #44 headless, #45 manual, #46 failure, #47 dequeue with expected SHA/reasons. Provide fake `gh` using the queue ops binary override and fake `claude` replaying the committed JSONL, with call/settings logs and deterministic checks/reviewer verdicts. The herdr profile supplies a matching workspace and foreign pane; headless and none profiles demonstrate their respective fallbacks without touching a user's real mux or repo. Reset only the script's marker-verified root and its own fixture artifacts; refuse an unmarked path. Require no external account, credentials, network service, or real PR; if any local credentials are generated, keep them only in gitignored `.maestro/signoff/headless-merge-queue.local.json`. Make reruns idempotent. Exercise each profile twice and compare the manifest outcomes, then run `npm run test:file -- test/cli/queue.test.ts test/queue/session.test.ts`.

### Task 10. Commit the real-Claude S38 sandbox smoke procedure

**Role:** dev
**Tier:** pool
**Wave:** 7
**Depends on:** Task 3, Task 9
**Files:** scripts/qa/merge-queue-sandbox-smoke.sh (new)
**Covers:** S38

Provide a committed procedure the controller can run against a throwaway local repo and actual Claude queue settings. Create a listed owner worktree and unlisted sibling, capture Claude version and generated settings JSON, run sandboxed Bash marker create/remove in the listed worktree, attempt writes in main root, sibling, and runsDir, and verify network access for the normal git/GitHub path. Record each outcome and ensure only the listed write succeeds; clean only marker-guarded temporary assets. Never pass bypass flags or call this real CLI from automated tests. The script must exit nonzero and report Fail/Unverified if sandbox startup, denial, or network behavior cannot be established. Controller runs this manual gate and records evidence before enabling a drain.

### Task 11. Document queue operation for owners

**Role:** tech-writer
**Tier:** pool
**Wave:** 7
**Depends on:** Task 6, Task 8, Task 9
**Files:** docs/setup.md
**Covers:** S33, S43

Document `merge_queue_enqueue`, `merge_queue_wait` polling to a durable outcome, status and resume JSON/text, detached `log_path`, `maestro queue resume --foreground` when mux is none, and recovery diagnostics. State the sign-off setup command and profiles from Task 9 and point to the committed S38 smoke procedure without suggesting a bypass. Use the implemented CLI help and MCP contracts as the source; run `npm run test:file -- test/cli/queue.test.ts test/skills/merge-queue.test.ts`.

### Task 12. Run the final full-suite QA gate

**Role:** qa
**Tier:** pool
**Wave:** 8
**Depends on:** Task 7, Task 8, Task 9, Task 10, Task 11
**Files:** none
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15, S16, S17, S18, S19, S20, S21, S22, S23, S24, S25, S26, S27, S28, S29, S30, S31, S32, S33, S39, S40, S41, S42, S43, S44, S45

Before the driver is enabled or merged, the controller inventories interactive merge-queue controller sessions, stops any still running, and records that none remain; the QA agent edits nothing. Run `npm run test:quiet` once after the initial implementation and report total passed/failed and every failure detail. Re-run this gate after Task 13 changes herdr discovery, and record the new output before claiming verification complete. Keep S34–S38 as separate controller-run manual sign-off/smoke evidence; do not imply the full suite executes a real Claude CLI or real mux.

### Task 13. Match findWorkspaceForCwd to real herdr session output

**Role:** dev
**Tier:** pool
**Wave:** 9
**Depends on:** Task 4, Task 6
**Files:** src/mux/herdr.ts, test/helpers/fake-herdr.ts, test/mux/herdr.test.ts
**Covers:** S21, S22, S24, S34

Work test first: capture representative real herdr JSON responses as fixtures in `test/helpers/fake-herdr.ts` for `session list --json`, `workspace list`, `pane list`, and `tab list`, and pin `test/mux/herdr.test.ts` to those shapes. The real session response is `{"sessions":[{"name","default","running","session_dir","socket_path"}]}`; the old fake's `session_id` shape is wrong. Add a regression with a running session and workspace pane whose cwd equals the main checkout: `findWorkspaceForCwd` must select it, and the herdr sign-off enqueue must no longer return `headless` for "no matching workspace or tab primitives". Fix `src/mux/herdr.ts` to call `herdr session list --json`, map `name`, consider only `running` sessions, and treat `default: true` as the `null` session (no `--session`) so it is not listed twice. Prefer the current session by matching `HERDR_SOCKET_PATH` to `socket_path`, then break ties lexicographically by session and workspace; real herdr sets `HERDR_SOCKET_PATH`, `HERDR_WORKSPACE_ID`, `HERDR_PANE_ID`, and `HERDR_TAB_ID`, not `HERDR_SESSION`. Audit every other herdr subcommand on the queue path against real `herdr <cmd> --help` and the captured output shapes; correct mismatches within the listed files. Run `npm run test:file -- test/mux/herdr.test.ts` and read its output. After this task, the controller re-runs Task 12's `npm run test:quiet` gate and the S21/S22/S34 herdr sign-off readiness in the throwaway herdr profile, recording workspace/tab/pane state before and after the fixture drains.

result: Draft; 9 waves, 13 tasks. Task 13 fixes real herdr session discovery and fixture fidelity; after it, the controller re-runs Task 12's full-suite gate and S21/S22/S34 herdr sign-off readiness.

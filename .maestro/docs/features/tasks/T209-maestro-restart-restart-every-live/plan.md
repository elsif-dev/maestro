# Plan: Restart every live controller in place
**Status:** Draft
**Task:** T209 Restart every live controller in place (#209)
**PRD:** GitHub issue elsif-dev/maestro#209@6da3eec98b066fbc6ea851bcfd1e39fde2cbf2cf

## Global constraints

- Follow `AGENTS.md`: Node >=24.16, ESM, erasable TypeScript, `.ts` relative imports, no new dependencies. Only `src/config/` and `src/runner/` may read `process.env`; pass environment, clock, process probes and herdr operations through dependencies. Tests never call a real model CLI or real herdr/cmux. Work test first. Use `npm run test:file -- <files>` and finish with `npm run test:quiet`; read the output. Workers do not commit; the controller reviews each diff and commits with the required trailers.
- Follow approved `qa-plan.md@863c97e` and its S1–S6. The issue body was unavailable from this sandbox (`gh issue view 209` could not connect to GitHub); the QA plan pins it at `6da3eec98b066fbc6ea851bcfd1e39fde2cbf2cf`. Recheck the issue before accepting changed scope. No architecture or UX document exists for this task. S6 is manual sign-off after the automated suite.
- Verified: `listWorktrees` enumerates this repository with `git worktree list --porcelain` and reports `live|absent|unknown` from `mux.findController`. `kickoff` and `wrapup` use `ctx.store.sessionLock` with a 120 s lease, 90 s work budget, and `{done, next}` pages. Use these exact contracts; do not create another lock or cursor convention. Do not mutate the session marker, worktrees, queue, serve tabs or dispatched runs. No migration is needed if the existing worktree `muxState` JSON stores the controller session identity.
- Verified: `startWork` invokes `startController` with `claude <prompt>` and saves the workspace ref, not a Claude session ID. Generate a UUID for new controllers, launch with `claude --session-id <uuid> <prompt>`, and save the ID beside that worktree's controller pane ref only after launch succeeds. On restart, use the saved ID only when it belongs to the currently found pane. For older controllers, accept a Herdr-reported Claude agent session ID only when it is tied to that exact pane; otherwise return `skipped: absent session id`. Never use `--continue`, newest JSONL file, branch name, or another pane's ID. `src/store/store.ts` attempt `session_id` belongs to dispatched workers, not controllers.
- Verified: the current herdr controller launch script uses `exec`, and the herdr adapter probe confirms that the pane closes when an `exec` command exits. Keep that launch behavior. Use one replacement-pane path for legacy and new controllers: recheck the original pane ref, verified session ID, and positive idle state; `herdr pane split` the old controller pane within its workspace/tab; send `/exit` plus Enter to the old pane; wait a bounded time for the old Claude process to end and its pane to close, explicitly closing the old pane if it lingers; then launch `claude --resume <id>` in the new pane through the same env/script builder as `startController`. Never have two Claude processes using one session ID at once. Verify a live Claude agent in the new pane, then update that worktree's stored controller pane ref. The pane ID changes while the workspace/layout slot is preserved as the old pane closes; no swap is needed. If split fails, leave the old controller untouched. If the old Claude does not exit, close the new empty pane and report failure. Do not type into a working, blocked, unknown, missing, or ambiguous pane. The Herdr adapter currently exposes `findController` and `startController`, but no send/read/restart method; add a narrowly scoped, fakeable controller replacement operation using Herdr `pane split`, `send-text`, `send-keys`, `read`, `process-info`, `close`, and `run`. `cmux` and `none` return `unsupported` without process control.
- Verified: `src/build-stamp.ts` compares the current build stamp with the MCP server's initial stamp and reports “Maestro was rebuilt since this MCP server started.” Restart should create a fresh controller process and MCP connection; verify with S6, rather than treating a successful `pane run` response as proof of reconnection. The restart operation must never call `stop`, `closeWorktree`, or `startWork`, and must leave workers and their leases intact.
- Activity policy: Herdr's `idle`, `working`, `blocked`, and `unknown` states are distinct from `listWorktrees`' controller presence. Restart only positively idle controllers. Report `working` as `busy` (no safe-point request is required by AC2); report a verified question-waiting state as `waiting on question`; treat ambiguous blocked state as busy and unknown as unknown. A safe-point request would require a reliable controller message channel and acknowledgement; do not interpret a terminal snapshot or elapsed time as acknowledgement. Check activity immediately before `/exit` to limit races. Use a reasoned `restarted`, `skipped`, or `failed` result for every selected worktree, including absent controller/session/pane and mux failure.
- Cursor pages must use a stable selected worktree snapshot or validate the branch/path set before continuing, so a changed enumeration cannot duplicate or omit controllers. Each call acquires/releases the repository session lease even on errors. Results are page-local; the CLI/skill aggregates all pages by path and retains reasons. Reject malformed/out-of-range cursors and duplicate branch flags. Branch filtering matches exact branch names after enumeration; unknown requested branches are reported explicitly.
- Sign-off S6 needs no fixture script or test account. The repeatable setup is the approved QA command, run from the main checkout: `maestro start qa-t209-session-restart --prompt "T209 restart QA controller"`; use `--reopen` when reusing an existing QA worktree. Record its pane and session ID, wait until idle, then run `maestro session restart --branch qa-t209-session-restart`. Confirm the same workspace slot (replacement pane), resumed conversation and a harmless current-build Maestro MCP read operation. Afterwards close only this disposable controller and remove its clean worktree via `remove_worktree`. No ports or services are needed.
- Every task uses Tier `pool`; omit an explicit tier when dispatching. Task 1 alone writes all automated tests and records failures from missing behavior. Use dynamic imports or CLI invocation so missing modules do not prevent test loading. Later tasks make the assertions pass without weakening them.

## Waves

- **Wave 1:** Task 1 alone; all S1–S5 assertions fail for missing behavior while existing assertions remain green.
- **Wave 2:** Task 2 alone establishes recorded controller identity and safe Herdr replacement-pane operations. The controller reviews the launch-builder reuse and pane diff before continuing.
- **Wave 3:** Task 3 implements the restart state machine using Task 2's fakeable operations and the existing enumeration and lease contracts.
- **Wave 4:** Tasks 4 and 5 are file-disjoint: Task 4 owns CLI/MCP/skill surfaces; Task 5 owns only `docs/setup.md`.
- **Wave 5:** Task 6 runs the integrated suite and prepares the approved S6 command. The controller performs manual S6 after this task.

### Task 1. Write failing automated restart tests

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/session/restart.test.ts, test/session/activity.test.ts, test/session/kickoff.test.ts, test/session/wrapup.test.ts, test/worktree/manage.test.ts, test/mux/herdr.test.ts, test/cli/cli.test.ts, test/cli/mcp.test.ts, test/mcp/server.test.ts, test/skills.test.ts
**Covers:** S1, S2, S3, S4, S5

Use fake worktree listings, store, clock, process/activity probe, and Herdr adapter; never launch a model CLI or real multiplexer. Assert exact branch selection, own-session ID, split in the same workspace/tab, old-Claude exit before resume, new-pane launch with the original env/script builder, live-agent verification, stored pane-ref update, current-build reconnection contract, absence/ambiguity failure, and cmux/none unsupported (S1). Assert split failure leaves the old controller untouched; an old-Claude exit timeout closes the new empty pane; busy, question-waiting, blocked, unknown, absent, stale identity, and per-controller failures have reasons (S2). Assert a fake dispatched worker remains running with unchanged attempt and lease (S3). Assert bounded continuation, stable selections, page-local result aggregation, busy lease/release, invalid cursors, and kickoff/wrapup contract regression (S4). Assert CLI/MCP option parity, repeated `--branch`, JSON and human result details, tool registration, skill and setup wording (S5). Keep tests in independent blocks so each implementation task can make its assertions green.

### Task 2. Record controller identity and add safe Herdr pane control

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** 1
**Files:** src/worktree/manage.ts, src/mux/mux.ts, src/mux/herdr.ts, test/helpers/fake-herdr.ts
**Covers:** S1, S2

Generate an explicit Claude session UUID for new `startWork` controllers, pass `--session-id`, and persist it with the actual pane ref in the existing worktree record after successful start. Leave the existing `exec` launch behavior in place. Factor and reuse the controller launch env/script builder so restart passes `claude --resume <id>` in the replacement pane with the same launch environment. Extend the multiplexer interface with controller-specific activity/identity read and replacement operations; implement only for Herdr, with injected calls and bounded waits. Require the expected pane ref and a positively idle agent. Split that pane within its workspace/tab before sending `/exit` plus Enter to the old pane. Verify the old Claude process ended before starting the new one; explicitly close a lingering old pane. If split fails, leave the old controller untouched; if old Claude does not exit, close the new empty pane and fail. Verify the resumed agent and return the new pane ref for the worktree record. Keep worker `host` behavior unchanged. The fake Herdr must exercise split/send/read/process/close/run checks; update its fixture only if required by these new operations.

### Task 3. Restart selected controllers under the repository lease

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** 2
**Files:** src/session/restart.ts, src/session/deps.ts, src/session/enumerate.ts
**Covers:** S1, S2, S3, S4

Build `restart(deps, ctx, { branches?, cursor? })` from `listWorktrees`, with the same `{busy:true}` lease and `{done,next}` page behavior as kickoff/wrapup. Keep a stable branch/path selection across pages. Use the saved matching pane/session ID or verified Herdr agent session ID; otherwise classify absent. Recheck the pane and idle activity immediately before replacement. Skip busy, waiting-question, unknown and unsupported mux targets with reasons; catch one target's failure and continue. After the replacement agent is verified live, atomically update the stored controller pane ref to the new pane; keep the workspace record and session ID. Return per-page restarted/skipped/failed records keyed by path, and do not touch dispatched workers, queue state or worktree lifecycle. Avoid adding a store migration.

### Task 4. Expose restart through CLI, MCP and skill

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** 3
**Files:** src/cli/args.ts, src/cli/main.ts, src/mcp/tools.ts, plugin/skills/restart/SKILL.md
**Covers:** S4, S5

Add `maestro session restart [--branch BRANCH]... [--cursor C] [--json]` and MCP `session_restart` with equivalent branch filtering and result fields. Reject unrelated session phase/outcome flags. The plain CLI report names each controller and reason, including unsupported/absent; JSON returns the full page shape. The skill runs from the main checkout, retries `{busy:true}`, follows every `next`, aggregates all results, and explains busy/question/unknown behavior and cmux/none unsupported results. Skill prose belongs to `dev` under this repo's role routing.

### Task 5. Document setup and operator behavior

**Role:** tech-writer
**Tier:** pool
**Wave:** 4
**Depends on:** 3
**Files:** docs/setup.md
**Covers:** S5

Document CLI/MCP invocation, branch filtering, pages, result reasons, idle-only policy, replacement-pane resume in the same workspace slot, worker preservation, and Herdr-only support. Explain that old controllers without a verified session ID are reported with a reason. Include the approved disposable QA setup and cleanup commands, with no real accounts, ports or services.

### Task 6. Verify integration and S6 readiness

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** 4, 5
**Files:** none
**Covers:** S1, S2, S3, S4, S5

Run the targeted files and `npm run test:quiet`; read totals and failure details. Check the diff against the QA plan and report whether the repeatable S6 setup command is ready. Do not run live sign-off in an automated test. The controller runs S6 in the disposable QA worktree and records the same workspace slot (replacement pane), resumed conversation, current-build MCP result.

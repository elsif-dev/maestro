# QA Plan: Restart every live controller in place
**Status:** Approved
**Task:** T209 Restart every live controller in place (#209)
**PRD:** GitHub issue elsif-dev/maestro#209@6da3eec98b066fbc6ea851bcfd1e39fde2cbf2cf

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | Restart selects every live controller in this project's enumerated worktrees, or only the requested branch set; it obtains each session id from the pane's Claude process by matching its pid and worktree cwd in `~/.claude/sessions/<pid>.json`, skips a mismatch as "absent session id", and resumes the session in the same workspace slot (a replacement pane; the pane id changes); the resumed controller connects to the current Maestro MCP build | AC1 | automated | n | `test/session/restart.test.ts` — enumeration, branch filtering, process/session-id matching and mismatch, resume command, replacement pane targeting, and restart result cases; `test/mux/herdr.test.ts` — split and pane lifecycle behavior |
| S2 | Busy controllers receive a safe-point request or are skipped as busy, question-waiting controllers are reported without restart, and unknown controllers are never restarted; session ids come from the pane's Claude process by matching pid and worktree cwd in `~/.claude/sessions/<pid>.json`, with mismatches skipped as "absent session id"; split failure leaves the old controller untouched, and if the old Claude process does not exit the new pane is closed and the result is failed | AC2 | automated | n | `test/session/restart.test.ts` — busy/safe-point, waiting-question, unknown, absent-session-id mismatch, split failure, old-process exit timeout/cleanup, and failed controller cases; `test/mux/herdr.test.ts` — split and pane close cases |
| S3 | Restart leaves dispatched worker runs running and reports that only the controller process was resumed | AC3 | automated | n | `test/session/restart.test.ts` — fake worker process remains untouched while controller resumes |
| S4 | Restart processes work in bounded pages, resumes from `{done, next}`, and holds the repository lease so overlapping calls return `{busy:true}`; results retain restarted, skipped, and failed reasons across pages | AC4 | automated | n | `test/session/restart.test.ts` — cursor continuation, lease contention/release, and aggregated outcome cases; `test/session/kickoff.test.ts` and `test/session/wrapup.test.ts` — shared contract regression coverage |
| S5 | CLI `maestro session restart [--branch ...]` and MCP restart expose equivalent filtering and result details; the `/maestro:restart` skill and `docs/setup.md` describe invocation, behavior, unsupported muxes and outcomes | AC5 | automated | n | `test/cli/cli.test.ts` — session restart parsing/output; `test/mcp/server.test.ts` and `test/cli/mcp.test.ts` — tool registration/schema/result; `test/skills.test.ts` — restart skill and setup docs content |
| S6 | Run restart from the main checkout against one disposable idle QA controller and confirm the same workspace slot (a replacement pane; the pane id changes) resumes the same conversation with working current-build Maestro MCP tools | F209 | manual | y | Live herdr sign-off — follow the steps below |

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|
| S6 | n/a (CLI and herdr workspace) | From the main checkout, create or reuse the disposable QA controller using the setup command. Record its herdr workspace/tab and session identity, then run `maestro session restart --branch qa-t209-session-restart`. Confirm the report names it as restarted. In the same workspace slot, confirm the old pane has been replaced and the workspace/tab keeps one controller pane (the pane id changes); verify it shows the resumed conversation and invoke a harmless Maestro MCP status/read operation, confirming it succeeds against the current build. Confirm any other listed busy/question/unknown controllers were not interrupted. | none | Disposable `qa-t209-session-restart` worktree/controller only |

### Seed data and fixtures

No application records are required. The live scenario uses one disposable QA controller with an idle prompt and a known prior Claude session. Automated tests use fake process probes, fake herdr panes, temporary worktrees and synthetic controller/activity records; they do not launch a model CLI or real herdr/cmux session.

### Accounts

None. The local Claude controller uses the existing signed-in CLI session; do not record credentials.

### Flags and config

Use herdr, the configured/default multiplexer. Run `maestro session restart --branch qa-t209-session-restart` from the main checkout. Do not set a busy/question override. cmux and `none` are covered as unsupported results by automated tests.

### Services

No network service or port is required. This scenario uses the local CLI, Maestro MCP connection in the controller, and herdr pane. `maestro ports` was attempted while preparing this plan, but could not write `.env.worktree` in the read-only planning environment; no port is needed for this CLI/pane check.

### Stubs and reset

Automated tests use fake process/session and multiplexer dependencies, never a real model CLI or real herdr/cmux session. After live review, stop or close only the disposable QA controller and remove its clean QA worktree using the project's `remove_worktree` workflow. Do not restart unrelated controllers as part of reset.

### Setup command

`cd /home/fugufish/Code/maestro && maestro start qa-t209-session-restart --prompt "T209 restart QA controller"`

Run from the main checkout. Reuse the same branch for setup and restart; ensure the controller is idle before the restart command. The setup is repeatable for that named QA branch and must not target existing non-QA worktrees.

## Risk areas

- The Claude session id must come from the pane's Claude process by matching its pid and worktree cwd in `~/.claude/sessions/<pid>.json`; a mismatch must be skipped as "absent session id" to avoid resuming the wrong conversation.
- Killing a controller during a tool call or while it awaits a question can lose work or the question. Activity classification and the safe-point path must fail closed.
- `unknown` activity from #177 must never be treated as idle. Missing panes/session ids should be reported absent rather than restarted speculatively.
- Bounded cursor continuation and the repository lease must avoid duplicate restarts or dropped outcomes across concurrent calls and page boundaries.
- A controller restart must not kill, duplicate, or alter its separately dispatched worker runs; the resumed controller must be able to reattach with `wait`.
- Herdr replacement-pane creation and `claude --resume <session-id>` are environment-dependent. Split failure must leave the old controller untouched, and failure to stop the old Claude process must close the replacement pane and report failure. cmux and `none` must report unsupported without attempting process control.
- CLI, MCP, skill, and setup documentation can drift in option names, result categories, or the distinction between skipped and failed outcomes.

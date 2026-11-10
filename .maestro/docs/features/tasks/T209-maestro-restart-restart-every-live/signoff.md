# Sign-off: T209 /maestro:restart: restart every live controller in the workspace in place (e.g. to reconnect a stale maestro MCP after a rebuild)
**Feature:** T209 /maestro:restart: restart every live controller in the workspace in place (e.g. to reconnect a stale maestro MCP after a rebuild) (#209)
**Readiness:** Verified
**Readiness note:** S6: CLI/herdr scenario, no URL or service; setup command maestro start qa-t209-session-restart is run by the controller on the host from the main checkout; probe: S6 n/a (CLI and herdr workspace) not probed

| Id | Scenario | Mode | User-facing | QA | User | Note |
|---|---|---|---|---|---|---|
| S1 | Restart selects every live controller in this project's enumerated worktrees, or only the requested branch set; it obtains each session id from the pane's Claude process by matching its pid and worktree cwd in `~/.claude/sessions/<pid>.json`, skips a mismatch as "absent session id", and resumes the session in the same workspace slot (a replacement pane; the pane id changes); the resumed controller connects to the current Maestro MCP build | automated | n | Pass |  |  |
| S2 | Busy controllers receive a safe-point request or are skipped as busy, question-waiting controllers are reported without restart, and unknown controllers are never restarted; session ids come from the pane's Claude process by matching pid and worktree cwd in `~/.claude/sessions/<pid>.json`, with mismatches skipped as "absent session id"; split failure leaves the old controller untouched, and if the old Claude process does not exit the new pane is closed and the result is failed | automated | n | Pass |  |  |
| S3 | Restart leaves dispatched worker runs running and reports that only the controller process was resumed | automated | n | Pass |  |  |
| S4 | Restart processes work in bounded pages, resumes from `{done, next}`, and holds the repository lease so overlapping calls return `{busy:true}`; results retain restarted, skipped, and failed reasons across pages | automated | n | Pass |  |  |
| S5 | CLI `maestro session restart [--branch ...]` and MCP restart expose equivalent filtering and result details; the `/maestro:restart` skill and `docs/setup.md` describe invocation, behavior, unsupported muxes and outcomes | automated | n | Pass |  |  |
| S6 | Run restart from the main checkout against one disposable idle QA controller and confirm the same workspace slot (a replacement pane; the pane id changes) resumes the same conversation with working current-build Maestro MCP tools | manual | y | Unverified |  |  |

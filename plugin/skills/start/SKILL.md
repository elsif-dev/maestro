---
name: start
description: Use when beginning any task, feature or bug to start it in its own worktree with a new Claude controller session.
---

# Starting work

For a new idea that needs a PRD, use `/prd`. For an existing feature issue, use `/feature-start <ref>`. For design-led work on an existing UI before a PRD, use `/maestro:ux-review <slug>`. Those skills handle their own hand-off from the main checkout.

Begin work with `start_work` (MCP) or `maestro start` (CLI), rather than working in the main checkout. Choose a branch name (for example, `feat/...` or `fix/...`) and write a self-contained prompt for the new controller. Do not pin a tier by default; let the role's weight pool balance runtimes, and pass a tier only when the plan names one or to escalate after a weak result. Ask the controller to tag reviews with `reviews: <run_id>` so they prefer another runtime.
Maestro appends a short section telling the controller to coordinate with parallel worktrees and their sessions.
Pass your own Claude session name as `report_to`; `ListAgents` prints "This session is <name>".

If the result's `controller` is `"started"`, tell the user the session is running in its workspace. If it has a `command`, give the user that command to run. Then stop; the new controller does the work.

Also report the `serve` result: give the user its URL when present, or the skip reason (`disabled`, `not-a-worktree`, `no-mux`, `no-open-tab`, `lookup-failed`, `open-failed`, or `ports`). The `serve` tab runs the worktree's shared docs server, which `feature_start` and `open_page` reuse; do not tell the user to start another server. `serve_tab` defaults to on and can be set to `false` in local config to skip the tab. On reopen, an existing `serve` tab is left untouched. If a build-stamp change stops the foreground process, its pane remains open showing `stopped` and a shell prompt while the replacement server keeps serving; close and reopen that tab to attach it to the server again.

If the user has a raw idea that still needs shaping, use `maestro:idea` first.

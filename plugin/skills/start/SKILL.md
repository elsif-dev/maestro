---
name: start
description: Use when beginning any task, feature or bug to start it in its own worktree with a new Claude controller session.
---

# Starting work

For a new idea that needs a PRD, use `/prd`. For an existing feature issue, use `/feature-start <ref>`. Those skills handle their own hand-off from the main checkout.

Begin work with `start_work` (MCP) or `maestro start` (CLI), rather than working in the main checkout. Choose a branch name (for example, `feat/...` or `fix/...`) and write a self-contained prompt for the new controller.

If the result's `controller` is `"started"`, tell the user the session is running in its workspace. If it has a `command`, give the user that command to run. Then stop; the new controller does the work.

---
name: restart
description: Use when Maestro has been rebuilt and live worktree controllers need to reconnect to the current MCP server.
---

# Restart live controllers

Run this skill from the main checkout. Call `session_restart {}` (MCP). If the tool is unavailable or stale, use the CLI fallback `maestro session restart --json`; the CLI always works even when this calling session's MCP connection is stale. The main checkout is not enumerated, so this never restarts the session invoking the skill.

If a call returns `{busy: true}`, wait briefly and retry with the same inputs. If `done` is false, pass `next` as `cursor` to `session_restart` or `--cursor <next>` to the CLI. Follow every page until `done` is true, keeping all page results and aggregating by worktree path. You may pass `branches: ["branch"]` to MCP or repeat `--branch <branch>` on the CLI to limit the selection.

Report every restarted, skipped, and failed controller with its branch and reason. Skip reasons include `worktree not found` when a cursor target no longer matches a currently enumerated worktree path and branch. Explain that busy controllers, controllers waiting on a question, and controllers with unknown state are not interrupted and can be restarted later. cmux and none are unsupported and will be reported as skipped. If a failed reason contains `manual recovery`, show the command in that reason for the operator to run.

Restart resumes the controller in a replacement pane in the same workspace tab. Dispatched worker runs keep running; the resumed controller reattaches to them with `wait`. The controller session that invoked this skill is never restarted because the main checkout is not enumerated.

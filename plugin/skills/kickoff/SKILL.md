---
name: kickoff
description: Use when starting a session to resume eligible worktree controllers and the queued merge driver.
---

# Kick off a session

Run from the main checkout. Read `merge_queue_status` before kickoff to record queued entries and driver state. Call `session_kickoff {}` (MCP); if the tool is unavailable, use `maestro session kickoff --json`.

If the result is `{busy: true}`, wait briefly and retry the same call. If `done` is false, pass its `next` value as `cursor` to `session_kickoff` or as `--cursor <next>` to `maestro session kickoff --cursor <next> --json`. Repeat until `done` is true. Keep the reopened and skipped worktrees from every response; a later page does not repeat earlier results.

Read `merge_queue_status` again after the final call. Tell the user which worktrees reopened, and which were skipped because their controller was `live` or `unknown` or because the worktree was ineligible. Report whether the merge-queue driver resumed when its state verifies that; otherwise report the observed driver state. Treat `unknown` as unresolved; do not reopen it by hand.

If `features.merge_queue` is off, `session_kickoff` skips resuming the driver entirely; `merge_queue_status`'s `driver` reports `disabled` with a `next_step` instead of a resumed or stalled state — report that as expected, not as a failure to resume.

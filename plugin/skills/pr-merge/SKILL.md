---
name: pr-merge
description: Use when a controller's PR is green and it may merge it itself, only through the pr_merge gates.
---

# Merge a pull request

`pr_merge` (CLI: `maestro pr merge`) evaluates every gate and merges only when they all pass. Never judge, argue with or work around a gate.

Branch-only bugs are never filed. Before filing a bug, check whether it reproduces on main or its faulty code exists on main (`git merge-base` or `origin/main`); if unsure, treat it as branch-only. File bugs on main without extra confirmation; public `/maestro:report-bug` reports keep their dry run, preview and confirmation. The worktree's lead tracks branch-only bugs in its task tree (`task_add`) or a gitignored notes file under `.maestro/runs/`, and resolves or explicitly carries over each one before `pr_create` or merge. Workers report bugs to their controller, which decides.

Before calling `pr_merge` or `merge_queue_enqueue`, list every open branch-only bug (task tree / `.maestro/runs/` notes). Each must be resolved or carried over, meaning recorded in the PR body under a "Carried-over branch bugs" heading with the user's agreement (see `maestro:pull-request`). If any is not, fix it or ask the user.

Call `features_list` (or `maestro features`) first to check `merge_queue` and `auto_merge`.

**Both `merge_queue` and `auto_merge` on:** today's flow. When `merge_queue_status` shows other entries, or this branch does not contain `origin/main`, call `merge_queue_enqueue {report_to: <your ListAgents name>}` and wait for the queue to report `merged` or `bounced`. If it returns `disabled`, follow its `next_step`; if it returns a manual command, tell your user to run it. Otherwise, when the queue is empty and the branch contains `origin/main`, call `pr_merge` directly.

**`merge_queue` on, `auto_merge` off:** always call `merge_queue_enqueue {report_to: <your ListAgents name>}` and `merge_queue_wait`. A direct `pr_merge` is refused while `auto_merge` is off, and the queue must integrate, test and review first. When it returns `awaiting_human_merge`, report `ready for human merge` to your starter and wait with `pr_watch {until: "merged"}`. A queue tool returning `disabled` means `merge_queue` is off; follow its `next_step`.

**`merge_queue` off, `auto_merge` on:** skip the queue and call `pr_merge` through its gates directly. If `features_list` shows a GitHub merge queue detected (a note on the `merge_queue` feature), hand off instead with `gh pr merge --auto` and wait with `pr_watch {until: "merged"}`, rather than Maestro's own `pr_merge`.

**`merge_queue` and `auto_merge` both off:** skip the queue and `pr_merge`. Stop at green, report `ready for human merge` to your starter, and wait with `pr_watch {until: "merged"}`.

A human may force a merge by running `pr merge --user-requested` (or setting `user_requested: true` on the tool) when `auto_merge` is off; never set that option on your own call.

## Merged

When `merged` is true, end `result: PR #N merged at <merge_sha>` using the tool's `pr` and `merge_sha`.

## Refused

List each `FAIL` gate with its `detail` for the user and starting session. Name the real fix for each failing gate:

- `reviewer`: run a reviewer round at the current head.
- `signoff`: if readiness is Unverified, run setup and QA reachability verification first. If a user-facing bug or chore has no sign-off doc, create and commit `.maestro/signoff/<branch-slug>.md`, complete readiness, then run the `maestro:signoff` skill. Otherwise run that skill for missing user verdicts.
- `review-threads`: address and resolve the threads.
- `qa`: run `qa` verify.
- `blocking-issues`: wait for the blocker or ask the user.
- `checks` or `mergeable`: use the `maestro:pull-request` triage.
- Any other gate: report its detail and resolve the condition it names.

After a real fix, call `pr_merge` again. If it still refuses or a fix needs human action, watch with `pr_watch {until: "merged"}` and a long `timeout_min` for a human merge. Report a merge using that watch's `merge_sha`. If the watch ends without a merge, ask for input.

Every invocation ends with exactly one line: `result:`, `needs input:` or `failed:`. Use `failed:` only for an unrecoverable tool error.

---
name: pr-merge
description: Use when a controller's PR is green and it may merge it itself, only through the pr_merge gates.
---

# Merge a pull request

Call `pr_merge` (CLI: `maestro pr merge`) for the worktree's PR. The tool evaluates every gate and merges only when they all pass. Never judge, argue with or work around a gate.

## Prefer the queue

When `merge_queue_status` shows other entries, or this branch does not contain `origin/main`, call `merge_queue_enqueue` instead of `pr_merge`. Call `pr_merge` directly only when the branch contains `origin/main` and the queue is empty.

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

## Enter when

`maestro feature stage` says `finish`: readiness is Verified where required, signoff is complete and the branch is ready for final review.

## Dispatch

Dispatch `reviewer` over the whole branch and `tech-writer` for project docs; omit `tier`. Tag the `reviewer` dispatch with `reviews: <run_id>` of the last build run from `stages/f6-build.md`. Each brief gives feature folder, approved PRD, architecture, UX, QA plan, plan and signoff paths with commits, `mode: final`, and the base branch. Review the reports and any docs diff.

## Check

Run `maestro feature check <ref>`, the project's `workflow.test_command`, and `maestro feature stage`. Resolve all final review findings before merge.

## Gate

AskUserQuestion: “Merge this verified feature?” Options: “Merge feature (Recommended)”; “Hold for changes”.

## On changes

Send code fixes through Maestro `dev`, then one `reviewer` per fix task, and repeat verification. A changed approved document returns to Draft and its approval gate.

## Exit

There is no extra `maestro feature approve <folder>/signoff.md` step. On explicit merge approval, follow the `maestro:pull-request` finish flow: `pr_create` with body `Closes <issue>`, then `pr_watch` until green or no_checks, fixing red checks per the skill's triage. Run `maestro:pr-merge`. If it refuses, report every failing gate's detail to the starting session and your user, then `pr_watch {until: "merged"}` with a long `timeout_min` for a human merge. After the merge, close the issue with `issue_update` (state closed, label `stage:done`) and `issue_comment` the merge sha from `pr_merge` or `pr_watch`. Send the starting session one `SendMessage` with the branch, PR number and url, merge sha, what landed, and test results. As the last action, `git fetch origin`, stop the worktree server if one is running, and call `remove_worktree` on your own branch. `maestro feature finish` stays available only for repos with no GitHub remote.

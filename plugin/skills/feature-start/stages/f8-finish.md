## Enter when

`maestro feature stage` says `finish`: signoff is complete and the branch is ready for final review.

## Dispatch

Dispatch `reviewer` over the whole branch and `tech-writer` for project docs; omit `tier`. Tag the `reviewer` dispatch with `reviews: <run_id>` of the last build run from `stages/f6-build.md`. Each brief gives feature folder, approved PRD, architecture, UX, QA plan, plan and signoff paths with commits, `mode: final`, and the base branch. Review the reports and any docs diff.

## Check

Run `maestro feature check <ref>`, the project's `workflow.test_command`, and `maestro feature stage`. Resolve all final review findings before merge.

## Gate

AskUserQuestion: “Merge this verified feature?” Options: “Merge feature (Recommended)”; “Hold for changes”.

## On changes

Send code fixes through Maestro `dev`, then one `reviewer` per fix task, and repeat verification. A changed approved document returns to Draft and its approval gate.

## Exit

There is no extra `maestro feature approve <folder>/signoff.md` step. On explicit merge approval run `maestro feature finish <ref>`; confirm the merge, worktree removal, closed issue and `stage:done` result.

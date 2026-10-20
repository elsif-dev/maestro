## Enter when

`maestro feature stage` says `merge`: PRD is approved and every Sub-features row has an Issue.

## Dispatch

If final docs need correction, resume `pm` with the PRD folder, approved PRD path and commit, and `mode: final correction`, at its configured floor. Otherwise no dispatch is needed.

## Check

Run `maestro feature check <prd-path>` and `maestro feature stage`; resolve any changed-since-approval finding through review and user approval.

## Gate

AskUserQuestion: “Merge this approved PRD and linked backlog?” Options: “Merge (Recommended)”; “Hold for changes”.

## On changes

Return the PRD to Draft, resume `pm`, and repeat review, `maestro feature approve <prd-path>`, and backlog sync.

## Exit

There is no new `maestro feature approve <prd-path>` when unchanged. On explicit approval run `maestro feature finish` to merge locally with a merge commit and remove the worktree. Confirm its result before reporting completion.

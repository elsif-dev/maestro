## Enter when

`maestro feature stage` says `merge`: PRD is approved and every Sub-features row has an Issue.

## Dispatch

If final docs need correction, resume `pm` with the PRD folder, approved PRD path and commit, and `mode: final correction`; omit `tier`. Otherwise no dispatch is needed.

## Check

Run `maestro feature check <prd-path>` and `maestro feature stage`; resolve any changed-since-approval finding through review and user approval.

## Gate

Call `open_page` with `ref: <prd>, kind: 'prd'` (or `maestro open --ref <prd> --kind prd` if MCP is unavailable) and print the returned URL in the message, then ask.

AskUserQuestion: “Merge this approved PRD and linked backlog?” Options: “Merge (Recommended)”; “Hold for changes”.

## On changes

Return the PRD to Draft, resume `pm`, and repeat review, `maestro feature approve <prd-path>`, and backlog sync.

## Exit

There is no new `maestro feature approve <prd-path>` when unchanged. On explicit approval, follow the `maestro:pull-request` finish flow: `pr_create`, then `pr_watch {until: "merged"}`, fixing red checks per the skill's triage. There is no issue to close. Send the starting session one `SendMessage` with the branch, PR number and url, merge sha, what landed, and test results. As the last action, `git fetch origin`, stop the worktree server if one is running, and call `remove_worktree` on your own branch. `maestro feature finish` stays available only for repos with no GitHub remote.

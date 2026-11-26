## Enter when

`maestro feature stage` says `review` and the PRD is Draft. Review before asking for approval.

## Dispatch

Dispatch `architect` for feasibility and sequencing and `po` for slices and supporting tasks, in parallel when independent; omit `tier`. Each brief names the PRD path, notes path and upstream commit SHAs, `mode: review`, and asks for concrete findings; tag both dispatches with `reviews: <run_id>` of the `pm` draft run from `stages/p2-draft.md`. Resume `pm` to apply accepted findings; the controller does not edit the PRD.

## Check

Run `maestro feature check <prd-path>` after edits. Show the PRD at the shared serve host's `/docs` route for this worktree.

## Gate

Call `open_page` with `ref: <prd>, kind: 'prd'` (or `maestro open --ref <prd> --kind prd` if MCP is unavailable) and print the returned URL in the message, then ask.

AskUserQuestion: “Have you reviewed the PRD and both reviews?” Options: “Proceed to approval (Recommended)”; “Request changes”.

## On changes

Resume `pm` with user feedback and reviewer findings, then check and repeat review as needed.

## Exit

Do not call `maestro feature approve <prd-path>` yet. Continue to `stages/p4-approve.md`; both stages map to the helper's `review` status.

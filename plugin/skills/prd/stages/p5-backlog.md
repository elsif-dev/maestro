## Enter when

`maestro feature stage` says `backlog`: the approved PRD has Sub-features with empty Issue cells. This stage requires issue management. If the configured tracker is `none`, stop and tell the user issues need a tracker.

## Dispatch

The planned `triager` decompose agent is not built yet. Until it exists, tell the user to file each epic, feature and supporting task with `maestro issue create` after `maestro issue search` for duplicates, and connect relationships with `maestro issue link`; include the approved PRD path and commit SHA, F-section, parent and blockers. A future triager brief must include the PRD folder, `PRD <path>@<sha>`, the `po` task proposal, and `mode: decompose`; choose the cheapest permitted tier. It searches duplicates and writes an epic/feature/task batch with parent and blocked-by links to `<main>/.maestro/runs/issues/<prd>-<n>.proposal.md`, then stops.

## Check

For a future triager proposal, record its sha256. After filing, record issue refs in the PRD Issue column through a docs-capable role and run `maestro feature check <prd-path>`. Re-run `maestro feature stage` to confirm `merge`.

## Gate

AskUserQuestion: “Approve this exact issue batch?” Options: “Approve batch (Recommended)”; “Revise batch”. For a future triager run, save the answer and proposal sha256 in `approval-<n>.md` beside the proposal before filing.

## On changes

For a future triager, resume it with feedback and require a fresh proposal hash before another gate. Today, ask the user to amend the proposed issues and repeat the batch gate. If the PRD itself changes, return it to Draft and re-approve before filing.

## Exit

A future triager is resumed only after approval and matching sha256; it files and links issues, then writes refs. With today's manual fallback, continue only after the user provides refs and the PRD Issue column is filled. Run `maestro feature approve <prd-path>` after that change, then proceed to `stages/p6-merge.md`.

## Enter when

`maestro feature stage` says `draft`: notes exist but the PRD does not.

## Dispatch

Dispatch `pm` in draft mode; omit `tier`. The brief names `.maestro/docs/prd/<date>-<slug>.md`, the notes path and commit, the idea, and the required Problem, Who it serves, Outcomes, Sub-features, Out of scope, and Risks and open questions sections. Require the table `Id | Sub-feature | Epic | Serves | Depends on | Issue` and a `### F<n>. <name>` section with a Given/When/Then bullet for each row. Status is Draft. If `.maestro/docs/ux/<slug>/ux.md` is `**Status:** Approved`, get its settle commit sha (from `git log -1 --format=%H -- <path to ux.md>`, or the `commit` the earlier `ux_settle` call returned) and also name `.maestro/docs/ux/<slug>/ux.md@<sha>` in the brief, so `pm` writes the `**Design:**` line and cites screens in the F-sections it covers.

## Check

Run `maestro feature check <prd-path>` and fix findings through `pm`.

## Gate

AskUserQuestion: “Is this draft ready for architecture and slicing review?” Options: “Review it (Recommended)”; “Revise the draft”.

## On changes

Resume `pm` with the feedback and re-run the check.

## Exit

Keep the PRD Draft; `maestro feature approve <prd-path>` comes after review. Continue to `stages/p3-review.md`.

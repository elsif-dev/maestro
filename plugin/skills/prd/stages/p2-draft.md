## Enter when

`maestro feature stage` says `draft`: notes exist but the PRD does not.

## Dispatch

Dispatch `pm` in draft mode, at its configured floor or cheapest capable tier. The brief names `.maestro/docs/prd/<date>-<slug>.md`, the notes path and commit, the idea, and the required Problem, Who it serves, Outcomes, Sub-features, Out of scope, and Risks and open questions sections. Require the table `Id | Sub-feature | Epic | Serves | Depends on | Issue` and a `### F<n>. <name>` section with a Given/When/Then bullet for each row. Status is Draft.

## Check

Run `maestro feature check <prd-path>` and fix findings through `pm`.

## Gate

AskUserQuestion: “Is this draft ready for architecture and slicing review?” Options: “Review it (Recommended)”; “Revise the draft”.

## On changes

Resume `pm` with the feedback and re-run the check.

## Exit

Keep the PRD Draft; `maestro feature approve <prd-path>` comes after review. Continue to `stages/p3-review.md`.

## Enter when

`maestro feature stage` says `qa-plan`: architecture is approved and qa-plan.md is missing or not Approved. Task issues enter here directly.

## Dispatch

Dispatch `qa` in `mode: plan` at its configured floor or cheapest capable tier. Brief it with feature folder, PRD F-section or task acceptance criteria and commit, architecture.md and ux.md with commits when present, and the Scenarios table format. Require one or more scenarios per acceptance criterion, automated cases preferred, and Risk areas.

## Check

Run `maestro feature check <folder>/qa-plan.md` and review scenario coverage against every criterion.

## Gate

AskUserQuestion: “Approve this QA plan and its scenario coverage?” Options: “Approve QA plan (Recommended)”; “Request changes”.

## On changes

Resume `qa` in plan mode with feedback, re-check coverage and repeat the gate.

## Exit

After approval run `maestro feature approve <folder>/qa-plan.md`. Re-run `maestro feature stage`; continue to `stages/f5-plan.md`.

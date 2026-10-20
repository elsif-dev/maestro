## Enter when

`maestro feature stage` says `plan`: qa-plan.md is Approved and plan.md is missing or Draft.

## Dispatch

Dispatch a configured planning role to write plan.md; the controller may structure the plan in the brief but never writes the artifact. The brief names the feature folder, PRD section, architecture, UX and QA plan paths with commits, and `mode: plan`. Ask `architect` and `reviewer` for independent plan reviews. Use each role's configured floor and the cheapest tier that fits; state the tier reason. Split tasks that span languages or roles. Tasks share a wave only when independent and file-disjoint.

## Check

Run `maestro feature check <folder>/plan.md`. It needs `## Global constraints`, then `## Waves`, and entries shaped `### Task N. <name>` with Role, Tier, Wave, Depends on, Files, Covers. Task 1 alone in wave 1 covers all automated QA scenarios and writes their failing tests; later tasks cover every automated scenario. Review both reports and show the plan to the user.

## Gate

AskUserQuestion: “Any changes before the reviewed plan is approved?” Options: “Proceed with plan (Recommended)”; “Request changes”. This is a feedback check, not a required user approval gate.

## On changes

Resume the plan writer with review findings, re-run check and both reviews if affected.

## Exit

Run `maestro feature approve <folder>/plan.md` after checks and reviews pass, then re-run `maestro feature stage` and continue to `stages/f6-build.md`.

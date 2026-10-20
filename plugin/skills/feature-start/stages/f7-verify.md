## Enter when

`maestro feature stage` says `verify`: all plan tasks have commits but signoff.md is incomplete.

## Dispatch

Dispatch `qa` in `mode: verify` at its configured floor or cheapest capable tier. Brief it with feature folder, approved PRD, architecture, UX, qa-plan and plan paths with commits, and `workflow.test_command`. QA runs checks and records QA verdicts with `maestro feature signoff <ref> --set S<n>=Pass --by qa` or Fail/Unverified as appropriate.

## Check

Run the project's `workflow.test_command`, `maestro feature check <ref>` and `maestro feature signoff <ref>`. Give the user the worktree server's `/signoff/<feature>` link for every user-facing scenario.

## Gate

AskUserQuestion: “Do the user-facing scenarios work for you?” Options: “Works (Recommended)”; “Broken, with notes”. User verdicts belong on `/signoff/<feature>`.

## On changes

Any Broken user verdict or Fail QA verdict creates specific fix tasks in plan.md through a planning role, then returns to `stages/f6-build.md`. Re-approve the changed plan and re-run verification. Do not mark an unverified scenario Pass.

## Exit

No `maestro feature approve <folder>/signoff.md` command applies. After all automated QA verdicts are Pass and required user verdicts Works, re-run `maestro feature stage` and continue to `stages/f8-finish.md`.

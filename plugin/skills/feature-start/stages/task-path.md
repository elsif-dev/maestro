## Enter when

The reference resolves to a task issue (`T<issue>`). Use the short F4–F8 path; there is no F1–F3. User-facing task scenarios and bug/chore PRs touching `pr.user_facing_paths` require readiness and user sign-off before merge.

## Dispatch

Start with `stages/f4-qa-plan.md`, then `stages/f5-plan.md`, `stages/f6-build.md`, `stages/f7-verify.md`, and `stages/f8-finish.md`. Brief each role with the task folder, task issue acceptance criteria and commit, other upstream documents when present, and `mode: task`. Omit `tier` at each dispatch per `stages/f4-qa-plan.md` through `stages/f8-finish.md`. Include user-facing scenarios when acceptance criteria require them; plan their sign-off readiness.

## Check

At each step run `maestro feature check <ref>` and `maestro feature stage`; verify that task scenarios have QA Pass verdicts and user-facing scenarios have Verified readiness and user Works verdicts.

## Gate

Call `open_page` with `ref: <ref>, kind: 'plan'` (or `maestro open --ref <ref> --kind plan` if MCP is unavailable) and print the returned URL in the message, then ask.

AskUserQuestion: “Proceed with the reviewed task plan?” Options: “Proceed (Recommended)”; “Request changes”. Ask only at a step needing user feedback; use `stages/f7-verify.md` for required user sign-off.

## On changes

Resume the responsible worker, repeat its check and approval where relevant, then return to the stage reported by `maestro feature stage`.

## Exit

Run `maestro feature approve <doc>` for approved QA plan and plan documents at their stages. After QA Pass, required user sign-off and final review, complete F8 through the pull-request flow.

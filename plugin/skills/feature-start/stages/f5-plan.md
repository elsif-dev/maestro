## Enter when

`maestro feature stage` says `plan`: qa-plan.md is Approved and plan.md is missing or Draft.

## Dispatch

Dispatch a configured planning role to write plan.md; the controller may structure the plan in the brief but never writes the artifact. The brief names the feature folder, PRD section, architecture, UX and QA plan paths with commits, and `mode: plan`; omit `tier`. Ask `architect` for an independent plan review tagged `reviews: <plan-writer run id>`. Split tasks that span languages or roles. Tasks share a wave only when independent and file-disjoint. A plan task's `Tier` may be `pool` (omit `tier` at dispatch) or a named tier; recommend `pool` unless a task needs a specific tier. Make seed scripts, fixtures, local account creation and the single setup command explicit tasks when the QA plan needs them.

## Check

Run `maestro feature check <folder>/plan.md`. It needs `## Global constraints`, then `## Waves`, and entries shaped `### Task N. <name>` with Role, Tier, Wave, Depends on, Files, Covers. Task 1 alone in wave 1 covers all automated QA scenarios and writes their failing tests; later tasks cover every automated scenario. Require committed, repeatable, idempotent setup assets; no manual one-off setup. Seeding must refuse any database outside localhost, 127.0.0.1 or a Unix socket. Generate throwaway local/dev accounts per worktree; write credentials only to gitignored `.maestro/signoff/<prd>-<feature-id>.local.json` (e.g. `.maestro/signoff/demo-F13.local.json`) as `{ "accounts": { "<name>": { "username": "...", "password": "..." } } }`. Never commit credentials or real secrets. Review the architect's report and show the plan to the user.

## Gate

After Check passes, call `maestro feature gate <folder>/plan.md --author-run <plan-writer run id>`. On the thrown `GateError` with code `unlisted_stage`, dispatch `reviewer` here tagged `reviews: <plan-writer run id>`, wait, review its report alongside the architect's, then ask:

Call `open_page` with `ref: <ref>, kind: 'plan'` (or `maestro open --ref <ref> --kind plan` if MCP is unavailable), print the returned URL in the message, then call `maestro feature gate-ask <folder>/plan.md` (or `feature_gate_ask`) once immediately before the ask.

AskUserQuestion: “Any changes before the reviewed plan is approved?” Options: “Proceed with plan (Recommended)”; “Request changes”. This is a feedback check, not a required user approval gate.

Otherwise, follow `critic-gate.md`'s action table for `<folder>/plan.md`.

## On changes

Resume the plan writer with review findings and re-run check; on the `unlisted_stage` fallback, re-run the reviewer review too; otherwise, return to Gate and follow `critic-gate.md`'s `revise` step.

## Exit

Run `maestro feature approve <folder>/plan.md` after checks and reviews pass, then re-run `maestro feature stage` and continue to `stages/f6-build.md`.

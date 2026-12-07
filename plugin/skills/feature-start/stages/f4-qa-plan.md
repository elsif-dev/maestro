## Enter when

`maestro feature stage` says `qa-plan`: architecture is approved and qa-plan.md is missing or not Approved. Task issues enter here directly.

## Dispatch

Dispatch `qa` in `mode: plan`; omit `tier`. Brief it with feature folder, PRD F-section or task acceptance criteria and commit, architecture.md and ux.md with commits when present, and the Scenarios table format: one contiguous table, so scenarios added later go inside it with no blank line above them (`feature_check` flags an `S<n>` row a blank line cut off). Require one or more scenarios per acceptance criterion, automated cases preferred, and Risk areas. If any scenario is user-facing, require `## Sign-off readiness` with the exact table header `| Scenario | URL | Steps | Login | Data |`. Use `S<n>` or `shared` for Scenario. URLs may use `${VAR}` from `.env.worktree`; obtain ports through the `ports` skill. Login is `none` or `account:<name>`, never a password. Data names seed records or fixtures, or `none`. Below the table require `### Seed data and fixtures` (including how they load), `### Accounts`, `### Flags and config`, `### Services` (ports from `ports`), `### Stubs and reset`, and `### Setup command` (one idempotent command). Plan whatever the user needs to click and judge each scenario.

## Check

Run `maestro feature check <folder>/qa-plan.md` and review scenario coverage against every criterion. The check must fail a user-facing plan without a complete readiness section.

## Gate

Call `maestro feature gate <folder>/qa-plan.md --author-run <qa run id>` (or `feature_gate`). On the thrown `GateError` with code `unlisted_stage`, fall through to this unchanged block:

Call `open_page` with `ref: <ref>, kind: 'qa-plan'` (or `maestro open --ref <ref> --kind qa-plan` if MCP is unavailable), print the returned URL in the message, then call `maestro feature gate-ask <folder>/qa-plan.md` (or `feature_gate_ask`) once immediately before the ask.

AskUserQuestion: “Approve this QA plan and its scenario coverage?” Options: “Approve QA plan (Recommended)”; “Request changes”.

Otherwise, follow `critic-gate.md`'s action table for `<folder>/qa-plan.md`.

## On changes

Resume `qa` in plan mode with feedback, re-check coverage and repeat the gate.

## Exit

After approval run `maestro feature approve <folder>/qa-plan.md`. Re-run `maestro feature stage`; continue to `stages/f5-plan.md`.

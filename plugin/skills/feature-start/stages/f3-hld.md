## Enter when

`maestro feature stage` says `hld`: UX is approved or not needed, but architecture.md is Draft or changed since approval.

## Dispatch

Resume `architect` in `mode: finalize` with the feature folder, PRD F-section and commit, architecture.md, and approved ux.md with commit when present; omit `tier`. Have it fold UX decisions into architecture and answer review findings.

## Check

Run `maestro feature check <folder>/architecture.md` and show the result to the user.

## Gate

Call `maestro feature gate <folder>/architecture.md --author-run <architect run id>` (or `feature_gate`). On the thrown `GateError` with code `unlisted_stage`, fall through to this unchanged block:

Call `open_page` with `ref: <ref>, kind: 'architecture'` (or `maestro open --ref <ref> --kind architecture` if MCP is unavailable), print the returned URL in the message, then call `maestro feature gate-ask <folder>/architecture.md` (or `feature_gate_ask`) once immediately before the ask.

AskUserQuestion: “Approve this architecture?” Options: “Approve architecture (Recommended)”; “Request changes”.

Otherwise, follow `critic-gate.md`'s action table for `<folder>/architecture.md`.

## On changes

Resume `architect` with the feedback and re-check. If UX needs edits, return to `stages/f2-ux.md` and repeat its approval.

## Exit

On explicit approval run `maestro feature approve <folder>/architecture.md`. Re-run `maestro feature stage`; continue to `stages/f4-qa-plan.md`.

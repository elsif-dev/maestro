## Enter when

`maestro feature stage` says `ux` because architecture declares `User-visible: yes` and ux.md is missing or not Approved.

## Dispatch

Dispatch `ux-designer` in `mode: draft` at its configured floor or cheapest capable tier. Brief it with feature folder, PRD F-section and commit, architecture.md and commit, flows, accessibility needs, and expected ux.md plus `mockups/*.html`. The controller does not edit either artifact.

## Check

Run `maestro feature check <folder>/ux.md`. Show mockups on `/mockups` and collect feedback.

## Gate

AskUserQuestion: “Approve these UX flows and mockups?” Options: “Approve UX (Recommended)”; “Request changes”.

## On changes

Resume `ux-designer` with the user's feedback, re-check, and repeat the gate. If architecture changes, return it to Draft and re-check the UX against it.

## Exit

Run `maestro feature approve <folder>/ux.md` after explicit approval, then re-run `maestro feature stage` and continue to `stages/f3-hld.md`.

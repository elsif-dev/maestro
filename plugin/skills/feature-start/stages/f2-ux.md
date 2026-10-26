## Enter when

`maestro feature stage` says `ux` because architecture declares `User-visible: yes` and ux.md is missing or not Approved.

## Dispatch

Dispatch `ux-designer` in `mode: draft`; omit `tier`. Brief it with feature folder, PRD F-section and commit, architecture.md and commit, flows, accessibility needs, and expected ux.md plus `mockups/*.html`. When the PRD header has a `**Design:**` line, also name that design folder in the brief so `ux-designer` copies its relevant settled mockups into the feature's `mockups/` as its starting point instead of drawing from scratch. The controller does not edit either artifact.

## Check

Run `maestro feature check <folder>/ux.md`. Show mockups on `/mockups` and collect feedback.

## Gate

Call `open_page` with `ref: <ref>, kind: 'ux'` (or `maestro open --ref <ref> --kind ux` if MCP is unavailable) and print the returned URL in the message, then ask.

AskUserQuestion: “Approve these UX flows and mockups?” Options: “Approve UX (Recommended)”; “Request changes”.

## On changes

Resume `ux-designer` with the user's feedback, re-check, and repeat the gate. If architecture changes, return it to Draft and re-check the UX against it.

## Exit

Run `maestro feature approve <folder>/ux.md` after explicit approval, then re-run `maestro feature stage` and continue to `stages/f3-hld.md`.

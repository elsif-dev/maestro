## Enter when

`maestro feature stage` says `ux` because architecture declares `User-visible: yes` and ux.md is missing or not Approved.

On entry, call `maestro feature ux-start <ref>` (or `feature_ux_start {ref: <ref>}` when using MCP). If UX start fails, stop before dispatch or asking the person to decide.

## Dispatch

Dispatch `ux-designer` in `mode: draft`; omit `tier`. Brief it with feature folder, PRD F-section and commit, architecture.md and commit, flows, accessibility needs, and expected artifacts: a short `ux.md` index, `.html`/`.htm` screens and/or static `.txt`/`.ansi` frames showing successful and error states, and snapshots under `versions/`. When the PRD header has a `**Design:**` line, also name that design folder in the brief so `ux-designer` copies its relevant settled mockups into the feature's `mockups/` as its starting point instead of drawing from scratch. The controller does not edit either artifact.

## Check

Run `maestro feature check <folder>/ux.md`.

## Gate

After the check passes, call `open_page` with `ref: <ref>, kind: 'ux'` (or `maestro open --ref <ref> --kind ux` if MCP is unavailable) and print its returned URL in the message, then ask in the pane.

AskUserQuestion: “Approve these UX flows and mockups?” Options: “Approve UX (Recommended)”; “Request changes”.

## On changes

Route changes to `ux-designer` and the live annotator with the user's feedback, re-check, and repeat the gate. If architecture changes, return it to Draft and re-check the UX against it.

## Exit

Run `maestro feature approve <folder>/ux.md` after explicit approval, then re-run `maestro feature stage` and continue to `stages/f3-hld.md`.

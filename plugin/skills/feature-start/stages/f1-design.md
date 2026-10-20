## Enter when

`maestro feature stage` says `design`: the feature has no architecture.md. Resolve the feature folder and its F-section first.

## Dispatch

First dispatch `explorer` for relevant code at its configured floor or cheapest capable tier. Then discuss 2–3 approaches with the user using the architect's checklist. Wait for the Gate answer before dispatching `architect`.

## Check

After the Gate choice and architect's draft, run `maestro feature check <folder>/architecture.md` and re-run `maestro feature stage`.

## Gate

AskUserQuestion: “Which design approach should the architect draft?” Options: “Recommended approach”; “Second approach”; “Revise options”. Put the actual recommended approach first. Once the user chooses, dispatch `architect` at its configured floor or cheapest capable tier in `mode: draft` with the feature folder, PRD path and commit, chosen approach, and explorer findings. It writes architecture.md as Draft, including `User-visible: yes — <reason>` or `no — <reason>` and required design sections. Then run the Check.

## On changes

Resume `architect` with the chosen changes; repeat the check. If user-visible, continue through UX before architecture approval.

## Exit

Keep architecture Draft; `maestro feature approve <folder>/architecture.md` happens at F3. Continue to `stages/f2-ux.md` when user-visible, otherwise `stages/f3-hld.md`.

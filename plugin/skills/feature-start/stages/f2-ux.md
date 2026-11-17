## Enter when

`maestro feature stage` says `ux` because architecture declares `User-visible: yes` and ux.md is missing or not Approved. On entry call `maestro feature ux-start <ref>` (or `feature_ux_start {ref: <ref>}` when using MCP) exactly once. If that call fails, stop — do not dispatch and do not ask for approval. Follow only the branch named by its `path`; never infer a path from `ux.md` or mockup files yourself.

- `path: 'prose'` → follow the Prose branch below.
- `path: 'rendered'` → follow the Rendered branch below.

## Prose

### Dispatch

Dispatch `ux-designer` in `mode: draft`; omit `tier`. Brief it with feature folder, PRD F-section and commit, architecture.md and commit, flows and accessibility needs to author or edit `<folder>/ux.md` as prose. No rendered page or mockup set is required; the controller does not edit `ux.md`.

### Check

Run `maestro feature check <folder>/ux.md`.

### Gate

Ask in the pane. AskUserQuestion: “Approve this UX prose?” Options: “Approve UX (Recommended)”; “Request changes”.

### On changes

Route the person's feedback to `ux-designer`, re-check, and repeat the gate. If architecture changed, return it to Draft and re-check the UX.

### Exit

After explicit approval run `maestro feature approve <folder>/ux.md`, re-run `maestro feature stage`, and continue to `stages/f3-hld.md`.

## Rendered

### Dispatch

Dispatch `ux-designer` in `mode: draft`; omit `tier`. Brief it with feature folder, PRD F-section and commit, architecture.md and commit, flows, accessibility needs, and expected artifacts: a short `ux.md` index, `.html`/`.htm` screens and/or static `.txt`/`.ansi` frames showing successful and error states, and snapshots under `versions/`. When the PRD header has a `**Design:**` line, also name that design folder so it copies its relevant settled mockups into `mockups/` as its starting point. The controller does not edit either artifact.

### Check

Run `maestro feature check <folder>/ux.md`.

### Gate

Call `open_page` with `ref: <ref>, kind: 'ux'` (or `maestro open --ref <ref> --kind ux` if MCP is unavailable) and print its returned URL in the message, then ask in the pane.

AskUserQuestion: “Approve these UX flows and mockups?” Options: “Approve UX (Recommended)”; “Request changes”.

### On changes

Route changes to `ux-designer` and the live annotator with the user's feedback, re-check, and repeat the gate. If architecture changes, return it to Draft and re-check the UX.

### Exit

After explicit approval run `maestro feature approve <folder>/ux.md`, re-run `maestro feature stage`, and continue to `stages/f3-hld.md`.

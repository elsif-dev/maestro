# Feature UX approval on the rendered page
**Status:** Approved
**Feature:** F10 Feature UX approval on the rendered page (#271)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@7223d54

## Flows

1. The reviewer opens the feature’s rendered mockup index and selects any listed screen or terminal frame. The page lists the complete recursive renderable set; it contains no approval action. [PRD F10]
2. The controller opens the same feature URL in the browser, prints that URL in its pane, and asks “Approve these UX flows and mockups?” The person approves or requests changes in the pane. Approval is recorded only after the UX check succeeds. [PRD F10]
3. If a renderable is added, changed, or removed after approval, the feature returns to UX with the changed paths in the reason. The controller can reopen the page and request a new review. [PRD F10]
4. CLI/MCP authors review command output and failure states alongside the UI mockup on the same page. `feature check` reports each invalid index path; approval stays blocked until fixed.

## Screens and states

- Approval refused when the renderable digest changes during approval: `mockups/approve-digest-mismatch.txt`
- Approval refusal while UX check has findings: `mockups/approve-refused.txt`
- Successful UX approval: `mockups/approve-success.txt`
- Feature check errors naming missing, escaping, and non-renderable references: `mockups/check-invalid-paths.txt`
- Empty/invalid mockup folder state and recovery guidance: `mockups/empty-invalid.html`
- Feature mockup index (recursive renderable list): `mockups/feature-index.html`
- Stage reopens after mockup add, byte change, and removal: `mockups/nested/stage-drift.txt`
- Open feature UX page URL output: `mockups/open-ux.txt`
- Pane approval prompt after URL: `mockups/pane-ask.txt`
- Stage reopens after mockup add, byte change, and removal: `mockups/stage-drift.txt`
- UX-review index with renderable list and version/reference sections: `mockups/ux-review-index.html`
- Repeated UX start retaining first timestamp: `mockups/ux-start-repeat.txt`
- UX start when shared store is unavailable: `mockups/ux-start-store-error.txt`
- Successful UX stage start: `mockups/ux-start.txt`

## Accessibility

- Index pages use one page heading, meaningful section headings, and semantic lists of links. Filenames/extensions remain visible; link text identifies the file.
- The index is keyboard navigable, has visible focus, and does not rely on colour or hover. Long paths wrap without obscuring their extension.
- The empty state explains how to recover in text. Terminal output preserves whitespace and keeps error meaning in words; CLI errors here are uncoloured text and use `.txt` frames.
- Approval choices remain in the controller pane, where both options are text-labelled; no control is embedded in the rendered page.

**Assumption:** Terminal frames use representative JSON fields from the F10 architecture because the new gate and renderables fields are not implemented in this worktree. The nested stage-drift sample demonstrates recursive inclusion; a top-level copy remains for the current flat server.

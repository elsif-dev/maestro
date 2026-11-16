# Sign-off: F9 ANSI terminal panels in `maestro serve`
**Feature:** F9 ANSI terminal panels in `maestro serve` (#270)
**Readiness:** Verified
**Readiness note:** Controller re-probe after restarting the worktree server from branch source (QA's serve call had swapped in main's dist): all S10/S11/S14/S15/S16 URLs return 200 — feature index, colour.ansi, plain.txt, empty.ansi, long.ansi; /ux/f9-terminal-demo/, /ux/f9-terminal-demo/colour.ansi, /ux/f9-terminal-demo/v0/colour.ansi. Full suite 2712/2712 pass (qa run 20261116T174700-qa-3e814f).

| Id | Scenario | Mode | User-facing | QA | User | Note |
|---|---|---|---|---|---|---|
| S1 | SGR bold, standard foreground/background colours, bright colours, explicit defaults, and reset retain their supported styling; unsupported 256/RGB SGR parameters and all other controls are stripped without losing surrounding text. | automated | n | Pass |  |  |
| S2 | Visible text, including `<`, `>`, `&`, quotes, and markup-shaped strings, is escaped with `escapeHtml`; source characters cannot create tags, attributes, or CSS classes. | automated | n | Pass |  |  |
| S3 | CSI/OSC handling strips non-SGR CSI and OSC payloads; BEL, ESC-backslash, and C1 ST terminate OSC; text after C1 ST remains. Unterminated CSI at EOF, newline, or a second ESC is discarded without changing style; other C0/C1 controls are removed. | automated | n | Pass |  |  |
| S4 | CRLF folds to one newline with no CR in HTML; source-line counting handles trailing newlines and caps after 500 complete lines, showing lines 1–500 and omitting line 501. Longer output has the exact notice immediately before the focusable pre, with `role="status"`. | automated | n | Pass |  |  |
| S5 | Empty and plain frames render escaped transcript text in `<pre class="terminal" tabindex="0">` without ANSI spans; zero-length input has no status notice or empty-state sentence. Error words remain visible in both plain and coloured frames. | automated | n | Pass |  |  |
| S6 | Every light and dark palette foreground/background pair and notice pair meets the specified WCAG 4.5:1 contrast threshold, using unrounded luminance calculations; rendered CSS uses the palette values. | automated | n | Pass |  |  |
| S7 | Feature mockup index lists top-level `.html`, `.txt`, and `.ansi` files with extensions in link text, excludes assets and directories, and direct `.txt`/`.ansi` requests return HTML terminal panels. Existing `.html` response, CSP, overlay, and raw asset behavior remain unchanged. | automated | n | Pass |  |  |
| S8 | ux-review index recognizes named `.txt` and `.ansi` screens alongside `.html`/`.htm`; the shared matcher remains case-sensitive and the check reports missing named frames. | automated | n | Pass |  |  |
| S9 | UX frame routes render current, `v<n>/`, and `reference/` `.txt`/`.ansi` files as panels; version pages retain the version bar. Existing HTML and image-reference routes remain unchanged. | automated | n | Pass |  |  |
| S10 | A reviewer can read the error frame in light and dark schemes; tab reaches the terminal panel, focus has the visible 3px outline, wide output scrolls horizontally, and the truncation notice is visible before the panel. | manual | y | Unverified | Works | User verified in browser (light/dark) |
| S11 | A reviewer can distinguish the mockup index filenames/extensions and view the plain and empty frames in both schemes; plain text remains literal and the empty panel contains no manufactured message. | manual | y | Unverified | Works | User verified in browser (light/dark) |
| S12 | No runtime package is added for rendering or palette handling. | automated | n | Pass |  |  |
| S13 | The committed sign-off frames exist and preserve their required fixtures: `colour.ansi` includes bold red error text, reset, OSC, CRLF, and a wide line; `plain.txt` includes the error and `<missing>` without escapes; `long.ansi` has 501 lines plus trailing newline and the required first/last markers; `empty.ansi` is zero bytes. | automated | n | Pass |  |  |
| S14 | The ux-review index names the seeded HTML and frame screens, and the current `colour.ansi` route renders a terminal panel. | manual | y | Unverified | Works | User verified in browser (light/dark) |
| S15 | The archived `v0/colour.ansi` route renders a terminal panel and retains the ux version bar. | manual | y | Unverified | Works | User verified in browser (light/dark) |
| S16 | A reviewer sees the truncation notice before the panel and can read the retained first 500 lines. | manual | y | Unverified | Works | User verified in browser (light/dark) |

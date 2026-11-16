# QA Plan: ANSI terminal panels in maestro serve
**Status:** Approved
**Feature:** F9 ANSI terminal panels in maestro serve (#270)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@1bb4452eec8b275d18b0458274e72e970cb19c8b

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | SGR bold, standard foreground/background colours, bright colours, explicit defaults, and reset retain their supported styling; unsupported 256/RGB SGR parameters and all other controls are stripped without losing surrounding text. | F9 AC1 | automated | n | `test/serve/ansi.test.ts` — SGR palette, bold, reset, and unsupported sequences |
| S2 | Visible text, including `<`, `>`, `&`, quotes, and markup-shaped strings, is escaped with `escapeHtml`; source characters cannot create tags, attributes, or CSS classes. | F9 AC1 | automated | n | `test/serve/ansi.test.ts` — HTML escaping and injection-shaped transcript |
| S3 | CSI/OSC handling strips non-SGR CSI and OSC payloads; BEL, ESC-backslash, and C1 ST terminate OSC; text after C1 ST remains. Unterminated CSI at EOF, newline, or a second ESC is discarded without changing style; other C0/C1 controls are removed. | F9 AC1 | automated | n | `test/serve/ansi.test.ts` — OSC terminators, malformed sequences, and C1 controls |
| S4 | CRLF folds to one newline with no CR in HTML; source-line counting handles trailing newlines and caps after 500 complete lines, showing lines 1–500 and omitting line 501. Longer output has the exact notice immediately before the focusable pre, with `role="status"`. | F9 AC2 | automated | n | `test/serve/ansi.test.ts` — CRLF, trailing newline, 500/501-line cap, and notice |
| S5 | Empty and plain frames render escaped transcript text in `<pre class="terminal" tabindex="0">` without ANSI spans; zero-length input has no status notice or empty-state sentence. Error words remain visible in both plain and coloured frames. | F9 | automated | n | `test/serve/ansi.test.ts` — plain, empty, and error transcript rendering |
| S6 | Every light and dark palette foreground/background pair and notice pair meets the specified WCAG 4.5:1 contrast threshold, using unrounded luminance calculations; rendered CSS uses the palette values. | F9 | automated | n | `test/serve/ansi.test.ts` — light/dark palette contrast and emitted CSS values |
| S7 | Feature mockup index lists top-level `.html`, `.txt`, and `.ansi` files with extensions in link text, excludes assets and directories, and direct `.txt`/`.ansi` requests return HTML terminal panels. Existing `.html` response, CSP, overlay, and raw asset behavior remain unchanged. | F9 | automated | n | `test/serve/server.test.ts` — feature index suffixes and HTML/frame/asset route behavior |
| S8 | ux-review index recognizes named `.txt` and `.ansi` screens alongside `.html`/`.htm`; the shared matcher remains case-sensitive and the check reports missing named frames. | F9 AC5 | automated | n | `test/ux/check.test.ts` — `MOCKUP_RE` frame extensions and named file checks |
| S9 | UX frame routes render current, `v<n>/`, and `reference/` `.txt`/`.ansi` files as panels; version pages retain the version bar. Existing HTML and image-reference routes remain unchanged. | F9 | automated | n | `test/serve/ux-routes.test.ts` — current/version/reference frame routes and unchanged HTML/image routes |
| S10 | A reviewer can read the error frame in light and dark schemes; tab reaches the terminal panel, focus has the visible 3px outline, wide output scrolls horizontally, and the truncation notice is visible before the panel. | F9 | manual | y | Browser review of seeded feature and ux routes |
| S11 | A reviewer can distinguish the mockup index filenames/extensions and view the plain and empty frames in both schemes; plain text remains literal and the empty panel contains no manufactured message. | F9 | manual | y | Browser review of seeded feature and ux routes |
| S12 | No runtime package is added for rendering or palette handling. | F9 AC1 | automated | n | `test/serve/ansi.test.ts` — pure renderer tests; inspect `package.json` runtime dependencies |
| S13 | The committed sign-off frames exist and preserve their required fixtures: `colour.ansi` includes bold red error text, reset, OSC, CRLF, and a wide line; `plain.txt` includes the error and `<missing>` without escapes; `long.ansi` has 501 lines plus trailing newline and the required first/last markers; `empty.ansi` is zero bytes. | F9 | automated | n | `test/serve/ansi.test.ts` — committed sign-off frame fixture integrity |
| S14 | The ux-review index names the seeded HTML and frame screens, and the current `colour.ansi` route renders a terminal panel. | F9 | manual | y | Browser review of seeded ux-review index and current frame route |
| S15 | The archived `v0/colour.ansi` route renders a terminal panel and retains the ux version bar. | F9 | manual | y | Browser review of seeded ux-review version route |
| S16 | A reviewer sees the truncation notice before the panel and can read the retained first 500 lines. | F9 | manual | y | Browser review of the served `long.ansi` frame |

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|
| S10 | `http://127.0.0.1:26400/mockups/agent-gates-mockup-ux/F9-ansi-terminal-panels-in-maestro-serve/colour.ansi` | Inspect the served ANSI panel in light and dark appearance. Confirm bold red `error: disk full`, readable text after reset, and stripped OSC; Tab to the panel and confirm the focus outline, then scroll the wide line horizontally. | none | Committed `mockups/colour.ansi` |
| S11 | `http://127.0.0.1:26400/mockups/agent-gates-mockup-ux/F9-ansi-terminal-panels-in-maestro-serve/` | Confirm the index lists `colour.ansi`, `plain.txt`, `long.ansi`, and `empty.ansi` with extensions. Open `http://127.0.0.1:26400/mockups/agent-gates-mockup-ux/F9-ansi-terminal-panels-in-maestro-serve/plain.txt` and `http://127.0.0.1:26400/mockups/agent-gates-mockup-ux/F9-ansi-terminal-panels-in-maestro-serve/empty.ansi` in light and dark appearance; confirm `<missing>` is literal and the empty panel contains no manufactured message. | none | Committed `mockups/colour.ansi`, `plain.txt`, `long.ansi`, and `empty.ansi` |
| S14 | `http://127.0.0.1:26400/ux/f9-terminal-demo/` | Check the screen list names `checkout.html`, `plain.txt`, and `colour.ansi`. Open `http://127.0.0.1:26400/ux/f9-terminal-demo/colour.ansi`; confirm it renders as a terminal panel with its error text and inspect in light and dark appearance. | none | Seeded `.maestro/docs/ux/f9-terminal-demo/` |
| S15 | `http://127.0.0.1:26400/ux/f9-terminal-demo/v0/colour.ansi` | Confirm the archived frame renders as a terminal panel and the ux version bar is present; inspect the frame in light and dark appearance. | none | Seeded `versions/v0/colour.ansi` |
| S16 | `http://127.0.0.1:26400/mockups/agent-gates-mockup-ux/F9-ansi-terminal-panels-in-maestro-serve/long.ansi` | Confirm the status notice precedes the panel, lines 1–500 are shown, `error: truncated-head` is present, and `error: past-cap` is absent. Inspect the notice in light and dark appearance. | none | Committed `mockups/long.ansi` |

### Seed data and fixtures

The build commits the feature sign-off frames into this worktree's `.maestro/docs/features/agent-gates-mockup-ux/F9-ansi-terminal-panels-in-maestro-serve/mockups/`: `colour.ansi` (bold red `error: disk full`, reset, stripped OSC, CRLF breaks, and one wide line), `plain.txt` (`error: disk full` and `<missing>`, no escapes), `long.ansi` (501 lines, trailing newline, line 1 `error: truncated-head`, line 501 `error: past-cap`), and zero-byte `empty.ansi`. The build also commits `signoff-seed.sh`; it recreates `.maestro/docs/ux/f9-terminal-demo/` with `ux.md` naming `checkout.html`, `plain.txt`, and `colour.ansi` under `## Screens and states`, copies those frames under `mockups/`, includes `versions/v0/colour.ansi`, adds `reference/shot.png`, and writes a `.gitignore` containing `*` inside the slug folder so its generated contents are never committed. Run `bash .maestro/docs/features/agent-gates-mockup-ux/F9-ansi-terminal-panels-in-maestro-serve/signoff-seed.sh --reset` to remove the whole `.maestro/docs/ux/f9-terminal-demo/` folder. Never read or write `~/.maestro/leases.db`. Automated route tests use their own temporary roots and fixtures.

### Accounts

No accounts or external login. Login is `none` for every scenario.

### Flags and config

No feature flag or new configuration is required. `maestro serve` uses the current worktree; it does not need a temporary `MAESTRO_HOME` or an alternate docs root.

### Services

Use the current worktree `maestro serve` server at `http://127.0.0.1:26400` (worktree port from `maestro ports`). It serves this worktree's `.maestro/docs/` tree. No external services are required.

### Stubs and reset

No model CLI, cmux/herdr session, or external service is needed. Automated tests use temporary roots and port 0. Reset the ux fixture with `bash .maestro/docs/features/agent-gates-mockup-ux/F9-ansi-terminal-panels-in-maestro-serve/signoff-seed.sh --reset`; do not touch `~/.maestro/leases.db`.

### Setup command

`bash .maestro/docs/features/agent-gates-mockup-ux/F9-ansi-terminal-panels-in-maestro-serve/signoff-seed.sh && maestro serve` (the seed script idempotently recreates only `.maestro/docs/ux/f9-terminal-demo/`; serve runs against the current worktree at its assigned port).

## Risk areas

- **Control-sequence safety:** Incomplete CSI/OSC and C1 handling can leak raw controls, swallow visible text, or apply a style that never completed. Preserve surrounding text, consume terminators correctly, and keep aborting bytes according to the architecture rules.
- **Line boundaries:** CRLF folding, final newlines, and control-only lines affect the 500-source-line cap. A trailing newline must not create a phantom line, and truncation must not split an active sequence.
- **HTML safety:** Every visible run must use the existing `escapeHtml`; no frame text may enter markup, class names, or attributes.
- **Accessibility and contrast:** Ensure all palette pairs pass the computed threshold, the status notice is outside the transcript, and the terminal is keyboard-focusable with a visible outline in both schemes. Combined foreground/background spans are outside the AA guarantee.
- **Route compatibility:** `.html` mockups and image references must stay unchanged; indexes list only permitted files, while direct ux current/version/reference frame routes keep the ux version bar and existing path guards.
- **Scope and dependencies:** `MOCKUP_RE` must gain `.txt` and `.ansi` without losing `.htm`; runtime dependencies must remain unchanged.

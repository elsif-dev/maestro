# ANSI terminal panels in maestro serve
**Status:** Draft
**Feature:** F9 ANSI terminal panels in maestro serve (#270)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@1bb4452eec8b275d18b0458274e72e970cb19c8b

## Flows

1. **Open the feature mockup index.** A reviewer opens `/mockups/<prd>/<feature>/` and sees a top-level file list containing `.html`, `.txt`, and `.ansi` files. Other assets such as `style.css` are not listed. Select a frame by its filename; the index does not imply that an error word is a special status.
2. **Read coloured error output.** The reviewer opens `colour.ansi`. The HTML panel displays the transcript in order, with bold red `error: disk full`; after reset the remaining text uses the panel foreground. SGR styling decorates the text, while the literal error text carries its meaning (PRD F9).
3. **Read plain output.** The reviewer opens `plain.txt`. The words `error: disk full` remain unstyled, and source text such as `<missing>` appears literally rather than becoming markup.
4. **Read a long frame.** On a source longer than 500 lines, a visible status notice precedes the panel: “Showing the first 500 lines. The rest was truncated.” The panel contains source lines 1–500; the reviewer can scroll within it, including horizontally for wide lines.
5. **Open an empty frame.** An empty `.ansi` file opens as an empty terminal panel, with no error or empty-state message that could be mistaken for command output.
6. **Use the ux-review routes.** The ux-review index lists its named `.html`, `.txt`, and `.ansi` screens. A current frame at `/ux/<slug>/colour.ansi` and its archived copy at `/ux/<slug>/v<n>/colour.ansi` both render as panels; ux pages retain the version bar. A frame under `reference/` also uses the panel route when directly requested. Existing HTML mockups and image references retain their existing display.

## Screens and states

- Feature mockup index showing renderable HTML and frame files: `mockups/index.html`
- Coloured ANSI frame with a bold red error line in both palettes: `mockups/error-frame.html`
- Plain text frame with literal angle-bracket text and no ANSI span: `mockups/plain-frame.html`
- Long frame with the exact truncation notice before the panel: `mockups/truncated-frame.html`
- Empty ANSI frame with an empty panel: `mockups/empty-frame.html`

The side-by-side light and dark panels are static demonstrations of the architecture palette. On the served pages, the palette follows the existing page shell's light and dark scheme. Feature frames are served at `/mockups/<prd>/<feature>/<file>.txt` and `.ansi`; ux-review frames use `/ux/<slug>/...`, including version copies. The route and version-bar behavior follows the architecture Interfaces contract.

## Accessibility

- The palette uses the architecture's fixed terminal foreground, background, and ANSI classes. WCAG contrast for foreground text on the panel background is not AA for every palette entry. In the light scheme, foreground 94 (`#218bff`), 95 (`#a475f9`), and 96 (`#3192aa`) are below 4.5:1 against `#f6f8fa`. In the dark scheme, foreground 30 (`#6e7681`) is about 4.1:1 against `#0d1117`). The error foreground 31 passes: approximately 5.0:1 light (`#cf222e` on `#f6f8fa`) and 7.5:1 dark (`#ff7b72` on `#0d1117`). These colors retain the prescribed palette; do not use them as the sole carrier of meaning. Bold does not alter color, and the literal error words remain visible.
- The truncation notice is a paragraph with `role="status"` immediately before the `pre`, so assistive technology announces the update and it is visible without scrolling the transcript.
- The `pre.terminal` preserves spaces and line breaks and scrolls in both axes when needed. It must be keyboard reachable (for example, `tabindex="0"`) so users can reach horizontal overflow without a pointer. Focus remains visibly indicated.
- Color and bold are supplementary. Error and recovery information is expressed in text; reading order follows the transcript. The plain and empty panels do not manufacture ANSI spans.
- Use semantic headings and a semantic table/list for the index. Keep file names and extensions visible so screen-reader users can distinguish the frame types.

## Assumptions

- The mockups use representative transcript content from the architecture fixtures. They illustrate rendered panels, not an interactive file server.
- The two palette examples are shown side by side for direct review; the served page uses its existing light/dark page styling.

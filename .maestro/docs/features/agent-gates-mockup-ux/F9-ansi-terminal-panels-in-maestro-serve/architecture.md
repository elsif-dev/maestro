# ANSI terminal panels in maestro serve
**Status:** Approved
**Feature:** F9 ANSI terminal panels in maestro serve (#270)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@1bb4452eec8b275d18b0458274e72e970cb19c8b
**User-visible:** yes — reviewers read `.txt` and `.ansi` command output, including error text, as HTML terminal panels on the feature mockup page and the ux-review page.

The approved [ux.md](ux.md) at `1aa31adb61759ec08f4c4bbae2eb08b0d6bd53bd` is the panel contract. Its `mockups/*.html` files are side-by-side illustrations. Sign-off of the served page uses a throwaway docs root and `maestro serve` on `127.0.0.1`, or the same shape under `createDocsServer` on port 0. No accounts, feature flags, external services, database, or stubs. Reset by stopping the server and deleting the throwaway root.

Seed the flows from that UX document, not the illustration files. The feature folder has `ux.md` plus top-level `mockups/checkout.html` (unchanged HTML), `mockups/plain.txt` (no escapes, the words `error: disk full`, and the characters `<missing>`), `mockups/colour.ansi` (those words in SGR bold and foreground 31, then a reset, then more transcript text in the panel foreground, plus a stripped OSC and CRLF breaks), `mockups/long.ansi` (501 lines with a trailing newline; line 1 is `error: truncated-head`, line 501 is `error: past-cap`, and one kept line is wider than the panel), `mockups/empty.ansi` (zero bytes), and `mockups/style.css` (still an asset). The ux slug names `checkout.html`, `plain.txt`, and `colour.ansi` in `## Screens and states`, repeats the frames under `mockups/`, puts an older `colour.ansi` in `versions/v0/`, and keeps one PNG in `reference/`.

On `/mockups/demo/F1-x/` the heading and list show `checkout.html`, `plain.txt`, `colour.ansi`, `long.ansi`, and `empty.ansi`, each with its extension, and not `style.css`. Nothing in the list treats an error word as a status. `/mockups/demo/F1-x/colour.ansi` shows bold red `error: disk full` and, after reset, text in the panel foreground. `/mockups/demo/F1-x/plain.txt` shows those words with no span, and `<missing>` as text. `/mockups/demo/F1-x/long.ansi` shows `<p class="terminal-truncated" role="status">Showing the first 500 lines. The rest was truncated.</p>` immediately before the panel, lines 1–500, and not line 501. Tab reaches `pre.terminal`, the focus outline is visible, and the wide line scrolls horizontally. `/mockups/demo/F1-x/empty.ansi` is an empty `pre.terminal` with `tabindex="0"`, and no empty-state sentence, notice, or span. `/mockups/demo/F1-x/checkout.html` and `/mockups/demo/F1-x/style.css` stay on today's paths. `/ux/demo-flow/` lists the three named screens. `/ux/demo-flow/colour.ansi` and `/ux/demo-flow/v0/colour.ansi` are panels with the version bar. `/ux/demo-flow/reference/shot.png` stays an image. Look at `colour.ansi`, the notice, and the focus outline in light and in dark. The palette-contrast test is the automated AA gate. It does not replace that look.

## Decisions

### Render SGR as CSS classes in a pure module

Add `src/serve/ansi.ts`. It does no I/O and adds no runtime package. `package.json` dependencies stay `yaml`, `zod`, and `@modelcontextprotocol/server`. The module imports `escapeHtml` from `src/serve/markdown.ts` and `page` from `src/serve/page.ts`, and nothing else.

Export the existing `escapeHtml` from `src/serve/markdown.ts`. It is module-private today and is the five replacements `&` `<` `>` `"` `'`. Verified: `src/serve/page.ts` has a byte-identical private copy used for the page title. This slice does not unify those copies. Frame text uses the markdown function. `page()` keeps escaping the title.

`renderAnsi(source)` returns `{ textHtml, truncated }`. `textHtml` is the inside of the panel: escaped text runs and, where a style is active, `<span class="...">` elements. `terminalPage(title, source)` calls `renderAnsi`, wraps the fragment in the palette and `<pre class="terminal" tabindex="0">`, adds the notice when `truncated` is true, and returns `page(title, content)`. The server passes `basename` as the title. The panel contract, including focus and the empty frame, is the UX decision below.

Recognized SGR parameters, applied left to right inside one CSI whose final byte is `m`:

| Parameter | Effect | Class |
| --- | --- | --- |
| 0, or an empty parameter | Clear bold, foreground, and background | Following text has no span |
| 1 | Bold on, until reset | `ansi-bold` |
| 30–37, 39, 90–97 | Foreground | `ansi-fg-<n>` |
| 40–47, 49, 100–107 | Background | `ansi-bg-<n>` |

One span carries the current combination, in the order bold, then foreground, then background. Spans are not nested. A span is emitted only when at least one class is active, and not for an empty run. Reset (0) clears every channel, so the following text has no span. Explicit 39 and 49 are default-colour classes, not a clear: `\x1b[39mplain` is `<span class="ansi-fg-39">plain</span>`, while `plain` and text after `\x1b[0m` have no span. The last foreground in a sequence wins, and the same for background. `\x1b[m` is reset. `\x1b[0;31m` is red. `\x1b[31;0m` is reset.

Every other parameter in an SGR sequence is ignored, except 38 and 48. Those consume an unsupported colour spec so the following numbers are not re-read as bold or as a standard colour: `38;5` or `48;5` consumes one parameter, `38;2` or `48;2` consumes three, and a missing or other mode consumes the rest of that sequence. A colon-separated piece is not an integer and is ignored. Parameters 22, 2, 3, 4, 5, 7, and 21 do nothing; bold stays on until parameter 0. There is no bold-off short of reset. Fixture authors end bold with reset.

Every CSI whose final byte is not `m`, every OSC, and every other escape or C0/C1 control is stripped. Tab (`\t`) and newline (`\n`) stay. The visible label of an OSC 8 hyperlink stays because it is text between the stripped sequences; the URL inside the sequence does not. Backspace does not delete already emitted text.

Class names come only from the table above. The file never supplies a class, a style attribute, or a URL.

Export `ANSI_PALETTE` from `src/serve/ansi.ts`. `terminalPage` generates the `<style>` block from that object. The test reads the same object. Do not keep a second hand-written copy of the hexes.

```ts
type AnsiScheme = {
  panelFg: string; panelBg: string;
  noticeFg: string; noticeBg: string;
  fg: Record<30 | 31 | 32 | 33 | 34 | 35 | 36 | 37 | 39 | 90 | 91 | 92 | 93 | 94 | 95 | 96 | 97, string>;
  bg: Record<40 | 41 | 42 | 43 | 44 | 45 | 46 | 47 | 49 | 100 | 101 | 102 | 103 | 104 | 105 | 106 | 107, string>;
};
```

`fg[39]` is `panelFg`. `bg[49]` is `panelBg`. Light `panelFg` `#24292f`, `panelBg` `#f6f8fa`. Dark `panelFg` `#e6edf3`, `panelBg` `#0d1117`.

Ratios use the WCAG 2.x relative-luminance formula. For each 8-bit channel `c`, let `s = c / 255`. The linear channel is `s / 12.92` when `s <= 0.04045`, otherwise `((s + 0.055) / 1.055) ** 2.4`. Luminance is `0.2126 R + 0.7152 G + 0.0722 B`. The contrast ratio is `(Llighter + 0.05) / (Ldarker + 0.05)`. Every foreground below is that ratio against the panel background of the same scheme. Every one is at least 4.5.

| Code | Light | Light ratio | Dark | Dark ratio |
| --- | --- | --- | --- | --- |
| 30 | `#24292f` | 13.76 | `#75808b` | 4.70 |
| 31 | `#cf222e` | 5.03 | `#ff7b72` | 7.51 |
| 32 | `#116329` | 6.94 | `#3fb950` | 7.45 |
| 33 | `#9a6700` | 4.57 | `#d29922` | 7.50 |
| 34 | `#0969da` | 4.88 | `#58a6ff` | 7.49 |
| 35 | `#8250df` | 4.74 | `#bc8cff` | 7.51 |
| 36 | `#1b7c83` | 4.63 | `#39c5cf` | 9.07 |
| 37 | `#57606a` | 6.00 | `#b1bac4` | 9.63 |
| 39 | `#24292f` | 13.76 | `#e6edf3` | 16.02 |
| 90 | `#57606a` | 6.00 | `#8b949e` | 6.15 |
| 91 | `#a40e26` | 7.39 | `#ffa198` | 9.74 |
| 92 | `#1a7f37` | 4.77 | `#56d364` | 9.82 |
| 93 | `#633c01` | 9.06 | `#e3b341` | 9.72 |
| 94 | `#006ce3` | 4.64 | `#79c0ff` | 9.73 |
| 95 | `#8648f7` | 4.60 | `#d2a8ff` | 9.72 |
| 96 | `#297a8f` | 4.61 | `#56d4dd` | 10.69 |
| 97 | `#24292f` | 13.76 | `#ffffff` | 18.92 |

The four replacements are light 94, 95, and 96, and dark 30. Each keeps its hue: blue `#006ce3`, purple `#8648f7`, cyan `#297a8f`, and cool gray `#75808b`. On the light scheme those three bright colours stay lighter than 34, 35, and 36. Dark 30 stays darker than 90. Every other foreground hex is unchanged. Foreground 31 stays the error colour, at 5.03:1 light and 7.51:1 dark. Light 97 stays the panel foreground. A lighter "bright white" on `#f6f8fa` would fail AA, so bright white in the light scheme is the same near-black as code 30. Bold is `font-weight: 700` and does not change the colour.

Background classes set only `background-color`. The ratios below are the panel foreground of that scheme on that background. Code 49 is the panel background. Every one is at least 4.5.

| Code | Light | Light ratio | Dark | Dark ratio |
| --- | --- | --- | --- | --- |
| 40 | `#d8dee6` | 10.82 | `#2d333b` | 10.78 |
| 41 | `#f8d0d4` | 10.44 | `#8f1d24` | 7.50 |
| 42 | `#b7ebc9` | 10.98 | `#0f6b32` | 5.61 |
| 43 | `#f5dd9a` | 10.95 | `#6b4a08` | 6.81 |
| 44 | `#c5ddf8` | 10.52 | `#0d4a94` | 7.33 |
| 45 | `#e4d4f8` | 10.52 | `#6a2ea8` | 6.92 |
| 46 | `#b5e8ee` | 10.98 | `#0e6670` | 5.64 |
| 47 | `#f4f6f8` | 13.52 | `#4d5560` | 6.38 |
| 49 | `#f6f8fa` | 13.76 | `#0d1117` | 16.02 |
| 100 | `#c5ced6` | 9.19 | `#3d444d` | 8.33 |
| 101 | `#f7b5b0` | 8.51 | `#a32028` | 6.36 |
| 102 | `#8fe0a8` | 9.35 | `#0e6230` | 6.33 |
| 103 | `#f0cc70` | 9.47 | `#7d5a0a` | 5.32 |
| 104 | `#a9cff6` | 9.03 | `#1058ad` | 5.88 |
| 105 | `#d7bdf5` | 8.71 | `#7c3cc0` | 5.44 |
| 106 | `#8fdde4` | 9.51 | `#0c5c66` | 6.49 |
| 107 | `#ffffff` | 14.65 | `#646a72` | 4.62 |

Foreground and background of one code do not share a hex. An AA foreground on `#f6f8fa` has relative luminance at most 0.169, and an AA background behind `#24292f` has luminance at least 0.272. An AA foreground on `#0d1117` has luminance at least 0.200, and an AA background behind `#e6edf3` has luminance at most 0.147. Those bands do not overlap, so one hex cannot do both jobs. Light backgrounds are pale tints. Dark backgrounds are deep shades of the same hues. Dark-scheme 47 and 107 are grays, not white: a white chip behind `#e6edf3` is about 1.2:1. 107 is the lighter of the two.

A span that sets both a foreground class and a background class is not an AA pair. The guaranteed pairs are each foreground against the panel background, and the panel foreground against each background. Light 31 on light 41 is 3.82:1. Dark 31 on dark 41 is 3.52:1. The error fixture uses foreground 31 on the panel background and no background class.

The truncation notice is not an ANSI colour. `.terminal-truncated` sets `color` and `background` from `noticeFg` and `noticeBg`. Light is `#222222` on `#ffffff` (15.91). Dark is `#eeeeee` on `#181818` (15.30). Those match `page()`'s body colours (`#222` on `#fff`, `#eee` on `#181818`). They are set on the notice so the ratio does not depend on inheritance.

The panel uses `ui-monospace, monospace`, `white-space: pre`, and `overflow: auto`, so columns stay aligned and a wide line scrolls on both axes. The generated `<style>` block lives in the `page()` content, with the dark map under `@media (prefers-color-scheme: dark)`. `page()` itself is not given a new CSS argument. `.terminal` overrides `page()`'s `pre` background. Focus and `tabindex` are specified in the UX decision.

Verified: there is no ANSI renderer under `src/`. `escapeHtml` is private in `src/serve/markdown.ts`. `page()` is `src/serve/page.ts`. Architectural assumption: review frames are command transcripts. A full-screen redraw (cursor addressing, erase-in-line, backspace editing) renders as the stripped text stream, not as the final screen.

Rejected: an ANSI npm package or an in-browser terminal such as xterm.js. The PRD forbids a new runtime dependency, and the frames stay static. Rejected: copying `escapeHtml` into `ansi.ts`, because the frame must use the markdown function. Rejected: inline `style` attributes taken from the file. Rejected: mapping bold to the bright colour range. Rejected: keeping light 94 `#218bff` (3.18:1), light 95 `#a475f9` (3.04:1), light 96 `#3192aa` (3.39:1), and dark 30 `#6e7681` (4.12:1). Rejected: one shared hex for the foreground and background of a code. The AA luminance bands do not overlap. Rejected: a second hand-written CSS palette beside `ANSI_PALETTE`.

### Count 500 source lines after CRLF folding, and drop broken sequences

Normalize `\r\n` to `\n` before counting and before tokenizing. A bare `\r` is then a C0 control and is stripped. It is not a line break and it is not shown.

Line count, after that folding:

- The empty string has 0 lines.
- A trailing newline ends the last line and does not add an empty line. `"a\n"` is one line. `"a\nb\n"` is two lines. `"\n"` is one empty line. `"a\n\n"` is two lines, the second empty.
- A missing trailing newline still counts the last line. `"a\nb"` is two lines.

`renderAnsi` keeps the first 500 lines joined with `\n` and sets `truncated` when the count is greater than 500. Line 500 of a 501-line file is kept. Line 501 is not. Exactly 500 lines, with or without a trailing newline, sets `truncated` false. The cap is source lines, counted before stripping, so a line that is only a control sequence still counts. Tokenize the kept text once, not per line, so a completed colour continues onto later kept lines until reset. The notice is not a 501st source line.

`terminalPage` puts the notice in a `<p class="terminal-truncated" role="status">` immediately before the `<pre class="terminal" tabindex="0">`, only when `truncated` is true. The text is `Showing the first 500 lines. The rest was truncated.` Its colours are `noticeFg` and `noticeBg` from `ANSI_PALETTE`: `#222222` on `#ffffff` in the light scheme (15.91:1) and `#eeeeee` on `#181818` in the dark scheme (15.30:1). `role="status"` is the announcement. The notice is outside the transcript, so it is not confused with command output, and it is on screen before a 500-line scroll. A zero-length source produces the empty pre and no notice.

Tokenizer, after folding and after the cut:

- CSI is `ESC [` or the C1 byte `0x9B`, then parameter bytes `0x30–0x3F`, then optional intermediates `0x20–0x2F`, then a final byte `0x40–0x7E`. Only a completed CSI ending in `m` changes style.
- OSC is `ESC ]` or the C1 byte `0x9D`, through BEL (`0x07`), ST (`ESC \`), or C1 ST (`0x9C`, U+009C). Each terminator is consumed. Text after a C1 ST stays visible.
- Any other `ESC` consumes a normal two-byte or intermediate-plus-final escape when those bytes are present.
- A newline, a second `ESC`, or any other byte that cannot continue the open sequence aborts it. The aborting byte is not consumed: a newline stays a newline, and a second `ESC` starts a new sequence. An open sequence at end of input is dropped. None of the aborted bytes are copied into the HTML, and an aborted CSI does not change style.
- Other C0 controls except `\n` and `\t`, and other C1 bytes, are stripped.

So `ESC [31` at end of input, `ESC [31` followed by a newline, and `ESC [31` followed by `ESC [32m` do not leave a raw escape and do not apply the unfinished `31`. The last of those applies green from the second sequence. An OSC with no BEL, `ESC \`, or C1 ST (`0x9C`) loses its payload through the next newline or through end of input; the newline stays. A C1 ST ends the OSC and does not swallow the text after it. Truncation cannot split a CSI, because a newline already aborted it before the cut.

CRLF fixtures count one line per pair. The rendered HTML contains no CR character. A 500-line file that ends in `\n` shows every line and no notice. A 501-line file that ends in `\n` shows the notice, the first 500 lines, and not the empty line that the final newline does not create.

Rejected: counting `"a\nb\n".split("\n")` as three lines. That treats the terminator as an extra empty line and would truncate a 500-line transcript that ends with a newline. Rejected: treating bare `\r` as a newline. A progress line that uses CR to overwrite would become many lines. Rejected: leaving an unfinished escape in the HTML, or applying SGR from a CSI that never reached `m`. Rejected: leaving C1 ST (`0x9C`) inside an OSC payload, which would swallow the visible text after it. Rejected: putting the notice only after the `<pre>`, or as a fake line inside it.

### Serve `.txt` and `.ansi` through the existing page shell

`resolveDocsPath` already maps `/mockups/<prd>/<feature>/<file...>` and `/ux/<slug>/...` (`mockups/`, `versions/v<n>/`, and `reference/`) and already rejects dot segments, encoded traversal, and symlinks. Verified in `src/serve/server.ts` (`resolveDocsPath`, `resolveServedPage`, `resolveUxFile`). This slice does not add a path resolver.

Lowercased `.txt` and `.ansi` become served pages next to `.html`. They are not added to the `contentTypes` map. The raw branch stays `.css`, `.js`, `.svg`, `.png`, `.jpg`, and `.json`.

On the feature mockup handler and the ux-file handler:

- `.html` stays `readFileSync` as UTF-8, `overlay(...)`, `text/html; charset=utf-8`, and the existing CSP. The ANSI tokenizer does not see HTML bytes.
- `.txt` and `.ansi` are read as UTF-8 and returned as `overlay(terminalPage(basename, source))` with that same content type and CSP. A feature mockup passes no ux options. A ux file passes the same `{ ux: { slug, version, versions } }` options the HTML branch already passes, so the version bar is present.
- Anything else in `contentTypes` stays raw bytes and its current type.

`overlay` injects the live-reload script before `</body>`. `terminalPage` must be a full `page()` document so that injection still happens once. Because frame text is escaped, a frame cannot close `</pre>` or `</body>`.

Direct GETs of a nested `.txt` or `.ansi` work, because the resolver already joins the rest of the path. A `.txt` or `.ansi` under `reference/` uses the same renderer when requested. The reference gallery on the ux index stays an `<img>` list of the directory and is not changed. `uxFrameSrc` is not changed: compare of current against a version iframes the file path, so a frame's current-versus-version compare shows two panels; the reference token still rewrites only `.html?` to `.png`.

Invalid UTF-8 follows Node's UTF-8 replacement and is then escaped. No charset sniffing.

The error-state scenario is ordinary frame text. There is no error parser and no extra banner. `error: disk full` in `plain.txt` appears as escaped text with no colour span. The same words in `colour.ansi`, wrapped in SGR 1 and 31, appear inside `<span class="ansi-bold ansi-fg-31">`. A stripped cursor or OSC sequence around them does not remove them. `<missing>` renders as `&lt;missing&gt;`. Both sit inside `<pre class="terminal">`.

Verified: the HTML branch is the `extension === '.html'` arm, and every other accepted extension is raw through `contentTypes`. `mockupTitles` only captures `[\w.-]+\.html`, so a frame would fall back to its filename. Extend that regex with `txt` and `ansi` so an existing `Mockup:` or heading label still names the link. Do not change its top-level, case-sensitive shape.

Rejected: serving frames as `text/plain`. The PRD requires an HTML panel. Rejected: running the tokenizer on `.html` mockups. Rejected: a new route family. Rejected: teaching `uxFrameSrc` about frames. Reference files are images, and F11 owns further ux-review page behavior.

### List `.html`, `.txt`, and `.ansi`, and widen only `MOCKUP_RE`

The feature mockup index (`readdir` of the mockups directory, top-level files only) today keeps `entry.name.endsWith('.html')` after the served-page guard. Verified at the mockup-index branch of `createDocsServer`. Change the suffix check to exact lowercase `.html`, `.txt`, or `.ansi`. Keep `isFile()`, the served-page guard, directory order, and no recursion. A directory named `folder.html` stays unlisted. Nested frames stay unlisted on this index. F10 owns listing the whole renderable tree.

The page is a heading and a list. Each link's visible text includes the basename and its extension. A label from `mockupTitles` may precede that filename and must not replace it. Do not read frame bytes to add an error or status mark. The index is a file list. An error word in a frame is not a status on this page.

Routing lowercases `extname`, so a direct GET of `.TXT` still renders, and a direct GET of `.HTML` still follows the HTML branch. The index stays case-sensitive, which is how `.HTML` is already unlisted while still served. Do not list `.HTML` as a side effect of this slice.

`uxScreens` lists screens from `MOCKUP_RE` in `src/ux/check.ts`. Widen that regex from `html|htm` to `html|htm|txt|ansi`. Keep it case-sensitive. `uxScreens` still takes the first match on a line; `check` still walks every match. Do not unify those loops.

`src/feature/check.ts` already accepts any backticked `mockups/...` path (`(mockups\/[^`]+)`). Leave that file as it is. This slice does not describe that check as HTML-only, and it does not add an extension allow-list there. F11 owns a check that names a path whose extension is outside `.html`, `.htm`, `.txt`, and `.ansi`. Widening `MOCKUP_RE` means a named `.txt` or `.ansi` is existence-checked like `.html` is today. A named file of some other extension still does not match `MOCKUP_RE`.

Rejected: recursive feature-index listing in this slice. That is F10's "exactly the renderable set". Rejected: replacing the feature-check backtick matcher with `MOCKUP_RE`. Rejected: dropping `.htm` from `MOCKUP_RE`.

### Document the frames in `docs/setup.md`

`docs/setup.md` is the feature-workflow tree and the `maestro serve` paragraph. Verified around the `mockups/*.html` tree and the sentence that serve binds to `127.0.0.1` and serves mockups. Change the tree so the feature folder shows `mockups/*.html`, `mockups/*.txt`, and `mockups/*.ansi`. In that serve paragraph, state that `.txt` and `.ansi` on `/mockups/<prd>/<feature>/<file>` and on `/ux/<slug>/...` (`mockups/`, `versions/v<n>/`, and `reference/`) are HTML terminal panels, capped at the first 500 lines with a truncation notice, and that `.html` mockups are unchanged.

Do not edit the `workflow.auto_approve` documentation. The PRD assigns that to F1. Do not edit `plugin/skills/feature-start/stages/f2-ux.md` or `plugin/skills/ux-review/SKILL.md`. F10 and F11 own those prompts.

Rejected: leaving the tree as `mockups/*.html`. A CLI author following setup would not produce a frame this slice can render. Rejected: moving the F1 setting docs into this slice.

### Follow the approved UX panel

The approved [ux.md](ux.md) at `1aa31adb61759ec08f4c4bbae2eb08b0d6bd53bd` decides the panel a reviewer actually uses. The files `mockups/index.html`, `mockups/error-frame.html`, `mockups/plain-frame.html`, `mockups/truncated-frame.html`, and `mockups/empty-frame.html` illustrate it with light and dark side by side. `terminalPage` does not copy that two-up layout. The served page has one panel, and the scheme follows `prefers-color-scheme`.

The panel element is `<pre class="terminal" tabindex="0">`. It is in the tab order so a keyboard user can scroll overflow, including a wide line, without a pointer. `white-space: pre` and `overflow: auto` keep spaces, line breaks, and both scroll axes. The generated stylesheet includes `.terminal:focus { outline: 3px solid #0969da; outline-offset: 2px; }`, the indicator in those mockups. `#0969da` is 5.19:1 on the light page background `#ffffff` and 3.42:1 on the dark page background `#181818`, so the ring clears the 3:1 non-text threshold in both schemes. Do not set `outline: none`.

When the frame is truncated, the notice is `<p class="terminal-truncated" role="status">Showing the first 500 lines. The rest was truncated.</p>` immediately before that pre. `role="status"` is how assistive technology announces it. The notice stays outside the transcript.

A zero-length frame is that pre with no text inside. There is no notice, no `ansi-` span, and no empty-state sentence. Words such as "empty" or "no output" would be mistaken for command output. A source that contains only whitespace renders that whitespace and still adds no sentence.

Colour and bold are supplementary. The transcript words carry the meaning, in source order. `colour.ansi` shows `error: disk full` inside `<span class="ansi-bold ansi-fg-31">`, then reset text in the panel foreground with no span. `plain.txt` shows the same words with no span, and `<missing>` as escaped text. Plain and empty panels do not manufacture spans. The combined-class caveat stands: a foreground class plus a background class is not an AA pair, and the error example uses foreground 31 on the panel background only.

Rejected: a panel that scrolls only by pointer. Rejected: an empty-state message on a zero-length frame. Rejected: replacing the filename in the index with a label that hides the extension. Rejected: serving the side-by-side illustration as the live frame.

## Reuse

- `escapeHtml` in `src/serve/markdown.ts`, exported and called for every text run. Not the private copy in `page.ts`.
- `page()` in `src/serve/page.ts` as the document shell, including its existing light/dark page chrome. The terminal palette is extra content CSS, not a new shell.
- `overlay()` in `src/serve/overlay.ts`, the CSP constant, and both render arms in `src/serve/server.ts`. Path guards in `resolveDocsPath` stay in front of reading.
- `MOCKUP_RE` in `src/ux/check.ts`, shared with `uxScreens`. `uxIndexPage` and `uxComparePage` in `src/serve/ux-pages.ts` stay as they are.
- `mockupTitles` for index labels, with the two new suffixes.
- Route tests `test/serve/server.test.ts` and `test/serve/ux-routes.test.ts` (temp root, `createDocsServer`, port 0) and `test/ux/check.test.ts`. Add `test/serve/ansi.test.ts` for `renderAnsi`. Do not change `src/feature/check.ts`.

## Interfaces

```ts
type AnsiPanel = { textHtml: string; truncated: boolean };

const ANSI_PALETTE: { light: AnsiScheme; dark: AnsiScheme };
function renderAnsi(source: string): AnsiPanel;
function terminalPage(title: string, source: string): string;
```

`AnsiScheme` is the palette shape in the renderer decision. `renderAnsi` is a pure function of the string. `textHtml` contains only escaped text, newlines, tabs, and spans whose classes are `ansi-bold`, `ansi-fg-<n>`, and `ansi-bg-<n>` from the recognized set. `terminalPage` returns a full HTML document whose palette hexes are taken from `ANSI_PALETTE`. The panel is always `<pre class="terminal" tabindex="0">`. The notice element is present exactly when `truncated` is true, and then it is `<p class="terminal-truncated" role="status">Showing the first 500 lines. The rest was truncated.</p>` immediately before that pre. A zero-length source has an empty pre and neither the notice nor an empty-state sentence. The stylesheet includes `.terminal:focus { outline: 3px solid #0969da; outline-offset: 2px; }`.

`escapeHtml` gains an export. Its replacements stay `&amp;`, `&lt;`, `&gt;`, `&quot;`, and `&#39;`.

Routes, after the existing guards:

| Request | Result |
| --- | --- |
| `GET /mockups/<prd>/<feature>/` | Heading and list of top-level `.html`, `.txt`, `.ansi`. Each link shows the filename and extension |
| `GET /mockups/<prd>/<feature>/<path>.html` | Unchanged HTML file plus `overlay` |
| `GET /mockups/<prd>/<feature>/<path>.txt` or `.ansi` | `terminalPage` plus `overlay`, `text/html` |
| `GET /mockups/<prd>/<feature>/<asset>` of an existing asset type | Unchanged raw bytes |
| `GET /ux/<slug>/` | Unchanged index; screens include named `.txt` and `.ansi` |
| `GET /ux/<slug>/<path>.txt` or `.ansi`, including under `v<n>/` and `reference/` | `terminalPage` plus `overlay` with the ux bar |
| `GET /ux/<slug>/<path>.html` and asset GETs | Unchanged |

Invariants: every visible source character appears, in order, as escaped text; stripped controls do not appear. No source character is placed in a tag, an attribute, or a class. At most 500 source lines are rendered. A trailing newline does not add a line. Empty input and input with no escapes produce no `ansi-` spans. A zero-length frame has no empty-state sentence and no notice. Colour and bold do not replace the words of an error. `.html` bytes are never tokenized. Symlink and traversal requests stay 404 and never reach the tokenizer. No migration and no config flag.

Key tests in `test/serve/ansi.test.ts`: bold and foreground 31 together, then reset text with no span; explicit 39 producing `ansi-fg-39` while the same words without an escape produce no span; 38;5 and 38;2 not turning on bold or a standard colour; a non-`m` CSI, an OSC ended by BEL or `ESC \`, an OSC ended by C1 ST (`0x9C`) that consumes that byte and keeps the following visible text, and a C1 control stripped with the surrounding words kept; unterminated CSI at end of input and a CSI aborted by a newline or by a second ESC; CRLF counted as one break and no CR in the output; `"a\n"` and a 500-line string that ends in `\n` not truncated; a 501-line string that ends in `\n` truncated, with line 501 absent, and `terminalPage` placing `<p class="terminal-truncated" role="status">Showing the first 500 lines. The rest was truncated.</p>` immediately before `<pre class="terminal" tabindex="0">`; a zero-length string producing that pre with nothing inside it, no `role="status"`, no `ansi-` span, and no empty-state sentence; `& < > " '` and `</pre></body><script>` escaped; `error: disk full` present in both the plain and the coloured fixtures. Assert the stylesheet contains `.terminal:focus { outline: 3px solid #0969da; outline-offset: 2px; }`.

Palette contrast, in the same file: walk `ANSI_PALETTE.light` and `ANSI_PALETTE.dark`. For every foreground code, compute the WCAG ratio against that scheme's `panelBg` and assert it is at least 4.5. For every background code, including 49, compute the ratio of that scheme's `panelFg` against the background hex and assert it is at least 4.5. Assert `noticeFg` against `noticeBg` is at least 4.5 in both schemes. Use the formula in the renderer decision, not the rounded table. Also assert that `terminalPage` emits each palette hex, so the served CSS is that data. The combined foreground-plus-background caveat is not a pass/fail of that test. `test/serve/server.test.ts` asserts the feature index link text includes each listed filename and extension and does not list `style.css`.

## Data flow

1. `createDocsServer` resolves the URL with the existing guards. A miss, a symlink, or a traversal stays 404 and does not read the file as a frame.
2. For a `.txt` or `.ansi` file, the handler reads UTF-8 and calls `terminalPage`. `renderAnsi` folds CRLF, counts lines, drops the tail past 500, and tokenizes the kept string. Each text run goes through `escapeHtml`. Style changes open or close spans.
3. `terminalPage` wraps that fragment in CSS generated from `ANSI_PALETTE`, the focus rule, and `<pre class="terminal" tabindex="0">`, then `page()`. It inserts the `role="status"` notice only when the frame is truncated, and it inserts no empty-state sentence for a zero-length frame. The handler passes the document to `overlay` and responds `text/html; charset=utf-8` with the mockup CSP.
4. The feature index reads the top-level directory and links the three suffixes. Each link shows the filename and extension. The ux index reads `ux.md` through the widened `MOCKUP_RE` and links those names. `uxIndexPage` is unchanged.
5. `.html` responses and asset responses do not enter `ansi.ts`.
6. `docs/setup.md` gains the tree entries and the serve sentence so an author can place a frame and know the cap.

## Failure handling

- Missing file, symlink, or traversal: existing 404 from `resolveServedPage` or `resolveUxFile`. The tokenizer does not run.
- `ENOENT` while reading: existing 404. Any other read error: existing 500. Rendering does not throw for a bad sequence, an empty file, or a long file.
- Invalid UTF-8: Node inserts U+FFFD, then the same escaping. The response is still a panel.
- Unterminated or split sequences: stripped, style unchanged by the aborted sequence, rest of the file rendered. See the count decision for the abort rules.
- More than 500 lines: first 500 and the `role="status"` notice. This is not an error status. The HTTP status stays 200.
- Zero-length frame: HTTP 200, an empty `pre.terminal`, no notice, and no invented empty-state sentence.
- A frame longer than memory: still a risk. This slice adds no byte cap. Review fixtures are short transcripts.
- An error transcript past line 500 is omitted with the rest of the tail. The seed puts `error: truncated-head` on line 1 so the error-state look does not depend on the tail. Authors keep the error inside the first 500 lines.
- A foreground class plus a background class is not an AA pair. Light 31 on light 41 is 3.82:1, and dark 31 on dark 41 is 3.52:1. The error fixture uses foreground 31 on the panel background and no background class (5.03:1 light, 7.51:1 dark). Sign-off looks at that fixture in both schemes. The contrast test locks the guaranteed pairs.
- A full-screen TUI redraw is not reconstructed. The panel shows the stripped stream.

## Risks

- `ansi.ts` imports `markdown.ts`, which imports `src/feature/doc.ts`. That is the existing markdown graph, not a new package. The unit test imports `renderAnsi` only and does not start a server.
- `page.ts` and `markdown.ts` can drift later because this slice exports one and leaves the other private. Frame tests lock the markdown replacements. Title escaping stays on `page()`.
- SGR 38/48 must consume their arguments. A naive split on `;` would treat an RGB component as bold or as a standard colour. The consume rule and the `ansi.test.ts` cases are the check.
- Bold sticks until parameter 0. A fixture that uses parameter 22 to end bold will stay bold. Setup text and the decision above tell authors to reset.
- The feature index is still top-level. A nested frame is reachable by URL and, on a ux slug, by a name in `ux.md`, and it is absent from `/mockups/<prd>/<feature>/` until F10. Do not implement F10's full-tree listing here.
- Compare against `reference` still looks for a PNG when the file is `.txt` or `.ansi`. Current-versus-version compare works without an `ux-pages.ts` change.
- One enormous line is one of the 500 lines and is rendered whole. No byte cap is added.
- The hexes are an architectural choice. The PRD does not name colours. The contrast test locks AA for every foreground on the panel background, the panel foreground on every background, and the notice pair. It does not lock a foreground class painted on a background class. Sign-off of `colour.ansi` still checks that error red reads as red in both schemes, and that Tab shows the focus outline. Dark 30 `#75808b` is the darkest cool gray that clears 4.5:1 on `#0d1117`, so it is gray rather than black.

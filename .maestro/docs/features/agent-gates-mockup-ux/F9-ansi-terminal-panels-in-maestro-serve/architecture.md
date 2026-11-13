# ANSI terminal panels in maestro serve
**Status:** Draft
**Feature:** F9 ANSI terminal panels in maestro serve (#270)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@1bb4452eec8b275d18b0458274e72e970cb19c8b
**User-visible:** yes — reviewers read `.txt` and `.ansi` command output, including error text, as HTML terminal panels on the feature mockup page and the ux-review page.

Sign-off needs a throwaway docs root and `maestro serve` on `127.0.0.1`, or the same shape under `createDocsServer` on port 0. Seed one feature folder and one ux slug. The feature folder has `ux.md` plus top-level `mockups/checkout.html` (unchanged HTML), `mockups/plain.txt` (no escapes, the words `error: disk full`, and the characters `<missing>`), `mockups/colour.ansi` (those words in SGR bold and foreground 31, a reset, a stripped OSC, CRLF breaks), `mockups/long.ansi` (501 lines with a trailing newline; line 1 is `error: truncated-head` and line 501 is `error: past-cap`), `mockups/empty.ansi` (zero bytes), and `mockups/style.css` (still an asset). The ux slug names `checkout.html`, `plain.txt`, and `colour.ansi` in `## Screens and states`, repeats the frames under `mockups/`, puts an older `colour.ansi` in `versions/v0/`, and keeps one PNG in `reference/`. No accounts, feature flags, external services, database, or stubs. Reset by stopping the server and deleting the throwaway root. Look at `colour.ansi` and the truncation notice in light and in dark (`prefers-color-scheme`). Automated route tests do not replace that two-scheme look.

Reachable URLs on that seed: `/mockups/demo/F1-x/` lists the `.html`, `.txt`, and `.ansi` files and not `style.css`. `/mockups/demo/F1-x/colour.ansi`, `/mockups/demo/F1-x/plain.txt`, `/mockups/demo/F1-x/long.ansi`, and `/mockups/demo/F1-x/empty.ansi` are the panels. `/mockups/demo/F1-x/checkout.html` and `/mockups/demo/F1-x/style.css` stay on today's paths. `/ux/demo-flow/` lists the three named screens. `/ux/demo-flow/colour.ansi` and `/ux/demo-flow/v0/colour.ansi` are panels. `/ux/demo-flow/reference/shot.png` stays an image.

## Decisions

### Render SGR as CSS classes in a pure module

Add `src/serve/ansi.ts`. It does no I/O and adds no runtime package. `package.json` dependencies stay `yaml`, `zod`, and `@modelcontextprotocol/server`. The module imports `escapeHtml` from `src/serve/markdown.ts` and `page` from `src/serve/page.ts`, and nothing else.

Export the existing `escapeHtml` from `src/serve/markdown.ts`. It is module-private today and is the five replacements `&` `<` `>` `"` `'`. Verified: `src/serve/page.ts` has a byte-identical private copy used for the page title. This slice does not unify those copies. Frame text uses the markdown function. `page()` keeps escaping the title.

`renderAnsi(source)` returns `{ textHtml, truncated }`. `textHtml` is the inside of the panel: escaped text runs and, where a style is active, `<span class="...">` elements. `terminalPage(title, source)` calls `renderAnsi`, wraps the fragment in the palette and `<pre class="terminal">`, adds the notice when `truncated` is true, and returns `page(title, content)`. The server passes `basename` as the title.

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

Class names come only from the table above. The file never supplies a class, a style attribute, or a URL. The palette below is static CSS.

Light panel foreground `#24292f`, background `#f6f8fa`. Dark panel foreground `#e6edf3`, background `#0d1117`. `ansi-fg-39` and `ansi-bg-49` use those panel colours. Other colours:

| Code | Light | Dark |
| --- | --- | --- |
| 30 / 40 | `#24292f` | `#6e7681` |
| 31 / 41 | `#cf222e` | `#ff7b72` |
| 32 / 42 | `#116329` | `#3fb950` |
| 33 / 43 | `#9a6700` | `#d29922` |
| 34 / 44 | `#0969da` | `#58a6ff` |
| 35 / 45 | `#8250df` | `#bc8cff` |
| 36 / 46 | `#1b7c83` | `#39c5cf` |
| 37 / 47 | `#57606a` | `#b1bac4` |
| 90 / 100 | `#57606a` | `#8b949e` |
| 91 / 101 | `#a40e26` | `#ffa198` |
| 92 / 102 | `#1a7f37` | `#56d364` |
| 93 / 103 | `#633c01` | `#e3b341` |
| 94 / 104 | `#218bff` | `#79c0ff` |
| 95 / 105 | `#a475f9` | `#d2a8ff` |
| 96 / 106 | `#3192aa` | `#56d4dd` |
| 97 / 107 | `#24292f` | `#ffffff` |

Foreground 31 is the error colour. It stays distinct from the panel background in both schemes. Bright white (97) is near-black in the light scheme so a light panel does not hide it. Bold is `font-weight: 700` and does not change the colour. Background classes set only `background-color`. The panel uses `ui-monospace, monospace`, `white-space: pre`, and `overflow: auto`, so columns stay aligned and a wide line scrolls. The `<style>` block lives in the `page()` content. `page()` itself is not given a new CSS argument. `.terminal` overrides `page()`'s `pre` background.

Verified: there is no ANSI renderer under `src/`. `escapeHtml` is private in `src/serve/markdown.ts`. `page()` is `src/serve/page.ts`. Architectural assumption: review frames are command transcripts. A full-screen redraw (cursor addressing, erase-in-line, backspace editing) renders as the stripped text stream, not as the final screen.

Rejected: an ANSI npm package or an in-browser terminal such as xterm.js. The PRD forbids a new runtime dependency, and the frames stay static. Rejected: copying `escapeHtml` into `ansi.ts`, because the frame must use the markdown function. Rejected: inline `style` attributes taken from the file. Rejected: mapping bold to the bright colour range.

### Count 500 source lines after CRLF folding, and drop broken sequences

Normalize `\r\n` to `\n` before counting and before tokenizing. A bare `\r` is then a C0 control and is stripped. It is not a line break and it is not shown.

Line count, after that folding:

- The empty string has 0 lines.
- A trailing newline ends the last line and does not add an empty line. `"a\n"` is one line. `"a\nb\n"` is two lines. `"\n"` is one empty line. `"a\n\n"` is two lines, the second empty.
- A missing trailing newline still counts the last line. `"a\nb"` is two lines.

`renderAnsi` keeps the first 500 lines joined with `\n` and sets `truncated` when the count is greater than 500. Line 500 of a 501-line file is kept. Line 501 is not. Exactly 500 lines, with or without a trailing newline, sets `truncated` false. The cap is source lines, counted before stripping, so a line that is only a control sequence still counts. Tokenize the kept text once, not per line, so a completed colour continues onto later kept lines until reset. The notice is not a 501st source line.

`terminalPage` puts the notice in a `<p class="terminal-truncated" role="status">` immediately before the `<pre>`, only when `truncated` is true. The text is `Showing the first 500 lines. The rest was truncated.` It uses the page's body colour, not an ANSI colour, so it stays visible in both schemes. It is outside the `<pre>`, so it is not confused with command output and it is on screen before a 500-line scroll.

Tokenizer, after folding and after the cut:

- CSI is `ESC [` or the C1 byte `0x9B`, then parameter bytes `0x30–0x3F`, then optional intermediates `0x20–0x2F`, then a final byte `0x40–0x7E`. Only a completed CSI ending in `m` changes style.
- OSC is `ESC ]` or the C1 byte `0x9D`, through BEL (`0x07`) or ST (`ESC \`). The terminator is consumed.
- Any other `ESC` consumes a normal two-byte or intermediate-plus-final escape when those bytes are present.
- A newline, a second `ESC`, or any other byte that cannot continue the open sequence aborts it. The aborting byte is not consumed: a newline stays a newline, and a second `ESC` starts a new sequence. An open sequence at end of input is dropped. None of the aborted bytes are copied into the HTML, and an aborted CSI does not change style.
- Other C0 controls except `\n` and `\t`, and other C1 bytes, are stripped.

So `ESC [31` at end of input, `ESC [31` followed by a newline, and `ESC [31` followed by `ESC [32m` do not leave a raw escape and do not apply the unfinished `31`. The last of those applies green from the second sequence. An OSC with no BEL or ST loses its payload through the next newline or through end of input; the newline stays. Truncation cannot split a CSI, because a newline already aborted it before the cut.

CRLF fixtures count one line per pair. The rendered HTML contains no CR character. A 500-line file that ends in `\n` shows every line and no notice. A 501-line file that ends in `\n` shows the notice, the first 500 lines, and not the empty line that the final newline does not create.

Rejected: counting `"a\nb\n".split("\n")` as three lines. That treats the terminator as an extra empty line and would truncate a 500-line transcript that ends with a newline. Rejected: treating bare `\r` as a newline. A progress line that uses CR to overwrite would become many lines. Rejected: leaving an unfinished escape in the HTML, or applying SGR from a CSI that never reached `m`. Rejected: putting the notice only after the `<pre>`, or as a fake line inside it.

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

Routing lowercases `extname`, so a direct GET of `.TXT` still renders, and a direct GET of `.HTML` still follows the HTML branch. The index stays case-sensitive, which is how `.HTML` is already unlisted while still served. Do not list `.HTML` as a side effect of this slice.

`uxScreens` lists screens from `MOCKUP_RE` in `src/ux/check.ts`. Widen that regex from `html|htm` to `html|htm|txt|ansi`. Keep it case-sensitive. `uxScreens` still takes the first match on a line; `check` still walks every match. Do not unify those loops.

`src/feature/check.ts` already accepts any backticked `mockups/...` path (`(mockups\/[^`]+)`). Leave that file as it is. This slice does not describe that check as HTML-only, and it does not add an extension allow-list there. F11 owns a check that names a path whose extension is outside `.html`, `.htm`, `.txt`, and `.ansi`. Widening `MOCKUP_RE` means a named `.txt` or `.ansi` is existence-checked like `.html` is today. A named file of some other extension still does not match `MOCKUP_RE`.

Rejected: recursive feature-index listing in this slice. That is F10's "exactly the renderable set". Rejected: replacing the feature-check backtick matcher with `MOCKUP_RE`. Rejected: dropping `.htm` from `MOCKUP_RE`.

### Document the frames in `docs/setup.md`

`docs/setup.md` is the feature-workflow tree and the `maestro serve` paragraph. Verified around the `mockups/*.html` tree and the sentence that serve binds to `127.0.0.1` and serves mockups. Change the tree so the feature folder shows `mockups/*.html`, `mockups/*.txt`, and `mockups/*.ansi`. In that serve paragraph, state that `.txt` and `.ansi` on `/mockups/<prd>/<feature>/<file>` and on `/ux/<slug>/...` (`mockups/`, `versions/v<n>/`, and `reference/`) are HTML terminal panels, capped at the first 500 lines with a truncation notice, and that `.html` mockups are unchanged.

Do not edit the `workflow.auto_approve` documentation. The PRD assigns that to F1. Do not edit `plugin/skills/feature-start/stages/f2-ux.md` or `plugin/skills/ux-review/SKILL.md`. F10 and F11 own those prompts.

Rejected: leaving the tree as `mockups/*.html`. A CLI author following setup would not produce a frame this slice can render. Rejected: moving the F1 setting docs into this slice.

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

function renderAnsi(source: string): AnsiPanel;
function terminalPage(title: string, source: string): string;
```

`renderAnsi` is a pure function of the string. `textHtml` contains only escaped text, newlines, tabs, and spans whose classes are `ansi-bold`, `ansi-fg-<n>`, and `ansi-bg-<n>` from the recognized set. `terminalPage` returns a full HTML document. The notice element is present exactly when `truncated` is true.

`escapeHtml` gains an export. Its replacements stay `&amp;`, `&lt;`, `&gt;`, `&quot;`, and `&#39;`.

Routes, after the existing guards:

| Request | Result |
| --- | --- |
| `GET /mockups/<prd>/<feature>/` | HTML index of top-level `.html`, `.txt`, `.ansi` |
| `GET /mockups/<prd>/<feature>/<path>.html` | Unchanged HTML file plus `overlay` |
| `GET /mockups/<prd>/<feature>/<path>.txt` or `.ansi` | `terminalPage` plus `overlay`, `text/html` |
| `GET /mockups/<prd>/<feature>/<asset>` of an existing asset type | Unchanged raw bytes |
| `GET /ux/<slug>/` | Unchanged index; screens include named `.txt` and `.ansi` |
| `GET /ux/<slug>/<path>.txt` or `.ansi`, including under `v<n>/` and `reference/` | `terminalPage` plus `overlay` with the ux bar |
| `GET /ux/<slug>/<path>.html` and asset GETs | Unchanged |

Invariants: every visible source character appears, in order, as escaped text; stripped controls do not appear. No source character is placed in a tag, an attribute, or a class. At most 500 source lines are rendered. A trailing newline does not add a line. Empty input and input with no escapes produce no `ansi-` spans. `.html` bytes are never tokenized. Symlink and traversal requests stay 404 and never reach the tokenizer. No migration and no config flag.

Key tests in `test/serve/ansi.test.ts`: bold and foreground 31 together; reset clearing a later run; explicit 39 producing `ansi-fg-39` while the same words without an escape produce no span; 38;5 and 38;2 not turning on bold or a standard colour; a non-`m` CSI, an OSC, and a C1 control stripped with the surrounding words kept; unterminated CSI at end of input and a CSI aborted by a newline or by a second ESC; CRLF counted as one break and no CR in the output; `"a\n"` and a 500-line string that ends in `\n` not truncated; a 501-line string that ends in `\n` truncated, with line 501 absent; empty string; `& < > " '` and `</pre></body><script>` escaped; `error: disk full` present in both the plain and the coloured fixtures.

## Data flow

1. `createDocsServer` resolves the URL with the existing guards. A miss, a symlink, or a traversal stays 404 and does not read the file as a frame.
2. For a `.txt` or `.ansi` file, the handler reads UTF-8 and calls `terminalPage`. `renderAnsi` folds CRLF, counts lines, drops the tail past 500, and tokenizes the kept string. Each text run goes through `escapeHtml`. Style changes open or close spans.
3. `terminalPage` wraps that fragment in the palette, the notice, and `<pre class="terminal">`, then `page()`. The handler passes the document to `overlay` and responds `text/html; charset=utf-8` with the mockup CSP.
4. The feature index reads the top-level directory and links the three suffixes. The ux index reads `ux.md` through the widened `MOCKUP_RE` and links those names. `uxIndexPage` is unchanged.
5. `.html` responses and asset responses do not enter `ansi.ts`.
6. `docs/setup.md` gains the tree entries and the serve sentence so an author can place a frame and know the cap.

## Failure handling

- Missing file, symlink, or traversal: existing 404 from `resolveServedPage` or `resolveUxFile`. The tokenizer does not run.
- `ENOENT` while reading: existing 404. Any other read error: existing 500. Rendering does not throw for a bad sequence, an empty file, or a long file.
- Invalid UTF-8: Node inserts U+FFFD, then the same escaping. The response is still a panel.
- Unterminated or split sequences: stripped, style unchanged by the aborted sequence, rest of the file rendered. See the count decision for the abort rules.
- More than 500 lines: first 500 and the notice. This is not an error status. The HTTP status stays 200.
- A frame longer than memory: still a risk. This slice adds no byte cap. Review fixtures are short transcripts.
- An error transcript past line 500 is omitted with the rest of the tail. The seed puts `error: truncated-head` on line 1 so the error-state look does not depend on the tail. Authors keep the error inside the first 500 lines.
- Same foreground and background in one span can hide text. The error fixture uses foreground 31 and no background. Sign-off checks that pair in both colour schemes.
- A full-screen TUI redraw is not reconstructed. The panel shows the stripped stream.

## Risks

- `ansi.ts` imports `markdown.ts`, which imports `src/feature/doc.ts`. That is the existing markdown graph, not a new package. The unit test imports `renderAnsi` only and does not start a server.
- `page.ts` and `markdown.ts` can drift later because this slice exports one and leaves the other private. Frame tests lock the markdown replacements. Title escaping stays on `page()`.
- SGR 38/48 must consume their arguments. A naive split on `;` would treat an RGB component as bold or as a standard colour. The consume rule and the `ansi.test.ts` cases are the check.
- Bold sticks until parameter 0. A fixture that uses parameter 22 to end bold will stay bold. Setup text and the decision above tell authors to reset.
- The feature index is still top-level. A nested frame is reachable by URL and, on a ux slug, by a name in `ux.md`, and it is absent from `/mockups/<prd>/<feature>/` until F10. Do not implement F10's full-tree listing here.
- Compare against `reference` still looks for a PNG when the file is `.txt` or `.ansi`. Current-versus-version compare works without an `ux-pages.ts` change.
- One enormous line is one of the 500 lines and is rendered whole. No byte cap is added.
- The palette hexes are an architectural choice. The PRD does not name colours. Sign-off of `colour.ansi` in light and dark is the check that error text stays visible. ANSI black on the dark panel is dim on purpose and is not the error colour.

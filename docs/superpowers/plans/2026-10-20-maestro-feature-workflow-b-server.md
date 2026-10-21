# Feature workflow slice B: worktree server — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. In this repo, tasks are dispatched through Maestro roles (`dev` writes, `reviewer` reviews) per AGENTS.md; each task names its wave and tier.

**Goal:** A per-worktree HTTP server (`maestro serve`) that shows mockups, renders the workflow docs, collects feedback, and takes the user's sign-off verdicts.

**Architecture:**
- `src/serve/server.ts` builds a `node:http` server over one worktree's `.maestro/docs/`.
- `markdown.ts` renders docs.
- `overlay.ts` injects live reload and the feedback box.
- `lifecycle.ts` starts it detached on a port from `assignPorts` and records it under the main checkout's `.maestro/runs/serve/`.

**Tech Stack:** Node ≥24.16 ESM, `node:http`, `node:fs` `watch` (recursive), erasable TypeScript, `node:test`.

**Spec:** `docs/superpowers/specs/2026-10-20-maestro-bmad-feature-workflow-design.md` (sections Worktree server, Config, Testing, Slices B).

**Runs alongside:** `docs/superpowers/plans/2026-10-20-maestro-feature-workflow-a1-helper-core.md`. Task 5 here needs A1 Tasks 1, 2, 5, 7 and 9 merged into this branch first.

## Global Constraints

- Erasable TypeScript only. Relative imports end in `.ts`. No new dependencies.
- `src/serve/` never reads `process.env`. Only `src/config/` and `src/runner/` do.
- Bind `127.0.0.1` only.
- Every served path resolves under `<worktree>/.maestro/docs/`. Anything else, including symlinks that escape it (check with `realpathSync`), is 404.
- A POST whose `Origin` header is not `http://127.0.0.1:<port>` is 403.
- Mockup HTML responses carry exactly `Content-Security-Policy: default-src 'self' 'unsafe-inline'; connect-src 'self'`.
- The service name for the port is `maestro`, so the env var is `MAESTRO_PORT`.
- The record file is `<main>/.maestro/runs/serve/<branch with "/" replaced by "-">.json` with `{port, pid, started_at, root}`, and the log goes beside it as `.log`.
- Tests never call a real model CLI, `gh` or a browser. HTTP tests use real sockets on `127.0.0.1`.
- Work test first. `npm test` and `npm run typecheck` must be green.
- Every commit ends with the two trailer lines from AGENTS.md "Commits".

## Review Focus

1. **Percent-encoded and double-encoded traversal** (`/docs/%2e%2e/%2e%2e/etc/passwd`, `..%252f`) and **symlinks out of the docs dir:** all 404. Test in Task 3.
2. **A doc or mockup containing `<script>` or `</textarea>` text in markdown:** it must render as text, not execute or break the overlay. Test in Task 1 and Task 3.
3. **Feedback or verdict POSTs that are oversized (over 64 KiB) or not JSON:** 413 or 400, with nothing written. Test in Task 4.
4. **`maestro serve` run twice concurrently:** one server. The second sees a live record, or loses the port and reuses the winner's record. Test in Task 6.
5. **A server whose pid is alive but no longer ours** (pid reuse after a reboot): treated as dead when the recorded port does not answer `GET /__maestro`. Test in Task 6.

---

### Task 1: Markdown renderer

**Wave 1 · Role dev · Tier luna**

**Files:**
- Create: `src/serve/markdown.ts`
- Test: `test/serve/markdown.test.ts`

**Interfaces:**
- Produces: `export function renderMarkdown(src: string): string;` (HTML body fragment).
- Supported: ATX headings (with `id` slugs), paragraphs, `-`/`*`/`1.` lists (one nesting level by indent), pipe tables (header and separator), fenced code (language class `lang-<x>`), inline code, `**bold**`, `*em*`, `[text](url)`, and horizontal rules.
- All text is HTML-escaped before inline formatting.
- A link URL is emitted only for `http:`, `https:`, relative and `#` targets. Anything else (`javascript:`) renders as plain text.
- Unsupported syntax renders as escaped paragraph text.

- [ ] **Step 1: Write the failing tests:**
  - one assertion per construct, comparing exact output strings for small inputs;
  - `<script>alert(1)</script>` gives `&lt;script&gt;…` (Review Focus 2);
  - `[x](javascript:alert(1))` contains no `href`;
  - a table cell with `\|` keeps the pipe;
  - `#` inside a fence stays code.
- [ ] **Step 2: Run** `node --test test/serve/markdown.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `renderMarkdown`** as a line-based block pass, then an inline pass on escaped text.
- [ ] **Step 4: Run** the test again. Expected: PASS.
- [ ] **Step 5: Commit** `serve: markdown renderer`.

### Task 2: `workflow` config key

**Wave 1 · Role dev · Tier luna**

**Files:**
- Modify: `src/config/schema.ts`, `src/config/load.ts`, `src/config/merge.ts` (if per-key merging needs it)
- Create: `src/serve/expand.ts`
- Test: `test/config/workflow.test.ts`, `test/serve/expand.test.ts`

**Interfaces:**
- Produces:
  - `Config.workflow: { test_command: string; signoff_url?: string }`, where `test_command` defaults to `"npm test"`;
  - `export function expandEnvFile(template: string, root: string): string;` in `expand.ts`, which fills `${NAME}` from `<root>/.env.worktree` (via the existing env-file format in `src/ports/envfile.ts`) and throws `UsageError("signoff_url names ${NAME}, which .env.worktree does not set")` on a missing name.
- Validation:
  - `workflow` is a strict object; an unknown key gives the error `workflow: unknown key <k>`;
  - `test_command` is a non-empty string;
  - `signoff_url` must start with `http://` or `https://` (before expansion).
- `config.local.yml` `workflow` merges per key over `config.yml`.

- [ ] **Step 1: Write the failing tests:**
  - the default `test_command` is `npm test`;
  - the local file overrides one key and keeps the other;
  - an unknown key error is attributed to the file;
  - a bad `signoff_url` scheme is rejected;
  - `expandEnvFile("http://127.0.0.1:${WEB_PORT}/", root)` with `WEB_PORT=20140` gives `http://127.0.0.1:20140/`;
  - a missing var throws.
- [ ] **Step 2: Run** `node --test test/config/workflow.test.ts test/serve/expand.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the schema, the merge and `expandEnvFile`.
- [ ] **Step 4: Run** the tests again. Expected: PASS.
- [ ] **Step 5: Commit** `config: workflow key`.

### Task 3: Server core (static, docs, mockups, safety)

**Wave 2 · Role dev · Tier sol** (security-sensitive path handling)

**Files:**
- Create: `src/serve/server.ts`, `src/serve/overlay.ts`, `src/serve/page.ts` (shared HTML shell and CSS, with light and dark styles via `prefers-color-scheme`)
- Test: `test/serve/server.test.ts`

**Interfaces:**
- Consumes: `renderMarkdown` (Task 1).
- Produces:
  ```ts
  export type ServerOpts = { root: string /* worktree */; env: Record<string, string> /* for git */; signoffUrl?: string; now?: () => number };
  export function createDocsServer(o: ServerOpts): import("node:http").Server; // caller listens
  export function resolveDocsPath(root: string, urlPath: string): string | null; // decoded once; null when outside docs dir (after realpath) or contains NUL
  export function overlay(page: string): string; // <script> + feedback box, inserted before </body> (or appended)
  ```
- Routes in this task:
  - `GET /__maestro` → `{"ok":true,"root":<root>}`, used by lifecycle;
  - `GET /mockups/<feature>/` → an index listing the `*.html` files in `features/<feature>/mockups/`; when `ux.md` names a file next to a screen title, that title is the link text;
  - `GET /mockups/<feature>/<file>` → the file. HTML gets `overlay()` and the CSP header; other files get a content type by extension (`.css`, `.js`, `.svg`, `.png`, `.jpg`, `.json`);
  - `GET /docs/<path>.md` → `page.ts` shell plus `renderMarkdown`, plus the overlay;
  - unknown routes → 404.
- The overlay's script:
  - opens `new EventSource("/events")` and reloads on a message;
  - shows a fixed "Feedback" button that opens a textarea;
  - on submit, POSTs `{page: location.pathname, text}` to `/feedback` as JSON;
  - is static text in `overlay.ts`, so no request data is interpolated.

- [ ] **Step 1: Write the failing tests.** Start the server on port 0 over a temp worktree with fixture docs and mockups, then assert:
  - each route's status, content type and body markers;
  - the CSP header is exact on mockup HTML and absent on docs;
  - the overlay appears once;
  - traversal returns 404 for `..`, `%2e%2e`, `%252e%252e` and an absolute path (Review Focus 1);
  - a symlink in mockups pointing outside the docs dir returns 404;
  - a markdown doc containing `</textarea><script>` renders escaped (Review Focus 2).
- [ ] **Step 2: Run** `node --test test/serve/server.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `server.ts`, `overlay.ts` and `page.ts`.
- [ ] **Step 4: Run** the test again. Expected: PASS.
- [ ] **Step 5: Commit** `serve: docs and mockups server`.

### Task 4: Feedback and live reload

**Wave 3 · Role dev · Tier luna**

**Files:**
- Modify: `src/serve/server.ts`
- Test: `test/serve/feedback.test.ts`

**Interfaces:**
- Consumes: Task 3.
- Produces:
  - `POST /feedback` takes JSON `{page: string, text: string}`. `page` must resolve, via the route rules, to a docs or mockups path. The server appends one line `{"at":<ISO>,"page":<page>,"text":<text>}` to `feedback.jsonl` in the folder of the page's target: the feature folder for mockups, the doc's directory for docs. It returns 204.
  - `GET /events` is `text/event-stream`. A `fs.watch(<docs>, {recursive: true})` change (debounced 100 ms, ignoring `feedback.jsonl`) sends `data: <relative path>\n\n`.
  - `server.close()` also closes the watcher and the open streams.
- Errors (nothing written):
  - a bad `Origin` → 403;
  - a body over 64 KiB → 413;
  - not JSON, or `text` empty or over 8 KiB → 400;
  - a page that resolves nowhere → 400.

- [ ] **Step 1: Write the failing tests:**
  - feedback is appended with `at` from the injected `now`;
  - two posts give two lines;
  - each error status leaves the file unchanged (Review Focus 3);
  - an SSE client receives an event within 2 s of writing a doc;
  - writing `feedback.jsonl` sends no event;
  - `close()` ends the stream.
- [ ] **Step 2: Run** `node --test test/serve/feedback.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the feedback and events routes.
- [ ] **Step 4: Run** the test again. Expected: PASS.
- [ ] **Step 5: Commit** `serve: feedback and live reload`.

### Task 5: Sign-off page and index

**Wave 4 · Role dev · Tier luna**. This task needs A1 Tasks 1, 2, 5, 7 and 9 merged into this branch first.

**Files:**
- Modify: `src/serve/server.ts`
- Test: `test/serve/signoff.test.ts`

**Interfaces:**
- Consumes:
  - `readSignoff`, `rebuildSignoff`, `renderSignoff`, `setVerdict`, `scenarios` from `src/feature/signoff.ts`;
  - `parseDoc` from `src/feature/doc.ts`;
  - `listPrds`, `resolveRef` from `src/feature/ref.ts`;
  - `deriveStage` from `src/feature/stage.ts`, with `base` from `featureRoot(root, env).base` (`src/feature/surface.ts`).
- Produces:
  - `GET /` lists each PRD and each feature folder with its `deriveStage(...).stage` and links to its docs, mockups and sign-off. A ref that fails to resolve shows `unknown` rather than erroring.
  - `GET /signoff/<feature>` shows the user-facing rows of `signoff.md`, rebuilt from `qa-plan.md` when the file is missing. Each row has the scenario text, the QA verdict, Works and Broken radio buttons, a note field and a link to `signoffUrl` when set. The form posts JSON.
  - `POST /signoff/<feature>` takes JSON `{verdicts: {S1: "Works"|"Broken", …}, notes?: {S1: "…"}}`, applies `setVerdict(..., "user", ...)` for each, writes `signoff.md` with `renderSignoff`, and returns 204. An unknown id or a bad verdict is 400 with nothing written. The same Origin and size rules apply as for feedback.

- [ ] **Step 1: Write the failing tests:**
  - the index shows a PRD and a feature with their stages;
  - the sign-off page lists only the user-facing rows and the `signoffUrl` link;
  - POST writes the verdicts and keeps the QA column;
  - a bad id writes nothing;
  - a cross-origin POST is 403.
- [ ] **Step 2: Run** `node --test test/serve/signoff.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the index and sign-off routes.
- [ ] **Step 4: Run** the test again. Expected: PASS.
- [ ] **Step 5: Commit** `serve: sign-off page and index`.

### Task 6: Lifecycle and CLI

**Wave 3 · Role dev · Tier sol** (process lifecycle, races)

**Files:**
- Create: `src/serve/lifecycle.ts`
- Modify: `src/cli/args.ts` (`serve` and `_serve`, plus USAGE), `src/cli/main.ts`
- Test: `test/serve/lifecycle.test.ts`, plus additions to `test/cli/cli.test.ts`

**Interfaces:**
- Consumes:
  - `createDocsServer` (Task 3);
  - `assignPorts` (`src/ports/assign.ts`);
  - `ctx.self` (`[process.execPath, MAIN_FILE]`);
  - `findMainCheckout` (`src/config/checkout.ts`);
  - `expandEnvFile` and `cfg.workflow.signoff_url` (Task 2).
- Produces:
  ```ts
  export type ServeRecord = { port: number; pid: number; started_at: number; root: string };
  export function recordPath(main: string, branch: string): string;
  export async function serve(ctx: Ctx, o: { cwd: string; waitMs?: number }): Promise<{ url: string; port: number; pid: number; started: boolean }>;
  export async function stopServe(ctx: Ctx, o: { cwd: string } | { branch: string }): Promise<{ stopped: boolean }>;
  export async function runServe(root: string, port: number, o: { env: Record<string, string>; signoffUrl?: string }): Promise<void>; // the _serve entry: listen on 127.0.0.1:port, SIGTERM closes
  ```
- `serve`:
  1. In the main checkout it throws `UsageError("maestro serve runs in a worktree, not the main checkout")`.
  2. When a record exists and `GET http://127.0.0.1:<port>/__maestro` answers with this `root` within 500 ms, it returns `started: false`.
  3. Otherwise it calls `assignPorts(ctx, {path, branch, services: ["maestro"]})`, spawns `[...ctx.self, "_serve", root, String(port)]` detached with stdio to the `.log` and `unref()`s it, polls `/__maestro` until it answers (up to `waitMs`, default 5000), and writes the record (atomic temp file plus rename).
  4. If the child exits before answering, it throws `UsageError("server did not start; see <log>")`.
- `stopServe` sends SIGTERM to the recorded pid when `/__maestro` confirms it, then deletes the record. A dead or foreign process just has its record deleted.
- CLI:
  - `maestro serve` prints `{url, port, pid, started}`;
  - `maestro serve --stop` prints `{stopped}`;
  - `_serve <root> <port>` is internal (not in USAGE).

- [ ] **Step 1: Write the failing tests** (with a fake `PortProbe` that reports free, a temp main repo with a linked worktree, and real child processes):
  - start, then a second `serve` gives `started: false` with the same pid;
  - two `serve` calls run concurrently with `Promise.all` give one live server (Review Focus 4);
  - a record whose pid is alive but whose port does not answer is replaced (use the test's own pid and a closed port; Review Focus 5);
  - `stopServe` kills the server and removes the record;
  - in the main checkout it throws the UsageError;
  - the CLI prints the JSON shapes;
  - an `after` hook stops every server it started.
- [ ] **Step 2: Run** `node --test test/serve/lifecycle.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `lifecycle.ts` and the CLI cases. For concurrency, create the record with `writeFileSync(..., {flag: "wx"})` on a `<record>.lock` file. A loser waits up to `waitMs` for the record and reuses it. The lock is removed after the record is written, and a lock older than 10 s counts as stale.
- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: all PASS, typecheck clean.
- [ ] **Step 5: Commit** `serve: lifecycle and maestro serve`.

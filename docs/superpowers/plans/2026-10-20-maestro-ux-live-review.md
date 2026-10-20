# Maestro UX live review Implementation Plan

> **For agentic workers:** this repo dispatches each task through Maestro (`dev` writes, `reviewer` reviews with `reviews: <run_id>`, fixes by `resume`). Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `/maestro:ux-review` — extrapolate an app's current UI into mockups, iterate them live with the user on the worktree server with versions, compare and revert, then hand the settled design to `/prd`.

**Architecture:** A pure `src/ux/` module owns the review folder (`.maestro/docs/ux/<slug>/`): scaffold, snapshots, revert, feedback cursor and wait, check and settle; CLI and MCP surfaces wrap it. The BMad worktree server (`src/serve/`) gains `/ux/` routes, feedback fields and overlay features. Prompts and a new plugin skill drive the conversation.

**Tech Stack:** Node ≥24.16 ESM, erasable TypeScript, `node:test`, `node:http`, `node:fs` (`fs.watch`), zod, `@modelcontextprotocol/server`.

**Spec:** `docs/superpowers/specs/2026-10-20-maestro-ux-live-review-design.md`

## Global Constraints

- Node `>=24.16`, ESM; erasable TypeScript only (no `enum`, `namespace`, parameter properties); relative imports end in `.ts`.
- No new dependencies. Runtime: `yaml`, `zod`, `@modelcontextprotocol/server` only.
- `src/ux/` never reads `process.env`; time comes from a `now: () => number` argument; git env from an `env` argument.
- Tests never call a real model CLI or open a browser. `npm test` and `npm run typecheck` green.
- Every path stays under `.maestro/docs/ux/<slug>/`; copying refuses symlinks.
- Slug: kebab-case, 1–5 words, regex `^[a-z0-9]+(?:-[a-z0-9]+){0,4}$`.
- Commit trailers per AGENTS.md; never stage the `node_modules` symlink.
- Tasks 6–10 start only after `feat/bmad-feature-workflow` is on main and main is merged here; they edit files from that branch.

## Review Focus

1. Feedback lines appended while `wait` is mid-read (partial last line) — must not be lost or parsed as malformed; a partial trailing line is left for the next read. (Task 3)
2. `revert` to a version whose number doesn't exist, or while `mockups/` has a file not in `v<n>` — refuse unknown `n`; extra files are removed after the safety snapshot. (Task 2)
3. Path escapes through `/ux/<slug>/…`: `..`, `%2f`, a symlink inside `mockups/` pointing outside — 404. (Task 6)
4. `wait` when `feedback.jsonl` doesn't exist yet — it must still wake when the file is created. (Task 3)
5. `settle` on a dirty tree with unrelated changes — commit only `ux.md` and `mockups/` paths (`git commit --only`). (Task 4)

---

## Slice S1 — buildable now

### Task 1: Paths and init

**Files:**
- Create: `src/ux/paths.ts`, `src/ux/init.ts`
- Test: `test/ux/init.test.ts`

**Interfaces:**
- Produces:
  - `export class UxError extends Error {}` (paths.ts) — every user-facing refusal in `src/ux/`.
  - `validSlug(slug: string): string` — returns slug or throws `UxError("bad slug <slug>; use kebab-case, at most five words")`.
  - `uxDir(root: string, slug: string): string` → `<root>/.maestro/docs/ux/<slug>`; `uxPaths(root, slug): { dir, ux, mockups, versions, reference, feedback, rounds }`.
  - `init(root: string, slug: string, o: { sourceSha: string }): { dir: string; created: boolean }`.

- [ ] **Step 1: Write failing tests** — `validSlug` accepts `a`, `big-new-thing-x-y`, rejects `A`, `a_b`, `a-b-c-d-e-f`, `../x`, `''`; `init` on a temp dir creates `mockups/assets/`, `versions/`, `reference/` and `ux.md` whose first lines are exactly:
  ```
  # <slug>
  **Status:** Draft
  **Review:** <slug>
  **Source:** <sourceSha>; reference screenshots: no
  ```
  followed by headings `## Flows`, `## Screens and states`, `## Accessibility`, `## Changes from current app` (body `none`), `## Revisions`. Second `init` returns `created: false` and leaves an edited `ux.md` unchanged.
- [ ] **Step 2: Run** `node --test test/ux/init.test.ts` — FAIL (module missing).
- [ ] **Step 3: Implement** `paths.ts` and `init.ts` (`mkdirSync recursive`, write `ux.md` only with flag `wx`).
- [ ] **Step 4: Run** `node --test test/ux/init.test.ts` — PASS.
- [ ] **Step 5: Commit** `ux: review folder paths and init`.

### Task 2: Snapshots, revert, versions

**Files:**
- Create: `src/ux/versions.ts`
- Test: `test/ux/versions.test.ts`

**Interfaces:**
- Consumes: `uxPaths`, `validSlug`, `UxError` (Task 1).
- Produces:
  - `export type Round = { round: number; at: string; kind: "snapshot" | "revert"; summary: string; from?: number; feedback_through: string | null }`.
  - `readRounds(root, slug): Round[]` (skips malformed lines).
  - `snapshot(root, slug, o: { summary: string; feedbackThrough?: string | null; now: () => number }): Round` — copies `mockups/` to `versions/v<n>/`, n = 0 when no rounds, else max+1; `feedback_through` defaults to the previous round's value.
  - `revert(root, slug, n: number, o: { now: () => number }): Round` — safety `snapshot` with summary `before revert to v<n>`, then replaces `mockups/` contents with `versions/v<n>/` and appends `{kind: "revert", from: n, summary: "revert to v<n>"}` (its own round number, max+1).

- [ ] **Step 1: Write failing tests**
  - first snapshot is `round: 0`, `versions/v0/a.html` equals `mockups/a.html`, nested `assets/tokens.css` copied;
  - second is `round: 1`; `at` equals `new Date(now()).toISOString()`;
  - editing `mockups/a.html` after a snapshot leaves `versions/v0/a.html` unchanged;
  - a symlink in `mockups/` → throws `UxError`, no `versions/v<n>` left behind;
  - `revert(…, 0)` after v0, v1: `mockups/` equals v0 exactly (a file only in v1 is gone), rounds are `[0 snapshot, 1 snapshot, 2 snapshot "before revert to v0", 3 revert from 0]`;
  - `revert(…, 9)` → `UxError("no version v9")`, nothing written;
  - `feedback_through` carried forward when not given; `readRounds` skips a garbage line.
- [ ] **Step 2: Run** `node --test test/ux/versions.test.ts` — FAIL.
- [ ] **Step 3: Implement** with `lstatSync` walk + `copyFileSync`; copy into `versions/.v<n>.tmp` then `renameSync` so a refused copy leaves nothing.
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `ux: version snapshots and revert`.

### Task 3: Feedback pending and wait

**Files:**
- Create: `src/ux/feedback.ts`
- Test: `test/ux/feedback.test.ts`

**Interfaces:**
- Consumes: `uxPaths`, `readRounds`, `Round` (Tasks 1–2).
- Produces:
  - `export type FeedbackEntry = { at: string; page: string; text: string; selector?: string; snippet?: string; version?: string }`.
  - `pending(root, slug): { entries: FeedbackEntry[]; malformed: number }` — entries with `at` > latest round's `feedback_through` (all when null or no rounds), in file order; an unterminated last line is ignored (not malformed).
  - `wait(root, slug, o: { timeoutMs: number }): Promise<{ entries: FeedbackEntry[]; malformed: number; timedOut: boolean }>` — returns immediately when `pending` is non-empty; otherwise `fs.watch` on the review dir (so a not-yet-created `feedback.jsonl` is caught), re-checks `pending` on each event and once at timeout; closes the watcher on every exit.

- [ ] **Step 1: Write failing tests**
  - `pending` with no file → `{entries: [], malformed: 0}`;
  - with three lines and a round whose `feedback_through` is line 1's `at` → lines 2–3;
  - a non-JSON line → `malformed: 1`; an unterminated trailing line → not returned, `malformed: 0`;
  - entry missing `text` → malformed;
  - `wait` with pending entries resolves without waiting (timeoutMs 10_000, resolves < 200 ms);
  - `wait` with no file, then `appendFileSync` a line after 50 ms → resolves with it, `timedOut: false`;
  - `wait({timeoutMs: 100})` with nothing → `{entries: [], timedOut: true}`.
- [ ] **Step 2: Run** `node --test test/ux/feedback.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `ux: feedback cursor and wait`.

### Task 4: Check and settle

**Files:**
- Create: `src/ux/check.ts`, `src/ux/settle.ts`
- Test: `test/ux/check.test.ts`, `test/ux/settle.test.ts`

**Interfaces:**
- Consumes: `uxPaths`, `UxError`.
- Produces:
  - `export type Finding = { path: string; line: number; message: string }` (`path` relative to root).
  - `check(root, slug, o: { settling: boolean }): Finding[]` — header lines `**Status:**`, `**Review:** <slug>`, `**Source:**`; the five `##` sections present; every `mockups/<file>` named under Screens and states exists (finding on that line); Screens and states names at least one mockup; with `settling`, Changes from current app must not be just `none`.
  - `settle(root, slug, o: { env: Record<string, string> }): { commit: string }` — throws `UxError` listing findings as `path:line: message` if `check(…, {settling: true})` fails; rewrites the Status line to `**Status:** Approved`; `git add -- <ux.md> <mockups>` then `git commit --only -m "ux: approve <slug>" -- <ux.md> <mockups>`; returns `rev-parse HEAD`.

- [ ] **Step 1: Write failing tests** — check: missing `## Accessibility` → finding at line 1; `mockups/gone.html` named on line N → finding at line N; complete doc → `[]`; `settling` with `none` changes → one finding. Settle (temp git repo, `git init`, user config via `env` `GIT_AUTHOR_*`/`GIT_COMMITTER_*`): commit subject `ux: approve <slug>`, file shows `**Status:** Approved`, an unrelated modified file stays unstaged and uncommitted; a failing check throws and leaves Status Draft.
- [ ] **Step 2: Run** `node --test test/ux/check.test.ts test/ux/settle.test.ts` — FAIL.
- [ ] **Step 3: Implement** (git via `execFileSync("git", ["-C", root, …], { env })`, as `src/worktree/worktree.ts`).
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `ux: check and settle`.

### Task 5: CLI and MCP surfaces

**Files:**
- Create: `src/cli/ux.ts`, `src/mcp/ux-tools.ts`
- Modify: `src/cli/main.ts` (one `case "ux"` delegating to `runUx`), `src/cli/args.ts` (USAGE lines), `src/mcp/tools.ts` (call `registerUxTools`)
- Test: `test/cli/ux.test.ts`, `test/mcp/ux-tools.test.ts`

**Interfaces:**
- Consumes: Tasks 1–4.
- Produces:
  - `runUx(io: IO, pos: string[], v: Record<string, unknown>): Promise<number>` — subcommands `init|snapshot|revert|versions|wait|check|settle <slug>`; root = `git rev-parse --show-toplevel` of `io.cwd`; `init` passes `sourceSha` from `git rev-parse HEAD`; `--json` prints the function's return value; `snapshot --summary T` (required); `revert <slug> <n>`; `wait --timeout <seconds>` default 600; `check` exits 1 with findings printed `path:line: message`; `UxError` → stderr + exit 1; bad args → exit 2 with USAGE.
  - USAGE lines: `ux init|versions|check|settle <slug>`, `ux snapshot <slug> --summary T`, `ux revert <slug> <n>`, `ux wait <slug> [--timeout SEC]`, each `[--json]`.
  - `registerUxTools(server, cwd, guarded)` — tools `ux_init {slug}`, `ux_snapshot {slug, summary, feedback_through?}`, `ux_revert {slug, version}`, `ux_versions {slug}`, `ux_wait {slug, timeout_sec? (default 600, max 600)}`, `ux_check {slug}`, `ux_settle {slug}`; same return shapes as the CLI `--json`.
  - Note: `ux snapshot` without `feedback_through` sets it to the newest pending entry's `at` (the round consumed everything pending); the CLI and MCP compute this via `pending`.

- [ ] **Step 1: Write failing tests** following `test/cli/cli.test.ts` and `test/mcp/server.test.ts` patterns: init → snapshot → versions JSON round-trip on a temp git repo; snapshot after one feedback line sets `feedback_through` to its `at` and `pending` then returns `[]`; `wait --timeout 0.1 --json` → `timedOut: true`, exit 0; `revert` unknown version exit 1; missing `--summary` exit 2; MCP lists all seven tools and `ux_versions` returns rounds.
- [ ] **Step 2: Run** `node --test test/cli/ux.test.ts test/mcp/ux-tools.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test && npm run typecheck` — PASS.
- [ ] **Step 5: Commit** `ux: CLI and MCP tools`.

---

## Slice S2 — after `feat/bmad-feature-workflow` lands

Before Task 6: merge main into this branch, run `npm test`, and re-read `src/serve/server.ts`, `overlay.ts`; adapt line references.

### Task 6: `/ux/` routes

**Files:**
- Modify: `src/serve/server.ts` (`resolveDocsPath`, `resolveServedPage`, request handler)
- Create: `src/serve/ux-pages.ts` (index and compare HTML)
- Test: `test/serve/ux-routes.test.ts`

**Interfaces:**
- Consumes: `readRounds`, `uxPaths`, `validSlug` (S1); server's `page`, `escapeHtml`, `overlay`, `csp`.
- Produces: `ServedPage` gains `{ kind: "ux-index"; slug }`, `{ kind: "ux-file"; path; extension; slug; version: "current" | \`v${number}\` | "reference" }`, `{ kind: "ux-compare"; slug; file; a; b }`. `resolveDocsPath` maps `/ux/<slug>/<rest>` → `ux/<slug>/mockups/<rest>`, `/ux/<slug>/v<n>/<rest>` → `ux/<slug>/versions/v<n>/<rest>`, `/ux/<slug>/reference/<rest>` → `ux/<slug>/reference/<rest>`.
  - `uxIndexPage(slug, screens: {file, label}[], rounds: Round[], references: string[]): string`; `uxComparePage(slug, file, a, b): string` — two iframes with `src` `/ux/<slug>/<file>`, `/ux/<slug>/v<n>/<file>` or `/ux/<slug>/reference/<basename>.png`.

- [ ] **Step 1: Write failing tests** — GET index lists screens labelled from `ux.md` and each round `v<n>: <summary>`; current and `v0` HTML served with overlay and CSP; `assets/tokens.css` served `text/css`; reference png served; compare iframe srcs for `a=v0&b=current`; 404 for `/ux/<slug>/../x`, `%2f`, a symlink in `mockups/` to outside, bad slug, `a=v99`, `file` with `/`.
- [ ] **Step 2: Run** `node --test test/serve/ux-routes.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `serve: ux review routes`.

### Task 7: Feedback fields for `/ux/` pages, and `/` index

**Files:**
- Modify: `src/serve/server.ts` (`POST /feedback`, `GET /`)
- Test: `test/serve/ux-feedback.test.ts`

**Interfaces:**
- Consumes: Task 6's `ux-file` page kind; `FeedbackEntry` (Task 3).
- Produces: `POST /feedback` for a `/ux/<slug>/…` page appends to `ux/<slug>/feedback.jsonl` a `FeedbackEntry`; optional `selector` (string ≤ 500 chars), `snippet` (string, truncated to 200), `version` (`current` | `v<n>`); other types → 400; existing pages unchanged. `GET /` adds `<li>` per `ux/<slug>/` with a link to `/ux/<slug>/`.

- [ ] **Step 1: Write failing tests** — entry with all fields lands and `pending` (S1) returns it; snippet 300 chars stored as 200; `selector: 5` → 400; cross-origin → 403; old-style mockup feedback still works; `/` lists the review.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `serve: pinned feedback for ux reviews`.

### Task 8: Overlay — pin, version bar, scoped reload

**Files:**
- Modify: `src/serve/overlay.ts`; the `ux-file` branch in `server.ts` passes options
- Test: `test/serve/overlay.test.ts`

**Interfaces:**
- Produces:
  - `export function reloadScope(pathname: string): string | null` — `/ux/<slug>/v<n>/…` → `ux/<slug>/versions/v<n>/`; `/ux/<slug>/reference/…` → `ux/<slug>/reference/`; other `/ux/<slug>/…` → `ux/<slug>/mockups/`; anything else → `null` (reload on every event, today's behaviour).
  - `export function shouldReload(scope: string | null, changed: string): boolean` — `scope === null || changed.startsWith(scope)`.
  - `overlay(page: string, o?: { ux?: { slug: string; version: string; versions: number[] } }): string` — both functions are inlined into the script via `Function.prototype.toString()`; with `o.ux`: a version bar (links current, v0…vN, Compare), a "viewing v<n>" banner when version ≠ current, and a Pin toggle that outlines hovered elements and on click fills hidden `selector`/`snippet` (first 200 chars of `textContent.trim()`) fields sent with the feedback; feedback also sends `version`.
  - Selector algorithm: `#id` if the element has a unique id; else walk up joining `tag:nth-of-type(k)` with `>` until an ancestor with an id or `body`.

- [ ] **Step 1: Write failing tests** — `reloadScope` table for the four cases; `shouldReload("ux/s/mockups/", "ux/s/versions/v2/a.html") === false`, `…("ux/s/mockups/", "ux/s/mockups/a.html") === true`, `(null, anything) === true`; `overlay(html)` output unchanged from today's for non-ux; with `ux`, contains one `maestro-pin` toggle, the version links and the inlined `shouldReload`; injected once.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** `npm test` — PASS.
- [ ] **Step 5: Commit** `serve: overlay pin, version bar, scoped reload`.

---

## Slice S3 — prompts and skills (after S2)

### Task 9: `ux-designer` review mode and `pm` design line

**Files:**
- Modify: `agents/ux-designer.md`, `agents/pm.md`
- Test: the existing agent loader/prompt tests (`test/config/…builtin…`) still pass; add assertions there that `ux-designer.md` mentions `mode: extrapolate`, `mode: revise`, `mode: finalize` and `.maestro/docs/ux/`.

Content (from the spec's Agents section): review mode selected by a brief naming `.maestro/docs/ux/<slug>/`; extrapolate lifts tokens into `mockups/assets/tokens.css`, reproduces real copy, marks inferences, invents nothing; revise applies feedback exactly, resolves pinned `selector` against the `page`'s mockup, appends `v<n>: <summary>` to `## Revisions`, ends the report with `Summary: <one line>`; finalize completes sections with Changes from current app as deltas from v0; never write outside the folder. `pm`: when the brief names a design, add `**Design:** <path>@<sha>` under Status and cite screens in UI-changing F-sections.

- [ ] Steps: failing assertion → run → edit prompts → run `npm test` → commit `agents: ux-designer review mode; pm design line`.

### Task 10: `maestro:ux-review` skill and skill updates

**Files:**
- Create: `plugin/skills/ux-review/SKILL.md`
- Modify: `plugin/skills/prd/stages/p1-discover.md`, `plugin/skills/feature-start/stages/f2-ux.md` (or the F2 stage file as named on main), `plugin/skills/start/SKILL.md`, `plugin/skills/idea/SKILL.md`, `plugin/skills/maestro-dispatch/SKILL.md`
- Test: the existing skill lint (`test/skills/`) passes for the new skill.

Content (from the spec's Flow, Round mechanics, Optional screenshots, PRD hand-off and Skills sections): main-checkout hand-off (slug check against `refs/heads/prd/<slug>`, `start_work` prompt `/maestro:ux-review <slug>, continuing a hand-off.` + focus); in-worktree U1–U4 with each gate's AskUserQuestion options; `maestro ux wait <slug> --json` run in the background where supported, else `ux_wait` loop; batching; revert only between rounds; compare links; screenshots only with a configured service on its assigned port and a browser tool; settle only after explicit approval; continue with `/prd <slug>`. P1: second upstream check copying the design into `## Design (from maestro:ux-review)`. F2: brief names the PRD's design folder when the PRD has `**Design:**`. `start`/`idea`/`maestro-dispatch`: one line each pointing at `maestro:ux-review` for design-led work on an existing UI.

- [ ] Steps: write skill → run skill lint `node --test test/skills/` → PASS → commit `skills: ux-review and design hand-off`.

### Final

- [ ] Whole-branch `reviewer` run; `npm test && npm run typecheck` green.
- [ ] Dogfood per the spec's Done means (manual, with the user).

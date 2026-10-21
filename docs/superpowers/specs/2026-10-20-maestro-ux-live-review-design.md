# Maestro UX live review: design

See also `2026-10-21-maestro-ux-live-proxy-design.md`, which adds a `--live`
path that annotates the running app directly instead of mockups.

Status: design approved in conversation 2026-10-20; awaiting written-spec
review. Builds on the BMad feature workflow
(`2026-10-20-maestro-bmad-feature-workflow-design.md`, on
`feat/bmad-feature-workflow`, not yet merged): its worktree server
(`src/serve/`), the `ux-designer` agent and the `/prd` skill. This branch
merges after that one.

## Goal

A design-led front door to the PRD track. The `ux-designer` reconstructs the
implementing app's current UI as HTML mockups, the user watches them on the
worktree server while talking in the Claude session, the designer revises
them round by round until the user settles on a design, and the settled
design is handed to `pm` as the input to `/prd` and the plan cycle.

Success:
- the first mockups (v0) are recognisably the current app;
- each round's changes reach the user's browser without a manual refresh;
- the user can compare any two versions and revert to one;
- feedback can be given in chat or in the browser, optionally pinned to an
  element, and browser feedback starts the next round without switching to
  the terminal;
- the PRD written afterwards names the settled design and matches it.

**Done means:**
- the automated tests below pass, with `npm test` and `npm run typecheck`
  green; no test calls a real model CLI or browser;
- a live dogfood run in this repo: `/maestro:ux-review` on a small real UI
  change through settle and into `/prd` P2, with mockups viewed and compared
  on the worktree server.

## Decisions taken in brainstorming

- **Entry point:** a pre-PRD front door, `/maestro:ux-review <slug>`. It runs
  in the `prd/<slug>` worktree and continues into `/prd` P1 there. It does
  not change the feature track's F2; F2 later starts from the settled
  mockups.
- **Editor:** each round resumes the same `ux-designer` run. The controller
  never edits mockups itself.
- **Extrapolation:** always from source (routes, components, styles and
  tokens, copy). Screenshots of a running build are optional reference
  material when the project has a dev service and the session has a browser
  tool.
- **Versions:** each round is snapshotted to `versions/v<n>/`; the server has
  a version switcher and a compare view; revert is a controller command.
- **Feedback:** chat and the server's feedback box both count. Box feedback
  can be pinned to an element. A blocking wait returns when box feedback
  arrives, so it can trigger the next round.
- **Server:** the BMad worktree server, extended with `/ux/` routes. No
  second server.

## Out of scope

- Editing product code. The output is mockups and `ux.md`; implementation
  happens later through the feature track.
- Pixel-perfect reproduction or running the app's own components inside
  mockups.
- Live collaboration between several browsers beyond everyone seeing the same
  reloads.
- Driving a browser from tests.
- Changing the feature track's F2 stage beyond reading the settled design.

## Reuse

- `startWork` (`src/worktree/manage.ts`) via `start_work` for the hand-off.
- The worktree server (`src/serve/server.ts`, `overlay.ts`, `page.ts`),
  `resolveDocsPath`, `/events` and `POST /feedback`.
- `assignPorts` (`src/ports/`) through `maestro serve` for the port, and the
  project's own service ports for an optional dev build.
- The `/prd` skill's P1 pattern for upstream input (it already imports a
  `maestro:idea` concept).
- Dispatch, wait and resume (existing MCP tools) for `explorer` and
  `ux-designer`.

## Flow

`/maestro:ux-review <slug> [focus]` in the main checkout:
- validates the slug (kebab-case, at most five words) and refuses it if
  `refs/heads/prd/<slug>` exists, like `maestro:idea`;
- calls `start_work` with branch `prd/<slug>` and the prompt
  `/maestro:ux-review <slug>, continuing a hand-off.` followed by the focus
  text;
- reports the result as `maestro:idea` does, and stops.

In the worktree (detected as in `/prd`: `--git-dir` differs from
`--git-common-dir`) the skill runs `maestro ux init <slug>`, then
`maestro serve`, and gives the user
`http://127.0.0.1:<MAESTRO_PORT>/ux/<slug>/`.

| # | Stage | Who | Output and gate |
|---|---|---|---|
| U1 | Extrapolate | `explorer` maps the UI in scope: routes and screens, components, style sources and tokens, copy. `ux-designer` in `mode: extrapolate` writes `ux.md` (the current design) and one mockup per screen or state, with shared styles in `mockups/assets/`. Optionally the controller captures screenshots (below). `maestro ux snapshot --summary "current app"` makes v0. | AskUserQuestion: does v0 match the app? Mismatches go back to the designer as round feedback before any design change. |
| U2 | Iterate | Each round: gather feedback, resume `ux-designer` in `mode: revise` with it, then `maestro ux snapshot --summary <worker's one-liner>`. | After each round, AskUserQuestion: keep iterating (Recommended while feedback is pending), compare or revert to a version, or settle. |
| U3 | Settle | `ux-designer` resumed in `mode: finalize` completes `ux.md`, including Changes from current app. `maestro ux check` must pass. | AskUserQuestion: approve this design? On yes, `maestro ux settle` sets `**Status:** Approved` and commits `ux: approve <slug>`. |
| U4 | Hand-off | The skill continues in the same session with `/prd <slug>` (P1 onward). | P1 imports the design; P2–P6 run as in the BMad spec. |

### Round mechanics

- **Waiting for feedback.** The controller starts `maestro ux wait <slug>
  --json` as a background command where the harness supports one (Claude
  Code's `run_in_background`), so the session stays free for chat and is
  woken when the command exits. Elsewhere it calls the `ux_wait` MCP tool
  with a timeout of at most 10 minutes and loops. Chat feedback is used as
  soon as the user types it; the controller then stops the background wait.
- **Batching.** A round takes every pending box entry plus the chat message,
  in arrival order. Entries that arrive while the designer runs fall into the
  next round.
- **Brief for `revise`:** the folder, the round number, the feedback entries
  verbatim (text, page, `selector`, `snippet`, `version`) and the chat text
  verbatim. The worker edits `mockups/` and `ux.md`, appends one line to
  `## Revisions`, and ends its report with `Summary: <one line>`.
- **Revert.** `maestro ux revert <slug> <n>` first snapshots the current
  mockups (so nothing is lost), then replaces `mockups/` with `versions/v<n>/`
  and records the revert as a round. The designer is resumed with "the
  mockups were reverted to v<n>; continue from them" before the next round.
- **Compare.** The controller links
  `/ux/<slug>/compare?file=<screen>&a=v<i>&b=current`.

### Optional screenshots

In U1, if `.maestro/config.yml` defines a service for the app and the
session has a browser tool, the controller asks once whether to capture the
running app. On yes it starts the service on its assigned port (via the
`ports` skill, never a hard-coded port), captures each screen in `ux.md`'s
list to `reference/<screen>.png`, and resumes the designer with "compare your
mockups against reference/". Without a service or browser tool, U1 proceeds
from source only and `ux.md` says so.

### PRD hand-off

- The `/prd` P1 stage gains a second upstream check beside the
  `maestro:idea` concept: if `.maestro/docs/ux/<slug>/ux.md` is Approved, the
  notes writer copies its Flows, Screens and states, and Changes from current
  app into the notes under `## Design (from maestro:ux-review)`, and the
  interview skips settled UX topics.
- `pm`'s brief names the design; the PRD's header gains
  `**Design:** .maestro/docs/ux/<slug>/ux.md@<sha>`, and each F-section that
  changes the UI cites the screens it covers.
- At F2 for a feature of this PRD, the `ux-designer` brief names the design
  folder; the designer copies the relevant settled mockups into the feature's
  `mockups/` as its starting point instead of drawing from scratch.

## Artifacts

```
.maestro/docs/ux/<slug>/
  ux.md            the design; Draft until settled
  mockups/         current version: <screen>.html, assets/ (shared CSS, SVG)
  versions/v<n>/   immutable snapshots of mockups/
  reference/       optional screenshots of the running app, <screen>.png
  feedback.jsonl   written by the server's feedback box
  rounds.jsonl     one line per snapshot or revert
```

The folder merges to main with the PRD in P6.

### ux.md

```
# <title>
**Status:** Draft | Approved
**Review:** <slug>
**Source:** <base commit sha>; reference screenshots: yes | no
```

Required sections, enforced by `maestro ux check`:
- `## Flows`;
- `## Screens and states`, each entry naming an existing `mockups/<file>`;
- `## Accessibility`;
- `## Changes from current app`, one bullet per delta (may be `none` only
  before settle);
- `## Revisions`, one line per round: `v<n>: <summary>`.

### rounds.jsonl

`{"round": n, "at": iso, "kind": "snapshot" | "revert", "summary": text,
"from": n?, "feedback_through": iso | null}`. `feedback_through` is the `at`
of the newest feedback entry handled in that round; `pending` and `wait`
return entries newer than the latest round's value.

### feedback.jsonl

The server's existing record `{at, page, text}` with optional
`selector`, `snippet` (at most 200 characters of the element's text) and
`version` (`current` or `v<n>`). Records without them stay valid.

## The `src/ux/` module

No `process.env`; each function takes the worktree root and a `Clock` where
time matters. Files:

- `paths.ts`: slug validation and folder paths; every path stays under
  `.maestro/docs/ux/<slug>/`.
- `init.ts`: `init(root, slug)` creates the folders and a Draft `ux.md`
  from the template; idempotent; never overwrites.
- `versions.ts`: `snapshot(root, slug, summary, clock)` copies `mockups/`
  to `versions/v<max+1>/` and appends a round; `revert(root, slug, n,
  clock)`; `versions(root, slug)` lists rounds. Copying refuses symlinks.
- `feedback.ts`: `pending(root, slug)`; `wait(root, slug, timeoutMs,
  clock)` returns pending entries immediately if any, otherwise watches
  `feedback.jsonl` with `fs.watch` and returns on the first new entry or
  timeout (`{entries: [], timedOut: true}`). Malformed lines are skipped and
  counted.
- `check.ts` and `settle.ts`: `check(root, slug)` returns findings with
  `path:line`; `settle(root, slug, git)` runs check, sets Approved and
  commits `ux.md` and `mockups/` with `ux: approve <slug>`.

### Surfaces

- CLI: `maestro ux init|snapshot|revert|versions|wait|check|settle <slug>`,
  with `--json` on each, `--summary` on snapshot and `--timeout <seconds>` on
  wait (default 600).
- MCP: `ux_init`, `ux_snapshot`, `ux_revert`, `ux_versions`, `ux_wait`,
  `ux_check`, `ux_settle`, with the same arguments.

## Server additions

Made in `src/serve/` after `feat/bmad-feature-workflow` lands; no change is
needed on that branch.

| Route | Serves |
|---|---|
| `GET /ux/<slug>/` | Index: screens labelled from `ux.md`, versions with summaries from `rounds.jsonl`, compare links, and reference images when present |
| `GET /ux/<slug>/<file>` | The current mockup or asset; HTML gets the overlay |
| `GET /ux/<slug>/v<n>/<file>` | A snapshot; HTML gets the overlay with a "viewing v<n>" banner |
| `GET /ux/<slug>/reference/<file>.png` | A screenshot |
| `GET /ux/<slug>/compare?file=&a=&b=` | Two labelled iframes; `a` and `b` are `current`, `v<n>` or `reference` |

- `resolveDocsPath` maps `/ux/<slug>/…` to `ux/<slug>/mockups/…`,
  `/ux/<slug>/v<n>/…` to `ux/<slug>/versions/v<n>/…` and
  `/ux/<slug>/reference/…` to `ux/<slug>/reference/…`, with the existing
  checks: realpath under `.maestro/docs/`, no `..`, encoded separators or
  NUL.
- `POST /feedback` accepts `/ux/` pages, validates the optional fields and
  appends to `ux/<slug>/feedback.jsonl`. The same-origin and size rules
  apply.
- The `/` index lists active reviews with a link.
- Overlay:
  - **Pin:** a toggle; the next click on the page selects an element
    (outline on hover), and the feedback form shows and sends its
    `selector` (tag, id or `nth-of-type` path) and `snippet`.
  - **Version bar** on `/ux` pages: current, v0…vN and Compare.
  - **Scoped reload:** the SSE message is the changed path; a page reloads
    only when that path is under its own folder (for `/ux/<slug>/<file>`,
    `ux/<slug>/mockups/`). Other pages keep today's behaviour.
- Mockups keep the CSP `default-src 'self' 'unsafe-inline'; connect-src
  'self'`; compare iframes are same-origin.

## Agents

- **`ux-designer`** gains a review mode, selected by a brief naming a
  `.maestro/docs/ux/<slug>/` folder:
  - `extrapolate`: reads the explorer report and the named UI sources;
    lifts colours, type, spacing and radii into `mockups/assets/tokens.css`;
    reproduces layout, components and real copy; marks anything inferred in
    `ux.md`; never invents new design in this mode.
  - `revise`: applies the round's feedback exactly; resolves each pinned
    `selector` against the mockup named by `page`; asks through Maestro's ask
    tool only when feedback conflicts.
  - `finalize`: completes the required sections, with Changes from current
    app as the list of deltas from v0.
  - Mockups stay self-contained apart from `mockups/assets/`; no external
    URLs.
- **`pm`:** when the brief names a design, the PRD carries the `**Design:**`
  line and F-sections cite screens.

## Skills

- **New `plugin/skills/ux-review/SKILL.md`:** the hand-off, U1–U4 and round
  mechanics above. Rules: every question through AskUserQuestion, one at a
  time; the controller never edits mockups or `ux.md`; every dispatch
  through Maestro roles, tier omitted; never settle without the user's
  explicit approval.
- **`prd`:** P1's upstream check for an Approved design.
- **`feature-start`:** F2's brief names the PRD's design folder when the PRD
  has a `**Design:**` line.
- **`start`, `idea` and `maestro-dispatch`:** mention `maestro:ux-review` for
  design-led work on an existing UI.

## Testing

- `src/ux/`: temp-dir tests for init idempotence, snapshot numbering, revert
  preserving the pre-revert state, refusing symlinks and path escapes,
  `pending` cursors, `wait` returning immediately, on a new line and on
  timeout (fake clock and a real `fs.watch` on a temp file), and check
  findings with line numbers.
- Server: requests against `createDocsServer` on a temp root for every new
  route, path-escape attempts (`..`, encoded slashes, symlinks out of the
  folder), feedback with and without the optional fields, field validation,
  same-origin rejection, the compare page's iframe sources, and SSE paths
  for a mockup edit versus a snapshot write.
- Overlay: string tests that the pin, version bar and scoped-reload code is
  injected once and that the scoped-reload predicate (exported as a pure
  function and inlined) matches the right paths.
- CLI and MCP: argument parsing and JSON shapes against the module with a
  temp root.
- Skills: the existing skill lint.

## Slices

- **S1, module and surfaces:** `src/ux/`, CLI, MCP. Buildable now.
- **S2, server:** routes, feedback fields and overlay. After
  `feat/bmad-feature-workflow` merges to main and main is merged here.
- **S3, prompts and skills:** `ux-designer`, `pm`, the new skill and the
  skill updates. After S2, because the agent prompts and `prd` and
  `feature-start` skills come from that branch.

## Risks and open questions

- **Round latency.** A resumed designer run takes about 30–90 s. The skill
  says so up front and batches feedback, so a slow round never drops input.
- **Extrapolation fidelity.** Utility-class or CSS-in-JS styling is harder
  to lift into tokens. Mitigation: v0 is gated on the user confirming it
  matches; screenshots are available when the app runs.
- **fs.watch reliability.** Recursive watching varies by platform; `wait`
  watches one file and also re-reads on timeout, so a missed event costs at
  most one timeout.
- **Concurrent edits.** The user could revert while a designer run is
  active. The skill only offers revert between rounds, after `wait` reports
  the designer run finished; `revert` itself always snapshots first, so a
  late write is never lost.
- **Dependency on the BMad branch.** S2 and S3 wait for it; S1 does not.

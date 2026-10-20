# Maestro BMad feature workflow: design

Status: design approved in conversation 2026-10-20; awaiting written-spec
review. Builds on the built-in agents (`2026-10-20-maestro-bmad-agents-design.md`),
worktrees and `start_work` (`2026-10-19-maestro-worktrees-design.md`), ports
(`2026-10-20-maestro-ports-design.md`) and issue management
(`2026-10-20-maestro-issue-management-design.md`, on `feat/issue-management`
and `feat/issue-relationships`).

## Goal

A structured idea-to-merge workflow for any Maestro project, run on the
built-in BMad agents. It is shaped like the sagaly workflow
(`~/Code/sagaly/AGENTS.md`: PRD, issues, a worktree per feature, gated docs,
parallel waves, sign-off) and run like the superpowers skills (one question
at a time, written artifacts, explicit approval gates).

Two tracks:

- **PRD track** (`/prd <idea>`): the idea goes from the main session into a
  PRD worktree. There the analyst and PM gather details with the user, the
  PRD is written, reviewed and approved, the issue manager files epics,
  features and tasks, and the PRD merges to main.
- **Feature track** (`/feature-start F<n>`): one feature issue gets its own
  worktree. There the architect designs it with the user, the UX designer
  shows mockups on a per-worktree web server, the HLD, QA plan and
  implementation plan are written and approved, the work is farmed out in
  parallel waves, QA and the user sign off on user-facing work, and the
  branch merges to main.

Terms:
- An **epic** is a series of related features.
- A **feature** is a single user story that is wholly deliverable: one
  `F<n>` section of a PRD and one feature issue.
- A **task** is supporting work a feature needs, and exists only when
  needed.

**Done means:**
- the automated tests below pass, with `npm test` and `npm run typecheck`
  green; no test calls a real model CLI, `gh` or browser;
- a live dogfood run in this repo: `/prd` for a small real idea through P6,
  then `/feature-start` for one of its features through F8, with mockups
  viewed on the worktree server and a sign-off submitted on `/signoff`.

## Decisions taken in brainstorming

- **Who talks to the user:** each stage runs in a controller session
  dedicated to its worktree, PRD stages included. The main session only takes
  the prompt and hands it off. The controller holds the conversation, guided
  by the persona's checklist; BMad workers write the artifacts; the user
  reviews drafts and the controller iterates by resuming the worker.
- **Driving stages:** skills drive the conversation, and a `maestro feature`
  helper (CLI and MCP) owns the mechanics: resolve, stage, check, scaffold,
  approve, sign-off, finish. There is no coded stage engine.
- **Issue manager:** co-designed with issue management. The changes it
  needs are listed under "Issue-management changes" and are amended into
  that spec on its branch.
- **Artifacts:** PRDs stay flat under `.maestro/docs/prd/`; everything for
  one feature sits in one folder.
- **Gates:** a `**Status:**` line in each doc plus an approval commit is
  the record; the issue mirrors progress with `stage:*` labels and comments.
- **Server:** per worktree; serves mockups, rendered docs, a feedback box
  and a sign-off page.
- **QA:** a new `qa` built-in agent plans, has the automated scenarios
  written red first, verifies, and records verdicts; the user signs off on
  the web page.
- **Shipping:** plugin skills, project-agnostic, configured through
  `.maestro/config.yml`. This repo dogfoods them.
- **Merge:** `maestro feature finish` merges locally with `--no-ff`, as this
  repo merges today. Issues are filed before the PRD merges, so the PRD
  lands on main with its issue links.

## Out of scope

- Bugs. They keep today's flow (systematic debugging in a `fix/` worktree).
- Merging through GitHub PRs.
- Push notifications from the server to the controller.
- Trackers other than GitHub (inherited from issue management).
- Driving a browser for QA. `qa` verifies through the test suite and the
  tools its runtime has.

## Reuse

- `startWork` and `removeNamedWorktree` (`src/worktree/manage.ts`) for
  hand-offs and cleanup.
- `assignPorts` (`src/ports/`) for the server's port.
- `IssueTracker` (`src/tracker/`) for the issue mirror and resolution.
- The built-in agent loader (`src/config/builtin.ts`) for `qa`.
- Dispatch, wait, resume and ask (existing MCP tools) for every worker.

## Stage map

### PRD track

`/prd <idea>` in the main checkout picks a slug, calls `start_work` on
branch `prd/<slug>` with the kickoff `/prd <slug>, continuing a hand-off.`
and stops. Every workflow skill detects main checkout versus worktree
(`git rev-parse --git-dir` differs from `--git-common-dir` in a linked
worktree), so one command both hands off and does the work.

| # | Stage | Who | Output and gate |
|---|---|---|---|
| P1 | Discover | The controller interviews the user from the analyst's checklist: problem, users, outcomes, constraints, non-goals. It may dispatch `analyst` for research and `explorer` for codebase facts. | `.maestro/docs/prd/<date>-<prd>.notes.md` |
| P2 | Draft | `pm`, briefed with the notes | The PRD, Draft |
| P3 | Review | `architect` (feasibility, sequencing) and `po` (slicing; proposes supporting tasks) in parallel, headless. The user reads the PRD at `/docs`. `pm` is resumed with the findings and the user's feedback. | `maestro feature check` passes |
| P4 | Approve | User | `**Status:** Approved`, approval commit |
| P5 | Backlog | `triager` in decompose mode proposes issues; the user approves the batch; the triager files and links them and writes the refs into the PRD | Issues exist, PRD carries refs |
| P6 | Merge | `maestro feature finish` | Merge commit on main, worktree removed |

### Feature track

`/feature-start <ref>` in the main checkout runs `maestro feature start
<ref>`: it resolves the ref, starts branch `feat/<prd>-f<n>-<slug>` with the
kickoff `/feature-start <ref>, continuing a hand-off.`, assigns the issue to
the user, labels it `stage:design` and starts the worktree server.

| # | Stage | Who | Output and gate |
|---|---|---|---|
| F1 | Design | The controller dispatches `explorer` for the relevant code, then converses with the user from the architect's checklist and proposes 2–3 approaches. `architect` writes the draft HLD. | `architecture.md` Draft, with the `User-visible` line |
| F2 | UX (user-visible only) | `ux-designer` writes `ux.md` and `mockups/*.html`. The user reviews them on `/mockups` and leaves feedback; the designer is resumed with it. | `ux.md` Approved |
| F3 | HLD | `architect` resumed to fold in the UX and finalize | `architecture.md` Approved |
| F4 | QA plan | `qa` in plan mode | `qa-plan.md` Approved |
| F5 | Implementation plan | The controller writes waves, roles, tiers and dependencies. `architect` and `reviewer` review it. The user is shown it but it is not a user gate. | `plan.md` passes check and both reviews, then Approved |
| F6 | Build | Wave 1 is `dev` writing the automated scenarios, run red. Then each wave in parallel, one `reviewer` per task, fix rounds by resume. The controller commits each task. | Commits |
| F7 | Verify | `qa` in verify mode, then the user marks each user-facing scenario on `/signoff` | Any Broken or Fail sends fix tasks back to F6 |
| F8 | Finish | A final `reviewer` over the whole branch, `tech-writer` for project docs, then `maestro feature finish` | Merged, issue closed, `stage:done` |

A task issue (`T<issue>`) takes the short path F4, F5, F6, F7, F8, with
automated scenarios only and no user sign-off.

## Artifacts

### Layout

```
.maestro/docs/prd/<date>-<prd>.md            the PRD (merged to main in P6)
.maestro/docs/prd/<date>-<prd>.notes.md      P1 interview notes
.maestro/docs/features/<prd>/F<n>-<slug>/
  architecture.md    the HLD
  ux.md              flows, screens and states, each naming its mockup file
  mockups/*.html     self-contained; shared files in mockups/assets/
  qa-plan.md         scenarios
  plan.md            implementation plan
  signoff.md         verdicts per scenario
  feedback.jsonl     written by the server's feedback box
.maestro/docs/features/<prd>/T<issue>-<slug>/
  qa-plan.md  plan.md  signoff.md
```

`<prd>` is the PRD's slug (its file name without date and extension). A task
issue with no PRD marker in its body uses `<prd>` = `tasks`.

### Header block

Every doc starts with:

```
# <title>
**Status:** Draft | Approved
**Feature:** F3 <name> (#42)
**PRD:** .maestro/docs/prd/2026-10-20-foo.md@<sha>
```

- A PRD has `**Status:**` only.
- `architecture.md` also has `**User-visible:** yes | no — <reason>`, which
  decides whether F2 and user sign-off run.
- A task's docs have `**Task:** T57 <name> (#57)` instead of `**Feature:**`.

### Required content

`maestro feature check <doc>` enforces these and reports each finding with
`path:line`:

- **prd:**
  - sections Problem, Who it serves, Outcomes, Sub-features, Out of scope,
    and Risks and open questions;
  - the Sub-features section is a table
    `Id | Sub-feature | Epic | Serves | Depends on | Issue`;
  - each row has a matching `### F<n>. <name>` section with at least one
    `Given … When … Then …` bullet;
  - `Depends on` names existing ids and has no cycle;
  - `Issue` may be empty until P5.
- **architecture:**
  - sections Decisions, Reuse, Interfaces, Data flow, Failure handling and
    Risks;
  - each decision is a `###` heading with a `Rejected:` line;
  - Reuse may be `none — <reason>`.
- **ux:**
  - sections Flows, Screens and states, and Accessibility;
  - each screen or state names a file under `mockups/` that exists.
- **qa-plan:**
  - a Scenarios table `Id | Scenario | Source | Mode | User-facing | Test`;
  - ids are `S<n>`;
  - Source is an acceptance criterion or `F<n>`;
  - Mode is `automated` or `manual`;
  - User-facing is `y` or `n`;
  - Test names the test file and case for automated rows;
  - a Risk areas section.
- **plan:**
  - Global constraints, then Waves;
  - each `### Task N. <name>` has `Role`, `Tier`, `Wave`, `Depends on`,
    `Files` and `Covers` (scenario ids);
  - Task 1 covers every automated scenario and is the only task in wave 1;
  - every automated scenario is covered by at least one later task;
  - tasks in one wave do not depend on each other and list disjoint files;
  - each Role is an enabled role in the project config.

### Gates and stage

- `maestro feature approve <doc>`:
  1. runs `check`, and refuses on findings;
  2. sets `**Status:** Approved`;
  3. commits only that doc with `<type>: approve <feature>`;
  4. mirrors to the tracker: swaps the issue's `stage:*` label for the next
     stage and comments a link to the doc at that commit.

  The mirror is skipped when the tracker is `none`, and a tracker failure
  is reported but does not undo the commit.
- **Stage** is derived, never stored:
  1. the first required doc that is missing or not Approved, in track order
     (`ux.md` is required only when `User-visible: yes`);
  2. then build, while any plan task has no commit naming it
     (`plan task N` in the message);
  3. then verify, while `signoff.md` is incomplete;
  4. then finish.
- **Approved docs that change.** A doc whose content changed after its last
  approval commit is reported by `check` and `stage` as `changed since
  approval`, and the stage falls back to it. Its status is set back to Draft
  by the skill, and it is re-approved.
- **`finish` refuses** unless every automated scenario's QA verdict is Pass
  and, for a user-visible feature, every user-facing scenario's user verdict
  is Works.

### signoff.md

```
# Sign-off: F3 <name>
**Feature:** F3 <name> (#42)

| Id | Scenario | Mode | User-facing | QA | User | Note |
|---|---|---|---|---|---|---|
| S1 | … | automated | y | Pass | Works | |
| S2 | … | manual | y | Unverified | Broken | the empty state shows a spinner |
```

- QA verdicts are `Pass`, `Fail` or `Unverified` (manual steps it could
  not perform).
- User verdicts are `Works`, `Broken` or empty.
- The rows come from `qa-plan.md`; `signoff.ts` rebuilds them when the plan
  changes, keeping existing verdicts by id.

## The `maestro feature` helper

`src/feature/` takes `env`, a `Clock` and its tracker as arguments and never
reads `process.env`.

| File | Job |
|---|---|
| `ref.ts` | Resolves `F<n>`, `<prd> F<n>`, `#<issue>` and `T<issue>` to `{prd, kind, id, slug, folder, branch, issue}`. A bare `F<n>` searches every PRD on main and must be unique. An `#<issue>` ref reads the issue's `PRD: <path>@<sha> F<n>` marker through the tracker. |
| `doc.ts` | Parses the header block and heading tree with line numbers; sets Status. |
| `check.ts` | The rules under "Required content", returning `{path, line, message}[]`. |
| `stage.ts` | Derives the stage, including "changed since approval". |
| `stages.ts` | The stage names and their `stage:*` labels; the one source for labels, skills and `issue setup`. |
| `scaffold.ts` | Writes a doc from `workflow/templates/<type>.md` with the header filled in; refuses to overwrite. |
| `signoff.ts` | Reads and writes the verdict table. |
| `approve.ts` | Status, approval commit, tracker mirror. |
| `finish.ts` | The finish gate; `git merge --no-ff <branch>` in the main checkout; `removeNamedWorktree`; stop the server; close the issue with `stage:done`. |

`workflow/templates/` ships beside `agents/`, and `package.json` `files`
adds it. Templates exist for `prd`, `notes`, `architecture`, `ux`,
`qa-plan`, `plan` and `signoff`.

### finish

- **Feature or task branch:**
  1. checks the sign-off gate;
  2. checks that the worktree is clean and that the main checkout is clean
     and on a branch (not a detached HEAD);
  3. runs `git -C <main> merge --no-ff <branch> -m "Merge <branch>: <title>"`,
     into the branch the main checkout has checked out, and reports it as
     `into`. There is no project-agnostic way to find a "default branch"
     without a remote, and the main checkout is where the user lands work;
  4. on a conflict, aborts the merge and fails with "merge conflicts with
     main; merge main into <branch>, resolve, and run finish again";
  5. stops the server and removes the worktree, releasing its ports;
  6. closes the issue, labels it `stage:done` and comments the merge
     commit.
- **PRD branch:** the same without the sign-off gate. It requires the PRD
  to be Approved and every Sub-features row to have an `Issue`. It closes
  no issue.

### Surfaces

CLI (JSON on stdout; findings and gate failures exit 1; usage errors exit 2):

```
maestro feature start REF
maestro feature resolve REF
maestro feature stage [REF]              (default: the current worktree's feature)
maestro feature check DOC|REF
maestro feature new TYPE [REF]           (scaffold)
maestro feature approve DOC
maestro feature signoff REF [--set S<n>=<verdict> --by qa|user --note T]
maestro feature finish [REF]
maestro serve [--stop]
```

The MCP tools are `feature_start`, `feature_resolve`, `feature_stage`,
`feature_check`, `feature_new`, `feature_approve`, `feature_signoff` and
`feature_finish`, with the same inputs. The `/prd` hand-off uses the
existing `start_work`, then `maestro serve` in the new worktree.

### Config

An optional `workflow:` key in `config.yml` or `config.local.yml`:

```yaml
workflow:
  test_command: npm test          # default; what qa verify runs
  signoff_url: http://127.0.0.1:${WEB_PORT}   # optional, shown on /signoff
```

`${NAME}` in `signoff_url` is filled from the worktree's `.env.worktree`.

## Agents

### New: `qa`

Quinn, the test architect, adapted from BMad's earlier QA persona (MIT,
noted in `agents/NOTICE`). Access `docs`, weight `standard`. It has two
modes, chosen by the brief.

- **Plan:**
  - reads the feature's PRD section, `architecture.md` and `ux.md`;
  - writes `qa-plan.md` with one or more scenarios per acceptance
    criterion, each marked automated or manual and user-facing or not;
  - lists risk areas;
  - prefers automated scenarios, and keeps manual ones for what a test
    cannot observe.
- **Verify:**
  - runs `workflow.test_command`;
  - maps results to scenario ids through each row's Test column;
  - walks the manual scenarios as far as its tools allow;
  - writes QA verdicts with `maestro feature signoff --by qa`;
  - never edits code or tests, and reports failures with the output.

### Prompt changes

The brief names the feature folder; each prompt states the header block.

- **`pm`:** the PRD template and rules above, with F-sections grouped into
  epics in the Sub-features table and each F-section one wholly
  deliverable user story.
- **`architect`:** two modes. **PRD review** reports
  `**Status:** Approved | Issues Found`, issues, advisory recommendations
  and sequencing notes. **HLD** writes `architecture.md` with the
  `User-visible` line.
- **`ux-designer`:**
  - writes `ux.md` plus one self-contained HTML file per screen or state,
    with no external assets or network;
  - on resume, reads `feedback.jsonl` entries newer than its last run.
- **`po`:**
  - reviews PRD slicing: each F-section is wholly deliverable, the order is
    right, dependencies are explicit;
  - proposes supporting tasks;
  - no longer writes epic or story docs, because issues replace them.
- **`dev`** and **`reviewer`:** read the plan task and the scenarios it
  covers.

## Worktree server

`src/serve/`, on `node:http`, with no new dependencies.

### Lifetime

- `maestro serve` (idempotent) starts `maestro _serve <worktree>` detached.
- Its port is `assignPorts(ctx, {path, branch, services: ["maestro"]})`, so
  `MAESTRO_PORT` is recorded in `.env.worktree`.
- It binds `127.0.0.1` only.
- It records `{port, pid, started_at}` in
  `<main>/.maestro/runs/serve/<branch-with-dashes>.json`.
- A record whose pid is dead is replaced on the next `maestro serve`.
- `feature start` and the `/prd` hand-off start it; `feature finish` and
  `maestro serve --stop` stop it.
- The skills give the user `http://127.0.0.1:<port>/…` links.

### Routes

| Route | Serves |
|---|---|
| `GET /` | The worktree's PRD and feature folders, each with its derived stage |
| `GET /mockups/<feature>/` | Index of mockups, labelled with the screen and state names from `ux.md` |
| `GET /mockups/<feature>/<file>` | The file. HTML gets an injected overlay with live reload and the feedback box. |
| `GET /docs/<path>.md` | Markdown rendered by `markdown.ts` (headings, paragraphs, lists, tables, code, links, emphasis; all text HTML-escaped), plus the feedback box |
| `GET /signoff/<feature>` | Each user-facing scenario with its steps to try, the QA verdict, Works and Broken buttons and a note field, plus a link to `signoff_url` when set |
| `GET /events` | Server-sent events for live reload, from `fs.watch` on the worktree's `.maestro/docs/` |
| `POST /feedback` | Appends `{at, page, text}` to the folder's `feedback.jsonl` |
| `POST /signoff/<feature>` | Writes the user's verdicts through `signoff.ts` |

`<feature>` is the folder path under `.maestro/docs/features/`.

### Safety

- Every path resolves under the worktree's `.maestro/docs/`; anything else
  is 404.
- A POST without a same-origin `Origin` header is 403.
- Mockup responses carry
  `Content-Security-Policy: default-src 'self' 'unsafe-inline'; connect-src 'self'`.

### Feedback loop

The controller gives the user the links and asks, with AskUserQuestion,
whether review is done. It then reads `feedback.jsonl` or the verdicts and
resumes the worker with them. The server never pushes to the controller.

## Skills

The skills live in `plugin/skills/`, are self-contained, and have no
dependency on superpowers.

- **`prd/SKILL.md`:**
  - In the main checkout it hands off.
  - In a worktree it runs `maestro feature stage` and follows
    `stages/p1-discover.md` … `stages/p6-merge.md`.
- **`feature-start/SKILL.md`:**
  - In the main checkout it runs `maestro feature start` and stops.
  - In a worktree it follows `stages/f1-design.md` … `stages/f8-finish.md`,
    plus the short path for tasks.
- **Each stage file gives:**
  - the entry condition;
  - who to dispatch, with the brief's required contents and tier guidance;
  - the check to run;
  - the gate question;
  - what to do on Changes;
  - the exit (approve, label).
- **Rules shared by both skills:**
  - every question goes through AskUserQuestion, one at a time;
  - never skip a gate;
  - the controller never writes code or the BMad artifacts itself;
  - every dispatch goes through Maestro roles;
  - after any interruption, re-run `maestro feature stage`.
- **Implementation-plan guidance in `f5-plan.md`,** from sagaly's waves:
  - tasks share a wave only when independent and file-disjoint;
  - a task spanning languages or roles splits;
  - pick the cheapest tier that fits and state the reason.
- **Updated skills:**
  - `start` sends feature work to `/feature-start` and new ideas to `/prd`;
  - `maestro-dispatch` lists `qa` and `triager`;
  - `configure` covers `workflow:`.

## Issue-management changes

These are amended into `2026-10-20-maestro-issue-management-design.md` on
its branch.

1. **`IssueTracker.comment(ref, body): Promise<void>`.** A new required
   method; GitHub calls `POST /repos/{o}/{r}/issues/{n}/comments`. It is
   used by approval mirroring, by `finish` and by the triager's duplicate
   handling. The surfaces gain `issue_comment` and
   `maestro issue comment REF (--body FILE|- | --body-text T)`.
2. **Assignment.** `TicketPatch` gains `assignees?: string[]`, where `@me`
   is resolved to the authenticated user. `feature start` assigns the
   issue.
3. **Stage labels.** `issue setup` also creates the `stage:*` labels from
   `src/feature/stages.ts`: `stage:design`, `stage:ux`, `stage:hld`,
   `stage:qa-plan`, `stage:plan`, `stage:build`, `stage:verify` and
   `stage:done`.
4. **Triager decompose mode.** The brief is `PRD <path>@<sha>` plus the
   `po`'s proposed tasks.
   1. The triager searches for duplicates.
   2. It writes a proposal to
      `<main>/.maestro/runs/issues/<prd>-<n>.proposal.md`:
      - one or more epics, as grouped in the Sub-features table, each with
        the PRD's Problem and Outcomes, a link, and the marker
        `PRD: <path>@<sha>`;
      - one feature per F-section, with the section verbatim and the marker
        `PRD: <path>@<sha> F<n>`;
      - the tasks;
      - parent links;
      - blocked-by links from `Depends on`.
   3. It stops.
   4. The controller asks the user to approve the batch, and records the
      answer and the proposal's sha256 in `approval-<n>.md` beside it.
   5. The triager is resumed. It files and links only when the hash
      matches, then writes the refs into the PRD's `Issue` column. For that
      edit its access becomes `docs`.
5. **Re-sync.** When an amended PRD is re-approved, decompose compares each
   issue's marker sha with the PRD:
   - it updates changed issues;
   - it files new F-sections;
   - it comments on issues whose F-section was dropped, and does not close
     them.

Build order: issue-management slices 1–3, with these changes, must merge
before P5 and the tracker mirror are live. Until then `approve` and
`finish` skip the mirror and say so, and P5 cannot run.

## Testing

All tests run without a real model CLI, `gh` or browser. Git work uses temp
repos, and the tracker is the fake `gh` from issue management.

- **`test/feature/doc.test.ts`:** header and heading parsing, line numbers,
  setting Status.
- **`test/feature/check.test.ts`:** one passing fixture per doc type, and one
  failing fixture per rule, asserting the finding's line.
- **`test/feature/stage.test.ts`:**
  - each stage in order;
  - `User-visible: no` skips ux;
  - the task short path;
  - an approved doc edited after approval falls back;
  - build and verify detection.
- **`test/feature/ref.test.ts`:** every ref form, an ambiguous bare `F<n>`,
  an issue marker, the `tasks` fallback.
- **`test/feature/signoff.test.ts`:** round trip, rebuild keeps verdicts by
  id, invalid verdicts rejected.
- **`test/feature/approve.test.ts`:**
  - the commit contains only the doc;
  - the mirror swaps the label and comments (fake `gh`);
  - `none` skips the mirror;
  - a tracker failure keeps the commit.
- **`test/feature/finish.test.ts`:**
  - a merge commit with two parents;
  - refusals: incomplete sign-off, dirty main, main on another branch, a
    conflict (the merge is aborted and main is unchanged);
  - the worktree is removed and its ports released;
  - the PRD-branch gate.
- **`test/serve/*.test.ts`,** real HTTP on the assigned port with a fake
  probe:
  - every route;
  - traversal (`..`, encoded, absolute) is 404;
  - a cross-origin POST is 403;
  - markdown escaping;
  - an SSE event on a file change;
  - feedback and sign-off writes;
  - CSP on mockups;
  - an idempotent `maestro serve` and a dead-pid restart.
- **CLI and MCP:** each `feature` command and tool round-trips; findings
  exit 1.
- **Config:** the `qa` built-in loads; `workflow` validation; `${NAME}`
  substitution.
- **`test/skills.test.ts`:** every `maestro feature …` command and every
  `stages/*.md` that a skill names exists.

## Slices

Each slice gets its own plan.

- **A1, helper core:** doc, check, stage, stages, ref (PRD side),
  scaffold, templates, signoff, approve (git side), CLI and MCP for these.
- **A2, workflow:**
  - the `qa` agent and the prompt changes;
  - the `prd` and `feature-start` skills and the skill updates;
  - `feature start` and `finish`;
  - issue refs;
  - the tracker mirror (live once issue management lands).
- **B, server:** `src/serve/` and `maestro serve`. It can be built in
  parallel with A1.

## Risks and open questions

- **Stale approval detection.** "Changed since approval" relies on the last
  commit whose message is `<type>: approve <feature>` touching the doc. A
  rebase that rewrites messages loses it. Mitigation: `check` treats a
  missing approval commit on an Approved doc as changed.
- **Markdown rendering.** The built-in renderer covers the subset our
  templates use. Other markdown renders as plain escaped text, which is
  acceptable for review.
- **qa on `docs` access.** On Codex, `docs` access confines writes to doc
  paths. A test command that writes outside them (caches, coverage) can
  fail. A project patches `qa` with `access: write` or narrows
  `test_command`; the configure skill says so.
- **Dependency on issue management.** P5 and the mirror wait on slices 1–3.
  The rest of the workflow is usable without a tracker.

# Maestro issue management: design

Status: design approved in conversation 2026-10-20; awaiting written-spec
review. Builds on the core design (`2026-10-16-maestro-core-design.md`) and
copies the shape of the multiplexer interface (`src/mux/`).

## Goal

Maestro files and maintains tickets on the project's issue tracker: epics,
features, tasks and bugs. It detects which of those kinds the tracker
supports, talks to the tracker through an `IssueTracker` interface with one
adapter per system (GitHub first, and the default), and provides a triage
agent that prevents duplicates, keeps parent/child and blocking links
correct, and rates bugs by severity on a 0–3 scale.

The work ships in three slices, each with its own plan:

1. **Tracker and tickets:** the interface, the GitHub adapter, kind
   detection and label setup, create/get/search/update, severity labels,
   MCP tools, CLI, and the configure skill.
2. **Relationships:** parent/child and blocking links.
3. **Triage:** the `triager` agent.

Slice 1 is specified for implementation; slices 2 and 3 are specified to
the level that fixes slice 1's API and are refined in their own plans.

**Done means (slice 1):**
- the automated tests below pass, with `npm test` and `npm run typecheck`
  green; no test calls the real `gh` or GitHub;
- a live `maestro issue detect` against a personal GitHub repo reports
  every kind as `label` or `missing`, and `maestro issue setup` followed by
  `maestro issue create --kind bug --severity 2 …` files an issue labelled
  `type:bug` (or the existing `bug` label) and `severity:2`.

## Facts about GitHub this design relies on

Checked against docs.github.com, cli.github.com and the live API on
2026-10-20 (gh 2.102.0):

- **Issue types** exist only on organization-owned repositories. The
  defaults are Task, Bug and Feature; there is no default Epic; an org may
  define up to 25. GraphQL `Repository.issueTypes` is `null` for a
  user-owned repository. REST `POST/PATCH /repos/{o}/{r}/issues` take
  `type` as the type's name; GitHub **silently drops** it when the caller
  lacks push access. Creating org types needs org admin (`admin:org`).
- **Sub-issues** are GA on all repositories, including user-owned ones:
  `GET|POST /repos/{o}/{r}/issues/{n}/sub_issues` (body
  `{sub_issue_id}`, the child's numeric `id`, not its number),
  `DELETE …/{n}/sub_issue`, `GET …/{n}/parent`. Limits: 100 children per
  parent, 8 levels; the child must share the parent's owner.
- **Dependencies** are GA on all repositories:
  `GET|POST /repos/{o}/{r}/issues/{n}/dependencies/blocked_by` (body
  `{issue_id}`, numeric `id`), `DELETE …/blocked_by/{issue_id}`,
  `GET …/dependencies/blocking` (read-only). Limit: 50 per relationship
  type.
- **Search:** `GET /search/issues`, 30 requests/minute authenticated, at
  most 1,000 results. A semantic mode exists but is limited to 10/minute
  and returned no results when probed, so Maestro uses lexical search.
- **Labels:** `GET|POST /repos/{o}/{r}/labels`.
- **Comments and assignees:** `POST /repos/{o}/{r}/issues/{n}/comments`
  (`{body}`); `PATCH …/issues/{n}` with `assignees` (logins) replaces
  them; `GET /user` gives the authenticated `login`.

## Architecture

New directory `src/tracker/`, laid out like `src/mux/`:

| File | Contents |
|---|---|
| `tracker.ts` | the `IssueTracker` interface, its types, `TrackerUnavailable`, `TrackerError` |
| `select.ts` | `trackerFor(cfg, o)`: builds the configured tracker |
| `severity.ts` | `SEVERITIES`: the 0–3 scale, the one source for labels, docs and prompts |
| `repo.ts` | `repoFromRemote(url)`: parses a GitHub remote URL to `owner/name` |
| `github.ts` | the GitHub adapter; every call is `gh api …` |
| `github-errors.ts` | `classify(exit, stderr)` for `gh api` failures |

### The interface

```ts
export type TicketKind = "epic" | "feature" | "task" | "bug";
export const KINDS: readonly TicketKind[] = ["epic", "feature", "task", "bug"];
export type Severity = 0 | 1 | 2 | 3;
export type TrackerName = "github";
/** "types": the tracker has native ticket types. Slice 2 adds "parent" and "blocking". */
export type TrackerCapability = "types" | "parent" | "blocking";
export type KindSupport = { kind: TicketKind; via: "type" | "label" | "missing"; name?: string };
export type Ticket = {
  ref: string;            // "#12"
  url: string;
  title: string;
  body: string;
  kind: TicketKind | null;
  severity: Severity | null;
  state: "open" | "closed";
  labels: string[];
};
export type TicketDraft = { kind: TicketKind; title: string; body: string; labels?: string[]; severity?: Severity };
export type TicketPatch = {
  title?: string; body?: string; state?: "open" | "closed"; kind?: TicketKind;
  severity?: Severity | null; addLabels?: string[]; removeLabels?: string[];
};
export type SearchQuery = { text: string; kind?: TicketKind; state?: "open" | "closed" | "all"; limit?: number };

export interface IssueTracker {
  name: TrackerName;
  /** Filled by `detect`; empty until then. */
  capabilities: Set<TrackerCapability>;
  /** Per kind: a native type, a label, or missing. */
  detect(): Promise<KindSupport[]>;
  /** Creates the missing kind labels and the severity labels; returns the new detection. */
  setup(): Promise<KindSupport[]>;
  create(d: TicketDraft): Promise<Ticket>;
  /** `ref` is "#12", "12" or the issue's URL in this repo. */
  get(ref: string): Promise<Ticket>;
  search(q: SearchQuery): Promise<Ticket[]>;
  update(ref: string, p: TicketPatch): Promise<Ticket>;
}
```

`kind` on a `Ticket` is read from its native type when the type's name
matches a kind (case-insensitive), else from a kind label; otherwise it is
`null`. `severity` is read from a `severity:N` label.

### Errors

- `TrackerUnavailable`: `gh` is missing, not logged in, or timed out
  (15 s per call). Never read as "not found".
- `TrackerError` with `code`: `no_repo`, `off`, `not_found`, `forbidden`,
  `invalid`, `rate_limited`, `kind_missing`, `type_dropped`,
  `severity_not_bug`, `bad_ref`, and from slice 2 `unsupported`, `limit`,
  `cycle`, `hierarchy`. The message is for the user and says what to do
  next.

`github-errors.ts` maps a `gh api` failure from its exit status and stderr
(gh prints the HTTP status and GitHub's message):

| Signal | Result |
|---|---|
| spawn failure (`ENOENT`), timeout | `TrackerUnavailable` |
| "gh auth login" / HTTP 401 | `TrackerUnavailable` ("run gh auth login") |
| HTTP 404, 410 | `not_found` |
| HTTP 403/429 mentioning rate limit | `rate_limited` |
| other HTTP 403 | `forbidden` |
| HTTP 422 | `invalid` |
| anything else | `TrackerError("invalid")` with gh's stderr |

### Selection and config

The schema's `issue_tracker` becomes:

```ts
issue_tracker?: { kind: "github"; repo?: string } | { kind: "none" };
```

`repo` stays `owner/name` (same pattern). Existing configs keep validating.

`trackerFor(cfg, { env, bin? })` (the repo is inferred in `cfg.mainCheckout`):

- `{kind: "none"}`: returns `null`; callers raise `TrackerError("off",
  "issue tracking is off (issue_tracker.kind: none)")`.
- absent, or `github` without `repo`: GitHub, with the repo from
  `git -C <cwd> remote get-url origin` parsed by `repoFromRemote`
  (`git@github.com:o/r(.git)`, `ssh://git@github.com/o/r(.git)`,
  `https://github.com/o/r(.git)`). No origin, or a host other than
  `github.com`: `TrackerError("no_repo", "set issue_tracker.repo in
  .maestro/config.yml (no GitHub origin remote)")`. Only github.com is
  supported.
- `github` with `repo`: that repo.

`bin` (default `gh`) is the binary to run, as in the herdr adapter, so
tests substitute the fake `gh`. `src/tracker/` never reads `process.env`.

## GitHub adapter

Every call is `gh api [--method M] <path|graphql> [-f/-F fields] [--input -]`
with `Accept: application/vnd.github+json`; JSON is parsed from stdout.

### detect

1. GraphQL:
   `query($o:String!,$n:String!){ repository(owner:$o,name:$n){ owner{__typename}
   issueTypes(first:50){ nodes{ name isEnabled } } } }`.
   When `issueTypes` is non-null, `capabilities` gains `"types"`.
2. For each kind, an **enabled** issue type whose name equals the kind
   case-insensitively gives `{via: "type", name}`.
3. Otherwise `GET /repos/{o}/{r}/labels?per_page=100` (paginated): a label
   `type:<kind>` gives `{via: "label", name: "type:<kind>"}`; failing
   that, a label named exactly `<kind>` (e.g. GitHub's default `bug`) gives
   `{via: "label", name: "<kind>"}`. Otherwise `{via: "missing"}`.

The result is cached on the tracker instance; `setup` refreshes it.

### setup

For every `missing` kind, `POST /repos/{o}/{r}/labels` `type:<kind>`; then
the four severity labels `severity:0` … `severity:3`, each with the level's
short description (below). A 422 "already_exists" is ignored. It never
creates org issue types (they need org admin). Returns a fresh `detect`.

### create

1. `detect` (cached). A `missing` kind: `TrackerError("kind_missing",
   "no type or label for <kind>; run maestro issue setup")`.
2. `severity` on a non-bug: `severity_not_bug`. A missing `severity:N`
   label is created on demand (it is Maestro's own label set).
3. `POST /repos/{o}/{r}/issues` with `{title, body, labels, type?}`: a
   `type` kind sends `type: <name>`; a `label` kind adds its label; a bug
   with severity adds `severity:N`; caller labels are added as given.
4. For a `type` kind, when the response's `type` is null (dropped for lack
   of push access): if a kind label exists, add it
   (`POST …/issues/{n}/labels`) and return; otherwise fail with
   `type_dropped` naming the created issue.

### get, update

`GET` and `PATCH /repos/{o}/{r}/issues/{n}`. `ref` accepts `#12`, `12`,
or `https://github.com/o/r/issues/12` for the configured repo; anything
else is `bad_ref`. A pull request (the response has `pull_request`) is
`not_found`.

`update` sends `title`, `body`, `state` in one PATCH. `kind` changes the
type (PATCH `type`) or swaps the kind label. `severity` replaces any
`severity:*` label (`null` removes it; non-bugs get `severity_not_bug`).
`addLabels` / `removeLabels` use the issue-labels endpoints. Returns a
fresh `get`.

### search

`GET /search/issues` with
`q = <text> repo:o/r is:issue [state:open|closed] [type:"Name" | label:"name"]`,
`per_page = limit` (default 10, max 50). `state` defaults to `open`;
`all` omits the qualifier. Results map to `Ticket`.

## Bug severity

Severity measures **impact**, not urgency or priority. The scale is
Mozilla's bug severity definitions (S1–S4,
wiki.mozilla.org/BMO/UserGuide/BugFields#bug_severity) shifted to 0–3:

| Level | Name | Definition |
|---|---|---|
| `severity:0` | Critical | Outage, data loss or corruption, a security exposure, or a core flow broken for most users; no workaround. |
| `severity:1` | Major | A major feature broken or badly degraded; no reasonable workaround. |
| `severity:2` | Moderate | A non-core feature broken, or a core one broken with a workaround; limited reach. |
| `severity:3` | Minor | Cosmetic, typo, small annoyance or edge case; no loss of function. |

When two levels fit, pick the more severe. Only bugs carry a severity.
The scale lives in `src/tracker/severity.ts` (`SEVERITIES`: level, name,
definition) so labels, docs and the triager prompt use one source.

## Surfaces

### MCP tools (`src/mcp/tools.ts`)

`issue_detect`, `issue_setup`, `issue_create`, `issue_get`,
`issue_search`, `issue_update`. Inputs mirror the interface, with `ref`
as a string and `severity` an integer 0–3 (`null` allowed on update).
Each builds the tracker with `requireTracker(ctx.cfg, {env: ctx.env})`. `guarded` also maps `TrackerError` and
`TrackerUnavailable` to tool errors.

### CLI (`maestro issue …`)

```
maestro issue detect
maestro issue setup
maestro issue create --kind K --title T (--body FILE|- | --body-text T) [--severity N] [--label L]…
maestro issue get REF
maestro issue search TEXT [--kind K] [--state open|closed|all] [--limit N]
maestro issue update REF [--title T] [--body FILE|- | --body-text T] [--state S] [--kind K]
                         [--severity N|none] [--add-label L]… [--remove-label L]…
```

JSON on stdout. `TrackerError` and `TrackerUnavailable` exit 1 with the
message on stderr; usage errors exit 2.

### Configure skill and docs

`plugin/skills/configure/SKILL.md`:
- explains that an absent `issue_tracker` means GitHub with the repo from
  `origin`; it writes `repo` only when there is no GitHub origin or the user
  wants a different repo; `none` writes `{kind: none}` instead of removing
  the key;
- after saving, runs `maestro issue detect`, shows the per-kind report and,
  if anything is missing, offers `maestro issue setup`.

`docs/setup.md` drops "not used yet" and documents the commands, the
default, `kind: none` and the severity scale.

## Testing (slice 1)

`test/helpers/fake-gh.ts`: a node script with JSON state, built like
`fake-herdr.ts`. It handles `gh api` for the endpoints above, routed by
method and path (and by the GraphQL query's root field), and records each
call. State: owner type (`User`/`Organization`), issue types, labels,
issues (with numeric `id`), and switches for: not logged in, rate limited
once, drop type on create, 404 for a path.

- `repo.test.ts`: remote URL forms; non-GitHub hosts rejected.
- `select.test.ts`: absent config infers from origin (a temp git repo);
  no origin gives `no_repo`; `kind: none` gives `null`; explicit repo wins.
- `github-errors.test.ts`: the classification table.
- `github.test.ts`:
  - detect: user repo (labels only, including bare `bug`), org repo with
    Task/Bug/Feature types (epic falls back to label), disabled type
    ignored;
  - setup creates only missing kind labels plus severity labels and is
    idempotent;
  - create with a type kind, a label kind, `kind_missing`, severity on a
    bug, `severity_not_bug`, dropped type with and without a fallback
    label;
  - get/update: ref forms, `bad_ref`, PRs are `not_found`, severity swap
    and removal, kind swap;
  - search query string per option;
  - `TrackerUnavailable` when not logged in; `rate_limited`.
- `config` tests: `{kind: none}`, `github` without `repo`, unknown kind.
- MCP and CLI tests through the fake `gh` on `PATH`: each tool/command
  round-trips; errors are tool errors / exit 1.

## Slice 2: relationships

Status: design approved in conversation 2026-10-20.

**Done means (slice 2):** the tests below pass with `npm test` and
`npm run typecheck` green, no test calls the real `gh`, and a live
`maestro issue link 7 --parent 3` followed by `maestro issue relations 7`
on a personal GitHub repo shows #3 as the parent.

### Types

```ts
export type TicketSummary = { ref: string; title: string; state: "open" | "closed"; kind: TicketKind | null };
export type Relations = { parent: TicketSummary | null; children: TicketSummary[]; blockedBy: TicketSummary[]; blocking: TicketSummary[] };
/** Exactly one key. `{blocks: X}` on A means A blocks X, stored as blocked_by on X. */
export type Link = { parent: string } | { blockedBy: string } | { blocks: string };

// TicketDraft gains:
parent?: string; blockedBy?: string[];

// IssueTracker gains, present only with the matching capability:
relations?(ref: string): Promise<Relations>;
link?(ref: string, l: Link): Promise<void>;
unlink?(ref: string, l: Link): Promise<void>;
```

`TrackerErrorCode` gains `unsupported`, `limit`, `cycle` and `hierarchy`.
The GitHub tracker adds `parent` and `blocking` to `capabilities` when it
is built (both are GA on every github.com repo), not in `detect`.

### Rules (`src/tracker/links.ts`)

Tracker-agnostic and checked before the tracker is called:

- **Self-link:** `invalid` ("an issue cannot be linked to itself").
- **Hierarchy** (`checkParent(childKind, parentKind)`): ranks epic 3,
  feature 2, task 1, bug 0. The parent must rank strictly higher, so an
  epic holds features, tasks and bugs, a feature holds tasks and bugs, a
  task holds bugs, and a bug holds nothing. If either kind is `null`, the
  check is skipped. A violation is `hierarchy`, naming both kinds.
- **Cycle** (`findCycle(blocked, blocker, blockedByOf)`): a breadth-first
  walk of `blocked_by` starting at the blocker, with a visited set. If the
  walk reaches the issue being blocked, the link fails with `cycle`, naming
  the path.

### GitHub `link` / `unlink`

- `{blocks: X}` on A becomes `blockedBy: A` on X.
- Both issues are read with `GET /issues/{n}` for their numeric `id` and
  kind. A pull request is `not_found`.
- **link parent:** run the hierarchy check, then `GET /issues/{child}/parent`
  (404 = none). If the existing parent is the same one, it is a no-op. A
  different parent is `invalid` ("#7 already has parent #2; unlink it
  first"); Maestro never sends `replace_parent`. Otherwise
  `POST /issues/{parent}/sub_issues {sub_issue_id: child.id}`.
- **link blockedBy:** if the link already exists, it is a no-op. Otherwise
  run the cycle check, then
  `POST /issues/{blocked}/dependencies/blocked_by {issue_id: blocker.id}`.
- **unlink:** check that the link exists (else `not_found`, e.g. "#7 is not
  a child of #3"), then `DELETE /issues/{parent}/sub_issue
  {sub_issue_id}` or `DELETE /issues/{blocked}/dependencies/blocked_by/{blocker.id}`.
- A 422 whose message mentions a limit or maximum (100 children, 8 levels,
  50 dependencies) becomes `limit`; other 422s stay `invalid`.

### GitHub `relations`

`GET /issues/{n}/parent` (404 = `null`), and `…/sub_issues`,
`…/dependencies/blocked_by`, `…/dependencies/blocking` with
`per_page=100 --paginate --slurp`. Each issue maps to a `TicketSummary`
with the slice 1 kind rules.

### create with links

1. Before creating: get the parent and every blocker (`not_found` if any is
   missing) and run the hierarchy check against `d.kind`. No cycle check is
   needed, because nothing can be blocked by a new issue.
2. Create the issue as in slice 1.
3. Link the parent, then each blocker. If a link fails, throw a
   `TrackerError` with the cause's code and the message "created #N, but
   linking failed: <cause>; run maestro issue link". There is no rollback,
   because REST cannot delete issues.

A tracker without `parent` or `blocking` that is given these draft fields
fails with `unsupported` before creating anything.

### Surfaces

- A tracker without a capability omits the method, and the surfaces report
  `TrackerError("unsupported")`. Relationships are never faked in issue
  bodies.
- MCP:
  - `issue_relations {ref}`.
  - `issue_link` and `issue_unlink`, each taking
    `{ref, parent? | blocked_by? | blocks?}` with exactly one of the three.
  - `issue_create` gains `parent` and `blocked_by` (array of refs).
- CLI (JSON on stdout; `link`/`unlink` print `{"ok":true}`):

```
maestro issue relations REF
maestro issue link REF (--parent R | --blocked-by R | --blocks R)
maestro issue unlink REF (--parent R | --blocked-by R | --blocks R)
maestro issue create … [--parent R] [--blocked-by R]…
```

  Giving none or more than one of the three link flags is a usage error
  (exit 2).

### Testing (slice 2)

- The fake `gh` gains state on each issue (`parent: number | null`,
  `blockedBy: number[]`, keyed by issue number with numeric `id`s distinct
  from numbers), routes for `sub_issues`, `sub_issue`, `parent` and
  `dependencies/blocked_by|blocking`, and a switch that makes the next link
  POST return a 422 limit message.
- `links.test.ts`: the full hierarchy matrix, null kinds, and cycles
  (direct, transitive, none).
- `github.test.ts`: relations (empty and full); link parent, including
  no-op, re-parent rejected, hierarchy and self; link blockedBy, including
  `blocks` sugar, no-op, cycle and self; unlink of present and absent
  links; `limit`; that the POST body uses `id`, not the number; create
  with parent/blockers, with a missing ref, and with a link failure after
  creation.
- MCP and CLI: each new tool and command round-trips; `unsupported` when
  the method is absent; usage errors for zero or several link flags.

### Additions for the BMad feature workflow

Requested by the `feat/bmad-feature-workflow` design (its section
"Issue-management changes"); approved 2026-10-20 to ship in slice 2.

- **Comments.** `IssueTracker` gains the required method
  `comment(ref: string, body: string): Promise<void>`. On GitHub it is
  `POST /repos/{o}/{r}/issues/{n}/comments {body}`, and a pull request is
  `not_found`. It is used by the workflow's approval mirroring,
  `maestro feature finish` and the triager. MCP gains
  `issue_comment {ref, body}`, which returns `{ok: true}`. The CLI gains
  `maestro issue comment REF (--body FILE|- | --body-text T)`.
- **Assignees.** `TicketPatch` gains `assignees?: string[]`, which
  *replaces* the issue's assignees and is sent in the same PATCH. `"@me"`
  is resolved to the authenticated login with `GET /user` (once per
  tracker instance), and `[]` clears them. `Ticket` gains
  `assignees: string[]` (logins). MCP `issue_update` gains `assignees`,
  and the CLI `issue update` gains `--assignee L` (repeatable) and
  `--no-assignees`. `feature start` uses this to assign its issue.
- **Stage labels.** `issue setup` also creates `stage:design`,
  `stage:ux`, `stage:hld`, `stage:qa-plan`, `stage:plan`, `stage:build`,
  `stage:verify` and `stage:done` (description "Maestro feature stage"),
  ignoring `already_exists` as for the other labels. The list is owned by
  `src/feature/stages.ts` on `feat/bmad-feature-workflow`. Until that
  merges, `src/tracker/stages.ts` exports `STAGE_LABELS` with a TODO to
  import it from there instead.

## Slice 3: the triager

Slice 3 adds the `triager` built-in agent and issue priority. The triager
files and repairs tickets; `pm` chooses epic priority.

### Priority (`src/tracker/priority.ts`)

`PRIORITIES` is the single source of truth, like `SEVERITIES`. Labels,
`issue setup`, the MCP tool descriptions and the triager prompt all read
from it.

| Label | Name | Definition |
|---|---|---|
| `priority:0` | P0 Security | A security bug. Reserved for security bugs only. |
| `priority:1` | P1 Urgent | Fix next: a severe bug for most users, a flaky test, or a bug that blocks efficient development; or an urgent epic. |
| `priority:2` | P2 Normal | Planned work: a real bug with limited reach; or a normal epic. |
| `priority:3` | P3 Low | When convenient: a minor bug; or a low-priority epic. |

- Only **epics and bugs** carry a priority. Features and tasks never do.
- `security` (`SECURITY_LABEL`) marks every security bug.
- Exports: `priorityLabel(p)`, `parsePriority(labels)`, `SECURITY_LABEL`
  and a pure `bugPriority({ security, devBlocking, severity, reach })`,
  where `reach` is `"most"` (most or all users) or `"some"` (some or few).

**Bug priority rules.** They apply in order:

1. A security bug is **always P0** and is labelled `security`.
2. A flaky-test bug, or a bug that blocks efficient development (broken
   tooling, CI, the dev workflow), is **always P1**.
3. Every other bug gets its priority from severity and user reach:

| Severity | Most users | Some or few |
|---|---|---|
| 0 Critical | P1 | P1 |
| 1 Major | P1 | P2 |
| 2 Moderate | P2 | P3 |
| 3 Minor | P3 | P3 |

A non-security severity-0 bug is P1 at most, because P0 is for security only.

**Epic priority** is chosen by `pm` (see below), never by the triager.

### Tracker field

- `Ticket.priority: Priority | null`, read from a `priority:N` label.
- `TicketDraft.priority` and `TicketPatch.priority` (`null` removes it).
  Setting a priority swaps out any existing `priority:*` label, the same
  way severity does. A missing `priority:N` label is created on demand.
- Errors:
  - `priority_kind`: a priority on a feature or task.
  - `p0_not_security`: P0 on anything other than a bug whose resulting
    labels include `security`. This includes removing `security` from a
    P0 bug.
  - `security_not_p0`: a bug whose resulting labels include `security`
    and whose resulting priority is P1, P2 or P3. A null priority is allowed.
- `issue setup` also creates `priority:0` … `priority:3`, each with its
  table row as the description, and `security`.
- Surfaces: `issue_create` and `issue_update` take `priority`, and their
  descriptions list the table and rules. `maestro issue create|update`
  take `--priority N`, and `--priority none` on update. `issue_get` and
  `issue_search` results include `priority`.

### Worker access: the `issues` grant

- New role grant `grants.issues: boolean` (default `false`).
- When the run's role has it, the per-run worker MCP server also registers
  `issue_search`, `issue_get`, `issue_create`, `issue_update`, `issue_link`,
  `issue_unlink`, `issue_comment` and `issue_relations`. They use the same
  tracker selection as the controller's tools. Without the grant, none of
  them are registered.
- `triager` and `pm` have the grant.

### The `triager` agent

- Defined in `agents/agents.yml` plus `agents/triager.md`: weight `light`,
  access `read`, `grants.issues: true`, worktree `false`.
- **Draft mode.** The brief is a ticket draft (kind, title, body, hints).
  1. Run at least two lexical searches (title keywords, key terms) over
     open and recently closed tickets.
  2. On a duplicate, comment the new context on the existing ticket and
     return it.
  3. Otherwise, create the ticket:
     - choose and validate the parent (an open epic or feature);
     - set blockers;
     - for a bug, rate severity on the scale with a one-line rationale,
       decide whether it is a security issue, a flaky test or a
       dev-productivity bug, judge the reach, and set the priority with
       `bugPriority`, adding `security` where it applies.
  4. Never set a priority on an epic, feature or task. A new or found epic
     without a priority sets `needsPriority: true` in the report.
- **Audit mode.** `triage <ref>` checks and repairs the tree under a ticket:
  - orphan children, wrong-level parents, cycles and closed blockers;
  - bugs missing a severity or priority, or with a priority that breaks
    the rules (for example, P0 without `security`);
  - epics without a priority, listed in `needsPriority`.
- **Report:** `{action: "created" | "duplicate" | "updated" | "audited",
  ref, candidates, links, severity, priority, security, rationale,
  needsPriority: string[]}`.
- Runs only when dispatched. There are no hooks or automatic sweeps. Plain
  `issue_create` stays available. The dispatch and configure skills
  recommend dispatching `triager` to file tickets, then dispatching `pm`
  for each ref in `needsPriority`.

### Epic priority by `pm`

- `agents/pm.md` gains an epic-priority mode. Given the brief
  `prioritise epic #N`, `pm`:
  1. reads the epic, its children and any linked PRD;
  2. sets `priority:1`–`priority:3` with `issue_update`. P0 is never
     available for epics;
  3. comments a short rationale on the epic.
- `pm` keeps access `docs` and gains `grants.issues: true`.

### Testing (slice 3)

- `priority.ts`: every cell of the matrix, the security and dev-blocking
  overrides, and `parsePriority`.
- GitHub adapter against the fake `gh`:
  - create and update with a priority, including the label swap;
  - `priority_kind`, `p0_not_security`, and removing `security` from a
    P0 bug;
  - `setup` creating the priority and `security` labels.
- Worker MCP server: the issue tools are present with the `issues` grant
  and absent without it.
- Built-in agents load `triager`, and `pm` has the grant.

### Deferred: decompose mode

Decompose and re-sync are built after `feat/bmad-feature-workflow` merges,
because they depend on its PRD format.

- **Decompose mode.** The brief is `PRD <path>@<sha>` plus the `po`'s
  proposed tasks.
  1. Search for duplicates, then write a proposal to
     `<main>/.maestro/runs/issues/<prd>-<n>.proposal.md` and stop. The
     proposal contains:
     - one or more epics, grouped by the PRD's Sub-features table
       (`Id | Sub-feature | Epic | Serves | Depends on | Issue`), each with
       the PRD's Problem and Outcomes, a link to the PRD and the marker
       `PRD: <path>@<sha>`;
     - one feature per `### F<n>` section, with the section verbatim and
       the marker `PRD: <path>@<sha> F<n>`;
     - the tasks;
     - parent links (sub-issues) and blocked-by links taken from Depends
       on.
  2. The controller asks the user to approve the batch, and records the
     answer plus the proposal's sha256 in `approval-<n>.md` beside it.
  3. The triager is resumed. It files and links only if the hash matches,
     then writes the issue refs into the PRD's Issue column. That edit
     will need `docs` access for the triager.
- **Re-sync.** When an amended PRD is re-approved, decompose compares each
  issue's marker sha with the PRD. It updates changed issues, files new
  F-sections, and comments on issues whose F-section was dropped (it never
  closes them).
- Overlap with BMad: `po` writes epic and story *documents*; the triager
  files and links *tickets*, and a controller can hand it the `po`'s
  output.

## Out of scope

- Trackers other than GitHub (the interface allows them later).
- GitHub Enterprise Server hosts.
- Creating org issue types.
- Semantic search.
- Projects (v2) fields and milestones.

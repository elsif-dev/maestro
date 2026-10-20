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

`trackerFor(cfg, { env, cwd, run? })`:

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

`run` is the injected process runner (default: `execFile` with a timeout,
`env` passed through), so tests substitute the fake `gh`. `src/tracker/`
never reads `process.env`.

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
Each builds the tracker with `trackerFor(ctx.cfg, {env: ctx.env, cwd:
<main checkout>})`. `guarded` also maps `TrackerError` and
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

Optional methods, present when the matching capability is set:

```ts
relations?(ref: string): Promise<{ parent: string | null; children: string[]; blockedBy: string[]; blocking: string[] }>;
link?(ref: string, r: { parent: string } | { blockedBy: string }): Promise<void>;
unlink?(ref: string, r: { parent: string } | { blockedBy: string }): Promise<void>;
```

- GitHub sets `parent` and `blocking` on every github.com repo. It reads
  each issue's numeric `id` with a GET, then uses the `sub_issues` and
  `dependencies/blocked_by` endpoints. "A blocks B" is stored as
  `blocked_by` on B.
- Before calling the tracker, Maestro rejects: a link to itself; a
  blocking cycle (walk `blocked_by` from the blocker); a parent of the wrong
  level (hierarchy: epic > feature > task; a bug may sit under an epic,
  feature or task; nothing sits under a bug). GitHub's 422 for its limits
  becomes `limit`.
- A tracker without a capability omits the method; tools report
  `unsupported`. No relationships are faked in issue bodies.
- `TicketDraft` gains `parent?` and `blockedBy?`; surfaces gain
  `issue link|unlink|relations` and the matching MCP tools.

## Slice 3: the triager

- A `triager` built-in agent: in `agents/agents.yml` if `feat/bmad-agents`
  has merged by then, otherwise a role in `.maestro/config.yml` moved
  across at merge. Weight light, access read, plus a new grant that
  exposes the `issue_*` tools on the worker MCP server.
- **Draft mode:** the brief is a ticket draft (kind, title, body, hints).
  The triager runs at least two lexical searches (title keywords, key
  terms) over open and recently closed tickets; on a duplicate, it comments
  the new context on the existing ticket and returns it; otherwise it
  creates the ticket, chooses and validates the parent (an open epic or
  feature), sets blockers, and rates bugs on the severity scale with a
  one-line rationale.
- **Audit mode:** `triage <ref>` checks and repairs links under a ticket:
  orphan children, wrong-level parents, cycles, closed blockers.
- **Report:** `{action: "created" | "duplicate" | "updated", ref,
  candidates, links, severity, rationale}`.
- Plain `issue_create` stays available; the dispatch and configure skills
  recommend dispatching `triager` to file tickets.
- Overlap with BMad: `po` writes epic and story *documents*; the triager
  files and links *tickets*, and a controller can hand it the `po`'s
  output.

## Out of scope

- Trackers other than GitHub (the interface allows them later).
- GitHub Enterprise Server hosts.
- Creating org issue types.
- Semantic search.
- Projects (v2) fields, milestones, assignees.

# Issue management, slice 2: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** parent/child and blocking relationships between issues, plus issue comments, assignees and `stage:*` labels for the BMad feature workflow. They are read with `relations`, written with `link`/`unlink`, and can be set at `create`. The GitHub adapter uses the sub-issues and dependencies REST endpoints, and is exposed through MCP tools and `maestro issue link|unlink|relations`.

**Architecture:** the rules that don't depend on any tracker (self-link, hierarchy, cycle, unsupported) live in a new `src/tracker/links.ts`, so a later adapter can reuse them. `src/tracker/github.ts` gains `relations`, `link` and `unlink`, and teaches `create` the new draft fields. Every GitHub call stays `gh api …` with JSON bodies on stdin. The surfaces get each optional method through `links.ts`'s `requireMethod`, so a tracker that lacks one reports `unsupported`.

**Tech Stack:** Node ≥24.16 ESM, erasable TypeScript, `zod`, `node:test`, the `gh` CLI.

**Spec:** `docs/superpowers/specs/2026-10-20-maestro-issue-management-design.md`, the "Slice 2: relationships" section (plus "Facts about GitHub" for the endpoints).

## Global Constraints

- Erasable TypeScript only: no `enum`, `namespace` or parameter properties. Relative imports end in `.ts`.
- No new dependencies. GitHub access goes only through the `gh` binary (`gh api …`, `-H Accept: application/vnd.github+json`, JSON bodies via `--input -`).
- `src/tracker/` never reads `process.env`; it takes `env`.
- Tests never call the real `gh` or GitHub; they use `test/helpers/fake-gh.ts`.
- Work test first; `npm test` and `npm run typecheck` green at the end of every task.
- Relationships are never written into issue bodies.
- Maestro never sends `replace_parent`.
- Commit messages end with the two AGENTS.md trailer lines. Never stage the `node_modules` symlink.

## Review Focus

1. **The same issue written two ways (`7`, `#7`, `https://github.com/o/r/issues/7`) is still a self-link.** Compare parsed numbers, not strings. Pinned in Task 2 (`link rejects self across ref forms`).
2. **POST bodies carry the numeric `id`, not the number.** The fake gives every issue `id = number + 1000`, so mixing them up fails. Pinned in Task 2 (`link sends ids`).
3. **A blocking graph with a diamond or an existing unrelated cycle must not hang the cycle walk.** Pinned in Task 1 (`findCycle terminates on a diamond and on a pre-existing loop`).
4. **`unlink --blocks` mirrors `link --blocks`.** `unlink 5 {blocks: "7"}` removes #5 from #7's blocked_by. Pinned in Task 2.
5. **Duplicate blockers in a draft (`["#5", "5"]`) link once.** Pinned in Task 3 (`create dedups blockers`).

---

### Task 1: Types, rules and limit classification

**Files:**
- Modify: `src/tracker/tracker.ts`, `src/tracker/github-errors.ts`
- Create: `src/tracker/links.ts`
- Test: `test/tracker/links.test.ts`, `test/tracker/github-errors.test.ts`

**Interfaces:**
- Produces in `tracker.ts`:
  - The spec's types verbatim: `TicketSummary`, `Relations`, `Link`.
  - `TicketDraft` gains `parent?: string; blockedBy?: string[]`.
  - `IssueTracker` gains optional `relations?(ref: string): Promise<Relations>`, `link?(ref: string, l: Link): Promise<void>` and `unlink?(ref: string, l: Link): Promise<void>`.
  - `TrackerErrorCode` gains `"unsupported" | "limit" | "cycle" | "hierarchy"`.
- Produces in `links.ts`:
  - `RANK: Record<TicketKind, number>` = `{ epic: 3, feature: 2, task: 1, bug: 0 }`.
  - `checkParent(child: TicketKind | null, parent: TicketKind | null): void`. If either kind is null, it returns. If `parent === "bug"` or `RANK[parent] <= RANK[child]`, it throws `TrackerError("hierarchy", "a <child> cannot sit under a <parent>")`.
  - `findCycle(blocked: number, blocker: number, blockedByOf: (n: number) => Promise<number[]>): Promise<number[] | null>`. This is a breadth-first walk from `blocker` over `blockedByOf`, with a visited set. It returns the path `[blocker, …, blocked]` if `blocked` is reached, else null.
  - `cycleError(path: number[]): TrackerError`. Code `cycle`, message `"blocking cycle: #a blocked by #b … blocked by #blocked"`.
  - `normalize(ref: string, l: Link): { kind: "parent"; child: string; parent: string } | { kind: "blocked"; blocked: string; blocker: string }`. Here `{blocks: X}` on `ref` gives `{kind: "blocked", blocked: X, blocker: ref}`. An `l` that doesn't have exactly one key throws `TrackerError("invalid", "give exactly one of parent, blockedBy, blocks")`.
  - `requireMethod<M extends "relations" | "link" | "unlink">(t: IssueTracker, m: M): NonNullable<IssueTracker[M]>`. It returns the bound method, or throws `TrackerError("unsupported", "<tracker name> does not support <m>")`.
  - `requireDraftSupport(t: IssueTracker, d: TicketDraft): void`. It throws `unsupported` when `d.parent` is set without the `parent` capability, or `d.blockedBy?.length` is set without `blocking`.
- Produces in `github-errors.ts`: `classify` also returns `"limit"` for an HTTP 422 whose stderr matches `/limit|maximum/i`. The existing rate-limit check stays first, so a 403/429 "rate limit" is still `rate_limited`.

- [ ] **Step 1: Write the failing tests.**
  - `checkParent` matrix. Allowed: epic→feature, epic→task, epic→bug, feature→task, feature→bug, task→bug. Throwing `hierarchy`: feature→epic, task→task, epic→epic, bug→anything (child task, bug), task→feature. With `null` on either side, it doesn't throw.
  - `findCycle`:
    - direct: blocked 1, blocker 2, `2→[1]` gives `[2, 1]`;
    - transitive: `2→[3]`, `3→[1]` gives `[2, 3, 1]`;
    - none gives null;
    - **`findCycle terminates on a diamond and on a pre-existing loop`**: `2→[3,4]`, `3→[5]`, `4→[5]`, `5→[6]`, `6→[5]`, searching for 1, returns null, and `blockedByOf` is called at most once per node.
  - `normalize`: each of the three shapes; `{}` and `{parent, blocks}` throw `invalid`.
  - `requireMethod` on a stub tracker without `link` throws code `unsupported`. `requireDraftSupport` with `parent` on a stub with an empty capability set throws `unsupported`; with no link fields it passes.
  - `classify(1, "gh: Validation Failed: maximum number of sub-issues reached (HTTP 422)")` is `"limit"`; `classify(1, "gh: Validation Failed (HTTP 422)")` stays `"invalid"`.
- [ ] **Step 2: Run `npm test` and confirm the new tests fail.**
- [ ] **Step 3: Implement** the types and `links.ts` as specified.
- [ ] **Step 4: `npm test` (PASS) and `npm run typecheck`.**
- [ ] **Step 5: Commit** `tracker: relationship types and link rules`.

---

### Task 2: Fake `gh` routes, and GitHub relations, link and unlink

**Files:**
- Modify: `test/helpers/fake-gh.ts`, `src/tracker/github.ts`
- Test: `test/tracker/github.test.ts`

**Interfaces:**
- Consumes: everything in Task 1's `links.ts`; `parseRef`, `rawIssue`, `toTicket` and `call` inside `github.ts`.
- Produces, fake `gh`:
  - `FakeGhIssue` gains `parent?: number | null` and `blockedBy?: number[]` (issue numbers).
  - New issues get `id = number + 1000`.
  - `FakeGhState` gains `linkLimitOnce?: boolean`. When set, the next POST to `sub_issues` or `dependencies/blocked_by` fails with exit 1 and stderr `gh: Validation Failed: maximum number of sub-issues reached (HTTP 422)`, and the switch clears.
  - Routes, under `repos/o/r/issues/{n}`:
    - `GET /parent`: the parent issue's JSON, or a 404.
    - `GET /sub_issues?per_page=100`: children.
    - `POST /sub_issues {sub_issue_id}`: sets the child's `parent`, and returns the child. It 422s if the child already has a parent.
    - `DELETE /sub_issue {sub_issue_id}`: clears the parent and returns the parent.
    - `GET /dependencies/blocked_by?per_page=100`: blockers.
    - `POST /dependencies/blocked_by {issue_id}`: adds the blocker.
    - `DELETE /dependencies/blocked_by/{issue_id}`: removes it.
    - `GET /dependencies/blocking?per_page=100`: issues whose `blockedBy` contains n.
  - IDs in bodies and paths are looked up by `id`; an unknown one is a 404. Like labels, list routes return `[list]` under `--slurp`.
- Produces, adapter:
  - `githubTracker` adds `"parent"` and `"blocking"` to `capabilities` at construction. `detectFresh` must only add or delete `"types"`.
  - It implements `relations`, `link` and `unlink` exactly as the spec's "GitHub link / unlink" and "GitHub relations" sections describe. Lists use `["--paginate", "--slurp", path + "?per_page=100"]` and `.flat()`.
  - `TicketSummary` is `{ref, title, state, kind}`, taken from `toTicket`.
  - Both link ends go through `rawIssue`, so a PR is `not_found`.
  - A self-link (same parsed number) throws `TrackerError("invalid", "an issue cannot be linked to itself")` before any HTTP call.
  - Error messages: re-parent is `"#<child> already has parent #<p>; unlink it first"`. Unlinking a missing parent link is `not_found` with `"#<child> is not a child of #<parent>"`. Unlinking a missing block is `not_found` with `"#<blocked> is not blocked by #<blocker>"`.

- [ ] **Step 1: Write the failing tests.** Fixture issues are seeded in fake state, e.g. epic #1 (`type:epic` label), feature #2, task #3, bug #4, task #5.
  - `relations on an unlinked issue`: `{parent: null, children: [], blockedBy: [], blocking: []}`.
  - `link parent then relations`: `link("#2", {parent: "#1"})`, then `relations("#2").parent` deep-equals `{ref: "#1", title, state: "open", kind: "epic"}`, and `relations("#1").children[0].ref === "#2"`.
  - **`link sends ids`**: the recorded POST to `issues/1/sub_issues` has stdin `{"sub_issue_id":1002}`; the blocked_by POST has `{"issue_id":<blocker number + 1000>}`.
  - Linking the same parent a second time is a no-op, so there is no second POST in `calls()`.
  - Re-parent: #3 under #2, then `link("#3", {parent: "#1"})` throws `invalid`, and the message contains `already has parent #2; unlink it first`.
  - Hierarchy: `link("#1", {parent: "#2"})` throws `hierarchy`; `link("#3", {parent: "#4"})` throws `hierarchy`; and an issue with no kind under anything succeeds.
  - **`link rejects self across ref forms`**: `link("7", {parent: "#7"})` and `link("#7", {blockedBy: "https://github.com/o/r/issues/7"})` throw `invalid`, and `calls()` is empty.
  - Blocking: `link("#3", {blockedBy: "#5"})` makes `relations("#5").blocking` contain #3. `link("#5", {blocks: "#3"})` on a fresh fixture gives the same state. Linking again is a no-op.
  - Cycle: #3 blocked by #5, then `link("#5", {blockedBy: "#3"})` throws `cycle`. A transitive cycle through three issues also throws `cycle`.
  - Unlink: parent present (cleared), parent absent (`not_found`, "is not a child of"), blockedBy present, absent (`not_found`), and **`unlink {blocks}`**: `unlink("#5", {blocks: "#3"})` removes #5 from #3's blocked_by.
  - Limit: with `linkLimitOnce`, `link` throws code `limit`.
  - A PR as either end is `not_found`.
  - `capabilities` has `parent` and `blocking` before and after `detect()`.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement** the fake routes and the adapter methods. Check that slice 1's tests still pass with `id = number + 1000`.
- [ ] **Step 4: `npm test` (PASS) and `npm run typecheck`.**
- [ ] **Step 5: Commit** `tracker: GitHub sub-issues and dependencies`.

---

### Task 3: GitHub create with parent and blockers

**Files:**
- Modify: `src/tracker/github.ts`
- Test: `test/tracker/github.test.ts`

**Interfaces:**
- Consumes: Task 2's internal link helpers; `checkParent`.
- Produces: `create(d)` follows the spec's "create with links" steps 1–3.
  - Blockers are deduplicated by parsed number.
  - The parent is linked first, then the blockers in the order given.
  - A link failure after the issue is created rethrows as `TrackerError(<cause code>, "created #N, but linking failed: <cause message>; run maestro issue link")`.

- [ ] **Step 1: Write the failing tests.**
  - `create({kind: "task", …, parent: "#2", blockedBy: ["#5"]})` gives a ticket whose `relations` show parent #2 and blockedBy #5.
  - `create` with `parent: "#99"` (missing) throws `not_found`, and no `POST …/issues` appears in `calls()`.
  - `create({kind: "epic", parent: "#2"})` throws `hierarchy` before the issue is created.
  - **`create dedups blockers`**: `blockedBy: ["#5", "5"]` makes exactly one blocked_by POST.
  - Link failure after creation: with `linkLimitOnce` set, `create(… parent: "#2")` throws code `limit`, the message matches `/^created #\d+, but linking failed: .*; run maestro issue link$/`, and the issue exists in fake state.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: `npm test` (PASS) and `npm run typecheck`.**
- [ ] **Step 5: Commit** `tracker: create with parent and blockers`.

---

### Task 4: MCP tools

**Files:**
- Modify: `src/mcp/tools.ts`
- Test: whichever of `test/mcp/server.test.ts` and `test/cli/mcp.test.ts` holds the slice 1 `issue_*` tests.

**Interfaces:**
- Consumes: `requireMethod` and `requireDraftSupport` (Task 1).
- Produces:
  - `issue_relations {ref}` returns `Relations`.
  - `issue_link {ref, parent?, blocked_by?, blocks?}` and `issue_unlink {same}` return `{ok: true}`. Build the `Link` from whichever of the three fields are present (`blocked_by` → `blockedBy`) and pass it as is: the adapter's `normalize` call rejects zero or several keys with `invalid`, which `guarded` turns into an `isError` result.
  - `issue_create` gains `parent: z.string().optional()` and `blocked_by: z.array(z.string()).optional()`, and calls `requireDraftSupport` before `create`.
  - Tool descriptions state the hierarchy (epic > feature > task, bugs under any of the three, nothing under a bug) and that "A blocks B" is stored on B.

- [ ] **Step 1: Write the failing tests.**
  - `tools/list` includes the three new names.
  - `issue_link {ref: "#2", parent: "#1"}`, then `issue_relations {ref: "#2"}` gives parent ref `#1`.
  - `issue_link {ref: "#5", blocks: "#3"}`, then `issue_unlink` with the same arguments, then relations show nothing.
  - `issue_link {ref: "#2"}` (no relation) gives `isError: true`.
  - `issue_create` with `parent` links it.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement**, next to the existing `issue_*` registrations.
- [ ] **Step 4: `npm test` (PASS) and `npm run typecheck`.**
- [ ] **Step 5: Commit** `mcp: issue_relations, issue_link, issue_unlink`.

---

### Task 5: CLI

**Files:**
- Modify: `src/cli/args.ts` (USAGE, SPECS), `src/cli/main.ts`
- Test: `test/cli/cli.test.ts`

**Interfaces:**
- Consumes: `requireMethod`, `requireDraftSupport`.
- Produces:
  - `arity` gains `relations: 1`, `link: 1`, `unlink: 1`.
  - The `allowed` lists: `link` and `unlink` take `["parent", "blocked-by", "blocks"]`; `create` adds `"parent"` and `"blocked-by"`.
  - SPECS: `parent` and `blocks` are strings; `blocked-by` is a string with `multiple: true`.
  - For `link` and `unlink`, anything other than exactly one of the three flags, or `--blocked-by` given twice, is a `UsageError` ("give exactly one of --parent, --blocked-by, --blocks"), exit 2.
  - `link` and `unlink` print `{"ok":true}`; `relations` prints the `Relations` JSON.
  - USAGE gains the spec's four CLI lines verbatim.

- [ ] **Step 1: Write the failing tests** (spawned CLI, fake gh on `PATH`, seeded issues as in Task 2).
  - `issue link 2 --parent 1`, then `issue relations 2` → `parent.ref === "#1"`.
  - `issue link 5 --blocks 3`, then `issue unlink 3 --blocked-by 5` → relations empty.
  - `issue link 2` → exit 2.
  - `issue link 2 --parent 1 --blocks 3` → exit 2.
  - `issue link 1 --parent 2` → exit 1, and stderr contains `cannot sit under`.
  - `issue create --kind task --title T --body-text B --parent 2 --blocked-by 5` links both.
  - `issue relations` with no ref → exit 2.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: `npm test` (PASS) and `npm run typecheck`.**
- [ ] **Step 5: Commit** `cli: maestro issue link|unlink|relations`.

---

### Task 6: Tracker comment, assignees and stage labels

Spec: "Additions for the BMad feature workflow".

**Files:**
- Create: `src/tracker/stages.ts`
- Modify: `src/tracker/tracker.ts`, `src/tracker/github.ts`, `test/helpers/fake-gh.ts`
- Test: `test/tracker/github.test.ts`

**Interfaces:**
- Produces:
  - `stages.ts`: `STAGE_LABELS: readonly string[]` = `["stage:design", "stage:ux", "stage:hld", "stage:qa-plan", "stage:plan", "stage:build", "stage:verify", "stage:done"]`, with the comment `// TODO: import from src/feature/stages.ts once feat/bmad-feature-workflow merges.`
  - `IssueTracker.comment(ref: string, body: string): Promise<void>` (required).
  - `TicketPatch.assignees?: string[]`; `Ticket.assignees: string[]`.
  - Fake `gh`:
    - `FakeGhIssue` gains `assignees?: string[]` and `comments?: string[]`; `FakeGhState` gains `login?: string` (default `"me"`).
    - Routes: `GET user` → `{login}`, and `POST …/issues/{n}/comments` → appends the body and returns `{id, body}`.
    - The issue JSON includes `assignees: [{login}]`. The PATCH route already merges the body, so `assignees` arrives as logins and is stored as they are.
- `setup` creates the eight stage labels after the severity labels, each with the description `Maestro feature stage`.
- In `update`, `assignees` goes in the same PATCH. `"@me"` maps to `GET user`'s `login`, fetched at most once per tracker instance. The list is then deduplicated case-insensitively, so `["me", "@me"]` sends `["me"]`.

- [ ] **Step 1: Write the failing tests.**
  - `setup creates stage labels`: after `setup()`, every `STAGE_LABELS` name is in fake state; a second `setup()` makes no new label POSTs for them.
  - `comment posts the body`: `comment("#1", "hi `$(x)`\n")` stores the body byte-for-byte; on a PR it throws `not_found`.
  - `update assignees`: `update("#1", {assignees: ["@me", "bob"]})` gives `ticket.assignees` deep-equal to `["me", "bob"]`; then `{assignees: []}` clears them; two `@me` updates make one `GET user` call; `{assignees: ["me", "@me"]}` gives `["me"]`.
  - `get` on an issue without assignees gives `assignees: []`.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: `npm test` (PASS) and `npm run typecheck`.**
- [ ] **Step 5: Commit** `tracker: comment, assignees, stage labels`.

---

### Task 7: Surfaces for comment and assignees

**Files:**
- Modify: `src/mcp/tools.ts`, `src/cli/args.ts`, `src/cli/main.ts`
- Test: the MCP and CLI tests used by Tasks 4 and 5.

**Interfaces:**
- Produces:
  - MCP: `issue_comment {ref, body}` → `{ok: true}`; `issue_update` gains `assignees: z.array(z.string()).optional()`.
  - CLI:
    - `issue comment REF (--body FILE|- | --body-text T)` prints `{"ok":true}`. It has arity 1, allows `body` and `body-text`, and reads the body with `textOf`.
    - `issue update` gains `--assignee L` (string, multiple) and `--no-assignees` (boolean, → `assignees: []`). Using both is a `UsageError`.
    - USAGE gains `issue comment REF (--body FILE|- | --body-text T)`, and the `issue update` line gains `[--assignee L]... [--no-assignees]`.

- [ ] **Step 1: Write the failing tests.**
  - MCP: `issue_comment` round-trips into fake state; `issue_update {assignees: ["@me"]}` gives `assignees: ["me"]`.
  - CLI:
    - `issue comment 1 --body-text hi` → exit 0, `{"ok":true}`;
    - `issue comment 1` with no body → exit 2;
    - `issue update 1 --assignee @me` → `assignees: ["me"]`;
    - `--no-assignees` clears them;
    - `--assignee x --no-assignees` → exit 2.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: `npm test` (PASS) and `npm run typecheck`.**
- [ ] **Step 5: Commit** `mcp, cli: issue comment and assignees`.

---

### Task 8: Docs (tech-writer)

**Files:**
- Modify: `docs/setup.md` (the "Issue tracking" section)

- [ ] **Step 1:** Add the four CLI lines to the command block and the three MCP tool names to the tool list. Then add one short paragraph covering:
  - the hierarchy rule;
  - that "A blocks B" is stored on B;
  - re-parenting needs an `unlink` first;
  - self-links and cycles are rejected;
  - the GitHub limits (100 children, 8 levels, 50 dependencies) surface as errors.

  Also document `issue comment`, `--assignee`/`--no-assignees` (with `@me`), the `issue_comment` tool, and that `setup` creates the `stage:*` labels.
- [ ] **Step 2:** Run `npm test` and confirm it still passes (docs-only change).
- [ ] **Step 3: Commit** `docs: issue relationships`.

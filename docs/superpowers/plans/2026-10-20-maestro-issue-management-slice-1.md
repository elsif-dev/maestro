# Issue management, slice 1: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** an `IssueTracker` interface with a GitHub adapter driven by `gh api`. It detects ticket kinds, sets up labels, and creates, gets, searches and updates tickets, through MCP tools, the `maestro issue` CLI and the configure skill.

**Architecture:** `src/tracker/` mirrors `src/mux/`: an interface file, a selector, one adapter with its own errors file. The adapter shells out to `gh api` (REST plus one GraphQL query) the way `src/mux/herdr.ts` shells out to `herdr`, with a `bin` option for tests. Its JSON request bodies are always sent on stdin. The CLI and MCP get the tracker through `requireTracker(ctx.cfg, …)`.

**Tech Stack:** Node ≥24.16 ESM, erasable TypeScript, `zod`, `node:test`, the `gh` CLI.

**Spec:** `docs/superpowers/specs/2026-10-20-maestro-issue-management-design.md` (slice 1 sections, "Bug severity", "Testing (slice 1)").

## Global Constraints

- Erasable TypeScript only: no `enum`, `namespace` or parameter properties. Relative imports end in `.ts`.
- No new dependencies. GitHub access goes only through the `gh` binary (`gh api …`).
- `src/tracker/` never reads `process.env`; it takes `env`.
- Tests never call the real `gh` or GitHub; they use `test/helpers/fake-gh.ts`.
- Work test first; `npm test` and `npm run typecheck` green at the end of every task.
- Each `gh` call times out after 15 s (`killSignal: "SIGKILL"`), like herdr's.
- Only github.com is supported.
- Commit messages end with the two AGENTS.md trailer lines.

## Review Focus

1. **Titles, bodies and search text with quotes, newlines, `$()`, backticks, or non-ASCII must arrive at GitHub byte-for-byte.** Request bodies go as JSON on stdin (`--input -`), never interpolated into argv. Pinned in Task 3 (`create preserves hostile text`).
2. **Search text containing `repo:`, `org:` or `user:` qualifiers must not escape the configured repo.** Those tokens are dropped from the text. Pinned in Task 3 (`search strips scope qualifiers`).
3. **Labels are case-insensitive on GitHub.** An existing `Bug` or `Type:Epic` label counts for detection, and its real name is what gets applied. Pinned in Task 2 (`detect matches labels case-insensitively`).
4. **Setting a severity on an update depends on the ticket's effective kind** (`patch.kind ?? current.kind`). It is allowed only when that kind is `bug`; an issue with no kind gets `severity_not_bug`. Pinned in Task 3.
5. **`gh` printing nothing on success** (e.g. a 204) parses as `{}` rather than throwing. Pinned in Task 2 (`empty stdout is an empty object`).

---

### Task 1: Types, severity scale, remote parsing, error classification

**Files:**
- Create: `src/tracker/tracker.ts`, `src/tracker/severity.ts`, `src/tracker/repo.ts`, `src/tracker/github-errors.ts`
- Test: `test/tracker/repo.test.ts`, `test/tracker/github-errors.test.ts`, `test/tracker/severity.test.ts`

**Interfaces:**
- Produces:
  - `tracker.ts`: all the types in the spec's "The interface" block, verbatim (`TicketKind`, `KINDS`, `Severity`, `TrackerName`, `TrackerCapability`, `KindSupport`, `Ticket`, `TicketDraft`, `TicketPatch`, `SearchQuery`, `IssueTracker`), plus:
    - `class TrackerUnavailable extends Error` (`name = "TrackerUnavailable"`).
    - `type TrackerErrorCode = "no_repo" | "off" | "not_found" | "forbidden" | "invalid" | "rate_limited" | "kind_missing" | "type_dropped" | "severity_not_bug" | "bad_ref"`.
    - `class TrackerError extends Error { code: TrackerErrorCode }`, with constructor `(code, message)` and `name = "TrackerError"`. Assign `code` in the body, not as a parameter property.
  - `severity.ts`: `SEVERITIES: readonly { level: Severity; name: string; definition: string }[]`, with the four rows copied verbatim from the spec's table; `severityLabel(s: Severity): string` returns `` `severity:${s}` ``; `parseSeverity(labels: string[]): Severity | null`.
  - `repo.ts`: `repoFromRemote(url: string): string | null` returns `owner/name`, or null for a host that isn't github.com or an unparseable URL.
  - `github-errors.ts`: `TIMEOUT_EXIT = -1`; `classify(exit: number, stderr: string): "ok" | "unavailable" | "not_found" | "forbidden" | "rate_limited" | "invalid"`.

- [ ] **Step 1: Write the failing tests**

`repo.test.ts`, `repoFromRemote`:

| Input | Expected |
|---|---|
| `git@github.com:o/r.git` | `"o/r"` |
| `git@github.com:o/r` | `"o/r"` |
| `ssh://git@github.com/o/r.git` | `"o/r"` |
| `https://github.com/o/r.git` | `"o/r"` |
| `https://github.com/o/r/` | `"o/r"` |
| `https://user@github.com/O-1/r.x` | `"O-1/r.x"` |
| `git@gitlab.com:o/r.git` | `null` |
| `https://github.example.com/o/r` | `null` |
| `not a url` | `null` |

`github-errors.test.ts`, `classify`:

| Exit / stderr | Expected |
|---|---|
| `0` | `"ok"` |
| `-1` | `"unavailable"` |
| `4`, `"To get started with GitHub CLI, please run:  gh auth login"` | `"unavailable"` |
| `1`, `"gh: Bad credentials (HTTP 401)"` | `"unavailable"` |
| `1`, `"gh: Not Found (HTTP 404)"` | `"not_found"` |
| `1`, `"gh: This issue was deleted (HTTP 410)"` | `"not_found"` |
| `1`, `"gh: API rate limit exceeded for user ID 1. (HTTP 403)"` | `"rate_limited"` |
| `1`, `"gh: You have exceeded a secondary rate limit (HTTP 429)"` | `"rate_limited"` |
| `1`, `"gh: Resource not accessible by integration (HTTP 403)"` | `"forbidden"` |
| `1`, `"gh: Validation Failed (HTTP 422)"` | `"invalid"` |
| `1`, `"something odd"` | `"invalid"` |

`severity.test.ts`:
- `SEVERITIES.map(s => s.level)` deep-equals `[0,1,2,3]`, and the names are `["Critical","Major","Moderate","Minor"]`.
- `parseSeverity(["bug","severity:2"]) === 2`.
- `parseSeverity(["Severity:1"]) === 1`.
- `parseSeverity(["severity:9"]) === null`.
- `parseSeverity([]) === null`.

- [ ] **Step 2: Run `node --test test/tracker/` and confirm it fails** (modules missing).
- [ ] **Step 3: Implement the four files.** Write `classify` as a table. The order is: unauthenticated (exit 4, or `auth login`, or `HTTP 401`), then `rate limit` (case-insensitive), then HTTP 404/410, then 403, then everything else as `invalid`.
- [ ] **Step 4: Run `node --test test/tracker/` (PASS) and `npm run typecheck`.**
- [ ] **Step 5: Commit** `tracker: types, severity scale, remote parsing, gh error classes`.

---

### Task 2: Fake `gh`, and the GitHub adapter's detect and setup

**Files:**
- Create: `test/helpers/fake-gh.ts`, `test/helpers/fake-gh.test.ts`, `src/tracker/github.ts`
- Test: `test/tracker/github.test.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces:
  - `githubTracker(o: { repo: string; env: Record<string, string>; bin?: string }): IssueTracker`, whose `name` is `"github"`.
  - `fakeGh(dir: string, init?: Partial<FakeGhState>): { bin: string; state(): FakeGhState; calls(): { argv: string[]; stdin: string }[]; set(patch: Partial<FakeGhState>): void }`.
  - The fake's state:
    ```ts
    type FakeGhState = {
      owner: "User" | "Organization";
      issueTypes: { name: string; isEnabled: boolean }[] | null;   // null → GraphQL returns issueTypes: null
      labels: { name: string; color: string; description: string }[];
      issues: { id: number; number: number; title: string; body: string; state: "open" | "closed";
                labels: string[]; type: string | null; pull_request?: true; html_url: string }[];
      nextNumber: number;
      loggedOut?: boolean;      // every call: exit 4, the auth-login message on stderr
      rateLimitOnce?: boolean;  // next call: exit 1, "gh: API rate limit exceeded … (HTTP 403)"
      dropType?: boolean;       // create ignores `type` (no push access)
      lastSearch?: string;      // the q of the last search, for assertions
    };
    ```
  - The adapter's `gh api` call shapes, which the fake must route:
    - `gh api graphql -f query=<q> -F owner=<o> -F name=<n>` → `{data:{repository:{owner:{__typename}, issueTypes:{nodes}|null}}}`
    - `gh api --paginate --slurp repos/o/r/labels?per_page=100` → `[[label…]]`
    - `gh api --method POST repos/o/r/labels --input -`; a duplicate gives exit 1 with `gh: Validation Failed (HTTP 422)` and stdout `{"errors":[{"code":"already_exists"}]}`
    - `gh api --method POST repos/o/r/issues --input -`
    - `gh api repos/o/r/issues/N`
    - `gh api --method PATCH repos/o/r/issues/N --input -`
    - `gh api --method POST repos/o/r/issues/N/labels --input -` (body `{labels:[…]}`)
    - `gh api --method DELETE repos/o/r/issues/N/labels/<urlencoded name>`
    - `gh api --method GET search/issues -f q=<q> -F per_page=<n>` → `{items:[issue…]}`; the fake filters by the text words, `state:`, `label:"…"` and `type:"…"`.
    - Any other path: exit 1, `gh: Not Found (HTTP 404)`.
  - Issue JSON, as returned by the fake and read by the adapter: `{id, number, title, body, state, html_url, labels:[{name}], type: {name} | null, pull_request?}`.

- [ ] **Step 1: Write `fake-gh.test.ts`.** Check that the fake routes each call shape above, that `loggedOut` and `rateLimitOnce` behave as described, and that `calls()` records argv and stdin. Build the fake like `fake-herdr.ts`: a node script with a JSON state file and a lock.
- [ ] **Step 2: Write the failing tests for detect and setup in `github.test.ts`.** The setup helper uses `githubTracker({ repo: "o/r", env: { PATH: … }, bin: fake.bin })`.
  - `detect on a user repo`: owner User, `issueTypes: null`, labels `bug`, `type:epic` → `[{kind:"epic",via:"label",name:"type:epic"},{kind:"feature",via:"missing"},{kind:"task",via:"missing"},{kind:"bug",via:"label",name:"bug"}]`; `capabilities` doesn't have `"types"`.
  - `detect on an org repo`: types Task, Bug (enabled) and Feature (`isEnabled:false`), no labels → task `{via:"type",name:"Task"}`, bug `{via:"type",name:"Bug"}`, feature and epic `missing`; `capabilities.has("types")`.
  - `detect prefers type:<kind> over the bare label`: both `type:bug` and `bug` exist → `name:"type:bug"`.
  - `detect matches labels case-insensitively`: label `Bug` → `{via:"label",name:"Bug"}`.
  - `detect is cached`: called twice → one GraphQL call in `calls()`.
  - `setup creates only the missing kind labels plus severity labels`: on a user repo with `bug`, it creates labels `type:epic`, `type:feature`, `type:task`, `severity:0`…`severity:3`, with descriptions from `SEVERITIES` (`"<name>: <definition>"`, cut to GitHub's 100-character limit). It returns all four kinds as `label`.
  - `setup is idempotent`: a second `setup` succeeds, ignoring the 422s, and the label count doesn't change.
  - `empty stdout is an empty object`: a successful call with no stdout doesn't throw. Exercise it through a label DELETE in the fake.
  - `not logged in is TrackerUnavailable`: with `loggedOut`, `detect` rejects with `TrackerUnavailable`.
  - `missing gh binary is TrackerUnavailable`: `bin: "/nonexistent/gh"`.
- [ ] **Step 3: Run `node --test test/tracker/github.test.ts test/helpers/fake-gh.test.ts` and confirm it fails.**
- [ ] **Step 4: Implement `githubTracker`** with a private `call(args: string[], input?: unknown): Promise<any>`. It uses `execFile(bin, ["api", ...args])` with `env`, a 15 s timeout and SIGKILL, and writes `JSON.stringify(input)` to stdin when `input` is given. Map failures through `classify`: `unavailable` → `TrackerUnavailable`; `not_found`, `forbidden`, `rate_limited` and `invalid` → `TrackerError` with that code and gh's stderr as the message. Empty stdout → `{}`. Implement `detect` and `setup` as the spec describes, and give the others a temporary `throw new Error("not implemented")`.
- [ ] **Step 5: Run the tests (PASS) and `npm run typecheck`.**
- [ ] **Step 6: Commit** `tracker: fake gh, GitHub detect and setup`.

---

### Task 3: GitHub create, get, update, search

**Files:**
- Modify: `src/tracker/github.ts`
- Test: `test/tracker/github.test.ts`

**Interfaces:**
- Consumes: Task 2's `call`, its detection cache and `fakeGh`.
- Produces: the full `IssueTracker` behaviour for `create`, `get`, `update` and `search`, as the spec's "create", "get, update" and "search" sections describe. Every `Ticket.ref` is `` `#${number}` ``.

- [ ] **Step 1: Write the failing tests:**
  - `create with a type kind`: on an org repo with Bug → the POST stdin has `type:"Bug"` and no kind label; the returned `kind` is `"bug"`.
  - `create with a label kind`: on a user repo after `setup` → the stdin `labels` include `type:task`; the returned kind is `"task"`.
  - `create with a missing kind`: rejects with `TrackerError` `code:"kind_missing"`, and the message contains `maestro issue setup`; nothing is POSTed to `issues`.
  - `create a bug with severity`: `severity:1` is in the labels, and `ticket.severity === 1`. With no `severity:1` label in the repo, the adapter creates the label first.
  - `create severity on a non-bug`: rejects with `severity_not_bug`.
  - `create with a dropped type and a fallback label`: org type Bug, label `bug`, `dropType:true` → the label is added afterwards, and the kind is `"bug"`.
  - `create with a dropped type and no fallback`: rejects with `type_dropped`, and the message contains `#<n>`.
  - `create preserves hostile text`: title `` a "b" `c` $(d) ü ``, body `"x\n'y'\\z"` → `get` returns them exactly.
  - `get ref forms`: `"#3"`, `"3"` and `"https://github.com/o/r/issues/3"` all return number 3. `"https://github.com/x/y/issues/3"`, `"abc"` and `"#0"` reject with `bad_ref`.
  - `get a pull request`: rejects with `not_found`.
  - `update`:
    - title, body and state go in one PATCH;
    - `kind: "feature"` swaps `type:task` for `type:feature`;
    - on an org repo, `kind` PATCHes `type`;
    - `severity: 0` replaces `severity:2`;
    - `severity: null` removes it;
    - `addLabels` and `removeLabels` apply;
    - it returns a fresh ticket.
  - `update severity follows the effective kind`:
    - an issue with no kind label, given `severity: 1` → `severity_not_bug`;
    - an issue given `{kind:"bug", severity:1}` → succeeds.
  - `search`:
    - `{text:"login fails"}` → `lastSearch` is `login fails repo:o/r is:issue state:open`;
    - `{state:"all"}` has no `state:`;
    - `{kind:"bug"}` on a label repo adds `label:"type:bug"`, and on a type repo adds `type:"Bug"`;
    - `limit` defaults to 10 and is clamped to 50.
  - `search strips scope qualifiers`: `{text:"repo:x/y org:z user:u crash"}` → `lastSearch` starts with `crash repo:o/r`.
  - `rate limited`: with `rateLimitOnce`, `search` rejects with `rate_limited`.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement.**
  - `parseRef(ref, repo): number` (throws `bad_ref`).
  - `toTicket(json, support: KindSupport[]): Ticket`:
    - `kind` comes from `type.name` matched to a kind case-insensitively, else from a label matching some kind's detected label name;
    - `severity` comes from `parseSeverity`;
    - `state` is GitHub's `state`.
- [ ] **Step 4: Run `node --test test/tracker/` (PASS) and `npm run typecheck`.**
- [ ] **Step 5: Commit** `tracker: GitHub create, get, update, search`.

---

### Task 4: Config and selection

**Files:**
- Modify: `src/config/schema.ts:37` (type), `src/config/schema.ts:159-167` (zod)
- Create: `src/tracker/select.ts`
- Test: `test/config/load.test.ts`, `test/tracker/select.test.ts`

**Interfaces:**
- Consumes: Tasks 1–3.
- Produces:
  - `Config.issue_tracker?: { kind: "github"; repo?: string } | { kind: "none" }`.
  - `trackerFor(cfg: Config, o: { env: Record<string, string>; bin?: string }): IssueTracker | null`, which resolves the repo from `git -C cfg.mainCheckout remote get-url origin` when `repo` is absent.
  - `requireTracker(cfg, o): IssueTracker`, which throws `TrackerError("off", "issue tracking is off (issue_tracker.kind: none)")` when the result is null.

- [ ] **Step 1: Write the failing tests.**
  - Config:
    - `{kind: none}` loads;
    - `{kind: github}` without `repo` loads;
    - `{kind: github, repo: "bad"}` fails with `must be owner/name`;
    - `{kind: gitlab}` fails with `unknown issue tracker gitlab; known: github, none`;
    - the same holds in `config.local.yml`.
  - Selection (temp git repos):
    - absent config with origin `git@github.com:o/r.git` → a tracker whose `get` hits `repos/o/r/…` (check with the fake);
    - no origin → `TrackerError` `no_repo`, and the message contains `issue_tracker.repo`;
    - a gitlab origin → `no_repo`;
    - an explicit `repo: a/b` wins over origin;
    - `kind: none` → `trackerFor` returns `null` and `requireTracker` throws `off`.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement.** In the zod union, `repo` becomes `.optional()` and a `z.strictObject({ kind: z.literal("none") })` member is added. Update the error to list `github, none`. Resolve origin with `execFileSync("git", ["-C", cfg.mainCheckout, "remote", "get-url", "origin"], { env: o.env })`, and treat a failure as no origin.
- [ ] **Step 4: `npm test` (PASS) and `npm run typecheck`.**
- [ ] **Step 5: Commit** `tracker: issue_tracker kind none, optional repo, trackerFor`.

---

### Task 5: MCP tools

**Files:**
- Modify: `src/mcp/tools.ts`
- Test: `test/mcp/server.test.ts`, or `test/cli/mcp.test.ts`, whichever already drives tools through a real server process. Put the fake gh's dir on its `PATH`.

**Interfaces:**
- Consumes: `requireTracker(ctx.cfg, { env: ctx.env })`, `TrackerError` and `TrackerUnavailable`.
- Produces six tools:
  - `issue_detect {}` and `issue_setup {}` return `{items: KindSupport[]}` (through `ok`'s array wrapping).
  - `issue_create {kind, title, body, labels?, severity?}` returns a `Ticket`.
  - `issue_get {ref}` returns a `Ticket`.
  - `issue_search {text, kind?, state?, limit?}` returns `{items: Ticket[]}`.
  - `issue_update {ref, title?, body?, state?, kind?, severity? (0–3 or null), add_labels?, remove_labels?}` returns a `Ticket`.
  - Kinds use `z.enum(KINDS)`, and severity is `z.number().int().min(0).max(3)`.

- [ ] **Step 1: Write the failing tests.**
  - `tools/list` includes the six names.
  - `issue_setup`, then `issue_create` a bug with severity 2, then `issue_get` on its ref → `severity:2`.
  - `issue_search` finds it.
  - `issue_create` with a missing kind → a result with `isError: true` whose text contains `maestro issue setup`.
  - With `loggedOut`, `isError: true`.
- [ ] **Step 2: Run it and confirm it fails.**
- [ ] **Step 3: Implement.** Register the tools after `remove_worktree`. Extend `guarded` to treat `TrackerError` and `TrackerUnavailable` like `UsageError`.
- [ ] **Step 4: `npm test` (PASS) and `npm run typecheck`.**
- [ ] **Step 5: Commit** `mcp: issue_* tools`.

---

### Task 6: CLI `maestro issue`

**Files:**
- Modify: `src/cli/args.ts` (USAGE, SPECS), `src/cli/main.ts`
- Test: `test/cli/cli.test.ts`

**Interfaces:**
- Consumes: `requireTracker`, and `briefOf`'s file/stdin/text reading. Factor that out as `textOf(io, cwd, v, flag)` for `--body` / `--body-text`.
- Produces:
  - The `issue` command's SPECS entry: `kind`, `title`, `body`, `body-text`, `severity`, `state`, `limit` (string); `label`, `add-label`, `remove-label` (string, multiple).
  - The subcommand is `positionals[0]`.
  - USAGE lines, exactly as the spec's CLI block.
  - Exit codes: `TrackerError` / `TrackerUnavailable` → `maestro: <message>` on stderr, exit 1. A bad subcommand, kind, severity or state → `UsageError`, exit 2.

- [ ] **Step 1: Write the failing tests** (spawned CLI, fake gh on `PATH`, a project whose config sets `issue_tracker: {kind: github, repo: o/r}`).
  - `issue detect` prints the JSON array.
  - `issue setup`, then `issue create --kind bug --title T --body-text B --severity 2` prints a ticket with `ref`, then `issue get <ref>` shows `severity: 2`.
  - `issue create --kind epic …` before setup → exit 1, and stderr contains `maestro issue setup`.
  - `issue update <ref> --severity none` gives `severity: null`.
  - `issue search T --state all --limit 5` prints an array.
  - `issue frob` → exit 2.
  - `issue create --kind story …` → exit 2.
  - `--severity 4` → exit 2.
  - With `{kind: none}` in config → exit 1, stderr `issue tracking is off`.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement** the `issue` case in `runCommand`. Print JSON with the existing `json(io, v)`. Let `TrackerError` and `TrackerUnavailable` fall through to exit 1, but print only their message (no stack) in `main`'s catch.
- [ ] **Step 4: `npm test` (PASS) and `npm run typecheck`.**
- [ ] **Step 5: Commit** `cli: maestro issue detect|setup|create|get|search|update`.

---

### Task 7: Configure skill and setup docs (docs-writer)

**Files:**
- Modify: `plugin/skills/configure/SKILL.md`, `docs/setup.md`

- [ ] **Step 1: Update the configure skill** as the spec's "Configure skill and docs" section says.
  - An absent `issue_tracker` means GitHub with the repo from origin. Write `repo` only when there's no GitHub origin or the user names another repo.
  - `none` writes `issue_tracker: {kind: none}`.
  - Change the new-config template to `issue_tracker: {kind: github}`, or omit it.
  - After validation, run `maestro issue detect` (or the `issue_detect` MCP tool), show the per-kind report, and offer `maestro issue setup` when any kind is `missing`.
- [ ] **Step 2: Update `docs/setup.md`.**
  - Remove "not used yet".
  - Document the default, `kind: none`, the six commands and tools, and the label conventions (`type:<kind>`, `severity:N`).
  - Add the severity table, copied from `src/tracker/severity.ts`.
- [ ] **Step 3: Check every command and flag named in the docs against `maestro --help`.**
- [ ] **Step 4: Commit** `docs: issue tracking setup and configure skill`.

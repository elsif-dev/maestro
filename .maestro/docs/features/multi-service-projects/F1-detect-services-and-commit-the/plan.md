# Plan: Detect services and commit the workspace repo

**Status:** Draft
**Feature:** F1 Detect services and commit the workspace repo (#486)
**PRD:** .maestro/docs/prd/2026-12-16-multi-service-projects.md@f0bb62e
**Architecture:** .maestro/docs/features/multi-service-projects/F1-detect-services-and-commit-the/architecture.md@b7b29b2
**UX:** .maestro/docs/features/multi-service-projects/F1-detect-services-and-commit-the/ux.md@7629785 (mockups/01–10)
**QA plan:** .maestro/docs/features/multi-service-projects/F1-detect-services-and-commit-the/qa-plan.md@a9ecc57

## Global constraints

- Node `>=24.16`, ESM (`"type": "module"`). Erasable TypeScript only: no `enum`, no `namespace`, no parameter properties. Relative imports end in `.ts`. Runtime dependencies stay `yaml`, `zod`, `@modelcontextprotocol/server`; dev dependencies stay `typescript`, `@types/node`. No native modules, no new dependency.
- No `process.env` read anywhere in `src/multirepo/`, `src/cli/`, `src/mcp/`. Every function that shells out to git (`clone()`, `commit()`) takes `env: Record<string, string>` as an explicit argument, passed down from the CLI/MCP caller the same way existing commands already receive it. `detect()` and its helpers take no `env` at all (architecture: "detect() makes no git calls").
- Work test first. Task 1 writes every automated scenario (S1–S19) as a failing test before any production code exists; later tasks make them pass and must not weaken or delete an assertion Task 1 wrote. Tests fail for the right reason (`Cannot find module`/missing export), not a syntax error — Task 1 must run and read the failure before finishing.
- Do not edit `architecture.md`, `ux.md`, `qa-plan.md`, or the PRD. The PRD's F1 Issue cell stays empty; recording #486 there is outside this slice. Do not edit `src/config/load.ts`, any store-path call site, or `src/tracker/select.ts` — S15/S16 are regression locks proving `src/multirepo/` stays unreferenced from those paths.
- Reuse, do not reinvent: `git`/`gitAsync` from `src/worktree/worktree.ts` for every git call; the walk-up-to-`.git` pattern from `src/configure/surface.ts`'s `inMainCheckout` (not the function itself) for a new `isGitCheckout(path)` helper; `src/config/schema.ts`'s plain `z.object` style for `WorkspaceConfigSchema`; the existing `yaml` dependency for reading/writing `workspace.yml`; `test/helpers/workspace-fixture.ts`'s `makeWorkspaceFixture` as the only fixture — no second fixture is added.
- Module tree is `src/multirepo/` (not `src/workspace/` — architecture's "Module placement" decision: `workspace` already names an unrelated concept elsewhere in this codebase). The on-disk file is still named `.maestro/workspace.yml`.
- Run tests with `npm run test:file -- <files>` (never bare `node --test`). Tests never call a real model CLI, GitHub, cmux, or herdr; they only ever touch disposable fixture directories. Never pass `--dangerously-bypass-approvals-and-sandbox`, `bypassPermissions`, or `danger-full-access`. After the last wave, the full suite `npm run test:quiet` must pass once; the controller runs that under a CPU lease (`lease_acquire`) before the PR, and dispatches `qa` on the cheapest cloud tier to run it once more.
- `Tier: pool` means omit a tier override so configured routing balances runtimes. Tasks sharing a wave are independent and have disjoint `Files` lists; a task may touch several files only when it owns all of them for this slice. The controller reviews each diff with `git diff` and the `reviewer` role before commit. Every commit message ends with the `Co-Authored-By` and `Claude-Session` trailer from this plan's own header (copy the two lines from the end of this document at commit time, not from AGENTS.md's example, since AGENTS.md's listed trailer there is a template, not this run's actual session).
- S20–S24 are manual sign-off scenarios, not covered by any task here; they run against the `.maestro/runs/signoff-486` copy that Task 2's seed script produces, per `qa-plan.md`'s existing setup command. No task edits `qa-plan.md`; if its inline `node -e '...'` setup command should instead invoke the committed script, that is a follow-up note for whoever runs sign-off, not part of this plan.

## Waves

Wave 1 is Task 1 alone: it writes every automated-scenario test (S1–S19), all currently failing because `src/multirepo/` does not exist. Wave 2 is Task 2 alone (foundational types, schema, gitignore helper, link-file helpers, and the sign-off seed script) because every later production task imports from it. Wave 3 is Task 3 and Task 4 in parallel: `detect.ts` and `clone.ts` are independent of each other and both depend only on Task 2. Wave 4 is Task 5 alone (`commit.ts`), which depends on Task 2's schema/gitignore/link helpers and must exist before the CLI/MCP shells can wire a `commit` subcommand. Wave 5 is Task 6 and Task 7 in parallel: the CLI and MCP shells touch disjoint files (`src/cli/main.ts` + `src/cli/args.ts` vs. `src/mcp/tools.ts`) and both only call the already-finished core functions. Wave 6 is Task 8 and Task 9 in parallel: the plugin skill and the setup docs are disjoint files, both describing the now-complete CLI/MCP surface.

### Task 1. Write every automated-scenario test (S1–S19)

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/multirepo/detect.test.ts, test/multirepo/clone.test.ts, test/multirepo/commit.test.ts, test/multirepo/link.test.ts, test/multirepo/invariance.test.ts, test/cli/workspace.test.ts, test/mcp/workspace.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15, S16, S17, S18, S19

Do not add any production file under `src/multirepo/`, `src/cli/`, or `src/mcp/`. Import only from `test/helpers/workspace-fixture.ts` (`makeWorkspaceFixture`) and the not-yet-existing `src/multirepo/*` modules named in architecture.md's Interfaces section — the import itself is what makes these tests fail first (module not found), which is the expected red.

Write these tests exactly against the signatures in architecture.md's Interfaces section (`DetectedService`, `DependencyEdge`, `DetectResult`, `WorkspacePlan`, `CommitResult`, `detectServices`, `inferEdges`, `order`, `detect`, `clone`, `validateDocsHome`, `commit`, `readWorkspaceLink`, `writeWorkspaceLink`, `removeWorkspaceLink`, `ensureGitignored`, `WorkspaceConfigSchema`):

- **`test/multirepo/detect.test.ts`** — S1 (`detectServices` lists api/web/shared/worker with correct `path`/`configured`, skips `services/notes` into a separate `skipped` return — exercise this through `detect()`'s `skipped` field or `detectServices` directly per the signature), S2 (`inferEdges` returns the fixture's three edges — `web→shared` and `worker→shared` package edges, `web→api` openapi edge — each with a `reason` string that names the producing file and field, e.g. contains `package.json` and the dependency/openapi key), S3 (`order()` over the fixture's edges returns a valid topological order — services before their dependents — with ties broken alphabetically by path; do not assert the exact fixture `order` array verbatim since architecture states any valid topological order is acceptable, assert validity + the specific alphabetical tie-break instead), S4 (plant a two-service mutual dependency by writing a temporary second `package.json` pair under two fixture services or a fresh minimal pair of repos — reuse `makeWorkspaceFixture`'s `git` helper — and assert `order()` returns a non-empty `cycle` containing both, both appended alphabetically at the tail of `order`, and does not throw), S5 (`detect(workspace)` returns a full `DetectResult` matching the fixture's known shape, and prove no write happened by checking `.maestro/workspace.yml` still does not exist afterward), S13 (write a `.maestro/workspace.yml` by hand first — any shape `WorkspaceConfigSchema` accepts — then call `detect()` again and assert `diff.added`/`diff.removed`/`diff.unchanged` partition correctly, and that the previously-confirmed order for unchanged services and the prior `docsHome`/`stackIdleTimeout`/`controllerCap` are carried over into the top-level `DetectResult` fields, not nested under `diff`).
- **`test/multirepo/clone.test.ts`** — S8 (`clone(fixture.workspace, fixture.cloneUrl, undefined, env)` clones into `services/billing` and resolves with that path; calling it again, or pointing at any already-occupied `services/<name>`, rejects before invoking git, naming the conflicting path in the thrown error's message), S9 (first remove the `services/` line from the fixture workspace's `.gitignore` — or write an empty file — then `clone()`, then assert `git check-ignore services/billing` (via the fixture's own `git` helper) succeeds; clone a second service and assert the `.gitignore` still has exactly one `services/` line, not two).
- **`test/multirepo/commit.test.ts`** — S6 (`validateDocsHome` accepts the fixture workspace's `docs/` subpath and any other git-checkout path such as `fixture.services.api`, and rejects a plain non-git temp directory with a `{ ok: false, reason }` shape, never throwing), S7 (call `commit()` directly — bypassing any pre-check — with a plan whose `docsHome` is a non-git directory, and assert it throws before `.maestro/workspace.yml` is written), S10 (`commit()` with a full confirmed plan over `api`/`web` writes `.maestro/workspace.yml` validated against `WorkspaceConfigSchema` with `services` in confirmed order, `docs_home`, `stack_idle_timeout` when given, `controller_cap` defaulting to 5; `CommitResult.commitSha` matches `git rev-parse HEAD` read independently via the fixture's `git` helper), S12 (a plan entry with `include: false` for `shared` produces no `.maestro/workspace.link` under `services/shared` and appears in `CommitResult.excluded` with `reason: "declined"`), S19 (call `commit()` twice with the same plan; assert the second call's `CommitResult` is equivalent, `workspace.yml` content is identical, no duplicate `.gitignore` line, and link files are unchanged — also simulate a partial first run by calling `commit()` then manually deleting one service's link file before the second call, asserting the second call restores it without re-committing `workspace.yml` needlessly, i.e. the commit sha from a no-op workspace.yml write is unchanged).
- **`test/multirepo/link.test.ts`** — S11 (after `commit()` on a plan including `api`, assert `services/api/.maestro/workspace.link` contains exactly one line, the fixture workspace's absolute path, and `git check-ignore` confirms it is ignored in `api`'s own `.gitignore`, and that `api`'s repo has no new commit — compare `git rev-parse HEAD` before/after), S14 (commit a plan including `worker`, confirm its link file exists, then re-run `detect()` after `worker` is excluded in a second confirmed plan — e.g. deleted from `services/` or `include: false` — and assert the stale `.maestro/workspace.link` under `services/worker` is removed by that second `commit()` call).
- **`test/multirepo/invariance.test.ts`** — S15 (read the source text of `src/config/load.ts`, every file under `src/store/`, and `src/tracker/select.ts` with `readFileSync`, and assert none contains `multirepo` as a relative-import target — a plain substring/regex check on `from "../multirepo` or `from "./multirepo`-style paths resolved to that directory, not a module-graph walk), S16 (run `loadConfig`, the store-path join, and `trackerFor` against the fixture's `api` checkout, capture the result, then call `commit()` so `api` gets a link file, then re-run the same three and assert byte-for-byte/deep-equal identical results).
- **`test/cli/workspace.test.ts`** — S17 (spawn or call the CLI entry the way other `test/cli/*.test.ts` files already do for `maestro <command>`; `maestro workspace detect` against the fixture workspace prints a plain report containing each service, its configured/unconfigured state, the skipped non-git child, the proposed order, `cycle: (none)` when empty, and the docs home; `maestro workspace detect --json` prints the exact `DetectResult` shape, parseable as JSON, including a `diff` key only when a prior `workspace.yml` exists).
- **`test/mcp/workspace.test.ts`** — S18 (following the pattern of an existing `test/mcp/*.test.ts` for a `feature_*` tool call, assert `workspace_detect`, `workspace_clone`, `workspace_validate_docs_home`, and `workspace_commit` are registered and each returns the same shape as its CLI/core counterpart against the fixture).

Run `npm run test:file -- test/multirepo/detect.test.ts test/multirepo/clone.test.ts test/multirepo/commit.test.ts test/multirepo/link.test.ts test/multirepo/invariance.test.ts test/cli/workspace.test.ts test/mcp/workspace.test.ts` and read the output. Expected red: every test fails on a missing module (`src/multirepo/*` does not exist) or missing CLI/MCP subcommand, never a syntax error. Record the failure count as the inventory later tasks must turn green. Do not write any file outside the seven listed above.

### Task 2. Foundational types, schema, gitignore and link helpers, and the sign-off seed script

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/multirepo/types.ts, src/multirepo/schema.ts, src/multirepo/gitignore.ts, src/multirepo/link.ts, scripts/seed-workspace-signoff.ts, test/scripts/seed-workspace-signoff.test.ts
**Covers:** S9, S11, S14 (enabling only — these scenarios also need Task 3/4/5's code and stay red until then)

Write `src/multirepo/types.ts` with exactly the type exports architecture.md's Interfaces section lists (`DetectedService`, `DependencyEdge`, `DetectResult`, `WorkspacePlan`, `CommitResult`) — no behavior, types only.

Write `src/multirepo/schema.ts` exporting `WorkspaceConfigSchema` with the four fields and defaults architecture.md specifies (`services: z.array(z.string())`, `docs_home: z.string()`, `stack_idle_timeout: z.number().int().positive().optional()`, `controller_cap: z.number().int().positive().default(5)`), following `src/config/schema.ts`'s plain `z.object` style — no `superRefine`/enum machinery needed here, this schema has no cross-field validation.

Write `src/multirepo/gitignore.ts` exporting `ensureGitignored(repoRoot: string, line: string): { added: boolean }`: read `<repoRoot>/.gitignore` (treat a missing file as empty content, not an error), append `line` with a trailing newline iff no existing line equals it exactly (trim comparison lines, not substring match, so `services/x` does not false-match `services/`), and return whether it added one. Create the file if absent.

Write `src/multirepo/link.ts` exporting `readWorkspaceLink`, `writeWorkspaceLink`, `removeWorkspaceLink` exactly as architecture.md's Interfaces section signatures: the link file is `<serviceMainCheckout>/.maestro/workspace.link`, one line, the workspace main checkout's absolute path, trailing newline; `readWorkspaceLink` returns the trimmed content or `undefined` when the file is absent; `removeWorkspaceLink` is a no-op (not an error) when the file does not already exist.

Write `scripts/seed-workspace-signoff.ts`: an idempotent Node script (no shell dependency) that removes and rebuilds `.maestro/runs/signoff-486`, calls `makeWorkspaceFixture()` from `test/helpers/workspace-fixture.ts`, copies `fixture.root` into that fixed destination with `fs.cpSync(..., { recursive: true })`, and prints a JSON object `{ workspace, cloneUrl }` with the copied paths — this replaces the inline `node -e '...'` one-liner `qa-plan.md`'s setup command currently uses, as a committed, reviewable asset; running it directly (`node scripts/seed-workspace-signoff.ts`) must produce the same two printed paths the qa-plan's current command does. Do not edit `qa-plan.md` itself — note in this task's own commit message (not in `qa-plan.md`) that its setup command could point at this script instead of its inline form.

Write `test/scripts/seed-workspace-signoff.test.ts` first (within this same task, since this asset has no entry in the S1–S19 inventory Task 1 owns): assert running the script twice in a row each time produces a fresh `.maestro/runs/signoff-486` containing `acme-workspace` with `services/api`, `services/web`, `services/shared`, `services/worker`, `services/notes`, and a `remotes/billing.git` the printed `cloneUrl` resolves to; assert the printed JSON parses and both paths exist on disk after each run.

Run `npm run test:file -- test/scripts/seed-workspace-signoff.test.ts` (new, must go green within this task) and `npm run typecheck`. Task 1's seven files stay red; do not touch them.

### Task 3. `detect.ts`: service detection, edge inference, ordering, re-detect diff

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2
**Files:** src/multirepo/detect.ts
**Covers:** S1, S2, S3, S4, S5, S13

Implement exactly architecture.md's "Deterministic dependency-order inference" and "detect() makes no git calls" and "Re-detect diff" decisions:

- `detectServices(workspaceRoot)`: for each direct child of `<workspaceRoot>/services`, it is a service iff `existsSync(join(child, ".git"))` (covers both a plain repo's `.git` directory and a worktree's `.git` file); `configured` iff `existsSync(join(child, ".maestro", "config.yml"))`. Non-git children go to a separate `skipped` list, not into `services`. No `env`, no subprocess.
- `inferEdges(workspaceRoot, services)`: package signal — read each service's own `package.json` `name` once, then for every other service's `package.json`, a `dependencies`/`devDependencies` key matching that `name` is an edge `{ from: other, to: service, kind: "package", reason }` with a reason sentence naming the file and field (mirror the fixture's own `web package.json lists "@acme/shared" as a dependency`-style wording). OpenAPI signal — a service's `package.json.openapi` (or `.proto`) field names a path relative to its own directory; if it resolves to another detected service's directory, emit `{ from: service, to: other, kind: "openapi", reason }`. Scope matching to `services` passed in, not a full filesystem walk.
- `order(services, edges)`: Kahn's algorithm; at each step the ready set (in-degree zero, not yet placed) is sorted alphabetically by `path` and the first is placed; on exhaustion with remaining nodes, append them alphabetically to `cycle` and to the tail of the returned order, never throw.
- `detect(workspaceRoot)`: composes the three above, proposes `docsHome` as `<workspaceRoot>/docs` by default, and when `<workspaceRoot>/.maestro/workspace.yml` already exists (read with the existing `yaml` dependency, validated loosely — invalid existing content should not throw `detect()` itself, treat as absent for diffing purposes), computes `diff.added`/`diff.removed`/`diff.unchanged` by relative path and carries over the prior confirmed order for unchanged services, inserting newly-added services at the first position consistent with their edges to already-ordered services, and carries `docsHome`/`stackIdleTimeout`/`controllerCap` from the existing file onto the top-level `DetectResult` fields (not nested under `diff`). No writes; `services/` absent returns `services: []`, not a throw.

Run `npm run test:file -- test/multirepo/detect.test.ts` and `npm run typecheck`. S1–S5 and S13 must go green; do not edit the test file.

### Task 4. `clone.ts`: clone into `services/`, gitignore on clone

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2
**Files:** src/multirepo/clone.ts
**Covers:** S8, S9

Implement architecture.md's "clone() delegates straight to git clone" decision: `clone(workspaceRoot, url, name, env)` derives `name` from the URL/path's basename when omitted (strip a trailing `.git` or `/`), resolves `<workspaceRoot>/services/<name>`, and throws — naming the conflicting path — if that destination already exists, before calling `gitAsync(workspaceRoot, env, "clone", url, destination)` (reuse `src/worktree/worktree.ts`'s `gitAsync`, do not add a second process-spawning wrapper). On success, call `ensureGitignored(workspaceRoot, "services/")` from Task 2's `gitignore.ts` so `services/` is ignored in the workspace repo's own `.gitignore` immediately after any clone, not only at final commit.

Run `npm run test:file -- test/multirepo/clone.test.ts` and `npm run typecheck`. S8–S9 must go green; do not edit the test file.

### Task 5. `commit.ts`: docs-home validation and the confirmed-plan commit

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 2
**Files:** src/multirepo/commit.ts
**Covers:** S6, S7, S10, S11, S12, S14, S15, S16, S19

Implement architecture.md's "Docs-home validation" and "commit() validates everything before writing anything" decisions:

- A local `isGitCheckout(path)` helper in this file (the walk-up-to-`.git` pattern generalized from `src/configure/surface.ts`'s `inMainCheckout`, not an import of that function — it is specifically about the *current* repo's *main* checkout, which is not what this needs).
- `validateDocsHome(path)`: resolve to absolute, return `{ ok: true }` when `isGitCheckout` is true, else `{ ok: false, reason }` — never throw.
- `commit(workspaceRoot, plan, env)`, in this exact order: (1) validate `workspaceRoot`'s basename matches `/^.+-workspace$/`, is a git repo (`git(workspaceRoot, env, "rev-parse", "--is-inside-work-tree")`), and has a `services/` directory — throw before any write on failure; (2) call `validateDocsHome(plan.docsHome)` and throw its reason on failure (defense in depth for a hand-built plan that skipped the skill's own pre-check); (3) build a `WorkspaceConfigSchema`-validated object (`services` in confirmed plan order restricted to `include: true` entries, `docs_home`, `stack_idle_timeout`, `controller_cap` defaulting to 5) and write `<workspaceRoot>/.maestro/workspace.yml` with the existing `yaml` dependency; (4) `ensureGitignored(workspaceRoot, "services/")`, then `git add` + `git commit` the workspace repo's `workspace.yml` (and `.gitignore` if it changed) on its current branch, skip the commit call entirely when the resulting diff is empty (idempotent re-run — S19), and read `commitSha` via `git rev-parse HEAD`; (5) for every plan entry with `include: true` and `configured: true`, call `writeWorkspaceLink` (from Task 2's `link.ts`) and `ensureGitignored` on that service's own `.gitignore` for its link file's path, recording each in `CommitResult.gitignoreChanges`, never running `git commit` inside a service checkout; (6) for every service not confirmed as a member this run (declined-when-unconfigured, or dropped from a re-detect), call `removeWorkspaceLink` if a link file exists, recording it in `CommitResult.unlinked`. Build and return the full `CommitResult` (`workspaceYmlPath`, `commitSha`, `linked`, `gitignoreChanges`, `excluded` with `reason: "declined" | "removed"`, `unlinked`).

Run `npm run test:file -- test/multirepo/commit.test.ts test/multirepo/link.test.ts test/multirepo/invariance.test.ts` and `npm run typecheck`. S6, S7, S10, S12, S15, S16, S19 must go green (S15 was already green from the start — confirm it still is); S11/S14 in `link.test.ts` must also go green now that `commit()` calls Task 2's `link.ts` functions. Do not edit any test file.

### Task 6. CLI wiring: `maestro workspace <sub>`

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 3, Task 4, Task 5
**Files:** src/cli/main.ts, src/cli/args.ts
**Covers:** S17

Add a `workspace` command group to `src/cli/main.ts` following the existing `issue <sub>`/`pr <sub>` grouping style (arity table + usage string), and the usage line to `src/cli/args.ts`'s usage block:

```
maestro workspace detect [--json]
maestro workspace clone <url> [--name NAME]
maestro workspace validate-docs-home <path> [--json]
maestro workspace commit --plan FILE [--json]
```

`detect`, `clone`, and `validate-docs-home` run against `cwd`; `commit --plan FILE` reads a `WorkspacePlan` JSON document from `FILE` (matching the existing `task tree new --file plan.json` convention for file-based multi-field input). Plain `workspace detect` prints the scriptable report mockups/10-cli-detect-output.txt describes: each service with its configured/unconfigured state, skipped non-git children, proposed order, `cycle: (none)` or the cyclic paths, and docs home; `--json` prints the exact `DetectResult` with no reformatting, including `diff` only when present. `clone` prints the cloned path; `validate-docs-home` prints `ok` or the rejection reason; `commit` prints the `CommitResult` summary or `--json`.

Run `npm run test:file -- test/cli/workspace.test.ts` and `npm run typecheck`. S17 must go green; do not edit the test file. Also run `npm run test:file -- test/cli/cli.test.ts` to confirm no regression in the existing usage-string tests.

### Task 7. MCP tools: `workspace_detect`, `workspace_clone`, `workspace_validate_docs_home`, `workspace_commit`

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 3, Task 4, Task 5
**Files:** src/mcp/tools.ts
**Covers:** S18

Register four tools following the existing `guarded(() => ...)` + `server.registerTool(name, { description, inputSchema }, handler)` pattern already used for `feature_*` tools:

```
workspace_detect              { }                                  -> DetectResult
workspace_clone                { url: string, name?: string }       -> { path: string }
workspace_validate_docs_home   { path: string }                     -> { ok: true } | { ok: false, reason: string }
workspace_commit               { plan: WorkspacePlan }               -> CommitResult
```

`workspace_detect`/`workspace_clone`/`workspace_validate_docs_home` run against `cwd` (same `cwd` the module already closes over for `feature_*` tools); `workspace_clone` and `workspace_commit` pass `getCtx().env` down to `clone()`/`commit()`. Each tool's `inputSchema` is a `z.object({...}).strict()` matching the shape above.

Run `npm run test:file -- test/mcp/workspace.test.ts` and `npm run typecheck`. S18 must go green; do not edit the test file. Also run `npm run test:file -- test/mcp/server.test.ts` to confirm no regression in existing tool-registration tests.

### Task 8. Plugin skill: Workspace section in `/maestro:configure`

**Role:** dev
**Tier:** pool
**Wave:** 6
**Depends on:** Task 6, Task 7
**Files:** plugin/skills/configure/SKILL.md
**Covers:** none (no automated scenario; S20–S24 are the manual sign-off exercise of this section)

Add a new `## Workspace` section to `plugin/skills/configure/SKILL.md`, after the existing `## Services` section and before `## Feature workflow`, matching architecture.md's "Plugin skill" paragraph and the mockups: when the target directory's basename matches `*-workspace` (or the user says so), call `workspace_detect` and print its full summary (mockups/01-detect-summary.txt) before asking anything; then walk the result through the host's question tool in order — confirm/edit the proposed order (surfacing each edge's `reason` and any `cycle` warning, mockups/02 and 06), confirm/edit the docs home by calling `workspace_validate_docs_home` on whatever the user picks and re-asking the same question with the rejection reason inline on failure (mockups/03 and 07), never calling `workspace_commit` during this step; for each `configured: false` entry, ask configure-now-or-exclude (mockups/04) — dispatching the existing `/maestro:configure` flow for that repo when the user picks configure, which this skill already does elsewhere in this same file, not new F1 scope; and offer `workspace_clone` for a URL or path to add (mockups/05), looping back to a fresh `workspace_detect` after every clone. Once everything is confirmed, assemble a `WorkspacePlan` and call `workspace_commit`, then print its `CommitResult` (mockups/09-commit-success.txt), including the "Excluded from this workspace" section naming each excluded service, its reason, and how it can join later. Also cover the re-detect diff presentation (mockups/08-redetect-diff.txt) when `DetectResult.diff` is present.

No test file: this is a prose skill document, verified by the manual sign-off scenarios S20–S24 the qa-plan already defines against `scripts/seed-workspace-signoff.ts`'s output, not by this plan's tasks. Run `npm run typecheck` only (no source changed) to confirm nothing else broke.

### Task 9. Docs: workspace section in `docs/setup.md`

**Role:** tech-writer
**Tier:** pool
**Wave:** 6
**Depends on:** Task 6, Task 7
**Files:** docs/setup.md
**Covers:** none

Add a new subsection documenting the `maestro workspace <sub>` CLI group and the `/maestro:configure` workspace walkthrough: what `.maestro/workspace.yml` contains (`services`, `docs_home`, `stack_idle_timeout`, `controller_cap`, default 5), what `.maestro/workspace.link` is and that it is deliberately uncommitted in a service's own repo, and that `services/` gets added to the workspace repo's own `.gitignore` automatically. Place it near this file's existing services/multiplexer configuration material (follow the file's existing heading structure; this role's access is `docs` per `AGENTS.md`'s `docs_paths: docs/**`, so it only writes this file). Do not edit `src/`, `test/`, or `plugin/`.

Run `npm run typecheck` only (no source changed) to confirm nothing else broke.

---

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01CuiQunqbJXqjL5HdF6hhF4
